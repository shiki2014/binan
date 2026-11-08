const axios = require('axios')
const { apiSocks, apiKey, apiDomainContract, apiDomain1 } = require('../config/config.js')
const { SocksProxyAgent } = require('socks-proxy-agent')
const { createHmac } = require('crypto')
const { apiSecret } = require('../config/config')
const JSONbig = require('json-bigint')
const { SYSTEM_LIMITS, API_CONFIG } = require('../core/constants')
require('dotenv').config();

// 创建代理实例
let httpsAgent = null
if (process.env.API_SOCKS_OPEN == '1' && apiSocks) {
  console.log('代理开始启用')
  try {
    httpsAgent = new SocksProxyAgent(apiSocks)
    console.log('代理已启用:', apiSocks)
  } catch (error) {
    console.error('代理配置错误:', error.message)
  }
}

// 签名函数
function getSignature(paramsString) {
  return createHmac('sha256', apiSecret).update(paramsString).digest('hex')
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object') return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function normalizeValueForRequest(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'bigint') return value.toString()
  if (value instanceof Date) return value.getTime()
  if (Array.isArray(value)) return JSON.stringify(value)
  if (typeof value !== 'object') return value

  if (!isPlainObject(value)) {
    if (typeof value.toJSON === 'function') {
      const jsonValue = value.toJSON()
      if (jsonValue !== undefined && jsonValue !== null && typeof jsonValue !== 'object') {
        return String(jsonValue)
      }
    }
    if (typeof value.toString === 'function') {
      const text = value.toString()
      if (text && text !== '[object Object]') {
        return text
      }
    }
  }

  return JSON.stringify(value)
}

function normalizeObjectForRequest(payload) {
  const normalized = {}
  const source = payload && typeof payload === 'object' ? payload : {}
  for (const [key, rawValue] of Object.entries(source)) {
    const value = normalizeValueForRequest(rawValue)
    if (value === undefined) continue
    normalized[key] = value
  }
  return normalized
}

// 对象转URL参数
function objectToUrlParams(object) {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(object)) {
    const normalized = normalizeValueForRequest(value)
    if (normalized === undefined) continue
    params.append(key, String(normalized))
  }
  return params.toString()
}

// JSON解析配置
const transformResponse = [
  function (data) {
    try {
      return JSONbig.parse(data)
    } catch (error) {
      console.warn('JSON解析失败，返回原始数据:', error.message)
      return data
    }
  }
]

// 基础配置
const createBaseConfig = (baseURL) => ({
  baseURL,
  headers: {
    'Content-Type': 'application/x-www-form-urlencoded',
    'X-MBX-APIKEY': apiKey,
    'User-Agent': 'Mozilla/5.0 (compatible; BinanceAPI/1.0)'
  },
  transformResponse,
  timeout: 30000, // 30秒超时
  ...(httpsAgent && { httpsAgent })
})

// 公共行情实例：不签名、不带 API Key，但仍共享全局队列与代理/重试策略
const createPublicConfig = (baseURL) => ({
  baseURL,
  headers: {
    'Content-Type': 'application/x-www-form-urlencoded',
    'User-Agent': 'Mozilla/5.0 (compatible; BinanceAPI/1.0)'
  },
  transformResponse,
  timeout: 30000, // 30秒超时
  ...(httpsAgent && { httpsAgent })
})

// 创建axios实例
const spotsAxios = axios.create(createBaseConfig(apiDomain1))
const contractAxios = axios.create(createBaseConfig(apiDomainContract))
const publicContractAxios = axios.create(createPublicConfig(apiDomainContract))

const SIGNED_BODY_METHODS = ['post', 'put', 'patch']
// 允许自动重试的方法：只读或幂等（撤单可重复执行，重复删除只会返回“订单不存在”）
// POST/PUT/PATCH 属于状态变更，重放可能造成重复下单，一律不自动重试
const SAFE_RETRY_METHODS = ['get', 'head', 'options', 'delete']

function resolvePayloadKey(method) {
  return SIGNED_BODY_METHODS.includes(method) ? 'data' : 'params'
}

