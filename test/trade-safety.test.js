/**
 * 交易安全回归测试（无外部依赖，不连网、不连库）
 *
 * 覆盖本轮修复：
 * 1. 下单请求不自动重试 + 签名可重复计算（axiosInstance 单测见 npm run test:sign 之外的部分）
 * 2. 下单必须带 newClientOrderId；意图写库失败即拒单；-2022 视为已下单
 * 3. 止损只替换冲突单，失败回滚并告警，不再整对清空条件单
 * 4. 下单串行执行，额度先预占后发单
 *
 * 运行：cd binan && npm test
 */
const assert = require('assert')
const path = require('path')

// 必须在加载被测模块前设置：被测模块在加载时读取交易模式
process.env.TRADING_MODE = 'live'
process.env.LIVE_TRADING_CONFIRMED = '1'

const results = []

function test(name, fn) {
  results.push({ name, fn })
}

function stubModule(relativePath, exports) {
  const resolved = require.resolve(path.join(__dirname, '..', relativePath))
  require.cache[resolved] = {
    id: resolved,
    filename: resolved,
    loaded: true,
    exports,
    children: [],
    paths: []
  }
  return exports
}

// ---------- 全局桩 ----------
const logLines = []
function makeLogger(channel) {
  return ['trace', 'debug', 'info', 'warn', 'error', 'fatal'].reduce((acc, level) => {
    acc[level] = (...args) => {
      logLines.push({ channel, level, args: args.map(item => (typeof item === 'object' ? JSON.stringify(item) : String(item))) })
    }
    return acc
  }, {})
}
global.logger = makeLogger('app')
global.errorLogger = (...args) => {
  logLines.push({ channel: 'error', level: 'error', args: args.map(item => (typeof item === 'object' ? JSON.stringify(item) : String(item))) })
}
global.utils = {
  getPrecision: value => {
    const text = String(value)
    return text.includes('.') ? text.split('.')[1].length : 0
  },
  truncateDecimal: (num, precision) => {
    const factor = Math.pow(10, precision)
    return Math.trunc(Number(num) * factor) / factor
  }
}

// ---------- axios 桩 ----------
function createAxiosStub(handler) {
  const calls = []
  const fake = async config => {
    const call = {
      method: String(config.method || 'get').toLowerCase(),
      url: String(config.url || ''),
      data: config.data,
      params: config.params
    }
    calls.push(call)
    const result = handler(call, calls)
    if (result && result.__error) {
      const error = new Error(result.message || 'request failed')
      if (result.status !== undefined) {
        error.response = {
          status: result.status,
          data: result.data || { code: result.code, msg: result.message }
        }
      } else {
        error.code = result.code || 'ECONNRESET'
      }
      throw error
    }
    return { data: result === undefined ? {} : result, status: 200, statusText: 'OK', headers: {}, config }
  }
  fake.calls = calls
  return fake
}

stubModule('axiosInstance/axiosInstance.js', {
  contractAxios: createAxiosStub(() => ({})),
  spotsAxios: createAxiosStub(() => ({})),
  healthCheck: async () => true
})

const alertEvents = []
stubModule('services/alertService.js', {
  sendAlertForEvent: async payload => {
    alertEvents.push(payload)
    return { sent: false, reason: 'test' }
  }
})
stubModule('services/tradingParameterService.js', {
  getTradingParameterValue: async () => 0.001,
  getTradingParameters: async () => ({ stop_trigger_buffer: 0.001 })
})
stubModule('services/trendFilterService.js', {
  shouldAllowOrderByTrend: async () => ({ allowed: true, trend: 'up', details: {} })
})

