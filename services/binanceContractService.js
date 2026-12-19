// 合约交易
const { contractAxios } = require('../axiosInstance/axiosInstance')
const { getTradingParameterValue } = require('./tradingParameterService')
const { buildOrderIdempotencyKey, buildClientOrderId, createOrderIntent, completeOrderIntent } = require('./tradeJournalService')
const { shouldAllowOrderByTrend } = require('./trendFilterService')
const { sendAlertForEvent } = require('./alertService')
require('dotenv').config();
const TRADING_MODE = (process.env.TRADING_MODE || 'paper').toLowerCase()
const IS_LIVE_TRADING = TRADING_MODE === 'live'
const DEFAULT_STOP_TRIGGER_BUFFER = Number(process.env.STOP_TRIGGER_BUFFER || 0.001)
let tradFiAgreementSigned = false

function getDecimalPlaces(value) {
  const text = String(value)
  if (!text.includes('.')) return 0
  return text.split('.')[1].length
}

function formatByReferencePrecision(value, reference) {
  const precision = getDecimalPlaces(reference)
  return Number(Number(value).toFixed(precision))
}

function getErrorCode(error) {
  return Number(error?.response?.data?.code)
}

function isTrueLike(value) {
  if (value === true || value === 1) return true
  return String(value).toLowerCase() === 'true'
}

function normalizeText(value) {
  return String(value || '').toUpperCase()
}

function normalizeIdValue(value) {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') {
    return String(value)
  }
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
  return String(value)
}

function logAlgoOrderError(tag, error) {
  const code = getErrorCode(error)
  const data = error?.response?.data || error
  if (code === -2021 || code === -4130) {
    global.logger && global.logger.warn(`${tag}:`, data)
    return
  }
  global.errorLogger(`${tag}:`, data)
}

async function getLatestPrice(symbol) {
  const markRes = await contractAxios({
    method: 'get',
    url: '/fapi/v1/premiumIndex',
    params: { symbol }
  }).catch(error => {
    global.errorLogger('获取标记价格失败:', error?.response?.data || error)
  })
  const markPrice = Number(markRes?.data?.markPrice)
  if (Number.isFinite(markPrice) && markPrice > 0) {
    return markPrice
  }

  const res = await contractAxios({
    method: 'get',
    url: '/fapi/v1/ticker/price',
    params: { symbol }
  }).catch(error => {
    global.errorLogger('获取最新价格失败:', error?.response?.data || error)
  })
  return Number(res?.data?.price)
}

async function normalizeTriggerPrice(symbol, side, triggerPrice, bufferMultiplier = 1, latestPriceOverride = null) {
  const trigger = Number(triggerPrice)
  if (!Number.isFinite(trigger)) return triggerPrice
  const knownPrice = Number(latestPriceOverride)
  const latestPrice = Number.isFinite(knownPrice) && knownPrice > 0
    ? knownPrice
    : await getLatestPrice(symbol)
  if (!Number.isFinite(latestPrice) || latestPrice <= 0) return trigger

  const stopTriggerBuffer = Number(await getTradingParameterValue('stop_trigger_buffer', DEFAULT_STOP_TRIGGER_BUFFER))
  const validBuffer = Number.isFinite(stopTriggerBuffer) && stopTriggerBuffer > 0 ? stopTriggerBuffer : DEFAULT_STOP_TRIGGER_BUFFER
  const buffer = Math.max(0.0001, validBuffer * bufferMultiplier)
  let normalized = trigger
  if (side === 'SELL' && normalized >= latestPrice) {
    normalized = latestPrice * (1 - buffer)
  }
  if (side === 'BUY' && normalized <= latestPrice) {
    normalized = latestPrice * (1 + buffer)
  }
  return formatByReferencePrecision(normalized, triggerPrice)
}

async function signTradFiPerpsAgreement() {
  if (!IS_LIVE_TRADING) return true
  if (tradFiAgreementSigned) return true
  const res = await contractAxios({
    method: 'post',
    url: '/fapi/v1/stock/contract',
    data: {
      timestamp: new Date().getTime()
    }
  }).catch(error => {
    global.errorLogger('签署 TradFi-Perps 协议失败:', error?.response?.data || error)
  })
  if (res) {
    tradFiAgreementSigned = true
    global.logger.info('签署 TradFi-Perps 协议成功')
  }
  return !!res
}
// 获取服务器时间
async function getServiceTime() {
  const res = await contractAxios({
    method: 'get',
    url: '/fapi/v1/time',
  }).catch(error => {
    global.errorLogger('请求失败:', error)
  })
  return res
}

// 获取交易规则和交易对
async function getExchangeInfo() {
  const res = await contractAxios({
    method: 'get',
    url: '/fapi/v1/exchangeInfo',
  }).catch(error => {
    global.errorLogger('请求失败:', error)
  })
  return res
}

// 获取单个合约的K线数据
async function getKlines(symbol, limit, interval = '1d', options = {}) {
  const normalizedInterval = String(interval || '1d').toLowerCase()
  const allowedIntervals = ['1d', '1h']
  const requestInterval = allowedIntervals.includes(normalizedInterval) ? normalizedInterval : '1d'
  const startTime = Number(options.startTime)
  const endTime = Number(options.endTime)
  const params = {
    symbol,
    limit: limit || 22,
    interval: requestInterval
  }
  if (Number.isFinite(startTime) && startTime > 0) {
    params.startTime = Math.floor(startTime)
  }
  if (Number.isFinite(endTime) && endTime > 0) {
    params.endTime = Math.floor(endTime)
  }
  const res = await contractAxios({
    method: 'get',
    url: '/fapi/v1/klines',
    params
  }).catch(error => {
    global.errorLogger('K线请求失败:', error?.response?.data || error)
  })
  return res
}

// 获取用户持仓模式
async function getPositionSideDual() {
  const res = await contractAxios({
    method: 'get',
    url: '/fapi/v1/positionSide/dual',
    params: {
      timestamp: new Date().getTime()
    }
  }).catch(error => {
    global.errorLogger('请求失败:', error?.response?.data)
  })
  return res && res.data
}

