/**
 * 生产问题专项回归测试（不连网、不连库）
 *
 * 覆盖根据正式环境错误日志新增的四项修复：
 * 1. 止损价校验：负数/方向错误的止损不得下单、不得先撤旧条件单（生产 -1102 共 7 次、负值 stop 22 次）
 * 2. 错误分类：-4509（挂单时已无持仓）按良性跳过，不误报“止损缺失”
 * 3. 杠杆 -4028：自动降档重试，仍失败则跳过下单（生产 2 次）
 * 4. getPosition 守卫：ATR 缺失或 2*ATR ≥ 价格时放弃该标的
 *
 * 运行：cd binan && npm run test:prod
 */
const assert = require('assert')
const path = require('path')

process.env.TRADING_MODE = 'live'
process.env.LIVE_TRADING_CONFIRMED = '1'

const results = []
function test(name, fn) {
  results.push({ name, fn })
}

function stubModule(relativePath, exports) {
  const resolved = require.resolve(path.join(__dirname, '..', relativePath))
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports, children: [], paths: [] }
  return exports
}

// ---------- 全局桩 ----------
const logs = { warn: [], info: [], error: [] }
global.logger = {
  trace: () => {},
  debug: () => {},
  info: (...args) => logs.info.push(args.map(String).join(' ')),
  warn: (...args) => logs.warn.push(args.map(String).join(' ')),
  error: (...args) => logs.error.push(args.map(String).join(' ')),
  fatal: () => {}
}
global.errorLogger = (...args) => logs.error.push(args.map(a => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' '))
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

// ---------- 依赖桩 ----------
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
const completeCalls = []
stubModule('services/tradeJournalService.js', {
  buildOrderIdempotencyKey: () => '1700000000000_abcabcabcabcabcabcab',
  buildClientOrderId: () => 'ta_test_1',
  createOrderIntent: async payload => {
    intentCalls.push(payload)
    return { intentId: 'intent-1', duplicated: false }
  },
  completeOrderIntent: async (intentId, payload) => completeCalls.push({ intentId, ...payload })
})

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
      error.response = { status: result.status || 400, data: result.data || { code: result.code, msg: result.message } }
      throw error
    }
    return { data: result === undefined ? {} : result, status: 200, statusText: 'OK', headers: {}, config }
  }
  fake.calls = calls
  return fake
}

function loadContractService(handler) {
  const axiosStub = createAxiosStub(handler)
  stubModule('axiosInstance/axiosInstance.js', {
    contractAxios: axiosStub,
    spotsAxios: axiosStub,
    publicContractAxios: axiosStub,
    healthCheck: async () => true,
    syncServerTime: async () => 0,
    getSyncedNow: () => Date.now(),
    getServerTimeOffset: () => 0
  })
  delete require.cache[require.resolve(path.join(__dirname, '../services/binanceContractService.js'))]
  return { service: require('../services/binanceContractService.js'), axiosStub }
}

function resetState() {
  logs.warn.length = 0
  logs.info.length = 0
  logs.error.length = 0
  alertEvents.length = 0
  intentCalls = []
  completeCalls.length = 0
}

const BASE_ORDER = {
  symbol: 'BTCUSDT',
  positionSide: 'LONG',
  quantity: '0.001',
  stopPrice: 80,
  leverage: 5,
  notional: 100
}

function makeOrderHandler(overrides = {}) {
  return call => {
    if (call.url === '/fapi/v2/positionRisk') return [{ marginType: 'ISOLATED' }]
    if (call.url === '/fapi/v1/leverage') {
      if (overrides.leverage) return overrides.leverage(call)
      return { leverage: call.data.leverage }
    }
    if (call.url === '/fapi/v1/premiumIndex') return { markPrice: '100' }
    if (call.url === '/fapi/v1/openAlgoOrders') return []
    if (call.method === 'post' && call.url === '/fapi/v1/order') return { orderId: 12345 }
    if (call.method === 'post' && call.url === '/fapi/v1/algoOrder') return { algoId: 77 }
    return {}
  }
}

