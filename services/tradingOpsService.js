/**
 * 交易运维服务
 *
 * 目标：在不增加行情请求的前提下，把"盘前可预知"的风险提前到 07:00 暴露，
 * 并把 08:00 下单后的动作变成可观测、可追溯的流程（而不是裸 setTimeout）。
 *
 * 设计约束（线上 2 核 / 1GB）：
 * - 只复用已缓存的数据与 1 次账户查询，不额外抓 K 线
 * - 每个阶段只写 1 行数据库记录，避免写放大
 */
const { execute, queryOne } = require('../core/dbClient')
const { getAccountData } = require('./binanceContractService')
const { getEquityAmount } = require('./positionStateService')
const { addEvent } = require('./systemMonitorService')
const { syncServerTime } = require('../axiosInstance/axiosInstance')
const {
  LIST_TYPES,
  getExchangeSymbolsSync,
  getSymbolListSync,
  getIndicatorMapSync
} = require('./runtimeDataService')
const { formatDbDate, hoursAgo } = require('../utils/timeUtils')

const PREFLIGHT_CATEGORY = 'pre_trade_preflight'
const POST_TRADE_JOB = 'post_trade_chain'
const POST_TRADE_ALERT_WINDOW_HOURS = 24

// 时间偏差超过该值视为异常（币安 recvWindow 默认 5s）
const TIME_OFFSET_WARN_MS = 3000

function toNumber(value, fallback = 0) {
  const num = Number(value)
  return Number.isFinite(num) ? num : fallback
}

async function recordMaintenanceRun(jobName, status, detail) {
  await execute(
    `
    INSERT INTO maintenance_runs(job_name, status, detail, created_at)
    VALUES (?, ?, ?, ?)
    `,
    [String(jobName), String(status), JSON.stringify(detail || null), formatDbDate()]
  ).catch(error => {
    global.errorLogger && global.errorLogger('记录运维任务状态失败:', error?.message || error)
  })
}

/**
 * 盘前预检：07:00 数据刷新完成后执行，失败会在 08:00 之前发出告警
 * 只做 2 次外部请求（账户 + 时间同步），其余全部来自内存缓存
 */
async function runPreflight({ stage = '07:00' } = {}) {
  const startedAt = Date.now()
  const checks = []
  const record = (name, ok, detail) => {
    checks.push({ name, ok: Boolean(ok), detail: detail || null })
  }

  // 1) 与交易所的时间偏差
  let offsetMs = 0
  try {
    offsetMs = await syncServerTime(true)
    record('timeSync', Math.abs(offsetMs) <= TIME_OFFSET_WARN_MS, { offsetMs: Math.round(offsetMs) })
  } catch (error) {
    record('timeSync', false, { reason: error?.message || String(error) })
  }

  // 2) 交易对与候选池（内存缓存）
  let totalSymbols = 0
  let candidateCount = 0
  let missingAtr = 0
  try {
    const symbols = getExchangeSymbolsSync()
    const blackList = getSymbolListSync(LIST_TYPES.BLACK)
    const whiteList = getSymbolListSync(LIST_TYPES.WHITE)
    const candidates = symbols.filter(item => {
      return !blackList.includes(item.symbol) || whiteList.includes(item.symbol)
    })
    totalSymbols = symbols.length
    candidateCount = candidates.length
    const atrMap = getIndicatorMapSync('atr')
    missingAtr = candidates.filter(item => !(toNumber(atrMap[item.symbol], 0) > 0)).length
    record('symbols', totalSymbols > 0 && candidateCount > 0, {
      total: totalSymbols,
      candidates: candidateCount
    })
    record('indicators', missingAtr < candidateCount, {
      withAtr: candidateCount - missingAtr,
      missingAtr
    })
  } catch (error) {
    record('symbols', false, { reason: error?.message || String(error) })
  }

  // 3) 账户与权益（一次请求）
  let equityNum = 0
  let drawdown = ''
  try {
    const account = await getAccountData()
    if (!account) {
      record('account', false, { reason: 'ACCOUNT_EMPTY' })
    } else {
      const equity = await getEquityAmount(account)
      equityNum = toNumber(equity && equity.num, 0)
      drawdown = String((equity && equity.withdrawalAmplitude) || '0')
      record('account', equityNum > 0, { equityNum: Math.round(equityNum), drawdown })
    }
  } catch (error) {
    record('account', false, { reason: error?.message || String(error) })
  }

  const failed = checks.filter(item => !item.ok)
  const summary = {
    stage,
    ok: failed.length === 0,
    failed: failed.map(item => item.name),
    checks,
    totalSymbols,
    candidateCount,
    missingAtr,
    equityNum: Math.round(equityNum),
    drawdown,
    costMs: Date.now() - startedAt
  }

  const message = failed.length
    ? `盘前预检未通过: ${failed.map(item => item.name).join(', ')}`
    : '盘前预检通过'

  // addEvent 内部会写 monitor_events 并按配置发 Webhook 告警
  await addEvent(failed.length ? 'error' : 'info', PREFLIGHT_CATEGORY, message, summary).catch(error => {
    global.errorLogger && global.errorLogger('写入盘前预检事件失败:', error?.message || error)
  })

  if (failed.length) {
    global.errorLogger && global.errorLogger('盘前预检未通过', summary)
  } else {
    global.logger && global.logger.info('盘前预检通过', summary)
  }
  return summary
}

