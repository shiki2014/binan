/**
 * 保证金趋势长期化：聚合分桶与分层查询测试（不连网、不连库）
 *
 * 覆盖：
 * 1. 分桶按交易时区对齐（小时 / 本地日）
 * 2. 折叠规则：桶内取最后一条数值 + 保证金 min/max + 样本数
 * 3. raw→hour→day 两级聚合，写入是幂等 upsert
 * 4. 趋势查询按时间远近选择数据源：近 30 天原始、30~365 天小时、更早的日聚合
 *
 * 运行：cd binan && npm run test:rollup
 */
const assert = require('assert')
const path = require('path')

process.env.TRADING_TIMEZONE = 'Asia/Shanghai'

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

// ---------- dbClient 桩 ----------
const db = {
  allCalls: [],
  allHandler: async () => [],
  getHandler: async () => null,
  writes: []
}
const executeStub = async (sql, params) => {
  db.writes.push({ sql, params })
  return { lastID: db.writes.length, changes: 1 }
}
const dbStub = {
  execute: executeStub,
  run: executeStub,
  queryOne: async (sql, params) => db.getHandler(sql, params),
  get: async (sql, params) => db.getHandler(sql, params),
  queryAll: async (sql, params) => {
    db.allCalls.push({ sql, params })
    return db.allHandler(sql, params)
  },
  all: async (sql, params) => {
    db.allCalls.push({ sql, params })
    return db.allHandler(sql, params)
  },
  withTransaction: async work => work({ execute: executeStub, queryOne: dbStub.queryOne, queryAll: dbStub.queryAll })
}
stubModule('core/dbClient.js', dbStub)

const timeUtils = require('../utils/timeUtils')
const { foldRows, rollupRawToHourly, rollupHourlyToDaily } = require('../services/snapshotRollupService')
const { getSnapshotTrend } = require('../services/systemMonitorService')

function resetDb() {
  db.allCalls = []
  db.writes = []
  db.allHandler = async () => []
  db.getHandler = async () => null
}

function snapshotRow(createdAt, marginBalance, extra = {}) {
  return {
    created_at: createdAt,
    wallet_balance: 1000,
    unrealized_pnl: 10,
    margin_balance: marginBalance,
    open_positions: 3,
    position_notional: 500,
    risk_ratio: 0.5,
    ...extra
  }
}

// ================= 1. 分桶对齐 =================
test('分桶：小时按交易时区整点对齐', () => {
  // UTC 13:25 = 北京 21:25
  assert.strictEqual(timeUtils.getBucketStart(new Date('2026-11-06T13:25:41Z'), 'hour'), '2026-11-06 13:00:00')
})

test('分桶：日桶按本地日对齐（UTC 16:00 = 北京 00:00）', () => {
  assert.strictEqual(timeUtils.getBucketStart(new Date('2026-11-06T13:25:41Z'), 'day'), '2026-11-05 16:00:00')
  assert.strictEqual(timeUtils.getBucketStart(new Date('2026-11-06T16:00:00Z'), 'day'), '2026-11-06 16:00:00')
  assert.strictEqual(timeUtils.getBucketStart(new Date('2026-11-06T23:59:59Z'), 'day'), '2026-11-06 16:00:00')
})

// ================= 2. 折叠规则 =================
test('折叠：小时内取最后一条数值，并保留 min/max 与样本数', () => {
  const buckets = foldRows([
    snapshotRow('2026-11-06 13:05:00', 100),
    snapshotRow('2026-11-06 13:25:00', 120),
    snapshotRow('2026-11-06 13:55:00', 90)
  ], 'hour')
  assert.strictEqual(buckets.size, 1)
  const bucket = buckets.get('2026-11-06 13:00:00')
  assert.strictEqual(bucket.marginBalance, 90, '取桶内最后一条')
  assert.strictEqual(bucket.marginMin, 90)
  assert.strictEqual(bucket.marginMax, 120)
  assert.strictEqual(bucket.sampleCount, 3)
})

test('折叠：本地日边界两侧的数据进入不同日桶', () => {
  const buckets = foldRows([
    snapshotRow('2026-11-06 15:55:00', 100), // 北京 11-06 23:55
    snapshotRow('2026-11-06 16:05:00', 200)  // 北京 11-07 00:05
  ], 'day')
  assert.deepStrictEqual(Array.from(buckets.keys()).sort(), ['2026-11-05 16:00:00', '2026-11-06 16:00:00'])
  assert.strictEqual(buckets.get('2026-11-05 16:00:00').marginBalance, 100)
  assert.strictEqual(buckets.get('2026-11-06 16:00:00').marginBalance, 200)
})

