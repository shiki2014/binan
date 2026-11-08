/**
 * 签名与重试策略回归测试（不连网，使用 axios 自定义 adapter）
 *
 * 覆盖：
 * 1. GET 自动重试时不会把上一次的 signature 带入待签名串（原缺陷：重试必然 -1022）
 * 2. POST/PUT/PATCH 不自动重试（下单超时绝不重放）
 * 3. DELETE 仍可重试（撤单幂等）
 * 4. 下单请求体包含 newClientOrderId 且签名覆盖它
 *
 * 运行：cd binan && npm run test:sign
 */
const assert = require('assert')
const crypto = require('crypto')
const path = require('path')

const ROOT = path.join(__dirname, '..')
require(path.join(ROOT, 'node_modules/dotenv')).config({ path: path.join(ROOT, '.env') })

const secret = process.env.API_SECRET || ''
const {
  contractAxios,
  publicContractAxios,
  syncServerTime,
  getSyncedNow,
  getServerTimeOffset,
  __setTimeSyncFetcherForTest,
  __setServerTimeOffsetForTest
} = require(path.join(ROOT, 'axiosInstance/axiosInstance.js'))

// 测试环境禁止真实请求时间接口
__setTimeSyncFetcherForTest(async () => ({ data: { serverTime: Date.now() } }))

function hmac(text) {
  return crypto.createHmac('sha256', secret).update(text).digest('hex')
}

// GET：config.params 仍是对象，按插入顺序用 URLSearchParams 编码后复算签名
function signOfParams(params) {
  const search = new URLSearchParams()
  Object.entries(params)
    .filter(([key]) => key !== 'signature')
    .forEach(([key, value]) => search.append(key, String(value)))
  return hmac(search.toString())
}

// POST：axios 已在 transformRequest 中序列化为 urlencoded 字符串
function splitSignedBody(body) {
  const index = String(body).lastIndexOf('&signature=')
  if (index < 0) return { unsigned: null, signature: null }
  return {
    unsigned: String(body).slice(0, index),
    signature: decodeURIComponent(String(body).slice(index + '&signature='.length))
  }
}

function okResponse(config, data) {
  return { data: data || {}, status: 200, statusText: 'OK', headers: {}, config }
}

const results = []
function test(name, fn) {
  results.push({ name, fn })
}

test('GET 重试后重签名有效（旧签名不进入待签名串）', async () => {
  let attempt = 0
  const seen = []
  const response = await contractAxios.request({
    method: 'get',
    url: '/fapi/v1/klines',
    params: { symbol: 'BTCUSDT', interval: '1d', limit: 5 },
    adapter: async config => {
      attempt += 1
      seen.push({ params: { ...config.params }, valid: signOfParams(config.params) === config.params.signature })
      if (attempt === 1) {
        const error = new Error('socket hang up')
        error.code = 'ECONNRESET'
        error.config = config
        throw error
      }
      return okResponse(config, { ok: true })
    }
  })
  assert.strictEqual(attempt, 2, 'GET 应重试一次')
  assert.ok(seen.every(item => item.valid), '两次请求的签名都必须有效')
  assert.notStrictEqual(seen[1].params.signature, seen[0].params.signature, '重试应重新签名')
  assert.strictEqual(response.data.ok, true)
})

test('POST 下单超时不重试（只发出 1 次）', async () => {
  let attempt = 0
  let error = null
  try {
    await contractAxios.request({
      method: 'post',
      url: '/fapi/v1/order',
      data: { symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: '0.001' },
      adapter: async config => {
        attempt += 1
        const timeoutError = new Error('timeout of 30000ms exceeded')
        timeoutError.code = 'ECONNABORTED'
        timeoutError.config = config
        throw timeoutError
      }
    })
  } catch (caught) {
    error = caught
  }
  assert.strictEqual(attempt, 1, '下单请求绝不能重放')
  assert.ok(error, '应向上抛出错误')
})

test('DELETE 撤单允许重试（幂等）', async () => {
  let attempt = 0
  await contractAxios.request({
    method: 'delete',
    url: '/fapi/v1/algoOrder',
    params: { symbol: 'BTCUSDT', algoId: 123 },
    adapter: async config => {
      attempt += 1
      if (attempt === 1) {
        const error = new Error('socket hang up')
        error.code = 'ECONNRESET'
        error.config = config
        throw error
      }
      return okResponse(config, { ok: true })
    }
  })
  assert.strictEqual(attempt, 2, '撤单应允许重试')
})

test('POST 下单签名有效且包含 newClientOrderId', async () => {
  let captured = null
  await contractAxios.request({
    method: 'post',
    url: '/fapi/v1/order',
    data: {
      symbol: 'BTCUSDT',
      side: 'SELL',
      positionSide: 'LONG',
      type: 'MARKET',
      quantity: '0.001',
      newClientOrderId: 'ta_test123'
    },
    adapter: async config => {
      const { unsigned, signature } = splitSignedBody(config.data)
      captured = {
        body: config.data,
        valid: unsigned !== null && hmac(unsigned) === signature,
        hasClientOrderId: String(config.data).includes('newClientOrderId=ta_test123')
      }
      return okResponse(config, { orderId: 1 })
    }
  })
  assert.ok(captured.valid, '下单请求签名必须有效')
  assert.ok(captured.hasClientOrderId, 'newClientOrderId 必须参与签名')
})

