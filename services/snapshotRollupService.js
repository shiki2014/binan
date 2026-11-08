/**
 * 保证金趋势的长期聚合
 *
 * 三层保留：
 *   raw   account_snapshots（5 分钟粒度）       → 近 30 天
 *   hour  account_snapshot_rollups('hour')     → 近 1 年
 *   day   account_snapshot_rollups('day')      → 永久（十年以上）
 *
 * 每次运行先 raw→hour，再 hour→day，全部幂等 upsert，
 * 因此可以反复执行、可以补跑，也不会重复计数。
 */
const { all, get, run, withTransaction } = require('../core/dbClient')
const { formatDbDate, daysAgo, getBucketStart, startOfToday } = require('../utils/timeUtils')

const BUCKET_HOUR = 'hour'
const BUCKET_DAY = 'day'
const DEFAULT_RAW_LOOKBACK_DAYS = 45
const MAX_LOOKBACK_DAYS = 4000
const DAY_MS = 24 * 60 * 60 * 1000

function toMs(value) {
  if (!value) return 0
  const text = String(value).trim().replace(' ', 'T')
  const withZone = /(?:[zZ]|[+-]\d{2}:\d{2})$/.test(text) ? text : `${text}Z`
  const ms = new Date(withZone).getTime()
  return Number.isFinite(ms) ? ms : 0
}

/**
 * 把按时间升序排列的行折叠成桶
 * 取值规则：桶内最后一条的数值 + 桶内保证金的 min/max + 样本数
 */
function foldRows(rows, bucketType) {
  const list = Array.isArray(rows) ? rows : []
  const buckets = new Map()
  for (const row of list) {
    const createdAt = String(row && row.created_at || '')
    if (!createdAt) continue
    const ms = toMs(createdAt)
    if (!ms) continue
    const bucketStart = getBucketStart(new Date(ms), bucketType)
    const margin = Number(row.margin_balance) || 0
    const rowMin = Number.isFinite(Number(row.margin_balance_min)) ? Number(row.margin_balance_min) : margin
    const rowMax = Number.isFinite(Number(row.margin_balance_max)) ? Number(row.margin_balance_max) : margin
    const sampleCount = Number(row.sample_count)

    let bucket = buckets.get(bucketStart)
    if (!bucket) {
      bucket = {
        bucketStart,
        walletBalance: 0,
        unrealizedPnl: 0,
        marginBalance: 0,
        openPositions: 0,
        positionNotional: 0,
        riskRatio: 0,
        marginMin: rowMin,
        marginMax: rowMax,
        sampleCount: 0
      }
      buckets.set(bucketStart, bucket)
    }

    bucket.walletBalance = Number(row.wallet_balance) || 0
    bucket.unrealizedPnl = Number(row.unrealized_pnl) || 0
    bucket.marginBalance = margin
    bucket.openPositions = Number(row.open_positions) || 0
    bucket.positionNotional = Number(row.position_notional) || 0
    bucket.riskRatio = Number(row.risk_ratio) || 0
    bucket.marginMin = Math.min(bucket.marginMin, rowMin)
    bucket.marginMax = Math.max(bucket.marginMax, rowMax)
    bucket.sampleCount += Number.isFinite(sampleCount) && sampleCount > 0 ? sampleCount : 1
  }
  return buckets
}

async function upsertBucket(executor, bucketType, bucket) {
  const now = formatDbDate(new Date())
  const payload = [
    bucketType,
    bucket.bucketStart,
    bucket.walletBalance,
    bucket.unrealizedPnl,
    bucket.marginBalance,
    bucket.openPositions,
    bucket.positionNotional,
    bucket.riskRatio,
    bucket.marginMin,
    bucket.marginMax,
    bucket.sampleCount,
    now,
    now
  ]
  const sql = `
    INSERT INTO account_snapshot_rollups(
      bucket_type, bucket_start, wallet_balance, unrealized_pnl, margin_balance,
      open_positions, position_notional, risk_ratio, margin_balance_min, margin_balance_max,
      sample_count, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(bucket_type, bucket_start) DO UPDATE SET
      wallet_balance = excluded.wallet_balance,
      unrealized_pnl = excluded.unrealized_pnl,
      margin_balance = excluded.margin_balance,
      open_positions = excluded.open_positions,
      position_notional = excluded.position_notional,
      risk_ratio = excluded.risk_ratio,
      margin_balance_min = excluded.margin_balance_min,
      margin_balance_max = excluded.margin_balance_max,
      sample_count = excluded.sample_count,
      updated_at = excluded.updated_at
  `
  if (executor) {
    await executor.execute(sql, payload)
    return
  }
  await run(sql, payload)
}

