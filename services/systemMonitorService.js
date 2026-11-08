const { all, get, run } = require('../core/dbClient')
const { getAccountData } = require('./binanceContractService')
const { getSettings } = require('./systemSettingsService')
const { getRuntimeChainStatus } = require('./runtimeChainService')
const { sendAlertForEvent } = require('./alertService')
const { writePositionSnapshotRows, mirrorMonitorEventToRiskEvent } = require('./tradeJournalService')
const { formatDbDate, minutesAgo, daysAgo, getBucketStart } = require('../utils/timeUtils')
const { getRuntimeStateSync, setRuntimeState } = require('./runtimeDataService')

let monitorTimer = null
let monitorRunning = false

const MAX_RECENT_SNAPSHOT_LIMIT = 2000
const DEFAULT_TREND_MAX_POINTS = 1000
const MAX_TREND_MAX_POINTS = 1000
const TREND_DIRECT_FETCH_LIMIT = 2000
// 持仓明细只在每个整点写一份：账户快照保留 5 分钟粒度，持仓明细保留小时粒度
const POSITION_SNAPSHOT_HOUR_KEY = 'position_snapshot_last_hour'

function toNumber(value, defaultValue = 0) {
  const num = Number(value)
  return Number.isFinite(num) ? num : defaultValue
}

function clampInteger(value, defaultValue, min, max) {
  const num = Number(value)
  const parsed = Number.isFinite(num) ? Math.floor(num) : defaultValue
  return Math.min(Math.max(parsed, min), max)
}

function normalizeDbDate(value, options = {}) {
  if (value === null || value === undefined || value === '') return ''
  if (value instanceof Date) return formatDbDate(value)
  if (typeof value === 'number' && Number.isFinite(value)) {
    return formatDbDate(new Date(value))
  }

  const text = String(value || '').trim()
  if (!text) return ''
  if (/^\d+$/.test(text)) {
    const numeric = Number(text)
    if (!Number.isFinite(numeric)) return ''
    return formatDbDate(new Date(text.length <= 10 ? numeric * 1000 : numeric))
  }

  const dbDateMatch = text.match(/^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}(?::\d{2})?))?$/)
  if (dbDateMatch) {
    const time = dbDateMatch[2]
      ? (dbDateMatch[2].length === 5 ? `${dbDateMatch[2]}:00` : dbDateMatch[2])
      : (options.endOfDay ? '23:59:59' : '00:00:00')
    return `${dbDateMatch[1]} ${time}`
  }

  const date = new Date(text)
  if (!Number.isFinite(date.getTime())) return ''
  return formatDbDate(date)
}

function parseTrendRangeDays(range) {
  const value = String(range || '').trim().toLowerCase()
  if (value === '7d') return 7
  if (value === '30d') return 30
  if (value === '90d') return 90
  if (value === '1y' || value === '365d' || value === '12m') return 365
  return 0 // 'all' / 空：从最早的数据开始
}

function downsampleRows(rows, maxPoints) {
  const list = Array.isArray(rows) ? rows : []
  const size = clampInteger(maxPoints, DEFAULT_TREND_MAX_POINTS, 1, MAX_TREND_MAX_POINTS)
  if (list.length <= size) return list
  if (size === 1) return [list[list.length - 1]]

  const result = []
  const step = (list.length - 1) / (size - 1)
  let lastIndex = -1
  for (let i = 0; i < size; i++) {
    const index = Math.round(i * step)
    if (index === lastIndex) continue
    result.push(list[index])
    lastIndex = index
  }
  if (result[result.length - 1] !== list[list.length - 1]) {
    result.push(list[list.length - 1])
  }
  return result.slice(0, size)
}

function toOpenPositions(positions = []) {
  if (!Array.isArray(positions)) return []
  return positions.filter(item => Math.abs(toNumber(item.positionAmt, 0)) > 0)
}

function buildSnapshotFromAccount(account) {
  const positions = toOpenPositions(account?.positions || [])
  const positionNotional = positions.reduce((sum, item) => {
    return sum + Math.abs(toNumber(item.notional, 0))
  }, 0)
  const walletBalance = toNumber(account?.totalWalletBalance, 0)
  const unrealizedPnl = toNumber(account?.totalUnrealizedProfit, 0)
  const marginBalance = toNumber(account?.totalMarginBalance, walletBalance + unrealizedPnl)
  const riskRatio = marginBalance > 0 ? positionNotional / marginBalance : 0

  return {
    walletBalance,
    unrealizedPnl,
    marginBalance,
    openPositions: positions.length,
    positionNotional,
    riskRatio,
    payload: {
      assets: account?.assets || [],
      positions
    }
  }
}

