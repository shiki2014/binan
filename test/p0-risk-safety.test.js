/**
 * P0 风险预算 / 品种池 / 止损巡检 / 清理 / 手工操作 回归测试
 * 运行：node test/p0-risk-safety.test.js
 */
const assert = require('assert')
const path = require('path')

const results = []
function test(name, fn) {
  results.push({ name, fn })
}

function stubModule(relativePath, exports) {
  const resolved = require.resolve(path.join(__dirname, '..', relativePath))
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports, children: [], paths: [] }
  return exports
}

function loadFresh(relativePath) {
  const resolved = require.resolve(path.join(__dirname, '..', relativePath))
  delete require.cache[resolved]
  return require(resolved)
}

global.logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, trace: () => {}, fatal: () => {} }
global.errorLogger = () => {}
global.utils = {
  getPrecision: value => { const text = String(value); return text.includes('.') ? text.split('.')[1].length : 0 },
  truncateDecimal: (num, precision) => { const factor = Math.pow(10, precision); return Math.trunc(Number(num) * factor) / factor }
}

// ================= 1. 纯函数：权益峰值 / 风险预算 =================
const riskBudget = require('../services/riskBudgetService')

test('权益峰值：legacy 8000 会重置为当前真实权益，之后只上移', () => {
  const legacy = { equity: 8000, importedFromLegacy: true }
  const reset = riskBudget.reconcileEquityPeak(legacy, 4505)
  assert.strictEqual(reset.changed, true)
  assert.strictEqual(reset.state.equity, 4505)
  assert.strictEqual(reset.state.importedFromLegacy, false)
  assert.strictEqual(reset.reason, 'legacy_reset_to_current_equity')

  const lower = riskBudget.reconcileEquityPeak(reset.state, 4000)
  assert.strictEqual(lower.changed, false)
  assert.strictEqual(lower.state.equity, 4505)

  const higher = riskBudget.reconcileEquityPeak(reset.state, 5200)
  assert.strictEqual(higher.changed, true)
  assert.strictEqual(higher.state.equity, 5200)
  assert.strictEqual(higher.reason, 'new_high')
})

test('权益峰值：override 可指定已知历史真实峰值', () => {
  const rec = riskBudget.reconcileEquityPeak({ equity: 8000, importedFromLegacy: true }, 4505, { overridePeak: 5378.88 })
  assert.strictEqual(rec.state.equity, 5378.88)
  assert.strictEqual(rec.reason, 'override')
  const same = riskBudget.reconcileEquityPeak(rec.state, 4505, { overridePeak: 5378.88 })
  assert.strictEqual(same.changed, false)
})

test('风险预算：真实权益 10000、回撤 16% → 单笔 0.25%（减半），不再被 /3 压缩', () => {
  const risk = riskBudget.computeEquityRisk({
    equity: 10000,
    peak: 11904.76,
    params: { risk_budget_enabled: true, risk_per_trade_pct: 0.005, max_open_positions: 12, max_portfolio_heat_pct: 0.10, max_gross_leverage: 1.5 }
  })
  assert.strictEqual(risk.riskState, 'half')
  assert.ok(Math.abs(risk.riskPerTrade - 25) < 1e-9, `riskPerTrade=${risk.riskPerTrade}`)
  assert.ok(Math.abs(risk.riskEquityForSizing - 1250) < 1e-9)
  assert.ok(Math.abs(risk.drawdown - 0.16) < 0.001)
  assert.strictEqual(risk.config.maxOpenPositions, 12)
  assert.ok(Math.abs(risk.maxHeatAmount - 1000) < 1e-9)
})

test('风险预算：回撤达到 stop 阈值→riskPerTrade=0；正常→0.5%', () => {
  const stopped = riskBudget.computeEquityRisk({
    equity: 7900, peak: 10000,
    params: { risk_per_trade_pct: 0.005, drawdown_half_at_pct: 0.15, drawdown_stop_at_pct: 0.20 }
  })
  assert.strictEqual(stopped.riskState, 'stopped')
  assert.strictEqual(stopped.riskPerTrade, 0)

  const normal = riskBudget.computeEquityRisk({
    equity: 10000, peak: 10000,
    params: { risk_per_trade_pct: 0.005, drawdown_half_at_pct: 0.15, drawdown_stop_at_pct: 0.20 }
  })
  assert.strictEqual(normal.riskState, 'normal')
  assert.ok(Math.abs(normal.riskPerTrade - 50) < 1e-9)
})

