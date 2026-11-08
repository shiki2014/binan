/**
 * 指标落库字段归一 + 交易时区日界 的回归测试（不连网、不连库）
 *
 * 覆盖第 3 批修复：
 * 1. upsertSymbolIndicators 同时接受 { ATR, vol } 与 { atr, volatility }，
 *    并保证 null / 空串不会写成 0（0 会污染 ATR，进而放大仓位）
 * 2. startOfToday 按 TRADING_TIMEZONE 计算业务日界，而不是按本机时区凑出来的 UTC 时刻
 * 3. 当日额度（getTodaySubmittedNotional）确实使用新的日界
 *
 * 运行：cd binan && npm run test:dayboundary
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

// ---------- 全局桩 ----------
const warns = []
global.logger = {
  info: () => {},
  warn: (message, detail) => warns.push({ message, detail }),
  error: () => {},
  debug: () => {},
  trace: () => {},
  fatal: () => {}
}
global.errorLogger = () => {}

// ---------- 数据库桩 ----------
const captured = { execute: [], get: [], all: [], queryAll: [] }
const dbStub = {
  execute: async (sql, params) => {
    captured.execute.push({ sql, params })
    return { changes: 1 }
  },
  run: async (sql, params) => {
    captured.execute.push({ sql, params })
    return { changes: 1 }
  },
  queryOne: async (sql, params) => {
    captured.get.push({ sql, params })
    return null
  },
  queryAll: async (sql, params) => {
    captured.queryAll.push({ sql, params })
    return []
  },
  get: async (sql, params) => {
    captured.get.push({ sql, params })
    return { total_notional: 0 }
  },
  all: async (sql, params) => {
    captured.all.push({ sql, params })
    return []
  },
  withTransaction: async work => work({ execute: dbStub.execute, queryOne: dbStub.queryOne, queryAll: dbStub.queryAll })
}
stubModule('core/dbClient.js', dbStub)

const timeUtils = require('../utils/timeUtils')
const { startOfToday, getTradingTimeZone } = timeUtils
const { upsertSymbolIndicators } = require('../services/runtimeDataService')
const { getTodaySubmittedNotional } = require('../services/tradeJournalService')

// ================= 1. 业务日界 =================
test('日界：Asia/Shanghai 下取本地 00:00 对应的 UTC 时刻', () => {
  const value = startOfToday(new Date('2026-11-05T21:30:00+08:00'), 'Asia/Shanghai')
  assert.strictEqual(value, '2026-11-04 16:00:00')
})

test('日界：上海凌晨仍归属当天（不会跨到前一天）', () => {
  const value = startOfToday(new Date('2026-11-05T00:10:00+08:00'), 'Asia/Shanghai')
  assert.strictEqual(value, '2026-11-04 16:00:00')
})

test('日界：UTC 时区下就是当天零点', () => {
  const value = startOfToday(new Date('2026-11-05T21:30:00Z'), 'UTC')
  assert.strictEqual(value, '2026-11-05 00:00:00')
})

test('日界：夏令时切换日按当天真实偏移计算', () => {
  assert.strictEqual(startOfToday(new Date('2026-03-08T12:00:00Z'), 'America/New_York'), '2026-03-08 05:00:00')
  assert.strictEqual(startOfToday(new Date('2026-11-01T12:00:00Z'), 'America/New_York'), '2026-11-01 04:00:00')
})

test('日界：默认使用 TRADING_TIMEZONE 配置', () => {
  const original = process.env.TRADING_TIMEZONE
  try {
    process.env.TRADING_TIMEZONE = 'UTC'
    assert.strictEqual(getTradingTimeZone(), 'UTC')
    assert.strictEqual(startOfToday(new Date('2026-11-05T21:30:00Z')), '2026-11-05 00:00:00')
    delete process.env.TRADING_TIMEZONE
    assert.strictEqual(getTradingTimeZone(), 'Asia/Shanghai')
  } finally {
    if (original === undefined) delete process.env.TRADING_TIMEZONE
    else process.env.TRADING_TIMEZONE = original
  }
})

test('日界：非法时区不抛异常，退回本机日界', () => {
  const value = startOfToday(new Date('2026-11-05T21:30:00+08:00'), 'Not/AZone')
  assert.ok(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value), `返回值格式异常: ${value}`)
})

test('日界：当日额度查询使用新的日界作为截止时间', async () => {
  const original = process.env.TRADING_TIMEZONE
  try {
    process.env.TRADING_TIMEZONE = 'Asia/Shanghai'
    captured.get.length = 0
    await getTodaySubmittedNotional(['pending'])
    const cutoff = captured.get[0].params[0]
    assert.strictEqual(cutoff, startOfToday(new Date(), 'Asia/Shanghai'))
    assert.ok(/ 16:00:00$/.test(cutoff), `上海时区日界应为 UTC 16:00，实际: ${cutoff}`)
    const cutoffMs = new Date(cutoff.replace(' ', 'T') + 'Z').getTime()
    assert.ok(cutoffMs <= Date.now(), '日界不能晚于当前时间')
    assert.ok(cutoffMs > Date.now() - 48 * 3600 * 1000, '日界不应早于 48 小时')
  } finally {
    if (original === undefined) delete process.env.TRADING_TIMEZONE
    else process.env.TRADING_TIMEZONE = original
  }
})

// ================= 2. 指标字段归一 =================
function lastIndicatorParams() {
  const row = captured.execute[captured.execute.length - 1]
  return row && row.params
}

test('指标：接受 getOneIndex 的大驼峰输出（ATR / vol），不再写成 NULL', async () => {
  captured.execute.length = 0
  warns.length = 0
  await upsertSymbolIndicators({ BTCUSDT: { ATR: 9.9, vol: 0.2, trendOscillation: 3, averageAmplitude: 4.5 } })
  const params = lastIndicatorParams()
  assert.strictEqual(params[0], 'BTCUSDT')
  assert.strictEqual(params[1], 9.9, 'atr 应写入 9.9')
  assert.strictEqual(params[2], 0.2, 'volatility 应写入 0.2')
  assert.strictEqual(params[3], 3)
  assert.strictEqual(params[4], 4.5)
  assert.strictEqual(warns.length, 0, '字段齐全时不应告警')
})

test('指标：标准小驼峰同样生效（大小写两种入口都兼容）', async () => {
  captured.execute.length = 0
  warns.length = 0
  await upsertSymbolIndicators({ ETHUSDT: { atr: 1.5, volatility: 0.3 } })
  const params = lastIndicatorParams()
  assert.strictEqual(params[1], 1.5)
  assert.strictEqual(params[2], 0.3)
  assert.strictEqual(warns.length, 0)
})

test('指标：null / 空串写 NULL 而不是 0（0 会污染 ATR）', async () => {
  captured.execute.length = 0
  warns.length = 0
  await upsertSymbolIndicators({ XRPUSDT: { atr: null, volatility: '' } })
  const params = lastIndicatorParams()
  assert.strictEqual(params[1], null, 'atr 必须为 null')
  assert.strictEqual(params[2], null, 'volatility 必须为 null')
  assert.strictEqual(warns.length, 1, '缺失字段应有一条汇总告警')
  assert.strictEqual(warns[0].detail.missingAtr, 1)
  assert.strictEqual(warns[0].detail.missingVolatility, 1)
})

test('指标：真实 0 值仍然写入（0 次金叉是有意义的取值）', async () => {
  captured.execute.length = 0
  warns.length = 0
  await upsertSymbolIndicators({ ADAUSDT: { atr: 0.02, vol: 0.1, trendOscillation: 0, averageAmplitude: 0 } })
  const params = lastIndicatorParams()
  assert.strictEqual(params[3], 0)
  assert.strictEqual(params[4], 0)
  assert.strictEqual(params[1], 0.02)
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