async function addEvent(level, category, message, payload = null) {
  const result = await run(
    `
    INSERT INTO monitor_events(level, category, message, payload)
    VALUES (?, ?, ?, ?)
    `,
    [level, category, message, payload ? JSON.stringify(payload) : null]
  )
  if (result && result.lastID) {
    mirrorMonitorEventToRiskEvent(result.lastID, { level, category, message, payload }).catch(error => {
      global.errorLogger && global.errorLogger('镜像风险事件失败:', error?.message || error)
    })
  }
  sendAlertForEvent({ level, category, message, payload }).catch(error => {
    global.errorLogger && global.errorLogger('告警发送异常:', error?.message || error)
  })
}

function shouldWritePositionSnapshot(nowMs = Date.now()) {
  const bucket = getBucketStart(new Date(nowMs), 'hour')
  const lastBucket = String(getRuntimeStateSync(POSITION_SNAPSHOT_HOUR_KEY, '') || '')
  return bucket !== lastBucket
}

async function shouldEmitRiskAlert() {
  return shouldEmitCategory('risk_ratio_high', 10)
}

async function shouldEmitCategory(category, minutes = 10) {
  const cutoff = minutesAgo(minutes)
  const row = await get(
    `
    SELECT id
    FROM monitor_events
    WHERE category = ?
      AND created_at >= ?
    ORDER BY id DESC
    LIMIT 1
    `,
    [category, cutoff]
  )
  return !row
}

async function collectSystemSnapshot() {
  const account = await getAccountData()
  if (!account) {
    const canEmit = await shouldEmitCategory('account_fetch_failed', 10)
    if (canEmit) {
      await addEvent('warn', 'account_fetch_failed', '采集账户数据失败')
    }
    return null
  }

  const snapshot = buildSnapshotFromAccount(account)
  // payload 只写 NULL：这份 { assets, positions } JSON 平均 22.5KB，
  // 曾被每 60 秒写一次（约 32MB/天、历史累计 900MB+），但没有任何查询读取它；
  // 持仓明细已经由 writePositionSnapshotRows 规范化写入 position_snapshots。
  const insertResult = await run(
    `
    INSERT INTO account_snapshots(
      wallet_balance,
      unrealized_pnl,
      margin_balance,
      open_positions,
      position_notional,
      risk_ratio,
      payload
    ) VALUES (?, ?, ?, ?, ?, ?, NULL)
    `,
    [
      snapshot.walletBalance,
      snapshot.unrealizedPnl,
      snapshot.marginBalance,
      snapshot.openPositions,
      snapshot.positionNotional,
      snapshot.riskRatio
    ]
  )
  if (insertResult && insertResult.lastID && shouldWritePositionSnapshot()) {
    const bucket = getBucketStart(new Date(), 'hour')
    writePositionSnapshotRows(insertResult.lastID, snapshot.payload.positions)
      .then(() => setRuntimeState(POSITION_SNAPSHOT_HOUR_KEY, bucket))
      .catch(error => {
        global.errorLogger && global.errorLogger('写入持仓快照失败:', error?.message || error)
      })
  }

  const settings = await getSettings()
  if (settings.risk_control_enabled && snapshot.riskRatio > settings.max_risk_ratio) {
    const canEmit = await shouldEmitRiskAlert()
    if (canEmit) {
      await addEvent(
        'error',
        'risk_ratio_high',
        `风险比超过阈值: ${snapshot.riskRatio.toFixed(2)} > ${settings.max_risk_ratio}`,
        {
          riskRatio: snapshot.riskRatio,
          threshold: settings.max_risk_ratio
        }
      )
    }
  }
  return snapshot
}

async function getLatestSnapshot() {
  const row = await get(
    `
    SELECT id, wallet_balance, unrealized_pnl, margin_balance, open_positions, position_notional, risk_ratio, created_at
    FROM account_snapshots
    ORDER BY id DESC
    LIMIT 1
    `
  )
  return row || null
}