// 获取用户持仓风险
async function getPositionRisk(symbol, limit) {
  const res = await contractAxios({
    method: 'get',
    url: '/fapi/v2/positionRisk',
    params: {
      symbol,
      timestamp: new Date().getTime()
    }
  }).catch(error => {
    global.errorLogger('请求失败:', error?.response?.data)
  })
  return res && res.data
}

// 变换逐全仓模式
async function setMarginType(symbol, marginType) {
  if (!IS_LIVE_TRADING) {
    global.logger && global.logger.info('模拟盘跳过设置逐全仓模式', symbol)
    return '模拟盘'
  }
  await contractAxios({
    method: 'post',
    url: '/fapi/v1/marginType',
    data: {
      symbol,
      marginType: marginType || 'ISOLATED', // 保证金模式 ISOLATED(逐仓), CROSSED(全仓)
      timestamp: new Date().getTime()
    }
  }).catch(error => {
    global.errorLogger('请求失败:', error?.response?.data, symbol)
  })
  return '成功'
}

// 调整开仓杠杆
// 返回 { ok, leverage, errorCode }，便于调用方在杠杆非法（-4028）时降档重试
async function setLeverage(symbol, leverage) {
  if (!IS_LIVE_TRADING) {
    global.logger && global.logger.info('模拟盘跳过设置杠杆', { symbol, leverage })
    return { ok: true, leverage, data: { symbol, leverage, simulated: true } }
  }
  let leverageError = null
  const res = await contractAxios({
    method: 'post',
    url: '/fapi/v1/leverage',
    data: {
      symbol,
      leverage, // 目标杠杆倍数：1 到 125 整数
      timestamp: new Date().getTime()
    }
  }).catch(error => {
    leverageError = error
    global.errorLogger('设置杠杆请求失败:', { symbol, leverage, detail: error?.response?.data })
  })
  if (res) {
    return { ok: true, leverage, data: res.data }
  }
  const errorCode = getErrorCode(leverageError)
  return {
    ok: false,
    leverage,
    errorCode: Number.isFinite(errorCode) ? errorCode : null,
    error: leverageError
  }
}

// 设置杠杆并在 -4028（杠杆档位非法）时逐档下调，最多尝试 5 次
async function ensureLeverage(symbol, targetLeverage) {
  let candidate = Math.max(1, Math.floor(Number(targetLeverage) || 1))
  const attempted = []
  for (let attempt = 0; attempt < 5; attempt++) {
    attempted.push(candidate)
    const result = await setLeverage(symbol, candidate)
    if (result.ok) {
      return { ok: true, leverage: candidate, adjusted: candidate !== Number(targetLeverage), attempted }
    }
    if (result.errorCode === -4028 || result.errorCode === -1000) {
      candidate -= 1
      if (candidate < 1) break
      continue
    }
    return { ok: false, leverage: candidate, errorCode: result.errorCode, attempted }
  }
  return { ok: false, leverage: candidate, errorCode: -4028, attempted }
}

// 止损触发价合法性校验：必须为正数且位于当前价的正确一侧
// 生产环境出现过 triggerPrice=-0.032482 导致 -1102、止损挂不上而仓位裸奔
// options.requireMarketPrice=false 时（模拟盘/拿不到行情）只做正数校验
function validateStopPrice(triggerPrice, latestPrice, side, options = {}) {
  const trigger = Number(triggerPrice)
  if (!Number.isFinite(trigger) || trigger <= 0) {
    return { ok: false, reason: 'INVALID_STOP_PRICE', details: { triggerPrice } }
  }
  const latest = Number(latestPrice)
  const hasMarketPrice = Number.isFinite(latest) && latest > 0
  if (!hasMarketPrice) {
    if (options.requireMarketPrice === false) {
      return { ok: true, triggerPrice: trigger, latestPrice: null }
    }
    return { ok: false, reason: 'LATEST_PRICE_UNAVAILABLE', details: { triggerPrice: trigger, latestPrice } }
  }
  if (side === 'SELL' && trigger >= latest) {
    return { ok: false, reason: 'STOP_ON_WRONG_SIDE', details: { triggerPrice: trigger, latestPrice: latest, side } }
  }
  if (side === 'BUY' && trigger <= latest) {
    return { ok: false, reason: 'STOP_ON_WRONG_SIDE', details: { triggerPrice: trigger, latestPrice: latest, side } }
  }
  return { ok: true, triggerPrice: trigger, latestPrice: latest }
}

// 合约下单带止损
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

// 下单请求没有拿到明确响应（超时/断网/5xx）时，订单可能已经进入交易所。
// 必须按 clientOrderId 反查，不能把它当成“确定未下单”退回额度。
function isAmbiguousOrderError(error) {
  if (!error) return false
  if (error.code === 'ORDER_STATUS_UNKNOWN') return true
  if (!error.response) return true
  const status = Number(error.response.status)
  if (Number.isFinite(status) && status >= 500) return true
  return false
}

function isOrderDefinitelyNotFilled(order) {
  if (!order || typeof order !== 'object') return false
  const status = String(order.status || '').toUpperCase()
  const executedQty = Number(order.executedQty || 0)
  return ['CANCELED', 'CANCELLED', 'EXPIRED', 'REJECTED'].includes(status) && (!Number.isFinite(executedQty) || executedQty <= 0)
}

async function lookupOrderByClientIdWithRetry(symbol, clientOrderId) {
  const attempts = Math.max(1, Math.min(5, Number(process.env.ORDER_STATUS_LOOKUP_ATTEMPTS || 3)))
  const delayMs = Math.max(10, Math.min(5000, Number(process.env.ORDER_STATUS_LOOKUP_DELAY_MS || 500)))
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const order = await getOrderByClientId(symbol, clientOrderId)
      if (order && typeof order === 'object' && Object.keys(order).length > 0) {
        return order
      }
    } catch (error) {
      const code = getErrorCode(error)
      if (code !== -2013) {
        global.logger && global.logger.warn('按 clientOrderId 反查订单失败', {
          symbol,
          clientOrderId,
          attempt,
          code: Number.isFinite(code) ? code : null,
          reason: error?.response?.data?.msg || error?.message || String(error)
        })
      }
    }
    if (attempt < attempts) await sleep(delayMs)
  }
  return null
}