test('公共实例：不签名、不带 API Key（趋势过滤走这里）', async () => {
  let seen = null
  await publicContractAxios.request({
    method: 'get',
    url: '/fapi/v1/klines',
    params: { symbol: 'BTCUSDT', interval: '1d', limit: 5 },
    adapter: async config => {
      seen = { params: { ...config.params }, headers: { ...config.headers } }
      return okResponse(config, [])
    }
  })
  assert.ok(seen, '应发出请求')
  assert.strictEqual(seen.params.signature, undefined, '公共实例不应携带签名')
  assert.strictEqual(seen.params.timestamp, undefined, '公共实例不应携带 timestamp')
  assert.strictEqual(seen.headers['X-MBX-APIKEY'], undefined, '公共实例不应携带 API Key')
})

test('公共实例：网络错误仍可重试（与签名无关）', async () => {
  let attempt = 0
  await publicContractAxios.request({
    method: 'get',
    url: '/fapi/v1/klines',
    params: { symbol: 'BTCUSDT', interval: '1d', limit: 5 },
    adapter: async config => {
      attempt += 1
      if (attempt === 1) {
        const error = new Error('socket hang up')
        error.code = 'ECONNRESET'
        error.config = config
        throw error
      }
      return okResponse(config, [])
    }
  })
  assert.strictEqual(attempt, 2, '公共行情请求应可重试')
})

test('队列：并发突发后全部完成且队列清空（无永久挂起）', async () => {
  const TOTAL = 300
  const adapter = async config => okResponse(config, { ok: true })
  const pending = Array.from({ length: TOTAL }, (_, index) => {
    return contractAxios.request({
      method: 'get',
      url: '/fapi/v1/klines',
      params: { symbol: `S${index}`, interval: '1d', limit: 5 },
      adapter
    })
  })
  const settled = await Promise.race([
    Promise.allSettled(pending),
    new Promise((resolve, reject) => setTimeout(() => reject(new Error('队列卡死')), 20000))
  ])
  const fulfilled = settled.filter(item => item.status === 'fulfilled').length
  assert.strictEqual(fulfilled, TOTAL, '所有请求都应完成')
  assert.strictEqual(global.apiRequestQueue.pendingRequests.length, 0, '队列应清空')
  assert.strictEqual(global.apiRequestQueue.processing, false, 'processing 应复位')
})

test('时间补偿：签名时间戳使用补偿后的服务器时间', async () => {
  __setServerTimeOffsetForTest(5000)
  let capturedTimestamp = null
  await contractAxios.request({
    method: 'get',
    url: '/fapi/v1/klines',
    params: { symbol: 'BTCUSDT', interval: '1d', limit: 5 },
    adapter: async config => {
      capturedTimestamp = Number(config.params.timestamp)
      return okResponse(config, [])
    }
  })
  const delta = capturedTimestamp - Date.now()
  assert.ok(Math.abs(delta - 5000) < 2000, `时间补偿未生效，delta=${delta}`)
  __setServerTimeOffsetForTest(0)
})

test('时间补偿：-1021 触发重同步并重试一次', async () => {
  __setServerTimeOffsetForTest(0)
  __setTimeSyncFetcherForTest(async () => ({ data: { serverTime: Date.now() + 4000 } }))
  let attempt = 0
  const timestamps = []
  await contractAxios.request({
    method: 'get',
    url: '/fapi/v2/account',
    params: {},
    adapter: async config => {
      attempt += 1
      timestamps.push(Number(config.params.timestamp))
      if (attempt === 1) {
        const error = new Error('Request failed with status code 400')
        error.response = { status: 400, data: { code: -1021, msg: 'Timestamp for this request is outside of the recvWindow.' } }
        error.config = config
        throw error
      }
      return okResponse(config, { totalMarginBalance: '1' })
    }
  })
  assert.strictEqual(attempt, 2, '应在补偿时间后重试一次')
  const delta = timestamps[1] - Date.now()
  assert.ok(Math.abs(delta - 4000) < 2000, `重试未使用补偿后的时间，delta=${delta}`)
  assert.ok(Math.abs(getServerTimeOffset() - 4000) < 2000, `偏差应为约 4000ms，实际 ${getServerTimeOffset()}`)
  __setServerTimeOffsetForTest(0)
  __setTimeSyncFetcherForTest(async () => ({ data: { serverTime: Date.now() } }))
})

test('时间补偿：同步失败时不影响请求（保持原偏差）', async () => {
  __setServerTimeOffsetForTest(0)
  __setTimeSyncFetcherForTest(async () => {
    throw new Error('network down')
  })
  await syncServerTime(true)
  assert.strictEqual(getServerTimeOffset(), 0, '同步失败不应破坏现有偏差')
  assert.ok(Math.abs(getSyncedNow() - Date.now()) < 1000)
  __setTimeSyncFetcherForTest(async () => ({ data: { serverTime: Date.now() } }))
})

;(async () => {
  let failed = 0
  for (const item of results) {
    try {
      await item.fn()
      console.log(`PASS  ${item.name}`)
    } catch (error) {
      failed += 1
      console.log(`FAIL  ${item.name}\n      ${error && error.message}`)
    }
  }
  console.log(`\n${results.length - failed}/${results.length} passed`)
  process.exit(failed === 0 ? 0 : 1)
})()