// ================= 1. 止损价校验 =================
test('下单：负止损价直接拒绝（不写意图、不发单）', async () => {
  resetState()
  const { service, axiosStub } = loadContractService(makeOrderHandler())
  const result = await service.contractOrder({ ...BASE_ORDER, stopPrice: -0.032482 })
  assert.strictEqual(result, null)
  assert.strictEqual(intentCalls.length, 0, '不应写下单意图')
  assert.strictEqual(axiosStub.calls.filter(c => c.url === '/fapi/v1/order').length, 0, '不应发单')
  assert.ok(logs.warn.some(line => line.includes('止损价非法')), '应有跳过日志')
})

test('下单：止损价在价格错误一侧（做多止损高于现价）被拒绝', async () => {
  resetState()
  const { service, axiosStub } = loadContractService(makeOrderHandler())
  const result = await service.contractOrder({ ...BASE_ORDER, stopPrice: 120 })
  assert.strictEqual(result, null)
  assert.strictEqual(axiosStub.calls.filter(c => c.url === '/fapi/v1/order').length, 0)
})

test('下单：数量非法被拒绝', async () => {
  resetState()
  const { service, axiosStub } = loadContractService(makeOrderHandler())
  assert.strictEqual(await service.contractOrder({ ...BASE_ORDER, quantity: '0' }), null)
  assert.strictEqual(axiosStub.calls.filter(c => c.url === '/fapi/v1/order').length, 0)
})

test('止损：负止损价时既不撤旧单也不挂新单', async () => {
  resetState()
  const { service, axiosStub } = loadContractService(makeOrderHandler())
  const result = await service.setStopPrice('BTCUSDT', 'LONG', -0.5)
  assert.strictEqual(result.ok, false)
  assert.strictEqual(result.skipped, true)
  assert.strictEqual(result.reason, 'INVALID_STOP_PRICE')
  assert.strictEqual(axiosStub.calls.filter(c => c.method === 'delete').length, 0, '不得撤旧条件单')
  assert.strictEqual(axiosStub.calls.filter(c => c.method === 'post' && c.url === '/fapi/v1/algoOrder').length, 0, '不得挂新单')
  assert.strictEqual(alertEvents.length, 0, '校验拦截不应触发告警')
})

// ================= 2. 错误分类 =================
test('止损：-4509（挂单时已无持仓）按良性跳过，不告警不回滚', async () => {
  resetState()
  const { service, axiosStub } = loadContractService(call => {
    if (call.url === '/fapi/v1/premiumIndex') return { markPrice: '100' }
    if (call.url === '/fapi/v1/openAlgoOrders') return [{ algoId: 11, closePosition: 'true', positionSide: 'LONG', side: 'SELL', triggerPrice: '90' }]
    if (call.method === 'delete' && call.url === '/fapi/v1/algoOrder') return {}
    if (call.method === 'post' && call.url === '/fapi/v1/algoOrder') {
      return { __error: true, status: 400, data: { code: -4509, msg: 'GTE can only be used with open positions' } }
    }
    return {}
  })
  const result = await service.setStopPrice('BTCUSDT', 'LONG', 80)
  assert.strictEqual(result.ok, false)
  assert.strictEqual(result.skipped, true)
  assert.strictEqual(result.reason, 'NO_POSITION')
  assert.strictEqual(alertEvents.length, 0, '-4509 属良性，不应告警')
  const placeCalls = axiosStub.calls.filter(c => c.method === 'post' && c.url === '/fapi/v1/algoOrder')
  assert.strictEqual(placeCalls.length, 1, '不应尝试回滚重挂')
})

test('止损：-1102（参数非法）仍按缺失告警', async () => {
  resetState()
  const { service } = loadContractService(call => {
    if (call.url === '/fapi/v1/premiumIndex') return { markPrice: '100' }
    if (call.url === '/fapi/v1/openAlgoOrders') return []
    if (call.method === 'post' && call.url === '/fapi/v1/algoOrder') {
      return { __error: true, status: 400, data: { code: -1102, msg: 'Mandatory parameter' } }
    }
    return {}
  })
  const result = await service.setStopPrice('BTCUSDT', 'LONG', 80)
  assert.strictEqual(result.ok, false)
  assert.strictEqual(result.skipped, undefined)
  assert.strictEqual(alertEvents.length, 1)
  assert.strictEqual(alertEvents[0].level, 'error')
  assert.strictEqual(alertEvents[0].category, 'stop_loss_missing')
})

