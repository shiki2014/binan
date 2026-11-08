/**
 * K 线快照 + 增量抓取 的回归测试（不连网、不连库）
 *
 * 核心不变量：快照(已收盘) + 增量 2 根 拼接后，必须与"一次拉 42 根"完全等价；
 * 任何校验不通过都必须回退到全量抓取，绝不使用半截数据。
 *
 * 运行：cd binan && npm run test:snapshot
 */
const assert = require('assert')
const path = require('path')

const DAY = 24 * 60 * 60 * 1000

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

// ---------- 合成日线 ----------
const BASE = Date.UTC(2026, 0, 1)
function buildSeries(count) {
  return Array.from({ length: count }, (_, index) => {
    const openTime = BASE + index * DAY
    const closeTime = openTime + DAY - 1
    const close = 100 + index * 0.5
    return [
      openTime,
      String(close - 0.2),
      String(close + 1.1),
      String(close - 1.1),
      String(close),
      '123.45',
      closeTime,
      '4567.8',
      String(300 + index)
    ]
  })
}
const SERIES = buildSeries(80)
// 模拟 07:00：第 53 根还有 30 分钟收盘；模拟 08:00：再过 1 小时，第 53 根已收盘、第 54 根刚开盘
const NOW = SERIES[52][0] + DAY - 30 * 60 * 1000
const FETCH_NOW = NOW + 60 * 60 * 1000

// 与真实时间对齐的一组数据（集成用例需要快照未过期）
const REAL_NOW = Date.now()
const REAL_BASE = REAL_NOW - 60 * DAY
const REAL_SERIES = Array.from({ length: 62 }, (_, index) => {
  const openTime = REAL_BASE + index * DAY
  const closeTime = openTime + DAY - 1
  const close = 100 + index * 0.5
  return [
    openTime,
    String(close - 0.2),
    String(close + 1.1),
    String(close - 1.1),
    String(close),
    '123.45',
    closeTime,
    '4567.8',
    String(300 + index)
  ]
})

const klineSnapshot = require('../services/klineSnapshotService')

// ================= 1. 快照构建 =================
test('快照：只保留已收盘 K 线，最多 41 根', () => {
  klineSnapshot.clear()
  const built = klineSnapshot.buildSnapshot('AAAUSDT', SERIES.slice(0, 53), NOW)
  assert.strictEqual(built, true)
  const entry = klineSnapshot.getSnapshot('AAAUSDT', NOW)
  assert.strictEqual(entry.rows.length, 41, '应保留最后 41 根已收盘')
  const lastOpenTime = entry.rows[entry.rows.length - 1][0]
  assert.ok(lastOpenTime < NOW, '最后一根必须是已收盘')
  assert.ok(entry.rows.every(row => row[6] <= NOW), '不得包含进行中的 K 线')
})

test('快照：不足 2 根已收盘时不建快照', () => {
  klineSnapshot.clear()
  assert.strictEqual(klineSnapshot.buildSnapshot('BBBUSDT', SERIES.slice(0, 1), NOW), false)
})

test('快照：超过有效期后不可用', () => {
  klineSnapshot.clear()
  klineSnapshot.buildSnapshot('CCCUSDT', SERIES.slice(0, 53), NOW)
  assert.ok(klineSnapshot.getSnapshot('CCCUSDT', NOW + 60 * 1000))
  assert.strictEqual(klineSnapshot.getSnapshot('CCCUSDT', NOW + klineSnapshot.MAX_SNAPSHOT_AGE_MS + 1000), null)
})

// ================= 2. 拼接等价性 =================
test('拼接：快照 + 2 根增量 与 全量 42 根逐字段一致', () => {
  klineSnapshot.clear()
  const snapshotRows = SERIES.slice(0, 53) // 含进行中的第 53 根
  klineSnapshot.buildSnapshot('DDDUSDT', snapshotRows, NOW)
  const latestRows = SERIES.slice(52, 54) // 刚收盘的第 53 根 + 新开的第 54 根
  const merged = klineSnapshot.mergeIncrementalRows('DDDUSDT', latestRows, FETCH_NOW)
  const full = SERIES.slice(0, 54).slice(-42)
  assert.ok(merged, '拼接应成功')
  assert.strictEqual(merged.length, full.length)
  for (let i = 0; i < full.length; i++) {
    for (let j = 0; j < 9; j++) {
      assert.strictEqual(Number(merged[i][j]), Number(full[i][j]), `第 ${i} 行第 ${j} 列不一致`)
    }
  }
})

test('拼接：缺少快照时返回 null（调用方回退全量）', () => {
  klineSnapshot.clear()
  assert.strictEqual(klineSnapshot.mergeIncrementalRows('NOPEUSDT', SERIES.slice(52, 54), FETCH_NOW), null)
})