async function getRecentSnapshots(limit = 50) {
  const size = clampInteger(limit, 50, 1, MAX_RECENT_SNAPSHOT_LIMIT)
  return all(
    `
    SELECT id, wallet_balance, unrealized_pnl, margin_balance, open_positions, position_notional, risk_ratio, created_at
    FROM account_snapshots
    ORDER BY id DESC
    LIMIT ?
    `,
    [size]
  )
}

const SNAPSHOT_TREND_COLUMNS = 'wallet_balance, unrealized_pnl, margin_balance, open_positions, position_notional, risk_ratio'
const RAW_TREND_DAYS = 30
const HOURLY_TREND_DAYS = 365

function maxDbDate(a, b) {
  if (!a) return b || ''
  if (!b) return a
  return a >= b ? a : b
}

function minDbDate(a, b) {
  if (!a) return b || ''
  if (!b) return a
  return a <= b ? a : b
}

async function getEarliestTrendTime() {
  const row = await get(
    `
    SELECT MIN(min_start) AS min_start
    FROM (
      SELECT MIN(created_at) AS min_start FROM account_snapshots
      UNION ALL
      SELECT MIN(bucket_start) AS min_start FROM account_snapshot_rollups WHERE bucket_type = 'day'
      UNION ALL
      SELECT MIN(bucket_start) AS min_start FROM account_snapshot_rollups WHERE bucket_type = 'hour'
    ) t
    `
  ).catch(() => null)
  const value = row && row.min_start ? String(row.min_start) : ''
  return value ? value.slice(0, 19) : ''
}

async function queryRawTrendRows(from, to) {
  if (!from || !to || from > to) return []
  return all(
    `
    SELECT ${SNAPSHOT_TREND_COLUMNS}, created_at
    FROM account_snapshots
    WHERE created_at >= ? AND created_at <= ?
    ORDER BY created_at ASC
    `,
    [from, to]
  )
}

async function queryRollupTrendRows(bucketType, from, to) {
  if (!from || !to || from > to) return []
  return all(
    `
    SELECT ${SNAPSHOT_TREND_COLUMNS}, margin_balance_min, margin_balance_max, sample_count,
           bucket_start AS created_at
    FROM account_snapshot_rollups
    WHERE bucket_type = ? AND bucket_start >= ? AND bucket_start <= ?
    ORDER BY bucket_start ASC
    `,
    [bucketType, from, to]
  )
}

function sortTrendRows(rows) {
  return rows.slice().sort((a, b) => {
    const ta = String(a && a.created_at || '')
    const tb = String(b && b.created_at || '')
    return ta.localeCompare(tb)
  })
}

/**
 * 保证金趋势：按时间远近选择数据源
 *   近 30 天   → account_snapshots（5 分钟原始）
 *   30~365 天  → 小时聚合
 *   365 天以前 → 日聚合（永久保留，可回看十年以上）
 */
async function getSnapshotTrend(options = {}) {
  const maxPoints = clampInteger(options.maxPoints, DEFAULT_TREND_MAX_POINTS, 1, MAX_TREND_MAX_POINTS)
  const explicitStart = normalizeDbDate(options.startDate)
  const explicitEnd = normalizeDbDate(options.endDate, { endOfDay: true })

  // 显式时间区间：保持旧行为（只查原始表），避免影响既有调用方
  if (explicitStart || explicitEnd) {
    const from = explicitStart || ''
    const to = explicitEnd || ''
    const rows = await queryRawTrendRows(from, to)
    if (!rows.length) return []
    const sliced = maxPoints === 1 ? [rows[rows.length - 1]] : downsampleRows(rows, maxPoints)
    return sliced.reverse()
  }

  const rangeDays = parseTrendRangeDays(options.range)
  const nowMs = Date.now()
  const nowText = formatDbDate(new Date(nowMs))
  const startText = rangeDays > 0 ? daysAgo(rangeDays) : await getEarliestTrendTime()
  if (!startText) return []

  const rawCutoff = daysAgo(RAW_TREND_DAYS)
  const hourlyCutoff = daysAgo(HOURLY_TREND_DAYS)

  const rawFrom = maxDbDate(startText, rawCutoff)
  const hourlyFrom = maxDbDate(startText, hourlyCutoff)
  const hourlyTo = minDbDate(rawCutoff, nowText)
  const dailyTo = minDbDate(hourlyCutoff, nowText)

  const rows = []
  if (dailyTo && startText <= dailyTo) {
    rows.push(...await queryRollupTrendRows('day', startText, dailyTo))
  }
  if (hourlyTo && hourlyFrom <= hourlyTo) {
    rows.push(...await queryRollupTrendRows('hour', hourlyFrom, hourlyTo))
  }
  rows.push(...await queryRawTrendRows(rawFrom, nowText))

  if (!rows.length) return []
  const sorted = sortTrendRows(rows)
  const sliced = maxPoints === 1 ? [sorted[sorted.length - 1]] : downsampleRows(sorted, maxPoints)
  return sliced.reverse()
}