// ==================== 服务器时间同步 ====================
// 生产环境曾出现 13 次 -1021（时间戳超出 recvWindow）。主机时钟不可避免会漂移，
// 这里改为"请求级时间补偿"：用 /fapi/v1/time 算出与币安的偏差，签名时统一使用补偿后的时间。
const TIME_SYNC_INTERVAL_MS = 10 * 60 * 1000
const TIME_SYNC_ERROR_CODE = -1021
const TIME_SYNC_MAX_RETRY = 1

let serverTimeOffsetMs = 0
let lastTimeSyncAt = 0
let timeSyncInFlight = null

const timeSyncClient = axios.create({
  baseURL: apiDomainContract,
  timeout: 5000, // 启动阶段会等待一次同步，超时不宜过长
  ...(httpsAgent && { httpsAgent })
})

// 可在测试中替换，避免真实发请求
let timeSyncFetcher = () => timeSyncClient.get('/fapi/v1/time')

function __setTimeSyncFetcherForTest(fetcher) {
  timeSyncFetcher = typeof fetcher === 'function' ? fetcher : (() => timeSyncClient.get('/fapi/v1/time'))
}

function getServerTimeOffset() {
  return serverTimeOffsetMs
}

function __setServerTimeOffsetForTest(offsetMs) {
  serverTimeOffsetMs = Number(offsetMs) || 0
  lastTimeSyncAt = Date.now()
}

// 签名用的当前时间（已补偿本机与币安的偏差）
function getSyncedNow() {
  return Date.now() + serverTimeOffsetMs
}

async function syncServerTime(force = false) {
  if (!force && lastTimeSyncAt && Date.now() - lastTimeSyncAt < TIME_SYNC_INTERVAL_MS) {
    return serverTimeOffsetMs
  }
  if (timeSyncInFlight) {
    return timeSyncInFlight
  }
  timeSyncInFlight = (async () => {
    try {
      const startedAt = Date.now()
      const res = await timeSyncFetcher()
      const finishedAt = Date.now()
      const serverTime = Number(res && res.data && res.data.serverTime)
      if (!Number.isFinite(serverTime) || serverTime <= 0) {
        return serverTimeOffsetMs
      }
      const roundTrip = Math.max(finishedAt - startedAt, 0)
      const nextOffset = serverTime - (startedAt + Math.round(roundTrip / 2))
      const changed = Math.abs(nextOffset - serverTimeOffsetMs) > 20
      serverTimeOffsetMs = nextOffset
      lastTimeSyncAt = Date.now()
      if (changed && Math.abs(serverTimeOffsetMs) > 1000 && global.logger) {
        global.logger.warn('本机与币安服务器时间存在偏差，已启用时间补偿', {
          offsetMs: serverTimeOffsetMs,
          roundTripMs: roundTrip
        })
      }
      return serverTimeOffsetMs
    } catch (error) {
      if (global.errorLogger) {
        global.errorLogger('同步服务器时间失败:', error?.message || error)
      }
      return serverTimeOffsetMs
    }
  })().finally(() => {
    timeSyncInFlight = null
  })
  return timeSyncInFlight
}

// 偏差过期时在后台刷新，不阻塞当前请求
function refreshServerTimeIfStale() {
  if (timeSyncInFlight) return
  if (lastTimeSyncAt && Date.now() - lastTimeSyncAt < TIME_SYNC_INTERVAL_MS) return
  syncServerTime().catch(() => {})
}

// 请求配置函数
// 注意：该函数会被请求拦截器重复执行（自动重试时会重放同一份 config），
// 因此必须先剔除上一次的 signature，否则待签名串会带上旧签名，交易所验签必然失败。
function setConfig(config) {
  refreshServerTimeIfStale()
  const timestamp = getSyncedNow()
  const method = String(config.method || 'get').toLowerCase()
  const payloadKey = resolvePayloadKey(method)
  const rawPayload = config[payloadKey]

  if (rawPayload !== undefined && rawPayload !== null && (typeof rawPayload !== 'object' || Array.isArray(rawPayload))) {
    throw new Error(`签名请求的 ${payloadKey} 必须是对象`)
  }

  const payload = normalizeObjectForRequest(rawPayload)
  delete payload.signature
  payload.timestamp = timestamp
  payload.signature = getSignature(objectToUrlParams(payload))
  config[payloadKey] = payload

  return config
}