async function contractOrder({ symbol, positionSide, quantity, stopPrice, leverage, notional }) {
  const side = positionSide == 'LONG' ? 'BUY' : 'SELL'
  const trendFilterResult = await shouldAllowOrderByTrend({ symbol, positionSide, side })
  if (!trendFilterResult.allowed) {
    global.logger && global.logger.warn('趋势过滤拦截下单', {
      symbol,
      positionSide,
      side,
      trend: trendFilterResult.trend,
      reason: trendFilterResult.reason,
      details: trendFilterResult.details
    })
    return null
  }
  const quantityNumber = Number(quantity)
  if (!Number.isFinite(quantityNumber) || quantityNumber <= 0) {
    global.logger && global.logger.warn('下单数量非法，已跳过', { symbol, positionSide, quantity })
    return null
  }
  // 止损价必须先校验：宁可不开仓，也不开一个挂不上止损的仓位
  // 生产环境出现过 stopPrice=-0.032482 → 下单成功但 -1102 止损失败、旧条件单已删
  const protectiveSide = side === 'BUY' ? 'SELL' : 'BUY'
  const latestPrice = await getLatestPrice(symbol)
  const stopCheck = validateStopPrice(stopPrice, latestPrice, protectiveSide, {
    requireMarketPrice: IS_LIVE_TRADING
  })
  if (!stopCheck.ok) {
    global.logger && global.logger.warn('止损价非法，已跳过本次下单（避免无止损持仓）', {
      symbol,
      positionSide,
      side: protectiveSide,
      stopPrice,
      latestPrice,
      reason: stopCheck.reason
    })
    return null
  }
  const idempotencyKey = buildOrderIdempotencyKey({
    symbol,
    positionSide,
    side,
    orderType: 'MARKET',
    quantity,
    notional,
    stopPrice,
    leverage
  })
  let intentId = ''
  const clientOrderId = buildClientOrderId(idempotencyKey)
  const initialPayload = {
    symbol,
    side,
    positionSide,
    type: 'MARKET',
    quantity,
    notional,
    stopPrice,
    leverage,
    idempotencyKey,
    clientOrderId
  }
  // 意图写库失败时绝不继续下单：宁可不成交，也不能在没有可追溯记录的情况下把单发出去
  let orderIntentResult
  try {
    orderIntentResult = await createOrderIntent({
      symbol,
      positionSide,
      side,
      orderType: 'MARKET',
      quantity,
      notional,
      stopPrice,
      leverage,
      requestPayload: initialPayload,
      idempotencyKey
    })
  } catch (error) {
    global.errorLogger('写入下单意图失败，已拒绝本次下单:', {
      symbol,
      positionSide,
      side,
      quantity,
      idempotencyKey,
      clientOrderId,
      reason: error?.message || String(error)
    })
    const intentError = new Error('写入下单意图失败，已拒绝本次下单')
    intentError.code = 'ORDER_INTENT_WRITE_FAILED'
    intentError.cause = error
    throw intentError
  }
  intentId = String(orderIntentResult.intentId || '')
  if (orderIntentResult.duplicated) {
    const duplicate = orderIntentResult.duplicateOrder || {}
    global.logger && global.logger.warn('幂等拦截，跳过重复下单', {
      symbol,
      positionSide,
      idempotencyKey,
      duplicateIntentId: duplicate.intent_id,
      duplicateStatus: duplicate.status,
      duplicateOrderId: duplicate.exchange_order_id || null
    })
    return {
      data: {
        symbol,
        positionSide,
        quantity,
        stopPrice,
        leverage,
        duplicated: true,
        idempotencyKey,
        duplicateIntentId: duplicate.intent_id || '',
        duplicateOrderId: duplicate.exchange_order_id || null
      }
    }
  }

  if (!IS_LIVE_TRADING) {
    const simulatedRes = { data: { symbol, positionSide, quantity, stopPrice, leverage, clientOrderId, simulated: true } }
    global.logger && global.logger.info('模拟盘下单', { symbol, positionSide, quantity, stopPrice, leverage, clientOrderId })
    if (intentId) {
      completeOrderIntent(intentId, {
        status: 'simulated',
        exchangeOrderId: null,
        responsePayload: simulatedRes.data
      }).catch(error => {
        global.errorLogger('更新模拟盘订单记录失败:', error?.message || error)
      })
    }
    return simulatedRes
  }
  let orderError = null
  let res = null
  let unknownOrderError = null
  try {
    let marginTypeResData = await getPositionRisk(symbol)
    if (!Array.isArray(marginTypeResData) || !marginTypeResData.length) {
      throw new Error('获取持仓风险信息失败，无法下单')
    }
    let marginType = marginTypeResData[0].marginType
    if (marginType == 'ISOLATED' || marginType == 'isolated') {
      global.logger.info('无需设置逐全仓模式设置', symbol)
    } else {
      await setMarginType(symbol, 'ISOLATED')
      global.logger.info('逐全仓模式设置成功', symbol)
    }
    // 杠杆档位非法（-4028）时逐档下调；仍失败则不带着未知杠杆下单
    const leverageResult = await ensureLeverage(symbol, leverage)
    if (!leverageResult.ok) {
      global.errorLogger('杠杆设置失败，已跳过本次下单:', {
        symbol,
        targetLeverage: leverage,
        attempted: leverageResult.attempted,
        errorCode: leverageResult.errorCode
      })
      await sendAlertForEvent({
        level: 'warn',
        category: 'leverage_setup_failed',
        message: `${symbol} 杠杆设置失败，已跳过下单`,
        payload: { symbol, targetLeverage: leverage, attempted: leverageResult.attempted, errorCode: leverageResult.errorCode }
      }).catch(() => {})
      return null
    }
    if (leverageResult.adjusted) {
      global.logger.warn(`${symbol} 杠杆已自动下调`, {
        target: leverage,
        applied: leverageResult.leverage,
        attempted: leverageResult.attempted
      })
    }
    global.logger.info('杠杆设置成功', { symbol, leverage: leverageResult.leverage })
    const orderPayload = {
      symbol,
      side, // BUY or SELL
      positionSide, // LONG 做多或 SHORT做空
      type: 'MARKET', // 订单类型 LIMIT, MARKET, STOP, TAKE_PROFIT, STOP_MARKET, TAKE_PROFIT_MARKET, TRAILING_STOP_MARKET
      quantity, // 下单数量
      newClientOrderId: clientOrderId // 交易所侧幂等键：同窗口重复提交会以 -2022 拒绝
    }
    res = await contractAxios({
      method: 'post',
      url: '/fapi/v1/order',
      data: orderPayload
    }).catch(error => {
      orderError = error
      global.errorLogger('下单失败:', error?.response?.data)
    })

    if (!res && getErrorCode(orderError) === -4411) {
      global.logger.warn(`${symbol} 需要签署 TradFi-Perps 协议，尝试自动签署后重试`)
      const agreementSigned = await signTradFiPerpsAgreement()
      if (agreementSigned) {
        res = await contractAxios({
          method: 'post',
          url: '/fapi/v1/order',
          data: {
            ...orderPayload,
            timestamp: new Date().getTime()
          }
        }).catch(error => {
          orderError = error
          global.errorLogger('签署协议后重试下单失败:', error?.response?.data)
        })
      }
    }

    // 交易所判定 clientOrderId 重复：说明这一单此前已经递交过（多为超时重连场景），
    // 按“已下单”处理，不再重复提交；保留 success + 空 orderId 供对账任务标记出来人工核对
    if (!res && getErrorCode(orderError) === -2022) {
      global.errorLogger('交易所判定 clientOrderId 重复，按已下单处理，请人工核对成交:', {
        symbol,
        positionSide,
        clientOrderId,
        idempotencyKey
      })
      res = {
        data: {
          symbol,
          positionSide,
          clientOrderId,
          duplicatedOnExchange: true
        }
      }
    }

    // 超时/5xx/网络错误：订单状态未知。先按 clientOrderId 反查确认，反查不到也不能标记 failed。
    if (!res && isAmbiguousOrderError(orderError)) {
      global.errorLogger('下单请求异常且无明确响应，按 clientOrderId 反查订单状态:', {
        symbol,
        positionSide,
        clientOrderId,
        code: getErrorCode(orderError),
        reason: orderError?.message || String(orderError)
      })
      const recovered = await lookupOrderByClientIdWithRetry(symbol, clientOrderId)
      if (recovered) {
        const definitelyNotFilled = isOrderDefinitelyNotFilled(recovered)
        if (definitelyNotFilled) {
          orderError = new Error(`订单已明确未成交（${recovered.status || 'UNKNOWN'}）`)
          orderError.response = { status: 400, data: { code: -2013, msg: orderError.message } }
          global.logger.warn('下单请求异常后反查确认订单未成交', {
            symbol,
            clientOrderId,
            status: recovered.status,
            executedQty: recovered.executedQty
          })
        } else {
          res = { data: recovered }
          orderError = null
          global.logger.warn('下单请求异常后已反查确认订单存在，继续核对/止损', {
            symbol,
            clientOrderId,
            orderId: recovered.orderId || null,
            status: recovered.status || null,
            executedQty: recovered.executedQty || null
          })
        }
      } else {
        unknownOrderError = new Error('下单状态未知：请求超时/5xx，按 clientOrderId 反查未确认；已保留额度并标记 unknown，请人工核对')
        unknownOrderError.code = 'ORDER_STATUS_UNKNOWN'
        unknownOrderError.cause = orderError
        global.errorLogger(unknownOrderError.message, {
          symbol,
          positionSide,
          quantity,
          clientOrderId,
          idempotencyKey
        })
      }
    }

    if (res) {
      global.logger.info('下单成功', { symbol, quantity, stopPrice, clientOrderId })
      // 只替换与本仓位冲突的条件单，失败时回滚；不再整对清空全部条件单。
      // 单独 try/catch：止损环节的任何异常都不能把“已成交”的意图改写成 failed
      try {
        let stopResult = await setStopPrice(symbol, positionSide, stopPrice)
        if ((!stopResult || !stopResult.ok) && stopResult?.skipped && stopResult.reason === 'NO_POSITION') {
          global.logger.info(`${symbol} 下单后已无持仓，无需补挂止损`, { positionSide })
        } else if (!stopResult || !stopResult.ok) {
          // 1) 若原止损价已被价格穿越/非法：用当前价 ± 保护性缓冲重新计算一个可挂的止损；
          // 2) 其它失败：短暂等待后原价重试一次（setStopPrice 内部会处理 -4130/-2021/回滚）。
          let retryResult = null
          const fallbackPct = Number(process.env.STOP_FAILURE_FALLBACK_PCT || 0.01)
          if (stopResult?.skipped && ['STOP_ON_WRONG_SIDE', 'INVALID_STOP_PRICE', 'LATEST_PRICE_UNAVAILABLE'].includes(stopResult.reason)) {
            try {
              const latest = await getLatestPrice(symbol)
              const fallbackStop = side === 'BUY' ? latest * (1 - fallbackPct) : latest * (1 + fallbackPct)
              global.errorLogger(`${symbol} 初始止损未通过校验(${stopResult.reason})，改用保护性回退止损重试`, {
                symbol,
                positionSide,
                originalStopPrice: stopPrice,
                latestPrice: latest,
                fallbackStopPrice: fallbackStop
              })
              retryResult = await setStopPrice(symbol, positionSide, fallbackStop)
              if (retryResult && retryResult.ok) {
                stopResult = { ...retryResult, fallback: true, originalStopPrice: stopPrice }
                await sendAlertForEvent({
                  level: 'warn',
                  category: 'stop_loss_fallback',
                  message: `${symbol} 初始止损失败，已用保护性回退止损`,
                  payload: { symbol, positionSide, originalStopPrice: stopPrice, fallbackStopPrice: retryResult.stopPrice, latestPrice: latest }
                }).catch(() => {})
              }
            } catch (fallbackError) {
              global.errorLogger(`${symbol} 保护性回退止损失败:`, fallbackError?.message || fallbackError)
            }
          } else {
            await sleep(Math.max(10, Number(process.env.STOP_FAILURE_RETRY_DELAY_MS || 300)))
            retryResult = await setStopPrice(symbol, positionSide, stopPrice)
            if (retryResult && retryResult.ok) stopResult = retryResult
          }
          if (!stopResult || !stopResult.ok) {
            global.errorLogger('下单成功但止损挂单未完成，请立即人工处理:', {
              symbol,
              positionSide,
              stopPrice: stopResult?.stopPrice || stopPrice,
              detail: stopResult
            })
            await notifyStopLossIssue({
              symbol,
              positionSide,
              stopPrice: stopResult?.stopPrice || stopPrice,
              rolledBack: Boolean(stopResult && stopResult.rolledBack),
              errorCode: stopResult && stopResult.errorCode,
              reason: stopResult && stopResult.reason ? stopResult.reason : 'STOP_PLACEMENT_FAILED'
            })
          }
        }
      } catch (stopError) {
        global.errorLogger('下单成功但止损流程异常，请立即人工处理:', {
          symbol,
          positionSide,
          stopPrice,
          reason: stopError?.message || String(stopError)
        })
      }
    }
  } catch (error) {
    orderError = orderError || error
    global.errorLogger('下单流程异常:', error?.response?.data || error?.message || error)
  }
  if (unknownOrderError) {
    if (intentId) {
      await completeOrderIntent(intentId, {
        status: 'unknown',
        exchangeOrderId: null,
        errorCode: null,
        errorMessage: unknownOrderError.message,
        responsePayload: { clientOrderId, reason: 'ambiguous_order_status' }
      }).catch(error => {
        global.errorLogger('更新 unknown 订单记录失败:', error?.message || error)
      })
    }
    throw unknownOrderError
  }
  if (intentId) {
    const errCode = getErrorCode(orderError)
    const errMessage = orderError?.response?.data?.msg || orderError?.message || ''
    completeOrderIntent(intentId, {
      status: res ? 'success' : 'failed',
      exchangeOrderId: res?.data?.orderId || null,
      errorCode: Number.isFinite(errCode) ? errCode : null,
      errorMessage: errMessage || null,
      responsePayload: res?.data || orderError?.response?.data || null
    }).catch(error => {
      global.errorLogger('更新订单记录失败:', error?.message || error)
    })
  }
  return res
}

