const { all, get, run } = require('../core/dbClient')
const { mirrorMonitorEventToRiskEvent } = require('./tradeJournalService')
const { minutesAgo, hoursAgo } = require('../utils/timeUtils')

let reconciliationTimer = null
let reconciliationRunning = false

function toInt(value, fallback) {
  const num = Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.floor(num)
}

function parsePayload(raw) {
  if (!raw) return null
  try {
    return JSON.parse(raw)
  } catch (error) {
    return raw
  }
}

async function shouldEmitCategory(category, minutes = 15) {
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

async function emitReconciliationEvent(level, category, message, payload) {
  const insertRes = await run(
    `
    INSERT INTO monitor_events(level, category, message, payload)
    VALUES (?, ?, ?, ?)
    `,
    [level, category, message, payload ? JSON.stringify(payload) : null]
  )
  if (insertRes && insertRes.lastID) {
    await mirrorMonitorEventToRiskEvent(insertRes.lastID, {
      level,
      category,
      message,
      payload
    })
  }
}

async function checkPositionSnapshotConsistency(limit = 80) {
  const maxRows = Math.min(Math.max(toInt(limit, 80), 10), 200)
  const cutoff = hoursAgo(24)

  // 持仓明细现在按“整点”落库（不是每份账户快照都写），
  // 因此不能用 LEFT JOIN 判断“缺行”，那样几乎每份快照都会被误判。
  // 改为：只核对确实写了明细的快照，行数是否等于当时的持仓数。
  const rows = await all(
    `
    SELECT
      s.id AS snapshot_id,
      s.open_positions AS open_positions,
      COUNT(p.id) AS position_rows,
      s.created_at
    FROM account_snapshots s
    JOIN position_snapshots p ON p.snapshot_id = s.id
    WHERE s.created_at >= ?
    GROUP BY s.id
    ORDER BY s.id DESC
    LIMIT ?
    `,
    [cutoff, maxRows]
  )
  const mismatches = rows.filter(item => Number(item.open_positions || 0) !== Number(item.position_rows || 0))

  // 覆盖率：最近 24 小时里，有多少个整点写了持仓明细（正常情况下应接近 24）
  const coverage = await get(
    `
    SELECT COUNT(DISTINCT substr(s.created_at, 1, 13)) AS hours_with_positions
    FROM account_snapshots s
    JOIN position_snapshots p ON p.snapshot_id = s.id
    WHERE s.created_at >= ?
    `,
    [cutoff]
  )

  return {
    checked: rows.length,
    mismatches: mismatches.length,
    hoursWithPositions: Number(coverage && coverage.hours_with_positions || 0),
    sample: mismatches.slice(0, 5).map(item => ({
      snapshotId: item.snapshot_id,
      openPositions: Number(item.open_positions || 0),
      positionRows: Number(item.position_rows || 0)
    }))
  }
}

async function checkRiskEventMirrorConsistency(limit = 200) {
  const maxRows = Math.min(Math.max(toInt(limit, 200), 20), 500)
  const cutoff = hoursAgo(24)
  const missingRows = await all(
    `
    SELECT
      m.id,
      m.level,
      m.category,
      m.message,
      m.payload,
      m.created_at
    FROM monitor_events m
    LEFT JOIN risk_events r ON r.monitor_event_id = m.id
    WHERE m.created_at >= ?
      AND r.id IS NULL
    ORDER BY m.id DESC
    LIMIT ?
    `,
    [cutoff, maxRows]
  )

  let repaired = 0
  for (const row of missingRows) {
    try {
      await mirrorMonitorEventToRiskEvent(row.id, {
        level: row.level,
        category: row.category,
        message: row.message,
        payload: parsePayload(row.payload)
      })
      repaired += 1
    } catch (error) {
      global.errorLogger && global.errorLogger('修复 risk_events 镜像失败:', error?.message || error)
    }
  }

  const remainRows = await all(
    `
    SELECT m.id
    FROM monitor_events m
    LEFT JOIN risk_events r ON r.monitor_event_id = m.id
    WHERE m.created_at >= ?
      AND r.id IS NULL
    ORDER BY m.id DESC
    LIMIT ?
    `,
    [cutoff, maxRows]
  )

  return {
    checked: maxRows,
    mismatches: remainRows.length,
    repaired,
    sample: remainRows.slice(0, 10).map(item => item.id)
  }
}

async function checkOrderConsistency(limit = 200) {
  const createdAfter = hoursAgo(48)
  const pendingBefore = minutesAgo(10)
  const rows = await all(
    `
    SELECT
      id,
      intent_id,
      symbol,
      status,
      exchange_order_id,
      error_code,
      error_message,
      created_at
    FROM trade_orders
    WHERE created_at >= ?
      AND (
        (status = 'success' AND (exchange_order_id IS NULL OR exchange_order_id = ''))
        OR (status = 'pending' AND created_at <= ?)
      )
    ORDER BY id DESC
    LIMIT ?
    `,
    [createdAfter, pendingBefore, Math.min(Math.max(toInt(limit, 200), 20), 500)]
  )
  return {
    checked: rows.length,
    mismatches: rows.length,
    sample: rows.slice(0, 10)
  }
}

async function runReconciliationOnce() {
  const positions = await checkPositionSnapshotConsistency()
  const riskEvents = await checkRiskEventMirrorConsistency()
  const orders = await checkOrderConsistency()
  const totalMismatch = positions.mismatches + riskEvents.mismatches + orders.mismatches

  const summary = {
    checkedAt: new Date().toISOString(),
    totalMismatch,
    orders,
    positions,
    riskEvents
  }

  if (totalMismatch > 0) {
    const canEmit = await shouldEmitCategory('dual_write_reconcile_mismatch', 10)
    if (canEmit) {
      await emitReconciliationEvent(
        'warn',
        'dual_write_reconcile_mismatch',
        `双写对账异常: orders=${orders.mismatches}, positions=${positions.mismatches}, risk_events=${riskEvents.mismatches}`,
        summary
      )
    }
  } else {
    const canEmit = await shouldEmitCategory('dual_write_reconcile_ok', 360)
    if (canEmit) {
      await emitReconciliationEvent(
        'info',
        'dual_write_reconcile_ok',
        '双写对账通过',
        summary
      )
    }
  }

  return summary
}

async function reconciliationTick() {
  if (reconciliationRunning) return
  reconciliationRunning = true
  try {
    await runReconciliationOnce()
  } catch (error) {
    global.errorLogger && global.errorLogger('双写对账任务失败:', error?.message || error)
  } finally {
    reconciliationRunning = false
  }
}

async function startReconciliationMonitor() {
  const intervalSeconds = Math.max(toInt(process.env.RECONCILIATION_INTERVAL_SECONDS, 300), 60)
  if (reconciliationTimer) {
    clearInterval(reconciliationTimer)
    reconciliationTimer = null
  }
  reconciliationTimer = setInterval(reconciliationTick, intervalSeconds * 1000)
  await reconciliationTick()
  global.logger && global.logger.info(`双写对账任务已启动，间隔 ${intervalSeconds}s`)
}

function stopReconciliationMonitor() {
  if (reconciliationTimer) {
    clearInterval(reconciliationTimer)
    reconciliationTimer = null
  }
}

module.exports = {
  startReconciliationMonitor,
  stopReconciliationMonitor,
  runReconciliationOnce,
  checkPositionSnapshotConsistency
}