test('组合风险：有止损按实际风险、缺止损按 10% 名义保守估算，并统计每品种名义', () => {
  const positions = [
    { symbol: 'BTCUSDT', positionSide: 'LONG', positionAmt: '1', entryPrice: '100', markPrice: '100', notional: '100' },
    { symbol: 'ETHUSDT', positionSide: 'SHORT', positionAmt: '10', entryPrice: '10', markPrice: '10', notional: '100' }
  ]
  const orders = [
    { algoId: 1, symbol: 'BTCUSDT', positionSide: 'LONG', side: 'SELL', orderType: 'STOP_MARKET', closePosition: true, triggerPrice: '90' }
  ]
  const risk = riskBudget.computePortfolioRisk({ positions, orders, equity: 10000, params: {} })
  assert.strictEqual(risk.openPositions, 2)
  assert.strictEqual(risk.missingStops.length, 1)
  assert.ok(Math.abs(risk.heat - (10 + 10)) < 1e-9, `heat=${risk.heat}`) // BTC 10 + ETH 10% 名义
  assert.ok(Math.abs(risk.heatPct - 0.002) < 1e-9)
  assert.strictEqual(risk.perSymbolNotional.BTCUSDT, 100)
  assert.strictEqual(risk.coveredPositions, 1)
})

test('撮合限额：heat 剩余不足时按比例缩量，并标记 binding', () => {
  const plan = riskBudget.computeAllowedQuantity({
    quantity: 10, price: 100, stopPrice: 90,
    caps: { maxRiskAmount: 20, maxNotionalAmount: 5000 }
  })
  assert.strictEqual(plan.ok, true)
  assert.strictEqual(plan.quantity, 2)
  assert.strictEqual(plan.binding, 'risk_or_heat')
  assert.ok(Math.abs(plan.risk - 20) < 1e-9)
  const zero = riskBudget.computeAllowedQuantity({
    quantity: 10, price: 100, stopPrice: 90, caps: { maxRiskAmount: 0, maxNotionalAmount: 5000 }
  })
  assert.strictEqual(zero.ok, false)
})

// ================= 2. 纯函数：保护性止损判定 =================
const stopUtils = require('../utils/protectiveStopUtils')

test('保护性止损：只认反方向 STOP_MARKET/STOP，不认 TP/限价/同向止损', () => {
  const position = { symbol: 'BTCUSDT', positionSide: 'LONG', positionAmt: '1' }
  const orders = [
    { algoId: 1, symbol: 'BTCUSDT', positionSide: 'LONG', side: 'SELL', orderType: 'STOP_MARKET', closePosition: true, triggerPrice: '90' },
    { algoId: 2, symbol: 'BTCUSDT', positionSide: 'LONG', side: 'SELL', orderType: 'TAKE_PROFIT_MARKET', closePosition: true, triggerPrice: '120' },
    { algoId: 3, symbol: 'BTCUSDT', positionSide: 'LONG', side: 'BUY', orderType: 'STOP_MARKET', closePosition: true, triggerPrice: '110' },
    { orderId: 4, symbol: 'BTCUSDT', positionSide: 'LONG', side: 'SELL', type: 'LIMIT', price: '95' }
  ]
  const stops = stopUtils.findProtectiveStops(orders, position)
  assert.strictEqual(stops.length, 1)
  assert.strictEqual(stops[0].algoId, 1)
  assert.strictEqual(stopUtils.pickPrimaryProtectiveStop([
    { algoId: 1, ...orders[0], triggerPrice: '90' },
    { algoId: 2, ...orders[0], triggerPrice: '95' }
  ], position).triggerPrice, '95')
})

// ================= 3. 品种池过滤 =================
const strategyEngine = require('../services/strategyEngineService')
function makeKlineVolume(avgQuoteVolume) {
  return Array.from({ length: 30 }, () => ({ volume: avgQuoteVolume }))
}

