const fs = require('fs')
const path = require('path')
const { execute, queryOne } = require('../core/dbClient')
const { getSettings } = require('./systemSettingsService')
const { rollupSnapshots } = require('./snapshotRollupService')
const { daysAgo, formatDbDate, getZonedParts, getTradingTimeZone } = require('../utils/timeUtils')
const { walCheckpoint, getFreelistStats, vacuumIfNeeded } = require('../core/database')
const { getRuntimeStateSync, setRuntimeState } = require('./runtimeDataService')

const ARCHIVE_DIR = path.resolve(__dirname, '..', 'data', 'archive', 'legacy-runtime')
const LEGACY_FILES = [
  path.resolve(__dirname, '..', 'data', 'data.json'),
  path.resolve(__dirname, '..', 'data', 'ATR.json'),
  path.resolve(__dirname, '..', 'data', 'volatility.json'),
  path.resolve(__dirname, '..', 'data', 'trendOscillation.json'),
  path.resolve(__dirname, '..', 'data', 'blackList.json'),
  path.resolve(__dirname, '..', 'data', 'whiteList.json'),
  path.resolve(__dirname, '..', 'data', 'equity.json'),
  path.resolve(__dirname, '..', 'logs', 'app.log'),
  path.resolve(__dirname, '..', 'logs', 'error.log')
]
const ARCHIVE_STATE_KEY = 'legacy_runtime_archived_at'

let retentionTimer = null
let retentionRunning = false

function safeStringify(value) {
  try {
    return JSON.stringify(value)
  } catch (error) {
    return JSON.stringify({ error: 'STRINGIFY_FAILED' })
  }
}

function toInt(value, fallback) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.floor(parsed)
}

async function recordMaintenanceRun(jobName, status, detail) {
  await execute(
    `
    INSERT INTO maintenance_runs(job_name, status, detail, created_at)
    VALUES (?, ?, ?, ?)
    `,
    [
      String(jobName || 'maintenance'),
      String(status || 'ok'),
      safeStringify(detail),
      formatDbDate()
    ]
  ).catch(() => {})
}

async function deleteByRetention(tableName, days, columnName = 'created_at') {
  const retentionDays = Math.max(toInt(days, 1), 1)
  const cutoff = daysAgo(retentionDays)
  const result = await execute(
    `DELETE FROM ${tableName} WHERE ${columnName} < ?`,
    [cutoff]
  )
  return {
    tableName,
    retentionDays,
    cutoff,
    deleted: Number(result?.changes || 0)
  }
}

// 聚合桶按 bucket_start 判断保留期（不是 created_at）
async function deleteRollupByRetention(bucketType, retentionDays) {
  const days = Number(retentionDays)
  if (!Number.isFinite(days) || days <= 0) {
    return { tableName: `account_snapshot_rollups:${bucketType}`, retentionDays: days, deleted: 0, skipped: true }
  }
  const cutoff = daysAgo(days)
  const result = await execute(
    `
    DELETE FROM account_snapshot_rollups
    WHERE bucket_type = ? AND bucket_start < ?
    `,
    [bucketType, cutoff]
  )
  return {
    tableName: `account_snapshot_rollups:${bucketType}`,
    retentionDays: days,
    cutoff,
    deleted: Number(result && result.changes || 0)
  }
}

// 凌晨 3–5 点、空闲页占比 ≥20%、且距上次 VACUUM 超过 7 天才执行，避免交易时段锁库
async function runStorageMaintenance() {
  const stats = await getFreelistStats()
  const result = { stats }
  if (!stats) return result

  const parts = getZonedParts(new Date(), getTradingTimeZone())
  const inWindow = parts.hour >= 3 && parts.hour < 5
  result.inWindow = inWindow
  if (!inWindow) return result

  const lastVacuum = String(getRuntimeStateSync('last_vacuum_at', '') || '')
  const lastVacuumMs = lastVacuum ? new Date(lastVacuum).getTime() : 0
  const daysSince = lastVacuumMs ? (Date.now() - lastVacuumMs) / (24 * 60 * 60 * 1000) : 999
  result.daysSinceVacuum = Number(daysSince.toFixed(1))
  if (daysSince < 7) return result

  const vacuum = await vacuumIfNeeded({ minRatio: 0.2 })
  result.vacuum = vacuum
  if (vacuum && vacuum.vacuumed) {
    await setRuntimeState('last_vacuum_at', new Date().toISOString()).catch(() => {})
  }
  return result
}