let intentCalls = []
let intentState = { mode: 'ok' }
const completeCalls = []
stubModule('services/tradeJournalService.js', {
  buildOrderIdempotencyKey: ({ symbol, positionSide }) => `1700000000000_${symbol}${positionSide}`.toLowerCase().slice(0, 45),
  buildClientOrderId: key => `ta_${String(key).split('_').pop().slice(0, 20)}`,
  createOrderIntent: async payload => {
    intentCalls.push(payload)
    if (intentState.mode === 'throw') throw new Error('database is locked')
    if (intentState.mode === 'duplicated') {
      return { intentId: 'dup', duplicated: true, duplicateOrder: { intent_id: 'dup', status: 'success', exchange_order_id: '999' } }
    }
    return { intentId: 'intent-1', duplicated: false }
  },
  completeOrderIntent: async (intentId, payload) => {
    completeCalls.push({ intentId, ...payload })
  }
})

// ================= 1. 止损替换逻辑 =================
function resetStopEnv() {
  alertEvents.length = 0
  logLines.length = 0
}

function loadContractService(handler) {
  const axiosStub = createAxiosStub(handler)
  stubModule('axiosInstance/axiosInstance.js', { contractAxios: axiosStub, spotsAxios: axiosStub, healthCheck: async () => true })
  delete require.cache[require.resolve(path.join(__dirname, '../services/binanceContractService.js'))]
  return { service: require('../services/binanceContractService.js'), axiosStub }
}

const PREMIUM_OK = { markPrice: '100' }

test('止损：只撤冲突单再挂新单，成功返回 ok', async () => {
  resetStopEnv()
  const timeline = []
  const { service, axiosStub } = loadContractService((call, calls) => {
    if (call.url === '/fapi/v1/premiumIndex') return PREMIUM_OK
    if (call.url === '/fapi/v1/openAlgoOrders') {
      timeline.push('snapshot')
      return [{ algoId: 11, closePosition: 'true', positionSide: 'LONG', side: 'SELL', triggerPrice: '90' }]
    }
    if (call.method === 'delete' && call.url === '/fapi/v1/algoOrder') {
      timeline.push('delete-old')
      return {}
    }
    if (call.method === 'post' && call.url === '/fapi/v1/algoOrder') {
      timeline.push('place-new')
      return { algoId: 22 }
    }
    return {}
  })

  const result = await service.setStopPrice('BTCUSDT', 'LONG', 80)
  assert.strictEqual(result.ok, true, '应成功')
  assert.strictEqual(result.replacedConflicts, 1)
  assert.deepStrictEqual(timeline, ['snapshot', 'delete-old', 'place-new'], '必须先撤冲突单再挂新单')
  const bulkDelete = axiosStub.calls.find(c => c.url === '/fapi/v1/algoOpenOrders' && c.method === 'delete')
  assert.strictEqual(bulkDelete, undefined, '不得调用整对清空条件单接口')
})

test('止损：新单失败时回滚旧止损并发出 warn 告警', async () => {
  resetStopEnv()
  let placeCount = 0
  const { service, axiosStub } = loadContractService(call => {
    if (call.url === '/fapi/v1/premiumIndex') return PREMIUM_OK
    if (call.url === '/fapi/v1/openAlgoOrders') {
      return [{ algoId: 11, closePosition: 'true', positionSide: 'LONG', side: 'SELL', triggerPrice: '90' }]
    }
    if (call.method === 'delete' && call.url === '/fapi/v1/algoOrder') return {}
    if (call.method === 'post' && call.url === '/fapi/v1/algoOrder') {
      placeCount += 1
      if (placeCount === 1) return { __error: true, status: 500, data: { code: -1001, msg: 'Internal error' } }
      return { algoId: 33 }
    }
    return {}
  })

  const result = await service.setStopPrice('BTCUSDT', 'LONG', 80)
  assert.strictEqual(result.ok, false)
  assert.strictEqual(result.rolledBack, true, '应回滚成功')
  const placeCalls = axiosStub.calls.filter(c => c.method === 'post' && c.url === '/fapi/v1/algoOrder')
  assert.strictEqual(placeCalls.length, 2, '一次新挂单 + 一次回滚')
  assert.strictEqual(Number(placeCalls[1].data.triggerPrice), 90, '回滚必须使用旧触发价 90')
  assert.strictEqual(alertEvents.length, 1)
  assert.strictEqual(alertEvents[0].level, 'warn')
  assert.strictEqual(alertEvents[0].category, 'stop_loss_rollback')
})