test('品种池：剔除 TradFi/新上市/低成交额，并按 30 日成交额取前 N', () => {
  const old = Date.now() - 365 * 86400000
  const allExchange = [
    { symbol: 'BTCUSDT', contractType: 'PERPETUAL', onboardDate: old, underlyingSubType: ['PoW'] },
    { symbol: 'ETHUSDT', contractType: 'PERPETUAL', onboardDate: old, underlyingSubType: ['Smart Contract'] },
    { symbol: 'SOLUSDT', contractType: 'PERPETUAL', onboardDate: old, underlyingSubType: ['Smart Contract'] },
    { symbol: 'XAUUSDT', contractType: 'TRADIFI_PERPETUAL', onboardDate: old, underlyingType: 'COMMODITY', underlyingSubType: ['TradFi'] },
    { symbol: 'NEWUSDT', contractType: 'PERPETUAL', onboardDate: Date.now() - 10 * 86400000, underlyingSubType: ['DeFi'] },
    { symbol: 'THINUSDT', contractType: 'PERPETUAL', onboardDate: old, underlyingSubType: ['DeFi'] }
  ]
  const data = [
    { symbol: 'BTCUSDT', klinesAdd20: makeKlineVolume(100e6) },
    { symbol: 'ETHUSDT', klinesAdd20: makeKlineVolume(80e6) },
    { symbol: 'SOLUSDT', klinesAdd20: makeKlineVolume(60e6) },
    { symbol: 'XAUUSDT', klinesAdd20: makeKlineVolume(500e6) },
    { symbol: 'NEWUSDT', klinesAdd20: makeKlineVolume(500e6) },
    { symbol: 'THINUSDT', klinesAdd20: makeKlineVolume(1e6) }
  ]
  const params = {
    universe_filter_enabled: true,
    universe_exclude_tradfi: true,
    universe_min_listing_days: 90,
    universe_min_quote_volume_30d: 10e6,
    universe_max_symbols: 2
  }
  const filtered = strategyEngine.filterUniverse(data, allExchange, params)
  assert.deepStrictEqual(filtered.data.map(x => x.symbol), ['BTCUSDT', 'ETHUSDT'])
  assert.strictEqual(filtered.meta.droppedTradFi, 1)
  assert.strictEqual(filtered.meta.droppedListing, 1)
  assert.strictEqual(filtered.meta.droppedLiquidity, 1)
  assert.strictEqual(filtered.meta.selected, 2)
})

// ================= 4. 清理逻辑：不得误删唯一保护性止损 =================
const lcState = {
  positions: [],
  normalOrders: [],
  algoOrders: [],
  deleted: []
}
stubModule('services/binanceContractService.js', {
  getOpenOrders: async () => lcState.normalOrders,
  getOpenAlgoOrders: async () => lcState.algoOrders,
  deleteOrder: async (symbol, orderId) => {
    lcState.deleted.push({ kind: 'normal', symbol, orderId: String(orderId) })
    return {}
  },
  deleteAlgoOrder: async (symbol, algoId) => {
    lcState.deleted.push({ kind: 'algo', symbol, algoId: String(algoId) })
    return {}
  }
})
stubModule('services/strategyEngineService.js', {
  getAllExchangeInfo: async () => [],
  getHighAndLow: () => ({ highestPoint: 0, lowestPoint: 0 }),
  klinesInit: () => ({ klines: [] }),
  getATR: () => 0
})
stubModule('services/positionStateService.js', { getOpenPositions: async () => lcState.positions })
const lifecycle = loadFresh('services/positionLifecycleService.js')

test('清理：有唯一保护性止损时，不删手工止盈/限价，也不删止损', async () => {
  lcState.positions = [{ symbol: 'BTCUSDT', positionSide: 'LONG', positionAmt: '1' }]
  lcState.algoOrders = [
    { algoId: 10, symbol: 'BTCUSDT', positionSide: 'LONG', side: 'SELL', orderType: 'STOP_MARKET', closePosition: true, triggerPrice: '90', updateTime: 2 },
    { algoId: 11, symbol: 'BTCUSDT', positionSide: 'LONG', side: 'SELL', orderType: 'TAKE_PROFIT_MARKET', closePosition: true, triggerPrice: '120', updateTime: 3 }
  ]
  lcState.normalOrders = [
    { orderId: 12, symbol: 'BTCUSDT', positionSide: 'LONG', side: 'SELL', type: 'LIMIT', price: '110', time: 4 }
  ]
  lcState.deleted = []
  await lifecycle.deleteAllInvalidOrders(true)
  assert.strictEqual(lcState.deleted.length, 0, JSON.stringify(lcState.deleted))
})