async function runDataRetention() {
  const settings = await getSettings()
  if (!settings.data_retention_enabled) {
    const summary = {
      skipped: true,
      reason: 'data_retention_disabled'
    }
    await recordMaintenanceRun('data_retention', 'skipped', summary)
    return summary
  }

  const summaries = []

  // 关键顺序：先把原始快照滚成小时/日聚合，再执行删除；
  // 否则 30 天前的原始数据被删掉后，长期趋势就永久缺失了。
  let rollup = null
  try {
    rollup = await rollupSnapshots()
  } catch (error) {
    rollup = { error: error && error.message ? error.message : String(error) }
    global.errorLogger && global.errorLogger('快照聚合失败，已跳过本轮删除快照:', rollup.error)
  }

  summaries.push(await deleteByRetention('system_logs', settings.log_retention_days))
  summaries.push(await deleteByRetention('position_snapshots', settings.snapshot_retention_days))
  if (!rollup || rollup.error) {
    // 聚合失败时不删除账户快照，保证“先聚合后删除”的约束
    summaries.push({ tableName: 'account_snapshots', skipped: true, reason: 'rollup_failed' })
  } else {
    summaries.push(await deleteByRetention('account_snapshots', settings.snapshot_retention_days))
  }
  summaries.push(await deleteRollupByRetention('hour', settings.hourly_rollup_retention_days))
  // 日桶永久保留（十年以上），不参与删除
  summaries.push(await deleteByRetention('monitor_events', settings.event_retention_days))
  summaries.push(await deleteByRetention('risk_events', settings.event_retention_days))
  summaries.push(await deleteByRetention('operation_audits', settings.audit_retention_days))
  summaries.push(await deleteByRetention('maintenance_runs', settings.audit_retention_days))
  summaries.push(await deleteByRetention('change_requests', settings.audit_retention_days))
  summaries.push(await deleteByRetention('trade_orders', settings.trade_order_retention_days))

  // 删除后做 WAL 检查点；凌晨窗口内、且空闲页占比高时才 VACUUM
  const maintenance = {}
  try {
    maintenance.wal = await walCheckpoint('TRUNCATE')
  } catch (error) {
    maintenance.wal = { error: error?.message || String(error) }
  }
  try {
    maintenance.storage = await runStorageMaintenance()
  } catch (error) {
    maintenance.storage = { error: error?.message || String(error) }
  }

  const summary = {
    skipped: false,
    ranAt: new Date().toISOString(),
    rollup,
    maintenance,
    summaries,
    totalDeleted: summaries.reduce((sum, item) => sum + Number(item.deleted || 0), 0)
  }
  await recordMaintenanceRun('data_retention', 'ok', summary)
  return summary
}

async function hasArchivedLegacyFiles() {
  const row = await queryOne(
    `
    SELECT value
    FROM runtime_state
    WHERE key = ?
    LIMIT 1
    `,
    [ARCHIVE_STATE_KEY]
  ).catch(() => null)
  return !!row
}

async function markLegacyArchived(detail) {
  await execute(
    `
    INSERT INTO runtime_state(key, value, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      value = excluded.value,
      updated_at = excluded.updated_at
    `,
    [ARCHIVE_STATE_KEY, safeStringify(detail), formatDbDate()]
  )
}

async function archiveLegacyFiles() {
  if (await hasArchivedLegacyFiles()) {
    return {
      skipped: true,
      reason: 'already_archived'
    }
  }

  const existingFiles = LEGACY_FILES.filter(filePath => fs.existsSync(filePath))
  if (!existingFiles.length) {
    const summary = {
      skipped: true,
      reason: 'no_legacy_files'
    }
    await recordMaintenanceRun('legacy_archive', 'skipped', summary)
    return summary
  }

  const stamp = formatDbDate().replace(/[: ]/g, '-')
  const targetDir = path.join(ARCHIVE_DIR, stamp)
  fs.mkdirSync(targetDir, { recursive: true })
  const copiedFiles = []
  for (const sourcePath of existingFiles) {
    const targetPath = path.join(targetDir, path.basename(sourcePath))
    fs.copyFileSync(sourcePath, targetPath)
    copiedFiles.push({
      sourcePath,
      targetPath
    })
  }

  const manifest = {
    archivedAt: new Date().toISOString(),
    copiedFiles
  }
  fs.writeFileSync(path.join(targetDir, 'manifest.json'), JSON.stringify(manifest, null, 2))
  await markLegacyArchived(manifest)
  await recordMaintenanceRun('legacy_archive', 'ok', manifest)
  return manifest
}

async function runMaintenanceOnce() {
  const archive = await archiveLegacyFiles()
  const retention = await runDataRetention()
  return {
    archive,
    retention
  }
}

async function maintenanceTick() {
  if (retentionRunning) return
  retentionRunning = true
  try {
    await runMaintenanceOnce()
  } catch (error) {
    await recordMaintenanceRun('maintenance_tick', 'failed', {
      message: error?.message || String(error)
    })
    global.errorLogger && global.errorLogger('维护任务执行失败:', error?.message || error)
  } finally {
    retentionRunning = false
  }
}

async function startDataRetentionMonitor() {
  const intervalSeconds = Math.max(toInt(process.env.DATA_RETENTION_INTERVAL_SECONDS, 21600), 3600)
  if (retentionTimer) {
    clearInterval(retentionTimer)
    retentionTimer = null
  }
  retentionTimer = setInterval(maintenanceTick, intervalSeconds * 1000)
  await maintenanceTick()
  global.logger && global.logger.info(`数据清理任务已启动，间隔 ${intervalSeconds}s`)
}

function stopDataRetentionMonitor() {
  if (retentionTimer) {
    clearInterval(retentionTimer)
    retentionTimer = null
  }
}

module.exports = {
  archiveLegacyFiles,
  runDataRetention,
  runMaintenanceOnce,
  startDataRetentionMonitor,
  stopDataRetentionMonitor
}