// ⚠️ 危险接口：会清空该交易对下“全部”条件单（含反向持仓的止损与止盈）。
// 下单/调仓流程禁止使用，仅保留给人工应急清场；请改用 setStopPrice 做精确替换。
async function deleteSetStopPrice(symbol) {
  global.logger && global.logger.warn('deleteSetStopPrice 将清空该交易对全部条件单', { symbol })
  if (!IS_LIVE_TRADING){
    return {}
  }
  const res = await contractAxios({
    method: 'delete',
    url: '/fapi/v1/algoOpenOrders',
    params: {
      symbol,
      timestamp: new Date().getTime()
    }
  }).catch(error => {
    global.errorLogger('请求失败:', error?.response?.data)
  })
  if (res) {
    global.logger.info('删除全部条件单成功', {symbol})
  }
  return res
}

// 止损缺失/回滚告警：走 Webhook（若配置），同时落错误日志便于控制台可见
async function notifyStopLossIssue({ symbol, positionSide, stopPrice, rolledBack, errorCode, reason }) {
  const summary = rolledBack
    ? `${symbol} 止损更新失败，已回滚为原止损，请人工确认`
    : `${symbol} 止损缺失，当前仓位无保护，请立即人工处理`
  global.errorLogger(summary, {
    symbol,
    positionSide,
    stopPrice,
    rolledBack: Boolean(rolledBack),
    errorCode: errorCode ?? null,
    reason: reason || ''
  })
  await sendAlertForEvent({
    level: rolledBack ? 'warn' : 'error',
    category: rolledBack ? 'stop_loss_rollback' : 'stop_loss_missing',
    message: summary,
    payload: {
      symbol,
      positionSide,
      stopPrice,
      rolledBack: Boolean(rolledBack),
      errorCode: errorCode ?? null,
      reason: reason || ''
    }
  }).catch(() => {})
}