test('拼接：增量不足 2 根时返回 null', () => {
  klineSnapshot.clear()
  klineSnapshot.buildSnapshot('EEEUSDT', SERIES.slice(0, 53), NOW)
  assert.strictEqual(klineSnapshot.mergeIncrementalRows('EEEUSDT', SERIES.slice(52, 53), FETCH_NOW), null)
})

test('拼接：与快照不连续（缺口>2天）时返回 null', () => {
  klineSnapshot.clear()
  klineSnapshot.buildSnapshot('FFFUSDT', SERIES.slice(0, 53), NOW)
  const farRows = SERIES.slice(60, 62)
  assert.strictEqual(klineSnapshot.mergeIncrementalRows('FFFUSDT', farRows, FETCH_NOW), null)
})

test('拼接：增量早于快照（乱序）时返回 null', () => {
  klineSnapshot.clear()
  klineSnapshot.buildSnapshot('GGGUSDT', SERIES.slice(0, 53), NOW)
  assert.strictEqual(klineSnapshot.mergeIncrementalRows('GGGUSDT', SERIES.slice(20, 22), FETCH_NOW), null)
})

test('开关：KLINE_INCREMENTAL_FETCH_ENABLED=0 时关闭', () => {
  const original = process.env.KLINE_INCREMENTAL_FETCH_ENABLED
  try {
    process.env.KLINE_INCREMENTAL_FETCH_ENABLED = '0'
    assert.strictEqual(klineSnapshot.isIncrementalEnabled(), false)
    process.env.KLINE_INCREMENTAL_FETCH_ENABLED = '1'
    assert.strictEqual(klineSnapshot.isIncrementalEnabled(), true)
  } finally {
    if (original === undefined) delete process.env.KLINE_INCREMENTAL_FETCH_ENABLED
    else process.env.KLINE_INCREMENTAL_FETCH_ENABLED = original
  }
})

// ================= 3. getAllKlines 集成 =================
const fetchCalls = []
const market = { klinesHandler: null }
stubModule('services/binanceContractService.js', {
  getKlines: async (symbol, limit) => {
    fetchCalls.push({ symbol, limit })
    return { data: market.klinesHandler(symbol, limit) }
  }
})
stubModule('services/runtimeDataService.js', {
  LIST_TYPES: { BLACK: 'blacklist', WHITE: 'whitelist' },
  getExchangeSymbolsSync: () => [{ symbol: 'HHHUSDT', status: 'TRADING', quantityPrecision: 3, pricePrecision: 2, filters: [] }],
  getIndicatorMapSync: () => ({}),
  getSymbolListSync: () => [],
  STATE_KEYS: { EQUITY_PEAK: 'equity_peak' }
})

const strategyEngine = require('../services/strategyEngineService')

function resetFetch() {
  fetchCalls.length = 0
  market.klinesHandler = (symbol, limit) => {
    if (limit === 2) return REAL_SERIES.slice(60, 62)
    return REAL_SERIES.slice(-42)
  }
}

test('getAllKlines：有快照时只拉 2 根，结果与全量一致', async () => {
  klineSnapshot.clear()
  klineSnapshot.buildSnapshot('HHHUSDT', REAL_SERIES.slice(0, 61), REAL_NOW)
  resetFetch()
  const data = await strategyEngine.getAllKlines()
  assert.deepStrictEqual(fetchCalls.map(item => item.limit), [2], '有快照时只应拉 2 根')
  assert.strictEqual(data.length, 1)
  const full = strategyEngine.klinesInit('HHHUSDT', REAL_SERIES.slice(-42))
  assert.strictEqual(data[0].closePrice, full.closePrice)
  assert.strictEqual(data[0].highestPoint, full.highestPoint)
  assert.strictEqual(data[0].lowestPoint, full.lowestPoint)
  assert.strictEqual(data[0].ATR, full.ATR)
})

test('getAllKlines：无快照时拉 42 根', async () => {
  klineSnapshot.clear()
  resetFetch()
  const data = await strategyEngine.getAllKlines()
  assert.deepStrictEqual(fetchCalls.map(item => item.limit), [42])
  assert.strictEqual(data.length, 1)
})

test('getAllKlines：快照拼接失败时回退到 42 根', async () => {
  klineSnapshot.clear()
  klineSnapshot.buildSnapshot('HHHUSDT', REAL_SERIES.slice(0, 61), REAL_NOW)
  fetchCalls.length = 0
  market.klinesHandler = (symbol, limit) => {
    if (limit === 2) return REAL_SERIES.slice(20, 22) // 与快照不连续，拼接会被拒绝
    return REAL_SERIES.slice(-42)
  }
  const data = await strategyEngine.getAllKlines()
  assert.deepStrictEqual(fetchCalls.map(item => item.limit), [2, 42], '应先尝试增量再回退全量')
  assert.strictEqual(data.length, 1)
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
