/**
 * P0 止损巡检与补挂：
 * - 每 STOP_AUDIT_INTERVAL_SECONDS（默认 300s）检查一次：每个持仓是否恰好有一张保护性止损；
 * - 缺失：live 下按当前价 ± 2×ATR（限制在 1%~15%）计算临时保护止损并补挂；
 * - 重复：保留最紧的一张，删除其余保护性止损（绝不动手工止盈/普通限价）；
 * - 补挂失败：error 告警，留待人工处理；不会自动市价强平（STOP_AUDIT_AUTO_CLOSE 未实现，避免误伤）。
 * - 不依赖 DB 才能运行；结果尽力写入 runtime_state.stop_audit_last，供管理台/脚本查看。
 */

const {
  getAccountData,
  getOpenOrders,
  getOpenAlgoOrders,
  getKlines,
  setStopPrice,
  deleteAlgoOrder,
  deleteOrder,
  getLatestPrice
} = require('./binanceContractService')
const { sendAlertForEvent } = require('./alertService')
const { calculateATR } = require('../utils/mathUtils')
const {
  findProtectiveStops,
  pickPrimaryProtectiveStop,
  getOrderTriggerPrice,
  getPositionQuantity,
  getProtectiveSide,
  isAlgoOrder
} = require('../utils/protectiveStopUtils')
const { getRuntimeStateSync, setRuntimeState } = require('./runtimeDataService')

const STOP_AUDIT_STATE_KEY = 'stop_audit_last'
let stopAuditTimer = null
let running = false

function isLiveTrading() {
  return String(process.env.TRADING_MODE || 'paper').toLowerCase() === 'live'
}

function getPositionKey(position) {
  return `${position.symbol}:${position.positionSide || 'BOTH'}`
}

/**
 * 纯函数：逐仓检查保护性止损覆盖。
 * 返回 { records, summary }。
 */
function auditPositionProtection(positions = [], orders = []) {
  const records = []
  for (const position of positions) {
    if (getPositionQuantity(position) <= 0) continue
    const stops = findProtectiveStops(orders, position)
    const primary = pickPrimaryProtectiveStop(stops, position)
    const status = stops.length === 0 ? 'missing' : (stops.length === 1 ? 'ok' : 'duplicate')
    records.push({
      key: getPositionKey(position),
      symbol: position.symbol,
      positionSide: position.positionSide,
      positionAmt: position.positionAmt,
      entryPrice: Number(position.entryPrice) || 0,
      markPrice: Number(position.markPrice) || 0,
      stopCount: stops.length,
      primaryStopPrice: primary ? getOrderTriggerPrice(primary) : 0,
      orderIds: stops.map(item => String(item.algoId || item.orderId || '')),
      status
    })
  }
  const summary = {
    totalPositions: records.length,
    covered: records.filter(item => item.status === 'ok').length,
    missing: records.filter(item => item.status === 'missing').length,
    duplicate: records.filter(item => item.status === 'duplicate').length,
    missingSymbols: records.filter(item => item.status === 'missing').map(item => item.key),
    duplicateSymbols: records.filter(item => item.status === 'duplicate').map(item => item.key)
  }
  summary.coverageRatio = summary.totalPositions ? summary.covered / summary.totalPositions : 1
  return { records, summary }
}

/**
 * 纯函数：紧急补挂止损价 = 当前标记价 ± 2×ATR(14)，距离限制在 [1%, 15%] 的 markPrice。
 * ATR 不可得时回退 5% 的 markPrice。返回 { stopPrice, atr, distance, distancePct, source }。
 */
function computeEmergencyStopPrice(position, klineRows, now = Date.now()) {
  const markPrice = Number(position && position.markPrice) || Number(position && position.entryPrice) || 0
  if (!(markPrice > 0)) return null
  const direction = String(position && position.positionSide || '').toUpperCase()
  const isLong = direction === 'LONG' || (direction !== 'SHORT' && Number(position.positionAmt) > 0)
  const closed = (Array.isArray(klineRows) ? klineRows : [])
    .filter(row => Array.isArray(row) && Number(row[6]) <= now)
    .map(row => ({
      high: Number(row[2]),
      low: Number(row[3]),
      close: Number(row[4])
    }))
    .filter(row => [row.high, row.low, row.close].every(Number.isFinite))
  let atr = null
  try {
    atr = closed.length >= 15 ? calculateATR(closed, 14) : null
  } catch (error) {
    atr = null
  }
  const minDistance = markPrice * 0.01
  const maxDistance = markPrice * 0.15
  const atrDistance = Number(atr) > 0 ? 2 * Number(atr) : markPrice * 0.05
  const distance = Math.min(Math.max(atrDistance, minDistance), maxDistance)
  const stopPrice = isLong ? markPrice - distance : markPrice + distance
  if (!Number.isFinite(stopPrice) || stopPrice <= 0) return null
  return {
    stopPrice,
    atr: Number(atr) || null,
    distance,
    distancePct: distance / markPrice,
    source: Number(atr) > 0 ? 'emergency_2atr' : 'emergency_5pct_fallback',
    markPrice
  }
}