// 设置/替换止损（只处理与本仓位冲突的条件单）
// 交易所不允许同方向存在第二个 closePosition 条件单（-4130），因此无法做到“先挂新再撤旧”；
// 这里采用“快照旧止损 -> 只撤冲突单 -> 挂新单 -> 失败立即回滚并告警”的顺序，
// 相比原先“整对清空全部条件单再挂”显著缩小了裸奔窗口。
async function setStopPrice(symbol, positionSide, stopPrice) {
  if (!IS_LIVE_TRADING) {
    return { ok: true, simulated: true, stopPrice }
  }
  const side = positionSide == 'LONG' ? 'SELL' : 'BUY'

  // 先校验再动现有条件单：非法止损不能触发“先撤旧单”的流程
  const latestPrice = await getLatestPrice(symbol)
  const inputCheck = validateStopPrice(stopPrice, latestPrice, side)
  if (!inputCheck.ok) {
    global.logger && global.logger.warn('止损触发价非法，跳过本次止损设置（现有条件单保持不变）', {
      symbol,
      positionSide,
      side,
      stopPrice,
      latestPrice,
      reason: inputCheck.reason
    })
    return {
      ok: false,
      skipped: true,
      reason: inputCheck.reason,
      stopPrice,
      latestPrice
    }
  }

  let normalizedStopPrice = await normalizeTriggerPrice(symbol, side, stopPrice, 1, latestPrice)
  if (Number(normalizedStopPrice) !== Number(stopPrice)) {
    global.logger.warn(`${symbol} 止损触发价已按当前价格修正: ${stopPrice} -> ${normalizedStopPrice}`)
  }
  const normalizedCheck = validateStopPrice(normalizedStopPrice, latestPrice, side)
  if (!normalizedCheck.ok) {
    global.logger && global.logger.warn('止损触发价修正后仍非法，跳过本次止损设置', {
      symbol,
      positionSide,
      side,
      stopPrice: normalizedStopPrice,
      latestPrice,
      reason: normalizedCheck.reason
    })
    return {
      ok: false,
      skipped: true,
      reason: normalizedCheck.reason,
      stopPrice: normalizedStopPrice,
      latestPrice
    }
  }

  function pickAlgoId(order) {
    return order.algoId || order.algoid || order.orderId
  }

  function pickTriggerPrice(order) {
    const value = Number(order.triggerPrice || order.stopPrice)
    return Number.isFinite(value) && value > 0 ? value : null
  }

  // 只取与本仓位真正冲突的条件单（同 positionSide、同方向、closePosition）
  async function snapshotConflictOrders() {
    const openAlgoOrders = await getOpenAlgoOrders(symbol)
    if (!Array.isArray(openAlgoOrders) || !openAlgoOrders.length) {
      return []
    }
    const targetPositionSide = normalizeText(positionSide)
    const targetSide = normalizeText(side)
    return openAlgoOrders
      .filter(item => {
        if (!isTrueLike(item.closePosition)) return false
        const itemPositionSide = normalizeText(item.positionSide)
        const itemSide = normalizeText(item.side)
        const positionSideMatched = !itemPositionSide || itemPositionSide === targetPositionSide
        const sideMatched = !itemSide || itemSide === targetSide
        return positionSideMatched && sideMatched
      })
      .map(item => ({
        algoId: pickAlgoId(item),
        positionSide: item.positionSide || positionSide,
        side: item.side || side,
        triggerPrice: pickTriggerPrice(item)
      }))
  }

  async function deleteConflictOrders(conflicts) {
    let deleted = 0
    for (const order of conflicts) {
      if (!order.algoId) continue
      const result = await deleteAlgoOrder(symbol, order.algoId)
      if (result !== undefined) deleted += 1
    }
    if (conflicts.length) {
      global.logger.info(`${symbol} 已撤销冲突条件单`, { positionSide, side, total: conflicts.length, deleted })
    }
    return deleted
  }

  async function placeStopOrder(triggerPrice, target = {}) {
    let orderError = null
    const orderRes = await contractAxios({
      method: 'post',
      url: '/fapi/v1/algoOrder',
      data: {
        algoType: 'CONDITIONAL',
        symbol,
        positionSide: target.positionSide || positionSide,
        side: target.side || side,
        type: 'STOP_MARKET',
        closePosition: true,
        triggerPrice
      }
    }).catch(error => {
      orderError = error
      logAlgoOrderError(`${symbol} 设置止损失败`, error)
    })
    return { orderRes, orderError }
  }

  // 回滚：把刚才撤掉的旧止损按原触发价挂回去
  async function restoreConflictOrders(conflicts) {
    const restorable = conflicts.filter(item => item.triggerPrice)
    if (!restorable.length) return { restored: 0, missing: conflicts.length }
    let restored = 0
    for (const order of restorable) {
      const { orderRes } = await placeStopOrder(order.triggerPrice, order)
      if (orderRes) restored += 1
    }
    if (restored) {
      global.logger.warn(`${symbol} 止损挂单失败，已回滚原止损`, { positionSide, side, restored })
    }
    return { restored, missing: restorable.length - restored }
  }

  const conflicts = await snapshotConflictOrders()
  let deletedCount = 0
  if (conflicts.length) {
    deletedCount = await deleteConflictOrders(conflicts)
  }

  let { orderRes: res, orderError: stopError } = await placeStopOrder(normalizedStopPrice)

  // 并发场景下可能仍有残留冲突单，再撤一次并重挂
  if (!res && getErrorCode(stopError) === -4130) {
    const remaining = await snapshotConflictOrders()
    if (remaining.length) {
      deletedCount += await deleteConflictOrders(remaining)
      conflicts.push(...remaining)
    }
    const retryByConflict = await placeStopOrder(normalizedStopPrice)
    res = retryByConflict.orderRes
    stopError = retryByConflict.orderError
  }

  // 触发价离市价过近：二次修正后重试
  if (!res && getErrorCode(stopError) === -2021) {
    const retryStopPrice = await normalizeTriggerPrice(symbol, side, normalizedStopPrice, 2)
    if (Number(retryStopPrice) !== Number(normalizedStopPrice)) {
      global.logger.warn(`${symbol} 触发价过近，二次修正后重试: ${normalizedStopPrice} -> ${retryStopPrice}`)
      const retryRes = await placeStopOrder(retryStopPrice)
      res = retryRes.orderRes
      stopError = retryRes.orderError
      if (res) {
        normalizedStopPrice = retryStopPrice
      }
    }
  }

  if (res) {
    global.logger.info('设置止损成功', {
      symbol,
      positionSide,
      stopPrice: normalizedStopPrice,
      replacedConflicts: deletedCount
    })
    return { ok: true, stopPrice: normalizedStopPrice, replacedConflicts: deletedCount }
  }

  // -4509：挂条件单时已无持仓（仓位刚被平掉），属良性，不回滚也不告警
  const errorCode = getErrorCode(stopError)
  if (errorCode === -4509) {
    global.logger && global.logger.info('挂止损时已无持仓，跳过', {
      symbol,
      positionSide,
      stopPrice: normalizedStopPrice,
      errorCode
    })
    return {
      ok: false,
      skipped: true,
      reason: 'NO_POSITION',
      stopPrice: normalizedStopPrice,
      errorCode
    }
  }

  // 挂单失败：把撤掉的旧止损补回去，避免仓位长时间无保护
  const restoreResult = conflicts.length ? await restoreConflictOrders(conflicts) : { restored: 0, missing: 0 }
  const rolledBack = restoreResult.restored > 0 && restoreResult.missing === 0
  await notifyStopLossIssue({
    symbol,
    positionSide,
    stopPrice: normalizedStopPrice,
    rolledBack,
    errorCode: Number.isFinite(errorCode) ? errorCode : null,
    reason: stopError?.response?.data?.msg || stopError?.message || ''
  })

  return {
    ok: false,
    stopPrice: normalizedStopPrice,
    replacedConflicts: deletedCount,
    rolledBack,
    restoredCount: restoreResult.restored,
    errorCode: Number.isFinite(errorCode) ? errorCode : null,
    error: stopError
  }
}