// 错误处理函数
function isSensitiveKey(key = '') {
  const normalized = String(key).toLowerCase()
  return [
    'signature',
    'secret',
    'apikey',
    'api_key',
    'token',
    'authorization',
    'x-mbx-apikey'
  ].some(sensitive => normalized.includes(sensitive))
}

function sanitizeStringForLog(value) {
  if (typeof value !== 'string') return value
  return value
    .replace(/(signature=)[^&\s]+/ig, '$1***')
    .replace(/(api[_-]?key=)[^&\s]+/ig, '$1***')
    .replace(/(token=)[^&\s]+/ig, '$1***')
    .replace(/(secret=)[^&\s]+/ig, '$1***')
}

function sanitizeForLog(value, depth = 0) {
  if (depth > 6) return '[Truncated]'
  if (value === null || value === undefined) return value
  if (typeof value === 'string') return sanitizeStringForLog(value)
  if (typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(item => sanitizeForLog(item, depth + 1))

  const output = {}
  for (const [key, val] of Object.entries(value)) {
    if (isSensitiveKey(key)) {
      output[key] = '***'
      continue
    }
    output[key] = sanitizeForLog(val, depth + 1)
  }
  return output
}

function handleError(error) {
  const safeParams = sanitizeForLog(error.config?.params || error.config?.data)
  const safeResponseData = sanitizeForLog(error.response?.data)
  const errorInfo = {
    method: error.config?.method,
    url: error.config?.url,
    params: safeParams,
    status: error.response?.status,
    statusText: error.response?.statusText,
    message: error.message,
    responseData: safeResponseData
  }
  // 记录详细错误信息
  console.error('API请求错误:', JSON.stringify(errorInfo, null, 2))
  // 特定错误处理
  if (error.response?.status === 451) {
    console.error('地区限制错误: 当前位置不支持币安服务，请检查网络代理设置')
  } else if (error.response?.status === 418) {
    console.error('IP被暂时封禁，请稍后重试')
  } else if (error.response?.status === 429) {
    console.error('请求频率过高，请降低请求频率')
  }
  // 使用全局错误记录器（如果存在）
  if (global.errorLogger) {
    global.errorLogger(`请求类型: ${errorInfo.method}`)
    global.errorLogger(`请求路径: ${errorInfo.url}`)
    global.errorLogger(`请求参数: ${JSON.stringify(safeParams)}`)
    global.errorLogger(`错误信息: ${errorInfo.message}`)
    global.errorLogger(`响应数据: ${JSON.stringify(safeResponseData)}`)
  }
  return Promise.reject(error)
}

function getResponseErrorCode(error) {
  return Number(error?.response?.data?.code)
}

function isBackendTimeoutError(error) {
  return error?.response?.status === 408 || getResponseErrorCode(error) === -1007
}

// 智能重试函数
function createSmartRetryInterceptor(axiosInstance) {
  axiosInstance.interceptors.response.use(
    response => {
      // 检查是否是重试成功的请求
      if (response.config._retryCount && response.config._retryCount > 0) {
        logRetrySuccess(response.config);
      }
      return response;
    },
    async error => {
      const config = error.config;
      const retryConfig = API_CONFIG.RETRY;

      // 初始化重试计数
      if (!config._retryCount) {
        config._retryCount = 0;
      }

      // 时间戳超出 recvWindow（-1021）：请求未被交易所执行，补偿时间后重放一次是安全的
      if (getResponseErrorCode(error) === TIME_SYNC_ERROR_CODE
        && (config._timeSyncRetryCount || 0) < TIME_SYNC_MAX_RETRY) {
        config._timeSyncRetryCount = (config._timeSyncRetryCount || 0) + 1;
        await syncServerTime(true);
        if (global.logger) {
          global.logger.warn('请求时间戳超出 recvWindow，已补偿服务器时间后重试', {
            url: config.url,
            method: config.method,
            offsetMs: serverTimeOffsetMs
          });
        }
        return axiosInstance(config);
      }

      // 判断是否应该重试
      const shouldRetry = shouldRetryRequest(error, config, retryConfig);

      if (shouldRetry && config._retryCount < retryConfig.MAX_ATTEMPTS) {
        config._retryCount += 1;

        // 计算延迟时间
        const delay = calculateRetryDelay(config._retryCount, error, retryConfig);

        // 记录重试信息
        logRetryAttempt(error, config._retryCount, delay);

        // 等待后重试
        await new Promise(resolve => setTimeout(resolve, delay));

        return axiosInstance(config);
      }

      // 非重试请求（下单等）遇到网络/超时类错误时，执行状态未知，必须显式留痕
      if (!isRetryableRequest(config) && isTransportRetryable(error)) {
        logNoRetryFailure(error, config);
      }

      return handleError(error);
    }
  );
}

// 判断该请求是否允许自动重试
// - 调用方可用 config.retryable 显式覆盖
// - 只有只读/幂等方法（GET/HEAD/OPTIONS/DELETE）才重试：
//   POST/PUT/PATCH 重放可能产生重复订单，且超时后交易所侧可能已经成交
function isRetryableRequest(config) {
  if (!config) return false
  if (config.retryable === false) return false
  if (config.retryable === true) return true
  const method = String(config.method || 'get').toLowerCase()
  return SAFE_RETRY_METHODS.includes(method)
}

// 判断是否属于“传输层可重试”的错误（与具体接口无关）
function isTransportRetryable(error) {
  if (isNetworkError(error)) return true;
  if (isBackendTimeoutError(error)) return true;
  if (isProxyError(error)) return true;
  if (error.response && error.response.status >= 500) return true;
  if (error.response && error.response.status === 429) return true;
  return error.code === 'ECONNABORTED';
}

// 记录“不可重试请求”的失败，提示执行状态未知
function logNoRetryFailure(error, config) {
  const message = '❌ 不可重试请求失败：执行状态未知，请人工核对交易所侧结果';
  const detail = {
    url: config?.url,
    method: config?.method,
    status: error.response?.status,
    code: error.code,
    reason: error.message
  };
  if (global.errorLogger) {
    global.errorLogger(message, detail);
  } else {
    console.error(`[不重试] ${message}`, detail);
  }
}

// 判断是否应该重试
function shouldRetryRequest(error, config, retryConfig) {
  if (!isRetryableRequest(config)) {
    return false;
  }

  // 网络错误
  if (isNetworkError(error)) {
    return true;
  }

  // 币安后端超时，执行状态未知，允许重试
  if (isBackendTimeoutError(error)) {
    return true;
  }

  // 代理相关错误
  if (isProxyError(error)) {
    return config._retryCount < retryConfig.PROXY_RETRY_ATTEMPTS;
  }

  // 服务器错误 (5xx)
  if (error.response && error.response.status >= 500) {
    return true;
  }

  // 限流错误 (429)
  if (error.response && error.response.status === 429) {
    return true;
  }

  // 超时错误
  if (error.code === 'ECONNABORTED') {
    return true;
  }

  return false;
}

// 判断网络错误
function isNetworkError(error) {
  const networkErrorCodes = [
    'ECONNRESET',
    'ETIMEDOUT',
    'ECONNREFUSED',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'EAI_AGAIN'
  ];

  return networkErrorCodes.includes(error.code) || !error.response;
}

// 判断代理错误
function isProxyError(error) {
  const proxyErrorIndicators = [
    'ECONNRESET',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'socket hang up',
    'getaddrinfo ENOTFOUND',
    'socks'
  ];

  const errorMessage = error.message?.toLowerCase() || '';

  return proxyErrorIndicators.some(indicator =>
    error.code === indicator || errorMessage.includes(indicator)
  );
}

// 计算重试延迟
function calculateRetryDelay(retryCount, error, retryConfig) {
  let baseDelay = retryConfig.INITIAL_DELAY;

  // 代理错误使用特殊延迟
  if (isProxyError(error)) {
    baseDelay = retryConfig.PROXY_RETRY_DELAY;
  }

  // 限流错误使用更长延迟
  if (error.response?.status === 429) {
    baseDelay = 5000; // 5秒
  }

  // 指数退避算法
  const delay = baseDelay * Math.pow(retryConfig.BACKOFF_FACTOR, retryCount - 1);

  // 添加随机抖动，避免惊群效应
  const jitter = Math.random() * 0.3 * delay;

  // 限制最大延迟
  return Math.min(delay + jitter, retryConfig.MAX_DELAY);
}

// 记录重试信息
function logRetryAttempt(error, retryCount, delay) {
  const errorType = getErrorType(error);
  const message = `${errorType} - 第${retryCount}次重试, 延迟${Math.round(delay)}ms`;

  if (global.logger) {
    global.logger.warn(message, {
      url: error.config?.url,
      method: error.config?.method,
      status: error.response?.status,
      code: error.code
    });
  } else {
    console.warn(`[重试] ${message}`, {
      url: error.config?.url,
      method: error.config?.method,
      status: error.response?.status,
      code: error.code
    });
  }
}

// 记录重试成功信息
function logRetrySuccess(config) {
  const message = `✅ 重试成功! 总计重试${config._retryCount}次后成功`;

  if (global.logger) {
    global.logger.info(message, {
      url: config.url,
      method: config.method,
      retryCount: config._retryCount
    });
  } else {
    console.log(`[重试成功] ${message}`, {
      url: config.url,
      method: config.method,
      retryCount: config._retryCount
    });
  }
}

// 获取错误类型描述
function getErrorType(error) {
  if (isBackendTimeoutError(error)) return '后端超时';
  if (isProxyError(error)) return '代理错误';
  if (isNetworkError(error)) return '网络错误';
  if (error.response?.status === 429) return '限流错误';
  if (error.response?.status >= 500) return '服务器错误';
  if (error.code === 'ECONNABORTED') return '超时错误';
  return '未知错误';
}

// 队列拦截器：使用请求拦截器实现队列控制
// 说明：所有实例共享同一个全局队列，保证同一时刻对币安的请求总量受控。
// options.sign === false 时只排队、不签名（用于公共行情接口，避免把 API Key 带上去）。
function createQueueInterceptor(axiosInstance, options = {}) {
  const shouldSign = options.sign !== false
  // 使用静态变量或全局变量来确保多实例间的协调
  if (!global.apiRequestQueue) {
    global.apiRequestQueue = {
      lastRequestTime: 0,
      pendingRequests: [],
      processing: false
    };
  }

  const queue = global.apiRequestQueue;
  const requestInterval = SYSTEM_LIMITS.API_LIMITS.KLINE_REQUEST_INTERVAL;

  axiosInstance.interceptors.request.use(config => {
    return new Promise((resolve, reject) => {
      // 将请求加入队列
      queue.pendingRequests.push({ config, resolve, reject });

      // 处理队列
      drainQueue();
    });
  });

  // 串行消费队列。processing 的复位放在 finally 里，
  // 保证任何异常都不会让队列永久停在“处理中”状态。
  async function drainQueue() {
    if (queue.processing) {
      return;
    }

    queue.processing = true;

    try {
      while (true) {
        const item = queue.pendingRequests.shift();
        if (!item) break;
        const { config, resolve, reject } = item;
        try {
          // 计算需要等待的时间
          const timeSinceLastRequest = Date.now() - queue.lastRequestTime;
          if (timeSinceLastRequest < requestInterval) {
            await new Promise(r => setTimeout(r, requestInterval - timeSinceLastRequest));
          }
          // 处理配置（公共接口不需要签名）
          const processedConfig = shouldSign ? await setConfig(config) : config;
          // 更新时间
          queue.lastRequestTime = Date.now();
          resolve(processedConfig);
        } catch (error) {
          reject(error);
        }
      }
    } finally {
      queue.processing = false;
      // 兜底：若复位的同时仍有残留请求，立即重新拉起消费
      if (queue.pendingRequests.length > 0) {
        drainQueue();
      }
    }
  }

  return axiosInstance;
}

// 应用队列拦截器
createQueueInterceptor(spotsAxios);
createQueueInterceptor(contractAxios);
createQueueInterceptor(publicContractAxios, { sign: false });

// 最后设置响应拦截器（智能重试等）
createSmartRetryInterceptor(spotsAxios)
createSmartRetryInterceptor(contractAxios)
createSmartRetryInterceptor(publicContractAxios)

// 健康检查函数
async function healthCheck() {
  try {
    const response = await spotsAxios.get('/api/v3/ping')
    console.log('币安API连接正常')
    return true
  } catch (error) {
    console.error('币安API连接失败:', error.message)
    return false
  }
}

// 导出
module.exports = {
  contractAxios,
  spotsAxios,
  publicContractAxios,
  healthCheck,
  syncServerTime,
  getSyncedNow,
  getServerTimeOffset,
  __setTimeSyncFetcherForTest,
  __setServerTimeOffsetForTest
}