async function fetchOpenOrdersSafe() {
  const results = await Promise.allSettled([
    Promise.resolve().then(() => getOpenOrders()),
    Promise.resolve().then(() => getOpenAlgoOrders())
  ])
  // 两个接口都必须明确返回数组才允许巡检/补挂：否则可能把“接口失败”误判为“没有止损”，造成重复挂单。
  const normal = results[0].status === 'fulfilled' && Array.isArray(results[0].value) ? results[0].value : null
  const algo = results[1].status === 'fulfilled' && Array.isArray(results[1].value) ? results[1].value : null
  if (normal === null && algo === null) {
    return { ok: false, orders: [], errors: results.map(r => r.status === 'rejected' ? (r.reason?.message || String(r.reason)) : '') }
  }
  return { ok: true, orders: [].concat(normal || [], algo || []), errors: [] }
}

async function getPositionsSafe() {
  const account = await getAccountData()
  if (!account || typeof account !== 'object') return null
  const positions = Array.isArray(account.positions) ? account.positions.filter(item => getPositionQuantity(item) > 0) : []
  return { account, positions }
}

async function runStopAudit(options = {}) {
  if (running) return { ok: false, skipped: true, reason: 'STOP_AUDIT_ALREADY_RUNNING' }
  running = true
  const startedAt = new Date().toISOString()
  const repair = options.repair !== false && isLiveTrading() && String(process.env.STOP_AUDIT_REPAIR || '1') !== '0'
  const dryRun = options.dryRun === true
  try {
    const posResult = await getPositionsSafe()
    if (!posResult) {
      return { ok: false, reason: 'ACCOUNT_UNAVAILABLE', startedAt, finishedAt: new Date().toISOString() }
    }
    const { positions } = posResult
    const orderResult = await fetchOpenOrdersSafe()
    if (!orderResult.ok) {
      await sendAlertForEvent({
        level: 'error',
        category: 'stop_audit_orders_unavailable',
        message: '止损巡检无法读取挂单，本轮不执行补挂/清理',
        payload: { errors: orderResult.errors }
      }).catch(() => {})
      return { ok: false, reason: 'OPEN_ORDERS_UNAVAILABLE', errors: orderResult.errors, startedAt, finishedAt: new Date().toISOString() }
    }

    const initial = auditPositionProtection(positions, orderResult.orders)
    const summary = {
      ok: true,
      startedAt,
      finishedAt: '',
      tradingMode: String(process.env.TRADING_MODE || 'paper').toLowerCase(),
      repairRequested: options.repair !== false,
      repairEnabled: repair,
      dryRun,
      initial: initial.summary,
      actions: [],
      repaired: 0,
      deletedDuplicates: 0,
      failed: 0,
      final: null
    }

    if (repair && !dryRun) {
      for (const record of initial.records) {
        if (record.status === 'missing') {
          const position = positions.find(item => getPositionKey(item) === record.key)
          if (!position) continue
          try {
            const klines = await getKlines(position.symbol, 30)
            const stopPlan = computeEmergencyStopPrice(position, klines && klines.data)
            if (!stopPlan) {
              summary.failed += 1
              summary.actions.push({ key: record.key, action: 'repair_missing', ok: false, reason: 'CANNOT_COMPUTE_STOP' })
              continue
            }
            const stopResult = await setStopPrice(position.symbol, position.positionSide, stopPlan.stopPrice)
            const ok = Boolean(stopResult && stopResult.ok)
            if (ok) summary.repaired += 1
            else summary.failed += 1
            summary.actions.push({
              key: record.key,
              action: 'repair_missing',
              ok,
              stopPrice: stopResult?.stopPrice || stopPlan.stopPrice,
              source: stopPlan.source,
              atr: stopPlan.atr,
              distancePct: Number((stopPlan.distancePct * 100).toFixed(2)),
              error: ok ? undefined : (stopResult?.reason || stopResult?.errorCode || 'STOP_PLACE_FAILED')
            })
            global.logger && global.logger.warn('止损巡检：补挂缺失止损', {
              key: record.key,
              ok,
              stopPrice: stopResult?.stopPrice || stopPlan.stopPrice,
              source: stopPlan.source,
              distancePct: Number((stopPlan.distancePct * 100).toFixed(2))
            })
          } catch (error) {
            summary.failed += 1
            summary.actions.push({ key: record.key, action: 'repair_missing', ok: false, reason: error?.message || String(error) })
            global.errorLogger && global.errorLogger('止损巡检：补挂异常', { key: record.key, reason: error?.message || String(error) })
          }
        } else if (record.status === 'duplicate') {
          const position = positions.find(item => getPositionKey(item) === record.key)
          const stops = findProtectiveStops(orderResult.orders, position)
          const keep = pickPrimaryProtectiveStop(stops, position)
          for (const order of stops) {
            if (order === keep) continue
            try {
              const orderId = order.algoId || order.algoid || order.orderId
              if (!orderId) continue
              if (order.algoId || order.algoid || isAlgoOrder(order)) await deleteAlgoOrder(order.symbol, orderId)
              else await deleteOrder(order.symbol, orderId)
              summary.deletedDuplicates += 1
              summary.actions.push({ key: record.key, action: 'delete_duplicate_stop', ok: true, keptStopPrice: record.primaryStopPrice, deletedOrderId: String(orderId) })
            } catch (error) {
              summary.failed += 1
              summary.actions.push({ key: record.key, action: 'delete_duplicate_stop', ok: false, reason: error?.message || String(error) })
            }
          }
        }
      }

      if (summary.actions.length > 0) {
        const recheck = await fetchOpenOrdersSafe()
        if (recheck.ok) {
          summary.final = auditPositionProtection(positions, recheck.orders).summary
        }
      }
    }

    if (!summary.final) summary.final = initial.summary
    summary.finishedAt = new Date().toISOString()

    if (initial.summary.missing > 0 || initial.summary.duplicate > 0 || summary.failed > 0) {
      const finalMissing = summary.final.missing || 0
      const finalDuplicate = summary.final.duplicate || 0
      const unresolved = finalMissing > 0 || finalDuplicate > 0
      const level = unresolved || summary.failed > 0 ? 'error' : 'warn'
      const category = level === 'error' ? 'stop_audit_failed' : 'stop_audit_repaired'
      const message = level === 'error'
        ? `止损巡检：${initial.summary.missing} 个缺止损，${summary.repaired} 个已补挂，${finalMissing} 个仍未保护，${finalDuplicate} 个仍重复`
        : `止损巡检：发现 ${initial.summary.missing} 个缺止损 / ${initial.summary.duplicate} 个重复，已处理`
      await sendAlertForEvent({
        level,
        category,
        message,
        payload: {
          initial: initial.summary,
          final: summary.final,
          repaired: summary.repaired,
          deletedDuplicates: summary.deletedDuplicates,
          failed: summary.failed,
          actions: summary.actions,
          repairEnabled: repair
        }
      }).catch(() => {})
    }
    summary.ok = (summary.final.missing || 0) === 0 && (summary.final.duplicate || 0) === 0 && summary.failed === 0
    global.logger && global.logger.info('止损巡检完成', {
      initial: initial.summary,
      final: summary.final,
      repaired: summary.repaired,
      deletedDuplicates: summary.deletedDuplicates,
      failed: summary.failed,
      repairEnabled: repair
    })

    try {
      await setRuntimeState(STOP_AUDIT_STATE_KEY, summary)
    } catch (error) {
      global.logger && global.logger.warn('止损巡检结果写入 runtime_state 失败', { reason: error?.message || String(error) })
    }
    return summary
  } catch (error) {
    const message = error?.message || String(error)
    global.errorLogger && global.errorLogger('止损巡检异常:', message)
    await sendAlertForEvent({
      level: 'error',
      category: 'stop_audit_exception',
      message: `止损巡检异常: ${message}`,
      payload: { reason: message }
    }).catch(() => {})
    return { ok: false, reason: message, startedAt, finishedAt: new Date().toISOString() }
  } finally {
    running = false
  }
}