// 获取全部挂单
async function getOpenOrders(symbol) {
  const res = await contractAxios({
    method: 'get',
    url: '/fapi/v1/openOrders',
    params: {
      timestamp: new Date().getTime()
    }
  }).catch(error => {
    global.errorLogger('请求失败:', error?.response?.data)
  })
  return res && res.data
}
// 获取全部条件单
async function getOpenAlgoOrders(symbol) {
  const res = await contractAxios({
    method: 'get',
    url: '/fapi/v1/openAlgoOrders',
    params: {
      ...(symbol ? { symbol } : {}),
      timestamp: new Date().getTime()
    }
  }).catch(error => {
    global.errorLogger('请求失败:', error?.response?.data)
  })
  return res && res.data
}

// 获取单个合约的挂单必须传symbol
// 可以获取单个品种的止损价格
async function getOneOpenOrders(symbol) {
  const normalRes = await contractAxios({
    method: 'get',
    url: '/fapi/v1/openOrders',
    params: {
      symbol,
      timestamp: new Date().getTime()
    }
  }).catch(error => {
    global.errorLogger('请求失败:', error?.response?.data)
  })
  const algoRes = await contractAxios({
    method: 'get',
    url: '/fapi/v1/openAlgoOrders',
    params: {
      symbol,
      timestamp: new Date().getTime()
    }
  }).catch(error => {
    global.errorLogger('请求失败:', error?.response?.data)
  })

  const normalOrders = normalRes?.data || []
  const algoOrders = (algoRes?.data || []).map(item => ({
    ...item,
    orderId: item.orderId || item.algoId,
    stopPrice: item.stopPrice || item.triggerPrice,
    time: item.time || item.updateTime
  }))
  return normalOrders.concat(algoOrders)
}