async function getMonitorEvents(limit = 100) {
  const size = Math.min(Math.max(Number(limit) || 100, 1), 300)
  const rows = await all(
    `
    SELECT id, level, category, message, payload, created_at
    FROM monitor_events
    ORDER BY id DESC
    LIMIT ?
    `,
    [size]
  )
  return rows.map(item => {
    let payload = null
    if (item.payload) {
      try {
        payload = JSON.parse(item.payload)
      } catch (error) {
        payload = item.payload
      }
    }
    return {
      ...item,
      payload
    }
  })
}

async function getOverview() {
  const settings = await getSettings()
  const runtimeChain = await getRuntimeChainStatus(settings)
  const latestSnapshot = await getLatestSnapshot()
  const latestEvent = await get(
    `
    SELECT id, level, category, message, created_at
    FROM monitor_events
    ORDER BY id DESC
    LIMIT 1
    `
  )
  const lastMaintenanceRun = await get(
    `
    SELECT id, job_name, status, detail, created_at
    FROM maintenance_runs
    ORDER BY id DESC
    LIMIT 1
    `
  )
  const status = monitorTimer ? 'running' : 'stopped'
  const securityStatus = {
    tradingMode: String(process.env.TRADING_MODE || 'paper').toLowerCase(),
    liveTradingConfirmed: process.env.LIVE_TRADING_CONFIRMED === '1',
    apiTokenConfigured: Boolean(process.env.API_TOKEN),
    ipWhitelistConfigured: Boolean(String(process.env.API_IP_WHITELIST || '').trim()),
    rateLimitEnabled: String(process.env.API_RATE_LIMIT_ENABLED || '1') !== '0',
    highRiskTokenRequired: Boolean(String(process.env.HIGH_RISK_ACTION_TOKEN || '').trim()),
    highRiskAckRequired: process.env.REQUIRE_HIGH_RISK_ACK === '1'
  }
  let parsedMaintenance = null
  if (lastMaintenanceRun && lastMaintenanceRun.detail) {
    try {
      parsedMaintenance = JSON.parse(lastMaintenanceRun.detail)
    } catch (error) {
      parsedMaintenance = lastMaintenanceRun.detail
    }
  }

  return {
    status,
    settings,
    runtimeChain,
    latestSnapshot,
    latestEvent,
    securityStatus,
    lastMaintenanceRun: lastMaintenanceRun
      ? {
          ...lastMaintenanceRun,
          detail: parsedMaintenance
        }
      : null
  }
}

async function monitorTick() {
  if (monitorRunning) return
  monitorRunning = true
  try {
    const settings = await getSettings()
    if (!settings.monitor_enabled) return
    await collectSystemSnapshot()
  } catch (error) {
    global.errorLogger && global.errorLogger('系统监控任务失败:', error.message || error)
  } finally {
    monitorRunning = false
  }
}

async function startSystemMonitor() {
  const settings = await getSettings()
  const intervalMs = Math.max(settings.monitor_interval_seconds * 1000, 10000)
  if (monitorTimer) {
    clearInterval(monitorTimer)
    monitorTimer = null
  }
  monitorTimer = setInterval(monitorTick, intervalMs)
  await monitorTick()
  global.logger && global.logger.info(`系统监控已启动，间隔 ${intervalMs / 1000}s`)
}

function stopSystemMonitor() {
  if (monitorTimer) {
    clearInterval(monitorTimer)
    monitorTimer = null
  }
}

async function restartSystemMonitor() {
  stopSystemMonitor()
  await startSystemMonitor()
}

module.exports = {
  startSystemMonitor,
  stopSystemMonitor,
  restartSystemMonitor,
  getOverview,
  getMonitorEvents,
  getRecentSnapshots,
  getSnapshotTrend,
  collectSystemSnapshot,
  addEvent
}
