/**
 * P0 07:00 品种池预计算 / 08:00 校验 回归测试（不连网、不连库）
 * 运行：node test/p0-universe-precompute.test.js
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

global.logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, trace: () => {}, fatal: () => {} }
global.errorLogger = () => {}

const NOW = new Date('2026-12-19T07:00:00+08:00').getTime()
const OLD = NOW - 365 * 86400000

const state = {
  params: {
    universe_filter_enabled: true,
    universe_exclude_tradfi: true,
    universe_exclude_stablecoins: true,
    universe_min_listing_days: 90,
    universe_min_quote_volume_30d: 10e6,
    universe_max_symbols: 2
  },
  exchangeInfo: [
    { symbol: 'BTCUSDT', contractType: 'PERPETUAL', onboardDate: OLD, baseAsset: 'BTC' },
    { symbol: 'ETHUSDT', contractType: 'PERPETUAL', onboardDate: OLD, baseAsset: 'ETH' },
    { symbol: 'SOLUSDT', contractType: 'PERPETUAL', onboardDate: OLD, baseAsset: 'SOL' },
    { symbol: 'XAUUSDT', contractType: 'TRADIFI_PERPETUAL', onboardDate: OLD, underlyingType: 'COMMODITY', underlyingSubType: ['TradFi'], baseAsset: 'XAU' },
    { symbol: 'USDCUSDT', contractType: 'PERPETUAL', onboardDate: OLD, baseAsset: 'USDC' },
    { symbol: 'NEWUSDT', contractType: 'PERPETUAL', onboardDate: NOW - 10 * 86400000, baseAsset: 'NEW' },
    { symbol: 'THINUSDT', contractType: 'PERPETUAL', onboardDate: OLD, baseAsset: 'THIN' }
  ],
  snapshots: new Map(),
  runtime: {}
}

function makeRows(avgQuoteVolume) {
  return Array.from({ length: 35 }, (_, i) => {
    const openTime = NOW - (35 - i) * 86400000
    const closeTime = openTime + 86400000 - 1
    return [openTime, '100', '102', '98', '100', '1000', closeTime, String(avgQuoteVolume), '500']
  })
}

function resetUniverse() {
  state.params = {
    universe_filter_enabled: true,
    universe_exclude_tradfi: true,
    universe_exclude_stablecoins: true,
    universe_min_listing_days: 90,
    universe_min_quote_volume_30d: 10e6,
    universe_max_symbols: 2
  }
  state.snapshots = new Map([
    ['BTCUSDT', makeRows(100e6)],
    ['ETHUSDT', makeRows(80e6)],
    ['SOLUSDT', makeRows(60e6)],
    ['XAUUSDT', makeRows(500e6)],
    ['USDCUSDT', makeRows(400e6)],
    ['NEWUSDT', makeRows(500e6)],
    ['THINUSDT', makeRows(1e6)]
  ])
  state.runtime = {}
}

resetUniverse()

stubModule('services/tradingParameterService.js', {
  getTradingParameters: async () => state.params,
  getTradingParameterValue: async () => 0.001
})
stubModule('services/runtimeDataService.js', {
  LIST_TYPES: { BLACK: 'blacklist', WHITE: 'whitelist' },
  STATE_KEYS: { EQUITY_PEAK: 'equity_peak' },
  getExchangeSymbolsSync: () => state.exchangeInfo,
  getIndicatorMapSync: () => ({}),
  getSymbolListSync: () => [],
  getRuntimeStateSync: (key, fallback = null) => (Object.prototype.hasOwnProperty.call(state.runtime, key) ? state.runtime[key] : fallback),
  setRuntimeState: async (key, value) => {
    state.runtime[key] = value
    return value
  },
  replaceExchangeSymbols: async () => {},
  upsertSymbolIndicators: async () => {},
  replaceSymbolList: async () => {}
})
stubModule('services/klineSnapshotService.js', {
  getSnapshot: symbol => (state.snapshots.has(symbol) ? { rows: state.snapshots.get(symbol), builtAt: NOW } : null),
  isIncrementalEnabled: () => false,
  buildSnapshot: () => true,
  clear: () => {},
  getStats: () => ({ symbols: state.snapshots.size }),
  mergeIncrementalRows: () => null
})
stubModule('services/binanceContractService.js', {
  getKlines: async () => ({ data: [] })
})

const universe = require('../services/universeService')

test('交易日键：CST 07:00 与 08:00 属于同一交易日', () => {
  assert.strictEqual(
    universe.getTradingDateKey(new Date('2026-12-19T07:00:00+08:00')),
    '2026-12-19'
  )
  assert.strictEqual(
    universe.getTradingDateKey(new Date('2026-12-19T08:00:00+08:00')),
    '2026-12-19'
  )
  assert.strictEqual(
    universe.getTradingDateKey(new Date('2026-12-18T23:00:00Z')),
    '2026-12-19'
  )
})

test('07:00 预计算：复用快照成交额，得到 top2、剔除 TradFi/稳定币/新上市/低流动', async () => {
  resetUniverse()
  const snapshot = await universe.refreshUniverseSnapshot({
    exchangeInfo: state.exchangeInfo,
    params: state.params,
    now: NOW
  })
  assert.strictEqual(snapshot.complete, true, JSON.stringify(snapshot.meta))
  assert.strictEqual(snapshot.reason, 'OK')
  assert.strictEqual(snapshot.tradingDate, '2026-12-19')
  assert.deepStrictEqual(snapshot.symbols.map(item => item.symbol), ['BTCUSDT', 'ETHUSDT'])
  assert.strictEqual(snapshot.meta.droppedTradFi, 1)
  assert.strictEqual(snapshot.meta.droppedStablecoin, 1)
  assert.strictEqual(snapshot.meta.droppedListing, 1)
  assert.strictEqual(snapshot.meta.droppedLiquidity, 1)
  assert.strictEqual(state.runtime.universe_daily.complete, true)
  assert.strictEqual(snapshot.symbols[0].avgQuoteVolume30d, 100e6)
})

test('08:00 校验：同交易日+同参数才可用；参数变化或跨日立即失效', async () => {
  resetUniverse()
  await universe.refreshUniverseSnapshot({ exchangeInfo: state.exchangeInfo, params: state.params, now: NOW })
  assert.ok(universe.getValidUniverseSnapshot({ params: state.params, now: NOW }))

  const changed = { ...state.params, universe_max_symbols: 3 }
  assert.strictEqual(universe.getValidUniverseSnapshot({ params: changed, now: NOW }), null, '参数变了，旧快照不能用')

  assert.strictEqual(universe.getValidUniverseSnapshot({ params: state.params, now: NOW + 2 * 86400000 }), null, '跨日后旧快照不能用')
})

test('07:00 覆盖不全：标记 complete=false，08:00 不使用（应回退全市场）', async () => {
  resetUniverse()
  state.snapshots.delete('THINUSDT') // 一个上市≥90天的可交易品种没有快照
  const snapshot = await universe.refreshUniverseSnapshot({
    exchangeInfo: state.exchangeInfo,
    params: state.params,
    now: NOW
  })
  assert.strictEqual(snapshot.complete, false)
  assert.strictEqual(snapshot.reason, 'INCOMPLETE_SNAPSHOT_COVERAGE')
  assert.ok(snapshot.meta.missingEligible > 0 || snapshot.meta.missingAgeEligible > 0)
  assert.strictEqual(universe.getValidUniverseSnapshot({ params: state.params, now: NOW }), null)
})

test('品种池过滤已关闭时不生成可用快照', async () => {
  resetUniverse()
  state.params.universe_filter_enabled = false
  const snapshot = await universe.refreshUniverseSnapshot({ exchangeInfo: state.exchangeInfo, params: state.params, now: NOW })
  assert.strictEqual(snapshot.enabled, false)
  assert.strictEqual(snapshot.complete, false)
  state.params.universe_filter_enabled = true
  assert.strictEqual(universe.getValidUniverseSnapshot({ params: state.params, now: NOW }), null)
})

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