// 删除挂单接口
async function deleteOrder(symbol, orderId) {
  if (!IS_LIVE_TRADING) {
    global.logger && global.logger.info('模拟盘跳过撤单', { symbol, orderId })
    return {}
  }
  const res = await contractAxios({
    method: 'delete',
    url: '/fapi/v1/order',
    params: {
      symbol,
      orderId,
      timestamp: new Date().getTime()
    }
  }).catch(error => {
    global.errorLogger('请求失败:', error?.response?.data)
  })
  return res && res.data
}
// 删除订单接口
async function deleteAlgoOrder(symbol, algoid) {
  if (!IS_LIVE_TRADING) {
    global.logger && global.logger.info('模拟盘跳过删除条件单', { symbol, algoid })
    return {}
  }
  const normalizedAlgoId = normalizeIdValue(algoid)
  if (!normalizedAlgoId) {
    global.logger && global.logger.warn('删除条件单时缺少 algoId，跳过', { symbol, algoid })
    return {}
  }
  async function requestDelete(paramKey) {
    return contractAxios({
      method: 'delete',
      url: '/fapi/v1/algoOrder',
      params: {
        symbol,
        [paramKey]: normalizedAlgoId,
        timestamp: new Date().getTime()
      }
    })
  }

  let deleteError = null
  let res = await requestDelete('algoId').catch(error => {
    deleteError = error
  })
  if (!res && getErrorCode(deleteError) === -1102) {
    // 兼容部分历史环境使用 algoid 参数名
    res = await requestDelete('algoid').catch(error => {
      deleteError = error
    })
  }
  if (!res && deleteError) {
    global.errorLogger('请求失败:', deleteError?.response?.data)
  }
  return res && res.data
}

// 查询所有订单(包括历史订单)
async function getOrderAmendment(symbol) {
  const res = await contractAxios({
    method: 'get',
    url: '/fapi/v1/allOrders',
    params: {
      symbol,
      timestamp: new Date().getTime()
    }
  }).catch(error => {
    global.errorLogger('请求失败:', error?.response?.data)
  })
  return res && res.data
}

// 按 clientOrderId 反查订单（用于下单超时/5xx 后的状态确认）
async function getOrderByClientId(symbol, clientOrderId) {
  if (!symbol || !clientOrderId) return null
  const res = await contractAxios({
    method: 'get',
    url: '/fapi/v1/order',
    params: {
      symbol,
      origClientOrderId: clientOrderId,
      timestamp: new Date().getTime()
    }
  })
  return res && res.data
}

// 账户成交历史 (USER_DATA)
async function getUserTrades(symbol) {
  const res = await contractAxios({
    method: 'get',
    url: '/fapi/v1/userTrades',
    params: {
      symbol,
      timestamp: new Date().getTime()
    }
  }).catch(error => {
    global.errorLogger('请求失败:', error?.response?.data)
  })
  return res && res.data
}

// 获取账户信息
async function getAccountData() {
  const res = await contractAxios({
    method: 'get',
    url: '/fapi/v2/account',
    params: {
      timestamp: new Date().getTime()
    }
  }).catch(error => {
    global.errorLogger('请求失败:', error?.response?.data)
  })
  return res && res.data
}

// 生成listenKey
async function getListenKey() {
  const res = await contractAxios({
    method: 'post',
    url: '/fapi/v1/listenKey',
  }).catch(error => {
    global.errorLogger('请求失败:', error?.response?.data)
  })
  return res && res.data
}

// 延长listenKey有效期
async function putListenKey() {
  const res = await contractAxios({
    method: 'put',
    url: '/fapi/v1/listenKey',
  }).catch(error => {
    global.errorLogger('请求失败:', error?.response?.data)
  })
  return res && res.data
}

// 关闭listenKey
async function deleteListenKey() {
  const res = await contractAxios({
    method: 'delete',
    url: '/fapi/v1/listenKey',
  }).catch(error => {
    global.errorLogger('请求失败:', error?.response?.data)
  })
  return res && res.data
}