test('清理：重复保护性止损只保留最紧的一张；无仓位孤儿单仍清理', async () => {
  lcState.positions = [{ symbol: 'BTCUSDT', positionSide: 'LONG', positionAmt: '1' }]
  lcState.algoOrders = [
    { algoId: 10, symbol: 'BTCUSDT', positionSide: 'LONG', side: 'SELL', orderType: 'STOP_MARKET', closePosition: true, triggerPrice: '90', updateTime: 2 },
    { algoId: 13, symbol: 'BTCUSDT', positionSide: 'LONG', side: 'SELL', orderType: 'STOP_MARKET', closePosition: true, triggerPrice: '85', updateTime: 5 }
  ]
  lcState.normalOrders = [
    { orderId: 20, symbol: 'ETHUSDT', positionSide: 'SHORT', side: 'BUY', type: 'STOP_MARKET', closePosition: true, stopPrice: '2000', time: 1 }
  ]
  lcState.deleted = []
  await lifecycle.deleteAllInvalidOrders(true)
  assert.deepStrictEqual(
    lcState.deleted.map(item => item.algoId || item.orderId).sort(),
    ['13', '20']
  )
  assert.ok(lcState.deleted.some(item => item.algoId === '13'), '应删除较松的重复止损 85')
  assert.ok(!lcState.deleted.some(item => item.algoId === '10'), '必须保留最紧止损 90')
})

test('清理：持仓没有保护性止损时，不删除手工止盈/限价（交给巡检补挂）', async () => {
  lcState.positions = [{ symbol: 'BTCUSDT', positionSide: 'LONG', positionAmt: '1' }]
  lcState.algoOrders = [
    { algoId: 11, symbol: 'BTCUSDT', positionSide: 'LONG', side: 'SELL', orderType: 'TAKE_PROFIT_MARKET', closePosition: true, triggerPrice: '120', updateTime: 3 }
  ]
  lcState.normalOrders = []
  lcState.deleted = []
  await lifecycle.deleteAllInvalidOrders(true)
  assert.strictEqual(lcState.deleted.length, 0)
})

// ================= 5. 止损巡检：缺失补挂 + 重复清理 =================
process.env.TRADING_MODE = 'live'
process.env.STOP_AUDIT_REPAIR = '1'
process.env.STOP_AUDIT_INTERVAL_SECONDS = '60'
delete process.env.STOP_AUDIT_ENABLED

const saState = {
  positions: [],
  algoOrders: [],
  setStopCalls: [],
  alerts: [],
  runtimeState: {}
}
function buildAuditKlines() {
  return Array.from({ length: 30 }, (_, index) => {
    const closeTime = Date.now() - (30 - index) * 86400000
    const price = 100
    return [closeTime - 86400000, String(price - 1), String(price + 2), String(price - 2), String(price), '100', closeTime, '10000', '10']
  })
}
stubModule('services/binanceContractService.js', {
  getAccountData: async () => ({ positions: saState.positions }),
  getOpenOrders: async () => [],
  getOpenAlgoOrders: async () => saState.algoOrders,
  getKlines: async () => ({ data: buildAuditKlines() }),
  setStopPrice: async (symbol, positionSide, stopPrice) => {
    saState.setStopCalls.push({ symbol, positionSide, stopPrice })
    saState.algoOrders = saState.algoOrders.concat([{
      algoId: 900 + saState.setStopCalls.length,
      symbol,
      positionSide,
      side: positionSide === 'LONG' ? 'SELL' : 'BUY',
      orderType: 'STOP_MARKET',
      closePosition: true,
      triggerPrice: String(stopPrice)
    }])
    return { ok: true, stopPrice }
  },
  deleteAlgoOrder: async (symbol, algoId) => {
    saState.algoOrders = saState.algoOrders.filter(item => String(item.algoId) !== String(algoId))
    return {}
  },
  deleteOrder: async (symbol, orderId) => {
    saState.algoOrders = saState.algoOrders.filter(item => String(item.orderId) !== String(orderId))
    return {}
  },
  getLatestPrice: async () => 100
})
stubModule('services/alertService.js', {
  sendAlertForEvent: async payload => { saState.alerts.push(payload); return { sent: false } }
})
stubModule('services/runtimeDataService.js', {
  getRuntimeStateSync: () => null,
  setRuntimeState: async (key, value) => { saState.runtimeState[key] = value }
})
const stopAudit = loadFresh('services/stopAuditService.js')