test('止损：无旧单且挂单失败时发出 error 级缺止损告警', async () => {
  resetStopEnv()
  const { service, axiosStub } = loadContractService(call => {
    if (call.url === '/fapi/v1/premiumIndex') return PREMIUM_OK
    if (call.url === '/fapi/v1/openAlgoOrders') return []
    if (call.method === 'post' && call.url === '/fapi/v1/algoOrder') {
      return { __error: true, status: 400, data: { code: -1013, msg: 'Filter failure: PRICE_FILTER' } }
    }
    return {}
  })

  const result = await service.setStopPrice('BTCUSDT', 'LONG', 80)
  assert.strictEqual(result.ok, false)
  assert.strictEqual(result.rolledBack, false)
  const deleteCalls = axiosStub.calls.filter(c => c.method === 'delete')
  assert.strictEqual(deleteCalls.length, 0, '没有冲突单时不应发出撤单请求')
  assert.strictEqual(alertEvents.length, 1)
  assert.strictEqual(alertEvents[0].level, 'error')
  assert.strictEqual(alertEvents[0].category, 'stop_loss_missing')
})

test('止损：-4130 并发冲突时补充撤单后重挂成功', async () => {
  resetStopEnv()
  let snapshotCount = 0
  let postCount = 0
  const { service } = loadContractService(call => {
    if (call.url === '/fapi/v1/premiumIndex') return PREMIUM_OK
    if (call.url === '/fapi/v1/openAlgoOrders') {
      snapshotCount += 1
      return snapshotCount === 1 ? [] : [{ algoId: 44, closePosition: 'true', positionSide: 'LONG', side: 'SELL', triggerPrice: '91' }]
    }
    if (call.method === 'delete' && call.url === '/fapi/v1/algoOrder') return {}
    if (call.method === 'post' && call.url === '/fapi/v1/algoOrder') {
      postCount += 1
      if (postCount === 1) return { __error: true, status: 400, data: { code: -4130, msg: 'closePosition conflict' } }
      return { algoId: 55 }
    }
    return {}
  })

  const result = await service.setStopPrice('BTCUSDT', 'LONG', 80)
  assert.strictEqual(result.ok, true)
  assert.strictEqual(result.replacedConflicts, 1)
})

// ================= 2. 下单流程 =================
function resetOrderEnv() {
  resetStopEnv()
  intentCalls = []
  completeCalls.length = 0
  intentState = { mode: 'ok' }
}

function makeOrderHandler(options = {}) {
  return call => {
    if (call.url === '/fapi/v2/positionRisk') return [{ marginType: 'ISOLATED' }]
    if (call.url === '/fapi/v1/leverage') return { leverage: 3 }
    if (call.url === '/fapi/v1/premiumIndex') return PREMIUM_OK
    if (call.url === '/fapi/v1/openAlgoOrders') return []
    if (call.method === 'post' && call.url === '/fapi/v1/order') {
      if (options.orderError) return options.orderError
      return { orderId: 12345, status: 'NEW' }
    }
    if (call.method === 'post' && call.url === '/fapi/v1/algoOrder') return { algoId: 77 }
    return {}
  }
}

const BASE_ORDER = { symbol: 'BTCUSDT', positionSide: 'LONG', quantity: '0.001', stopPrice: 80, leverage: 3, notional: 100 }

test('下单：携带 newClientOrderId，并且意图落库后才发单', async () => {
  resetOrderEnv()
  const { service, axiosStub } = loadContractService(makeOrderHandler())
  const result = await service.contractOrder(BASE_ORDER)
  assert.ok(result && result.data && result.data.orderId === 12345)
  assert.strictEqual(intentCalls.length, 1)
  assert.ok(intentCalls[0].requestPayload.clientOrderId, '意图里应记录 clientOrderId')
  const orderCall = axiosStub.calls.find(c => c.method === 'post' && c.url === '/fapi/v1/order')
  assert.ok(orderCall.data && orderCall.data.newClientOrderId, '下单必须带 newClientOrderId')
  assert.strictEqual(completeCalls.length, 1)
  assert.strictEqual(completeCalls[0].status, 'success')
})