function getStopAuditIntervalMs() {
  const seconds = Number(process.env.STOP_AUDIT_INTERVAL_SECONDS || 300)
  const valid = Number.isFinite(seconds) && seconds >= 10 ? seconds : 300
  return Math.max(valid, 10) * 1000
}

function startStopAuditMonitor(options = {}) {
  if (String(process.env.STOP_AUDIT_ENABLED || '1') === '0') {
    global.logger && global.logger.info('止损巡检已禁用（STOP_AUDIT_ENABLED=0）')
    return null
  }
  const intervalMs = options.intervalMs || getStopAuditIntervalMs()
  if (stopAuditTimer) clearInterval(stopAuditTimer)
  stopAuditTimer = setInterval(() => {
    runStopAudit().catch(error => {
      global.errorLogger && global.errorLogger('定时止损巡检异常:', error?.message || error)
    })
  }, intervalMs)
  if (typeof stopAuditTimer.unref === 'function') stopAuditTimer.unref()
  runStopAudit().catch(error => {
    global.errorLogger && global.errorLogger('启动止损巡检异常:', error?.message || error)
  })
  global.logger && global.logger.info(`止损巡检已启动，间隔 ${Math.round(intervalMs / 1000)}s`)
  return stopAuditTimer
}

function stopStopAuditMonitor() {
  if (stopAuditTimer) clearInterval(stopAuditTimer)
  stopAuditTimer = null
}

module.exports = {
  runStopAudit,
  auditPositionProtection,
  computeEmergencyStopPrice,
  startStopAuditMonitor,
  stopStopAuditMonitor,
  getStopAuditIntervalMs,
  STOP_AUDIT_STATE_KEY
}