test('折叠：小时聚合成日桶时沿用 min/max，不重复放大样本', () => {
  const buckets = foldRows([
    { created_at: '2026-11-05 16:00:00', margin_balance: 100, margin_balance_min: 80, margin_balance_max: 120, sample_count: 12 },
    { created_at: '2026-11-05 17:00:00', margin_balance: 90, margin_balance_min: 70, margin_balance_max: 95, sample_count: 12 }
  ], 'day')
  assert.strictEqual(buckets.size, 1)
  const bucket = buckets.get('2026-11-05 16:00:00')
  assert.strictEqual(bucket.marginBalance, 90)
  assert.strictEqual(bucket.marginMin, 70)
  assert.strictEqual(bucket.marginMax, 120)
  assert.strictEqual(bucket.sampleCount, 24)
})

// ================= 3. 聚合写入 =================
test('聚合：raw→hour 写入幂等 upsert', async () => {
  resetDb()
  db.allHandler = async sql => {
    if (sql.includes('FROM account_snapshots')) {
      return [snapshotRow('2026-11-06 13:05:00', 100), snapshotRow('2026-11-06 13:35:00', 110)]
    }
    return []
  }
  const count = await rollupRawToHourly({ nowMs: new Date('2026-11-06T14:00:00Z').getTime(), lookbackDays: 2 })
  assert.strictEqual(count, 1)
  assert.strictEqual(db.writes.length, 1)
  assert.ok(db.writes[0].sql.includes('ON CONFLICT(bucket_type, bucket_start) DO UPDATE'), '必须是幂等 upsert')
  assert.strictEqual(db.writes[0].params[0], 'hour')
  assert.strictEqual(db.writes[0].params[1], '2026-11-06 13:00:00')
})

test('聚合：hour→day 只写已经走完的本地日', async () => {
  resetDb()
  db.getHandler = async () => ({ min_start: '2026-11-01 16:00:00' })
  db.allHandler = async sql => {
    if (sql.includes('FROM account_snapshot_rollups')) {
      // 北京 11-06 23:00 与 11-07 00:00（UTC 15:00 / 16:00）
      return [
        { created_at: '2026-11-06 15:00:00', margin_balance: 100, margin_balance_min: 90, margin_balance_max: 110, sample_count: 12 },
        { created_at: '2026-11-06 16:00:00', margin_balance: 200, margin_balance_min: 190, margin_balance_max: 210, sample_count: 12 }
      ]
    }
    return []
  }
  const count = await rollupHourlyToDaily({ nowMs: new Date('2026-11-07T02:00:00Z').getTime() })
  assert.strictEqual(count, 2, '应写入两个日桶（11-06 与 11-07 各自的本地日）')
  const dayWrites = db.writes.filter(item => item.params[0] === 'day')
  assert.strictEqual(dayWrites.length, 2)
})

// ================= 4. 趋势分层取数 =================
test('趋势：近 7 天只查原始表', async () => {
  resetDb()
  db.allHandler = async () => [snapshotRow('2026-11-06 13:00:00', 100)]
  await getSnapshotTrend({ range: '7d', maxPoints: 100 })
  const tables = db.allCalls.map(item => item.sql)
  assert.ok(tables.every(sql => sql.includes('FROM account_snapshots')), `近 7 天不应查聚合表: ${tables.join(' | ')}`)
})

test('趋势：近 1 年会同时查小时聚合与原始表', async () => {
  resetDb()
  db.allHandler = async () => [snapshotRow('2026-11-06 13:00:00', 100)]
  await getSnapshotTrend({ range: '1y', maxPoints: 100 })
  const rollupCalls = db.allCalls.filter(item => item.sql.includes('account_snapshot_rollups'))
  const rawCalls = db.allCalls.filter(item => item.sql.includes('FROM account_snapshots'))
  assert.ok(rollupCalls.some(item => item.params[0] === 'hour'), '应查询小时聚合')
  assert.ok(rawCalls.length >= 1, '近 30 天仍应查原始表')
})

test('趋势：全部范围在无聚合数据时退回原始表（向后兼容）', async () => {
  resetDb()
  db.getHandler = async () => ({ min_start: '2026-10-07 13:16:02' })
  db.allHandler = async sql => {
    if (sql.includes('FROM account_snapshots')) return [snapshotRow('2026-11-06 13:00:00', 100)]
    return []
  }
  const rows = await getSnapshotTrend({ range: 'all', maxPoints: 100 })
  assert.strictEqual(rows.length, 1)
  assert.ok(db.allCalls.some(item => item.sql.includes('account_snapshot_rollups')), '应尝试查询日聚合')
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