test('下单：意图写库失败时拒绝下单（不发任何订单请求）', async () => {
  resetOrderEnv()
  intentState = { mode: 'throw' }
  const { service, axiosStub } = loadContractService(makeOrderHandler())
  let caught = null
  try {
    await service.contractOrder(BASE_ORDER)
  } catch (error) {
    caught = error
  }
  assert.ok(caught && caught.code === 'ORDER_INTENT_WRITE_FAILED', '应抛出 ORDER_INTENT_WRITE_FAILED')
  const orderCalls = axiosStub.calls.filter(c => c.url === '/fapi/v1/order')
  assert.strictEqual(orderCalls.length, 0, '意图写库失败时绝不能发单')
})

test('下单：本地幂等命中时直接返回且不发单', async () => {
  resetOrderEnv()
  intentState = { mode: 'duplicated' }
  const { service, axiosStub } = loadContractService(makeOrderHandler())
  const result = await service.contractOrder(BASE_ORDER)
  assert.strictEqual(result.data.duplicated, true)
  assert.strictEqual(axiosStub.calls.filter(c => c.url === '/fapi/v1/order').length, 0)
})

test('下单：交易所返回 -2022 时按已下单处理，不重复提交、不标记失败', async () => {
  resetOrderEnv()
  const { service, axiosStub } = loadContractService(makeOrderHandler({
    orderError: { __error: true, status: 400, data: { code: -2022, msg: 'Duplicate order sent' } }
  }))
  const result = await service.contractOrder(BASE_ORDER)
  assert.ok(result && result.data && result.data.duplicatedOnExchange === true)
  assert.strictEqual(axiosStub.calls.filter(c => c.url === '/fapi/v1/order').length, 1, '只允许提交一次')
  assert.strictEqual(completeCalls.length, 1)
  assert.strictEqual(completeCalls[0].status, 'success')
  assert.strictEqual(completeCalls[0].exchangeOrderId, null, 'orderId 未知应留空，交给对账任务暴露')
})

test('下单：止损环节抛异常时，订单意图仍记录为 success', async () => {
  resetOrderEnv()
  const paramStub = require.cache[require.resolve(path.join(__dirname, '../services/tradingParameterService.js'))].exports
  const original = paramStub.getTradingParameterValue
  paramStub.getTradingParameterValue = async () => {
    throw new Error('database unavailable')
  }
  try {
    const { service } = loadContractService(makeOrderHandler())
    const result = await service.contractOrder(BASE_ORDER)
    assert.ok(result && result.data && result.data.orderId === 12345, '订单应已成交')
    assert.strictEqual(completeCalls.length, 1)
    assert.strictEqual(completeCalls[0].status, 'success', '止损失败不得把已成交订单标记为 failed')
  } finally {
    paramStub.getTradingParameterValue = original
  }
})

// ================= 3. 下单串行与额度预占 =================
function makePositionItem(symbol, overrides = {}) {
  return {
    symbol,
    direction: 1,
    isOne: true,
    quantity: '1.5',
    closePrice: 100,
    currentPrice: 100,
    stopPrice: 80,
    leverage: 3,
    minQty: '0.0001',
    maxQty: '1000',
    stepSize: '0.0001',
    notional: 5,
    quantityPrecision: 4,
    pricePrecision: 2,
    ...overrides
  }
}