// ==================== 管理台手工操作 ====================
// 24 小时行情（最新价、涨跌幅、高低、成交额）
async function getTicker24h(symbol) {
  const res = await contractAxios({
    method: 'get',
    url: '/fapi/v1/ticker/24hr',
    params: { symbol }
  })
  const data = (res && res.data) || {}
  return {
    symbol,
    lastPrice: Number(data.lastPrice) || 0,
    priceChangePercent: Number(data.priceChangePercent) || 0,
    highPrice: Number(data.highPrice) || 0,
    lowPrice: Number(data.lowPrice) || 0,
    quoteVolume: Number(data.quoteVolume) || 0
  }
}

// 买一/卖一，用于"对手价""排队价"平仓
async function getBookTicker(symbol) {
  const res = await contractAxios({
    method: 'get',
    url: '/fapi/v1/ticker/bookTicker',
    params: { symbol }
  })
  const data = (res && res.data) || {}
  return {
    symbol,
    bidPrice: Number(data.bidPrice) || 0,
    bidQty: Number(data.bidQty) || 0,
    askPrice: Number(data.askPrice) || 0,
    askQty: Number(data.askQty) || 0
  }
}

/**
 * 平仓下单
 * orderType:
 *   market        市价（吃单，立即成交）
 *   limit         限价（可配合 postOnly 只做 Maker）
 *   counterparty  对手价（卖=买一 / 买=卖一，通常立即成交）
 *   queue         排队价（卖=卖一 / 买=买一，挂在同侧，赚 Maker 手续费）
 */
async function closePositionMarket({ symbol, positionSide, quantity, orderType = 'market', limitPrice, postOnly = false, clientOrderId }) {
  const side = positionSide === 'LONG' ? 'SELL' : 'BUY'
  const type = String(orderType || 'market').toLowerCase()
  const payload = { symbol, side, positionSide, type: 'MARKET', quantity }
  if (!positionSide || positionSide === 'BOTH') payload.reduceOnly = true

  if (type !== 'market') {
    let price = Number(limitPrice)
    if (!Number.isFinite(price) || price <= 0) {
      const ticker = await getBookTicker(symbol)
      if (type === 'counterparty') {
        price = side === 'SELL' ? ticker.bidPrice : ticker.askPrice
      } else if (type === 'queue') {
        price = side === 'SELL' ? ticker.askPrice : ticker.bidPrice
      }
    }
    if (!Number.isFinite(price) || price <= 0) {
      throw new Error('无法确定平仓价格，请手动输入限价')
    }
    payload.type = 'LIMIT'
    payload.price = price
    // GTX = 只做 Maker，如果价格会立即成交则被交易所拒绝（保证不吃单）
    payload.timeInForce = postOnly ? 'GTX' : 'GTC'
  }

  if (clientOrderId) payload.newClientOrderId = clientOrderId
  const res = await contractAxios({ method: 'post', url: '/fapi/v1/order', data: payload })
  return res && res.data
}

// 加仓：市价单，方向与持仓一致
async function openPositionMarket({ symbol, positionSide, quantity, clientOrderId }) {
  const side = positionSide === 'LONG' ? 'BUY' : 'SELL'
  const payload = { symbol, side, positionSide, type: 'MARKET', quantity }
  if (clientOrderId) payload.newClientOrderId = clientOrderId
  const res = await contractAxios({ method: 'post', url: '/fapi/v1/order', data: payload })
  return res && res.data
}

// 更新止盈：只撤同方向的旧止盈单，保留止损
async function setTakeProfitPrice({ symbol, positionSide, price, clientOrderId }) {
  if (!IS_LIVE_TRADING) {
    return { ok: true, simulated: true, price }
  }
  const side = positionSide == 'LONG' ? 'SELL' : 'BUY'
  const latestPrice = await getLatestPrice(symbol)
  const targetPrice = Number(price)
  if (!Number.isFinite(targetPrice) || targetPrice <= 0) {
    return { ok: false, reason: '止盈价必须为正数', latestPrice }
  }
  if (side === 'SELL' && targetPrice <= latestPrice) {
    return { ok: false, reason: `多单止盈价必须高于现价(${latestPrice})`, latestPrice }
  }
  if (side === 'BUY' && targetPrice >= latestPrice) {
    return { ok: false, reason: `空单止盈价必须低于现价(${latestPrice})`, latestPrice }
  }

  const openAlgoOrders = await getOpenAlgoOrders(symbol)
  const targets = (openAlgoOrders || []).filter(item => {
    const type = normalizeText(item.type || item.orderType)
    if (!type.includes('TAKE_PROFIT')) return false
    if (!isTrueLike(item.closePosition)) return false
    const itemPositionSide = normalizeText(item.positionSide)
    const itemSide = normalizeText(item.side)
    return (!itemPositionSide || itemPositionSide === normalizeText(positionSide))
      && (!itemSide || itemSide === normalizeText(side))
  })

  let removed = 0
  for (const order of targets) {
    const algoId = order.algoId || order.algoid || order.orderId
    if (!algoId) continue
    const result = await deleteAlgoOrder(symbol, algoId)
    if (result !== undefined) removed += 1
  }

  const payload = {
    symbol,
    side,
    positionSide,
    type: 'TAKE_PROFIT_MARKET',
    stopPrice: targetPrice,
    closePosition: true,
    workingType: 'MARK_PRICE'
  }
  if (clientOrderId) payload.newClientOrderId = clientOrderId
  const res = await contractAxios({ method: 'post', url: '/fapi/v1/order', data: payload })
  return { ok: true, removed, data: res && res.data, latestPrice }
}

module.exports = {
  getServiceTime,
  getKlines,
  setStopPrice,
  deleteSetStopPrice,
  setLeverage,
  setMarginType,
  contractOrder,
  getAccountData,
  getPositionRisk,
  getPositionSideDual,
  getExchangeInfo,
  putListenKey,
  deleteOrder,
  deleteAlgoOrder,
  getOrderAmendment,
  getOrderByClientId,
  getUserTrades,
  getOneOpenOrders,
  getOpenOrders,
  getOpenAlgoOrders,
  getListenKey,
  validateStopPrice,
  getTicker24h,
  getBookTicker,
  getLatestPrice,
  closePositionMarket,
  openPositionMarket,
  setTakeProfitPrice
};