test('止损巡检：纯函数识别缺失/正常/重复', () => {
  const positions = [
    { symbol: 'A', positionSide: 'LONG', positionAmt: '1' },
    { symbol: 'B', positionSide: 'SHORT', positionAmt: '-1' },
    { symbol: 'C', positionSide: 'LONG', positionAmt: '1' }
  ]
  const orders = [
    { algoId: 1, symbol: 'A', positionSide: 'LONG', side: 'SELL', orderType: 'STOP_MARKET', closePosition: true, triggerPrice: '90' },
    { algoId: 2, symbol: 'B', positionSide: 'SHORT', side: 'BUY', orderType: 'STOP_MARKET', closePosition: true, triggerPrice: '110' },
    { algoId: 3, symbol: 'B', positionSide: 'SHORT', side: 'BUY', orderType: 'STOP_MARKET', closePosition: true, triggerPrice: '112' }
  ]
  const audit = stopAudit.auditPositionProtection(positions, orders)
  assert.strictEqual(audit.summary.totalPositions, 3)
  assert.strictEqual(audit.summary.covered, 1)
  assert.strictEqual(audit.summary.missing, 1)
  assert.strictEqual(audit.summary.duplicate, 1)
})

test('止损巡检：缺止损仓位按 2×ATR 补挂，重复仓位删除较松止损', async () => {
  saState.positions = [
    { symbol: 'AAAUSDT', positionSide: 'LONG', positionAmt: '1', entryPrice: '100', markPrice: '100' },
    { symbol: 'BBBUSDT', positionSide: 'SHORT', positionAmt: '-1', entryPrice: '100', markPrice: '100' }
  ]
  saState.algoOrders = [
    { algoId: 2, symbol: 'BBBUSDT', positionSide: 'SHORT', side: 'BUY', orderType: 'STOP_MARKET', closePosition: true, triggerPrice: '110' },
    { algoId: 3, symbol: 'BBBUSDT', positionSide: 'SHORT', side: 'BUY', orderType: 'STOP_MARKET', closePosition: true, triggerPrice: '112' }
  ]
  saState.setStopCalls = []
  saState.alerts = []
  const summary = await stopAudit.runStopAudit()
  assert.strictEqual(summary.ok, true, JSON.stringify(summary))
  assert.strictEqual(summary.initial.missing, 1)
  assert.strictEqual(summary.initial.duplicate, 1)
  assert.strictEqual(summary.repaired, 1)
  assert.strictEqual(saState.setStopCalls.length, 1)
  assert.strictEqual(saState.setStopCalls[0].symbol, 'AAAUSDT')
  assert.ok(saState.setStopCalls[0].stopPrice < 100, 'LONG 补挂止损必须低于当前价')
  assert.strictEqual(summary.final.missing, 0)
  assert.strictEqual(summary.final.duplicate, 0)
  assert.ok(saState.alerts.some(item => item.category === 'stop_audit_repaired'))
})

test('止损巡检：paper 模式只审计，不调用 setStopPrice 补挂', async () => {
  const previous = process.env.TRADING_MODE
  process.env.TRADING_MODE = 'paper'
  try {
    saState.positions = [{ symbol: 'AAAUSDT', positionSide: 'LONG', positionAmt: '1', entryPrice: '100', markPrice: '100' }]
    saState.algoOrders = []
    saState.setStopCalls = []
    const summary = await stopAudit.runStopAudit()
    assert.strictEqual(summary.repairEnabled, false)
    assert.strictEqual(saState.setStopCalls.length, 0)
    assert.strictEqual(summary.final.missing, 1)
  } finally {
    process.env.TRADING_MODE = previous || 'live'
  }
})