function loadExecution({ orders, dailyLimit, contractOrder, positions = [] }) {
  stubModule('services/binanceContractService.js', {
    contractOrder,
    getAccountData: async () => ({ positions, totalMarginBalance: '3000', availableBalance: '3000' })
  })
  stubModule('services/systemSettingsService.js', {
    getSettings: async () => ({ emergency_stop_enabled: false, live_trade_confirm_required: false }),
    updateSettings: async () => ({})
  })
  stubModule('services/tradingParameterService.js', {
    getTradingParameters: async () => ({
      min_order_notional: 5,
      max_add_order_ratio: 1,
      single_order_notional_limit: 1000,
      daily_order_notional_limit: dailyLimit,
      max_position_notional_limit: 100000
    })
  })
  stubModule('services/strategyEngineService.js', {
    getPreparingOrders: async () => orders,
    getAllExchangeInfo: async () => Array.from({ length: 24 }, (_, i) => ({ symbol: `S${i}USDT`, status: 'TRADING' })),
    getAllKlines: async () => [],
    klinesInit: () => ({})
  })
  stubModule('services/positionStateService.js', {
    getOpenPositions: async () => positions,
    getEquityAmount: async () => ({ num: 1000, withdrawalAmplitude: '0' })
  })
  stubModule('services/tradeJournalService.js', {
    getTodaySubmittedNotional: async () => 0,
    buildOrderIdempotencyKey: () => 'k',
    buildClientOrderId: () => 'c',
    createOrderIntent: async () => ({ intentId: 'i', duplicated: false }),
    completeOrderIntent: async () => {}
  })
  delete require.cache[require.resolve(path.join(__dirname, '../services/tradeExecutionService.js'))]
  return require('../services/tradeExecutionService.js')
}

test('下单：串行执行，同一时刻最多一笔在途', async () => {
  resetOrderEnv()
  let inFlight = 0
  let maxInFlight = 0
  const order = async () => {
    inFlight += 1
    maxInFlight = Math.max(maxInFlight, inFlight)
    await new Promise(resolve => setTimeout(resolve, 10))
    inFlight -= 1
    return { data: { orderId: 1 } }
  }
  const { executeScheduledOrders } = loadExecution({
    orders: [makePositionItem('AUSDT'), makePositionItem('BUSDT'), makePositionItem('CUSDT')],
    dailyLimit: 100000,
    contractOrder: order
  })
  await executeScheduledOrders()
  assert.strictEqual(maxInFlight, 1, '不允许并发下单')
})

test('下单：日额度先预占，超额订单被拦截', async () => {
  resetOrderEnv()
  const sent = []
  const { executeScheduledOrders } = loadExecution({
    orders: [makePositionItem('AUSDT'), makePositionItem('BUSDT'), makePositionItem('CUSDT')],
    dailyLimit: 340, // 180 + 150 = 330 通过；再 +120 超限
    contractOrder: async payload => {
      sent.push(payload.symbol)
      return { data: { orderId: 1 } }
    }
  })
  await executeScheduledOrders()
  assert.deepStrictEqual(sent, ['AUSDT', 'BUSDT'])
})

test('下单：交易所明确拒单时退回预占额度', async () => {
  resetOrderEnv()
  const sent = []
  const { executeScheduledOrders } = loadExecution({
    orders: [makePositionItem('AUSDT'), makePositionItem('BUSDT'), makePositionItem('CUSDT')],
    dailyLimit: 340,
    contractOrder: async payload => {
      sent.push(payload.symbol)
      if (payload.symbol === 'BUSDT') {
        const error = new Error('rejected')
        error.response = { status: 400, data: { code: -1013, msg: 'filter failure' } }
        throw error
      }
      return { data: { orderId: 1 } }
    }
  })
  await executeScheduledOrders()
  assert.deepStrictEqual(sent, ['AUSDT', 'BUSDT', 'CUSDT'], '拒单后额度应退回，第三单仍可提交')
})

test('下单：网络超时（状态未知）时保留额度占用', async () => {
  resetOrderEnv()
  const sent = []
  const { executeScheduledOrders } = loadExecution({
    orders: [makePositionItem('AUSDT'), makePositionItem('BUSDT'), makePositionItem('CUSDT')],
    dailyLimit: 340,
    contractOrder: async payload => {
      sent.push(payload.symbol)
      if (payload.symbol === 'BUSDT') {
        const error = new Error('timeout')
        error.code = 'ECONNABORTED'
        throw error
      }
      return { data: { orderId: 1 } }
    }
  })
  await executeScheduledOrders()
  assert.deepStrictEqual(sent, ['AUSDT', 'BUSDT'], '状态未知时应保守占用额度，第三单不得提交')
})