async function resolveRawLookbackDays(nowMs) {
  // 首次运行（还没有小时桶）需要回补更长窗口；之后只需覆盖"上次桶之后 + 少量重叠"
  const last = await get(
    `
    SELECT MAX(bucket_start) AS max_start
    FROM account_snapshot_rollups
    WHERE bucket_type = ?
    `,
    [BUCKET_HOUR]
  ).catch(() => null)
  const lastMs = last && last.max_start ? toMs(last.max_start) : 0
  if (!lastMs) return DEFAULT_RAW_LOOKBACK_DAYS
  const gapDays = Math.ceil((nowMs - lastMs) / DAY_MS) + 1
  return Math.min(Math.max(gapDays, 3), DEFAULT_RAW_LOOKBACK_DAYS)
}

async function rollupRawToHourly({ nowMs = Date.now(), lookbackDays = 0 } = {}) {
  const effectiveLookbackDays = lookbackDays > 0 ? lookbackDays : await resolveRawLookbackDays(nowMs)
  const from = formatDbDate(new Date(nowMs - Math.max(effectiveLookbackDays, 1) * DAY_MS))
  const to = formatDbDate(new Date(nowMs))
  const rows = await all(
    `
    SELECT wallet_balance, unrealized_pnl, margin_balance, open_positions,
           position_notional, risk_ratio, created_at
    FROM account_snapshots
    WHERE created_at >= ? AND created_at <= ?
    ORDER BY created_at ASC
    `,
    [from, to]
  )
  const buckets = foldRows(rows, BUCKET_HOUR)
  if (!buckets.size) return 0
  await withTransaction(async tx => {
    for (const bucket of buckets.values()) {
      await upsertBucket(tx, BUCKET_HOUR, bucket)
    }
  })
  return buckets.size
}

async function rollupHourlyToDaily({ nowMs = Date.now() } = {}) {
  const earliest = await get(
    `
    SELECT MIN(bucket_start) AS min_start
    FROM account_snapshot_rollups
    WHERE bucket_type = ?
    `,
    [BUCKET_HOUR]
  ).catch(() => null)
  const from = earliest && earliest.min_start
    ? String(earliest.min_start).slice(0, 19)
    : daysAgo(MAX_LOOKBACK_DAYS)
  // 只聚合“已经走完”的本地日，避免把今天的半天数据写成日桶
  const to = startOfToday(new Date(nowMs))
  const rows = await all(
    `
    SELECT wallet_balance, unrealized_pnl, margin_balance, open_positions,
           position_notional, risk_ratio, margin_balance_min, margin_balance_max,
           sample_count, bucket_start AS created_at
    FROM account_snapshot_rollups
    WHERE bucket_type = ? AND bucket_start >= ? AND bucket_start < ?
    ORDER BY bucket_start ASC
    `,
    [BUCKET_HOUR, from, to]
  )
  const buckets = foldRows(rows, BUCKET_DAY)
  if (!buckets.size) return 0
  await withTransaction(async tx => {
    for (const bucket of buckets.values()) {
      await upsertBucket(tx, BUCKET_DAY, bucket)
    }
  })
  return buckets.size
}

async function rollupSnapshots(options = {}) {
  const startedAt = Date.now()
  const nowMs = options.now ? new Date(options.now).getTime() : Date.now()
  const hourlyBuckets = await rollupRawToHourly({
    nowMs,
    lookbackDays: Number(options.lookbackDays) || 0
  })
  const dailyBuckets = await rollupHourlyToDaily({ nowMs })
  return {
    hourlyBuckets,
    dailyBuckets,
    costMs: Date.now() - startedAt
  }
}

async function getRollupRange(bucketType) {
  const row = await get(
    `
    SELECT MIN(bucket_start) AS min_start, MAX(bucket_start) AS max_start, COUNT(*) AS total
    FROM account_snapshot_rollups
    WHERE bucket_type = ?
    `,
    [String(bucketType)]
  ).catch(() => null)
  return {
    minStart: row && row.min_start ? String(row.min_start) : '',
    maxStart: row && row.max_start ? String(row.max_start) : '',
    total: Number(row && row.total || 0)
  }
}

module.exports = {
  BUCKET_HOUR,
  BUCKET_DAY,
  foldRows,
  rollupSnapshots,
  rollupRawToHourly,
  rollupHourlyToDaily,
  getRollupRange
}