/**
 * 下单流程开始前登记，便于重启后确认"后置任务是否被中断"
 */
async function recordPostTradeStart(detail = {}) {
  await recordMaintenanceRun(POST_TRADE_JOB, 'pending', {
    ...detail,
    startedAt: new Date().toISOString()
  })
}

/**
 * 下单流程结束后登记（ok / partial / failed）
 * 必须把本次的 pending 行收尾，否则下次启动会误报"未完成的下单后置任务"
 */
async function recordPostTradeDone(status, detail = {}) {
  const payload = {
    ...detail,
    finishedAt: new Date().toISOString()
  }
  const pending = await queryOne(
    `
    SELECT id
    FROM maintenance_runs
    WHERE job_name = ? AND status = 'pending'
    ORDER BY id DESC
    LIMIT 1
    `,
    [POST_TRADE_JOB]
  ).catch(() => null)

  if (pending && pending.id) {
    await execute(
      `
      UPDATE maintenance_runs
      SET status = ?, detail = ?
      WHERE id = ?
      `,
      [String(status), JSON.stringify(payload), pending.id]
    ).catch(error => {
      global.errorLogger && global.errorLogger('更新运维任务状态失败:', error?.message || error)
    })
    return
  }

  await recordMaintenanceRun(POST_TRADE_JOB, status, payload)
}

/**
 * 启动时检查是否有被中断的下单后置任务（仅看最近 24 小时，避免历史记录反复告警）
 */
async function checkUnfinishedPostTrade() {
  // 只把"没有后续完成记录"的 pending 视为中断：
  // 旧实现每次完成后另插一条 ok 行，pending 行会一直留着，
  // 没有这个 NOT EXISTS 判断就会在下一次重启时误报。
  const row = await queryOne(
    `
    SELECT p.id, p.status, p.detail, p.created_at
    FROM maintenance_runs p
    WHERE p.job_name = ?
      AND p.status = 'pending'
      AND p.created_at >= ?
      AND NOT EXISTS (
        SELECT 1
        FROM maintenance_runs c
        WHERE c.job_name = p.job_name
          AND c.id > p.id
          AND c.status IN ('ok', 'partial', 'failed')
      )
    ORDER BY p.id DESC
    LIMIT 1
    `,
    [POST_TRADE_JOB, hoursAgo(POST_TRADE_ALERT_WINDOW_HOURS)]
  ).catch(() => null)
  if (!row) return null

  const payload = {
    runId: row.id,
    createdAt: row.created_at,
    detail: row.detail
  }
  global.errorLogger && global.errorLogger('检测到未完成的下单后置任务（可能因重启中断），请人工确认止盈/清理是否已执行', payload)
  await addEvent(
    'warn',
    'post_trade_incomplete',
    '检测到未完成的下单后置任务，请人工确认',
    payload
  ).catch(() => {})
  return row
}

module.exports = {
  PREFLIGHT_CATEGORY,
  POST_TRADE_JOB,
  runPreflight,
  recordPostTradeStart,
  recordPostTradeDone,
  checkUnfinishedPostTrade
}