test('下单：本地幂等重复时不计入额度', async () => {
  resetOrderEnv()
  const sent = []
  const { executeScheduledOrders } = loadExecution({
    orders: [makePositionItem('AUSDT'), makePositionItem('BUSDT'), makePositionItem('CUSDT')],
    dailyLimit: 340,
    contractOrder: async payload => {
      sent.push(payload.symbol)
      if (payload.symbol === 'AUSDT') return { data: { duplicated: true } }
      return { data: { orderId: 1 } }
    }
  })
  await executeScheduledOrders()
  assert.deepStrictEqual(sent, ['AUSDT', 'BUSDT', 'CUSDT'], '重复单不应占用额度')
})


// 前面的执行测试会重新 stub tradeJournalService/tradingParameterService；
// 末尾新增的 contractOrder 用例需要恢复它们，避免用到没有 getTradingParameterValue/completeCalls 的桩。
function restoreContractDeps() {
  stubModule('services/tradingParameterService.js', {
    getTradingParameterValue: async () => 0.001,
    getTradingParameters: async () => ({ stop_trigger_buffer: 0.001 })
  })
  stubModule('services/tradeJournalService.js', {
    buildOrderIdempotencyKey: ({ symbol, positionSide }) => `1700000000000_${symbol}${positionSide}`.toLowerCase().slice(0, 45),
    buildClientOrderId: key => `ta_${String(key).split('_').pop().slice(0, 20)}`,
    createOrderIntent: async payload => {
      intentCalls.push(payload)
      if (intentState.mode === 'throw') throw new Error('database is locked')
      if (intentState.mode === 'duplicated') {
        return { intentId: 'dup', duplicated: true, duplicateOrder: { intent_id: 'dup', status: 'success', exchange_order_id: '999' } }
      }
      return { intentId: 'intent-1', duplicated: false }
    },
    completeOrderIntent: async (intentId, payload) => {
      completeCalls.push({ intentId, ...payload })
    }
  })
}

test('下单：网络超时且按 clientOrderId 反查不到 → unknown，不标记 failed、不挂止损', async () => {
  restoreContractDeps()
  resetOrderEnv()
  process.env.ORDER_STATUS_LOOKUP_ATTEMPTS = '2'
  process.env.ORDER_STATUS_LOOKUP_DELAY_MS = '10'
  let algoPosts = 0
  let orderLookups = 0
  const { service, axiosStub } = loadContractService(call => {
    if (call.url === '/fapi/v2/positionRisk') return [{ marginType: 'ISOLATED' }]
    if (call.url === '/fapi/v1/leverage') return { leverage: 3 }
    if (call.url === '/fapi/v1/premiumIndex') return PREMIUM_OK
    if (call.method === 'post' && call.url === '/fapi/v1/order') {
      return { __error: true, code: 'ECONNRESET', message: 'socket hang up' }
    }
    if (call.method === 'get' && call.url === '/fapi/v1/order') {
      orderLookups += 1
      return { __error: true, status: 404, data: { code: -2013, msg: 'Order does not exist' } }
    }
    if (call.method === 'post' && call.url === '/fapi/v1/algoOrder') {
      algoPosts += 1
      return { algoId: 1 }
    }
    return {}
  })
  let caught = null
  try {
    await service.contractOrder(BASE_ORDER)
  } catch (error) {
    caught = error
  }
  assert.ok(caught, '状态未知必须抛错，不能被当成明确失败')
  assert.strictEqual(caught.code, 'ORDER_STATUS_UNKNOWN')
  assert.strictEqual(orderLookups, 2, '应按 clientOrderId 反查并重试')
  assert.strictEqual(completeCalls.length, 1)
  assert.strictEqual(completeCalls[0].status, 'unknown', '不能写成 failed')
  assert.strictEqual(algoPosts, 0, '状态未知时不得盲挂/乱挂止损')
  assert.strictEqual(axiosStub.calls.filter(c => c.method === 'post' && c.url === '/fapi/v1/order').length, 1, '不得自动重试下单')
})

