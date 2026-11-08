/**
 * ATR 链路自洽性测试（不连网、不连库）
 *
 * 核心不变量：
 *   ATR(截止昨收) 经一次 (今收TR + 13×ATR)/14 递推
 *   === 直接对"截止今收"的序列重算 ATR
 *
 * 另外覆盖：
 * - 指标只使用已收盘 K 线（不把进行中的那根算进去）
 * - ATR 缺失时返回 null，而不是退化成 0（0 会把止损压到 1/14、杠杆放大十几倍）
 * - 方向由信号决定，不再用 highPrice 推断
 *
 * 运行：cd binan && npm run test:atr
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

// ---------- 合成行情 ----------
const BASE = Date.UTC(2026, 0, 1)
function buildRows(count, { start = 100, drift = 0.3, wobble = 2 } = {}) {
  return Array.from({ length: count }, (_, index) => {
    const openTime = BASE + index * DAY
    const close = start + index * drift + Math.sin(index / 2.5) * wobble
    return [
      openTime,
      String(close - 0.4),
      String(close + 1.3),
      String(close - 1.1),
      String(close),
      '1000',
      openTime + DAY - 1,
      '2000',
      String(100 + index)
    ]
  })
}
function toOhlc(rows) {
  return rows.map(row => ({ high: Number(row[2]), low: Number(row[3]), close: Number(row[4]) }))
}

const mathUtils = require('../utils/mathUtils')
const { calculateATR } = mathUtils

// ---------- 依赖桩（避免 initDatabase） ----------
const market = { klines: [] }
stubModule('services/binanceContractService.js', {
  getKlines: async () => ({ data: market.klines })
})
stubModule('services/runtimeDataService.js', {
  LIST_TYPES: { BLACK: 'blacklist', WHITE: 'whitelist' },
  STATE_KEYS: { EQUITY_PEAK: 'equity_peak' },
  getExchangeSymbolsSync: () => [],
  getIndicatorMapSync: () => ({}),
  getIndicatorValueSync: () => 0,
  getSymbolListSync: () => [],
  getRuntimeStateSync: () => null
})

const strategyEngine = require('../services/strategyEngineService')
const { getATR, getOneIndex, resolveSignalDirection, getPosition } = strategyEngine

// ================= 1. 递推不变量 =================
test('不变量：昨收 ATR + 今收 TR 递推 === 直接重算', () => {
  const rows = buildRows(80)
  for (const cut of [30, 45, 60, 78]) {
    const previousATR = calculateATR(toOhlc(rows.slice(0, cut)), 14)
    const stepped = getATR(toOhlc(rows.slice(0, cut + 1)), 14, 'SYMX', { SYMX: previousATR })
    const recomputed = calculateATR(toOhlc(rows.slice(0, cut + 1)), 14)
    assert.ok(Number.isFinite(stepped), `cut=${cut} 递推结果应为数字`)
    assert.ok(Math.abs(stepped - recomputed) < 1e-9, `cut=${cut} 递推 ${stepped} !== 重算 ${recomputed}`)
  }
})

test('不变量：不同波动率序列同样成立', () => {
  for (const config of [{ drift: 0 }, { drift: 5, wobble: 8 }, { drift: -3, wobble: 0.1 }]) {
    const rows = buildRows(60, config)
    const previousATR = calculateATR(toOhlc(rows.slice(0, 50)), 14)
    const stepped = getATR(toOhlc(rows.slice(0, 51)), 14, 'SYMY', { SYMY: previousATR })
    const recomputed = calculateATR(toOhlc(rows.slice(0, 51)), 14)
    assert.ok(Math.abs(stepped - recomputed) < 1e-9, `${JSON.stringify(config)} 不一致: ${stepped} vs ${recomputed}`)
  }
})

test('ATR：序列不足 period+1 根时返回 null', () => {
  assert.strictEqual(calculateATR(toOhlc(buildRows(14)), 14), null)
  assert.strictEqual(calculateATR(toOhlc(buildRows(15)), 14).toFixed(6).length > 0, true)
})

// ================= 2. 缺失 ATR 不再兜底 0 =================
test('getATR：缺少历史 ATR 时返回 null（不再退化为 0）', () => {
  const rows = toOhlc(buildRows(40))
  assert.strictEqual(getATR(rows.slice(0, 30), 14, 'NOPE', {}), null)
  assert.strictEqual(getATR(rows.slice(0, 30), 14, 'NOPE', { NOPE: 0 }), null)
  assert.strictEqual(getATR(rows.slice(0, 30), 14, 'NOPE', { NOPE: -1 }), null)
  assert.strictEqual(getATR(rows.slice(0, 30), 14, 'NOPE', { NOPE: NaN }), null)
})

test('getATR：数据不足 2 根时返回 null', () => {
  assert.strictEqual(getATR([{ high: 1, low: 1, close: 1 }], 14, 'X', { X: 1 }), null)
})

test('链路：ATR 为 null 时 getPosition 拒绝开仓', () => {
  assert.strictEqual(getPosition(null, 100, 1000, 1, 2, 1, false), null)
  assert.strictEqual(getPosition(0, 100, 1000, 1, 2, 1, false), null)
})

// ================= 3. 指标只用已收盘 K 线 =================
test('getOneIndex：忽略进行中的 K 线', async () => {
  const rows = buildRows(120)
  // 倒数第二根作为"最后已收盘"，最后一根是进行中（closeTime 在未来）
  const closed = rows.slice(0, 119)
  const inProgress = rows[119].slice()
  inProgress[6] = Date.now() + 6 * 60 * 60 * 1000
  market.klines = closed.concat([inProgress])

  const index = await getOneIndex('SYMZUSDT')
  assert.ok(index && typeof index === 'object', '应返回指标对象')

  const expected = calculateATR(toOhlc(closed).slice(-22), 14)
  assert.ok(Math.abs(Number(index.ATR) - expected) < 1e-9, `ATR 应基于已收盘: ${index.ATR} vs ${expected}`)
})

test('getOneIndex：已收盘不足 19 根时返回 0', async () => {
  const rows = buildRows(19) // 18 根已收盘 + 1 根进行中
  const inProgress = rows[18].slice()
  inProgress[6] = Date.now() + 6 * 60 * 60 * 1000
  market.klines = rows.slice(0, 18).concat([inProgress])
  assert.strictEqual(await getOneIndex('TINYUSDT'), 0)
})

// ================= 4. 方向来自信号 =================
test('resolveSignalDirection：做多/做空突破', () => {
  assert.strictEqual(resolveSignalDirection({ closePrice: 110, openPrice: 100, highestPoint: 105, lowestPoint: 90, highPrice: 111 }), 1)
  assert.strictEqual(resolveSignalDirection({ closePrice: 85, openPrice: 95, highestPoint: 105, lowestPoint: 90, highPrice: 96 }), -1)
})

test('resolveSignalDirection：高开暴跌仍是空头（旧逻辑会误判为多）', () => {
  const direction = resolveSignalDirection({ closePrice: 85, openPrice: 95, highestPoint: 105, lowestPoint: 90, highPrice: 120 })
  assert.strictEqual(direction, -1, '高开暴跌必须按信号判为做空')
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