// ================= 3. 杠杆 -4028 =================
test('杠杆：-4028 自动降档后下单成功', async () => {
  resetState()
  const leverageCalls = []
  const { service, axiosStub } = loadContractService(makeOrderHandler({
    leverage: call => {
      leverageCalls.push(call.data.leverage)
      if (Number(call.data.leverage) > 4) {
        return { __error: true, status: 400, data: { code: -4028, msg: `Leverage ${call.data.leverage} is not valid` } }
      }
      return { leverage: call.data.leverage }
    }
  }))
  const result = await service.contractOrder({ ...BASE_ORDER, leverage: 5 })
  assert.ok(result && result.data && result.data.orderId === 12345, '订单应成功')
  assert.deepStrictEqual(leverageCalls, [5, 4], '应先试 5 再降到 4')
  assert.strictEqual(axiosStub.calls.filter(c => c.url === '/fapi/v1/order').length, 1)
})

test('杠杆：连续 -4028 时跳过下单并告警', async () => {
  resetState()
  const { service, axiosStub } = loadContractService(makeOrderHandler({
    leverage: call => ({ __error: true, status: 400, data: { code: -4028, msg: `Leverage ${call.data.leverage} is not valid` } })
  }))
  const result = await service.contractOrder({ ...BASE_ORDER, leverage: 5 })
  assert.strictEqual(result, null)
  assert.strictEqual(axiosStub.calls.filter(c => c.url === '/fapi/v1/order').length, 0, '不得带着未知杠杆下单')
  assert.ok(alertEvents.some(e => e.category === 'leverage_setup_failed'), '应发出杠杆失败告警')
  const attempts = axiosStub.calls.filter(c => c.url === '/fapi/v1/leverage')
  assert.strictEqual(attempts.length, 5, '最多降档尝试 5 次')
})

// ================= 4. getPosition 守卫 =================
const strategyEngine = require('../services/strategyEngineService')
const { getPosition } = strategyEngine

test('getPosition：ATR 为 0/负数/NaN 时返回 null', () => {
  assert.strictEqual(getPosition(0, 100, 1000, 1, 2, 1, false), null)
  assert.strictEqual(getPosition(-1, 100, 1000, 1, 2, 1, false), null)
  assert.strictEqual(getPosition('abc', 100, 1000, 1, 2, 1, false), null)
})

test('getPosition：2*ATR 超过价格时返回 null（负止损根因）', () => {
  assert.strictEqual(getPosition(60, 100, 1000, 1, 2, 1, false), null)
  assert.strictEqual(getPosition(50, 100, 1000, 1, 2, 1, false), null)
})

test('getPosition：正常参数返回正止损与多单仓位', () => {
  const result = getPosition(5, 100, 1000, 1, 2, 1, false)
  assert.ok(result, '应返回仓位')
  assert.ok(Number(result.stopPrice) > 0, '止损必须为正')
  assert.ok(result.position > 0, '仓位必须为正')
})

// ================= 5. 校验函数语义 =================
const { validateStopPrice } = require('../services/binanceContractService')

test('validateStopPrice：负值/零值一律拒绝', () => {
  for (const value of [-0.03, 0, 'abc', undefined, null]) {
    const result = validateStopPrice(value, 100, 'SELL')
    assert.strictEqual(result.ok, false, `${value} 应被拒绝`)
    assert.strictEqual(result.reason, 'INVALID_STOP_PRICE')
  }
})

test('validateStopPrice：方向错误拒绝，方向正确通过', () => {
  assert.strictEqual(validateStopPrice(120, 100, 'SELL').reason, 'STOP_ON_WRONG_SIDE')
  assert.strictEqual(validateStopPrice(80, 100, 'BUY').reason, 'STOP_ON_WRONG_SIDE')
  assert.strictEqual(validateStopPrice(80, 100, 'SELL').ok, true)
  assert.strictEqual(validateStopPrice(120, 100, 'BUY').ok, true)
})

test('validateStopPrice：实盘缺行情时拒绝，模拟盘缺行情时放行', () => {
  assert.strictEqual(validateStopPrice(80, NaN, 'SELL').reason, 'LATEST_PRICE_UNAVAILABLE')
  assert.strictEqual(validateStopPrice(80, NaN, 'SELL', { requireMarketPrice: false }).ok, true)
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