test('下单：网络超时但反查确认 FILLED → 继续挂止损并记 success', async () => {
  restoreContractDeps()
  resetOrderEnv()
  process.env.ORDER_STATUS_LOOKUP_ATTEMPTS = '2'
  process.env.ORDER_STATUS_LOOKUP_DELAY_MS = '10'
  let orderLookups = 0
  let algoPosts = 0
  const { service } = loadContractService(call => {
    if (call.url === '/fapi/v2/positionRisk') return [{ marginType: 'ISOLATED' }]
    if (call.url === '/fapi/v1/leverage') return { leverage: 3 }
    if (call.url === '/fapi/v1/premiumIndex') return PREMIUM_OK
    if (call.method === 'post' && call.url === '/fapi/v1/order') {
      return { __error: true, code: 'ECONNRESET', message: 'socket hang up' }
    }
    if (call.method === 'get' && call.url === '/fapi/v1/order') {
      orderLookups += 1
      return { orderId: 777, status: 'FILLED', executedQty: '0.001', avgPrice: '100' }
    }
    if (call.url === '/fapi/v1/openAlgoOrders') return []
    if (call.method === 'post' && call.url === '/fapi/v1/algoOrder') {
      algoPosts += 1
      return { algoId: 88 }
    }
    return {}
  })
  const result = await service.contractOrder(BASE_ORDER)
  assert.ok(result && result.data && result.data.orderId === 777)
  assert.strictEqual(orderLookups, 1)
  assert.strictEqual(algoPosts, 1, '确认成交后必须挂止损')
  assert.strictEqual(completeCalls.length, 1)
  assert.strictEqual(completeCalls[0].status, 'success')
  assert.strictEqual(completeCalls[0].exchangeOrderId, 777)
})

test('下单：成交后价格快速穿越止损 → 自动改用现价±1% 回退止损重试', async () => {
  restoreContractDeps()
  resetOrderEnv()
  let premiumCalls = 0
  const algoPayloads = []
  const { service } = loadContractService(call => {
    if (call.url === '/fapi/v2/positionRisk') return [{ marginType: 'ISOLATED' }]
    if (call.url === '/fapi/v1/leverage') return { leverage: 3 }
    if (call.url === '/fapi/v1/premiumIndex') {
      premiumCalls += 1
      return { markPrice: premiumCalls === 1 ? '100' : '70' }
    }
    if (call.method === 'post' && call.url === '/fapi/v1/order') return { orderId: 555, status: 'FILLED' }
    if (call.url === '/fapi/v1/openAlgoOrders') return []
    if (call.method === 'post' && call.url === '/fapi/v1/algoOrder') {
      algoPayloads.push(call.data)
      return { algoId: 77 }
    }
    return {}
  })
  const result = await service.contractOrder(BASE_ORDER)
  assert.ok(result && result.data && result.data.orderId === 555)
  assert.strictEqual(algoPayloads.length, 1, '原止损被穿越后应改用回退止损挂一次')
  assert.ok(Number(algoPayloads[0].triggerPrice) < 70, `回退止损应低于当时市价 70，实际 ${algoPayloads[0].triggerPrice}`)
  assert.ok(alertEvents.some(item => item.category === 'stop_loss_fallback'), '应发出回退止损告警')
  assert.strictEqual(completeCalls.length, 1)
  assert.strictEqual(completeCalls[0].status, 'success')
})

// ================= 执行 =================
;(async () => {
  let failed = 0
  for (const item of results) {
    try {
      await item.fn()
      console.log(`PASS  ${item.name}`)
    } catch (error) {
      failed += 1
      console.log(`FAIL  ${item.name}\n      ${error && error.stack}`)
    }
  }
  console.log(`\n${results.length - failed}/${results.length} passed`)
  process.exit(failed === 0 ? 0 : 1)
})()