test('紧急止损价：2×ATR 且距离限制在 1%~15% 内', () => {
  const rows = buildAuditKlines()
  const long = stopAudit.computeEmergencyStopPrice({ positionSide: 'LONG', markPrice: 100, positionAmt: 1 }, rows)
  assert.ok(long.stopPrice < 100 && long.stopPrice >= 85, `long stop=${long.stopPrice}`)
  const short = stopAudit.computeEmergencyStopPrice({ positionSide: 'SHORT', markPrice: 100, positionAmt: -1 }, rows)
  assert.ok(short.stopPrice > 100 && short.stopPrice <= 115, `short stop=${short.stopPrice}`)
})

// ================= 6. 定时下单：风险模式限额、缩量、停机 =================
const teState = {
  positions: [],
  orders: [],
  params: {},
  equity: {},
  contractCalls: [],
  preparedArgs: null
}
stubModule('services/binanceContractService.js', {
  contractOrder: async payload => {
    teState.contractCalls.push(payload)
    return { data: { orderId: 123 } }
  },
  getAccountData: async () => ({ positions: teState.positions, totalMarginBalance: '10000', availableBalance: '10000' }),
  getOpenOrders: async () => [],
  getOpenAlgoOrders: async () => teState.orders
})
stubModule('services/tradingParameterService.js', { getTradingParameters: async () => teState.params })
stubModule('services/systemSettingsService.js', { getSettings: async () => ({ emergency_stop_enabled: false, live_trade_confirm_required: false }) })
stubModule('services/tradeJournalService.js', { getTodaySubmittedNotional: async () => 0 })
stubModule('services/positionStateService.js', {
  getOpenPositions: async () => teState.positions,
  getEquityAmount: async () => teState.equity
})
stubModule('services/strategyEngineService.js', {
  getPreparingOrders: async (...args) => { teState.preparedArgs = args; return teState.orders },
  getAllExchangeInfo: async () => Array.from({ length: 24 }, (_, i) => ({ symbol: `S${i}USDT`, status: 'TRADING' }))
})
const execution = loadFresh('services/tradeExecutionService.js')

function baseRiskParams(overrides = {}) {
  return {
    min_order_notional: 5,
    max_add_order_ratio: 1,
    single_order_notional_limit: 200,
    daily_order_notional_limit: 2000,
    max_position_notional_limit: 1000,
    risk_budget_enabled: true,
    risk_per_trade_pct: 0.005,
    max_open_positions: 2,
    max_portfolio_heat_pct: 0.10,
    max_gross_leverage: 1.5,
    max_single_order_notional_pct: 0.15,
    max_symbol_notional_pct: 0.20,
    max_daily_order_notional_pct: 1.0,
    drawdown_half_at_pct: 0.15,
    drawdown_stop_at_pct: 0.20,
    missing_stop_risk_pct: 0.10,
    ...overrides
  }
}

function candidate(symbol = 'NEWUSDT', overrides = {}) {
  return {
    symbol,
    isOne: true,
    quantity: '10',
    closePrice: 100,
    currentPrice: 100,
    stopPrice: 90,
    leverage: 2,
    minQty: '0.01',
    maxQty: '100000',
    stepSize: '0.01',
    notional: 5,
    quantityPrecision: 2,
    pricePrecision: 2,
    ...overrides
  }
}

function resetTeState(overrides = {}) {
  teState.positions = [{ symbol: 'OLDUSDT', positionSide: 'LONG', positionAmt: '98', entryPrice: '100', markPrice: '100', notional: '9800' }]
  teState.orders = [{
    algoId: 1, symbol: 'OLDUSDT', positionSide: 'LONG', side: 'SELL', orderType: 'STOP_MARKET', closePosition: true, triggerPrice: '90'
  }]
  teState.params = baseRiskParams(overrides.params || {})
  teState.equity = {
    num: 2500,
    equity: 10000,
    peak: 11000,
    drawdown: 0.0909,
    riskState: 'normal',
    riskPerTrade: 50,
    withdrawalAmplitude: '0.091',
    ...(overrides.equity || {})
  }
  teState.contractCalls = []
  teState.preparedArgs = null
  teState.orders = overrides.orders || teState.orders
  if (overrides.positions) teState.positions = overrides.positions
}

test('风险模式：组合 heat 只剩 20 时，新开仓请求 100 风险缩量到 20，数量 10→2', async () => {
  resetTeState()
  // getPreparingOrders 返回候选；旧止损通过单独的 oldStop 传入 openAlgoOrders。
  const oldStop = [{
    algoId: 1, symbol: 'OLDUSDT', positionSide: 'LONG', side: 'SELL', orderType: 'STOP_MARKET', closePosition: true, triggerPrice: '90'
  }]
  teState.orders = [candidate('NEWUSDT')]
  stubModule('services/binanceContractService.js', {
    contractOrder: async payload => { teState.contractCalls.push(payload); return { data: { orderId: 123 } } },
    getAccountData: async () => ({ positions: teState.positions, totalMarginBalance: '10000', availableBalance: '10000' }),
    getOpenOrders: async () => [],
    getOpenAlgoOrders: async () => oldStop
  })
  stubModule('services/strategyEngineService.js', {
    getPreparingOrders: async () => teState.orders,
    getAllExchangeInfo: async () => Array.from({ length: 24 }, (_, i) => ({ symbol: `S${i}USDT`, status: 'TRADING' }))
  })
  const exec = loadFresh('services/tradeExecutionService.js')
  await exec.executeScheduledOrders()
  assert.strictEqual(teState.contractCalls.length, 1)
  assert.strictEqual(Number(teState.contractCalls[0].quantity), 2)
  assert.ok(Math.abs(teState.contractCalls[0].notional - 200) < 1e-6)
})

test('风险模式：已达到最大持仓数时，新开仓被跳过', async () => {
  resetTeState({ params: { max_open_positions: 1 } })
  const oldStop = [{
    algoId: 1, symbol: 'OLDUSDT', positionSide: 'LONG', side: 'SELL', orderType: 'STOP_MARKET', closePosition: true, triggerPrice: '90'
  }]
  teState.orders = [candidate('NEWUSDT')]
  stubModule('services/binanceContractService.js', {
    contractOrder: async payload => { teState.contractCalls.push(payload); return { data: { orderId: 123 } } },
    getAccountData: async () => ({ positions: teState.positions, totalMarginBalance: '10000', availableBalance: '10000' }),
    getOpenOrders: async () => [],
    getOpenAlgoOrders: async () => oldStop
  })
  stubModule('services/strategyEngineService.js', {
    getPreparingOrders: async () => teState.orders,
    getAllExchangeInfo: async () => Array.from({ length: 24 }, (_, i) => ({ symbol: `S${i}USDT`, status: 'TRADING' }))
  })
  const exec = loadFresh('services/tradeExecutionService.js')
  await exec.executeScheduledOrders()
  assert.strictEqual(teState.contractCalls.length, 0)
})

test('风险模式：回撤达 stop 阈值时整轮不获取候选/不下单', async () => {
  resetTeState({ equity: { riskState: 'stopped', riskPerTrade: 0, num: 0, drawdown: 0.22 } })
  let prepared = 0
  stubModule('services/binanceContractService.js', {
    contractOrder: async payload => { teState.contractCalls.push(payload); return { data: { orderId: 123 } } },
    getAccountData: async () => ({ positions: teState.positions, totalMarginBalance: '7800', availableBalance: '7800' }),
    getOpenOrders: async () => [],
    getOpenAlgoOrders: async () => []
  })
  stubModule('services/strategyEngineService.js', {
    getPreparingOrders: async () => { prepared += 1; return [candidate('NEWUSDT')] },
    getAllExchangeInfo: async () => []
  })
  const exec = loadFresh('services/tradeExecutionService.js')
  await exec.executeScheduledOrders()
  assert.strictEqual(prepared, 0)
  assert.strictEqual(teState.contractCalls.length, 0)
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
