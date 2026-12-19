const schedule = require('node-schedule')
const { exec } = require('child_process')
const iconv = require('iconv-lite')
const { getAccountData, getServiceTime } = require('../services/binanceContractService')
const { getSettings } = require('../services/systemSettingsService')
const { getRuntimeChainStatus } = require('../services/runtimeChainService')
const {
  LIST_TYPES,
  STATE_KEYS,
  replaceSymbolList,
  setRuntimeState,
  getRuntimeStateSync,
  getSymbolListSync
} = require('../services/runtimeDataService')
const { reconcileEquityPeak } = require('../services/riskBudgetService')
const { updateAllExchangeInfo, updateAllATR } = require('../services/marketCacheService')
const { refreshUniverseSnapshot } = require('../services/universeService')
const { executeScheduledOrders } = require('../services/tradeExecutionService')
const { setTakeProfit, deleteAllInvalidOrders } = require('../services/positionLifecycleService')
const { sendAlertForEvent } = require('../services/alertService')
const {
  runPreflight,
  recordPostTradeStart,
  recordPostTradeDone,
  checkUnfinishedPostTrade
} = require('../services/tradingOpsService')

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function updateTime() {
  const dateObj1 = new Date()
  console.log('本地时间1:', dateObj1.toLocaleString())
  const time = await getServiceTime()
  if (!time) {
    return time
  }
  const timestamp = time.data.serverTime
  const dateObj = new Date(timestamp)
  const dateObj2 = new Date()
  const driftMs = timestamp - Date.now()
  console.log('本地时间2:', dateObj2.toLocaleString())
  console.log('币安服务器时间同步:', dateObj.toLocaleString())

  if (process.env.ENABLE_SYSTEM_TIME_SYNC !== '1') {
    global.logger.info(`检测到服务器时间偏差: ${driftMs}ms，未启用系统时间同步`)
    return { driftMs, synced: false }
  }

  if (process.platform !== 'win32') {
    global.logger.warn(`当前系统(${process.platform})不执行自动校时，请手动同步系统时间。偏差: ${driftMs}ms`)
    return { driftMs, synced: false }
  }

  const command = `set-date -Date '${(new Date(timestamp + 2000)).toLocaleString()}'`
  function execTime(shellCommand) {
    return new Promise(resolve => {
      exec(shellCommand, { shell: 'powershell.exe', encoding: 'buffer' }, (error, stdout) => {
        if (error) {
          global.errorLogger(`exec error: ${error}`)
          resolve({ driftMs, synced: false, error: String(error) })
          return
        }
        console.log('同步完成')
        resolve({ stdout: iconv.decode(stdout, 'cp936'), driftMs, synced: true })
      })
    })
  }
  return execTime(command)
}

async function initData() {
  const peakState = getRuntimeStateSync(STATE_KEYS.EQUITY_PEAK, null)
  const needsReconcile = !peakState || peakState.importedFromLegacy === true || !(Number(peakState.equity) > 0)
  if (needsReconcile) {
    const res = await getAccountData()
    if (res) {
      const equity = Number(res.totalMarginBalance || 0) || (Number(res.totalWalletBalance || 0) + Number(res.totalUnrealizedProfit || 0))
      const overrideRaw = Number(process.env.EQUITY_PEAK_OVERRIDE || 0)
      const overridePeak = Number.isFinite(overrideRaw) && overrideRaw > 0 ? overrideRaw : 0
      const reconciled = reconcileEquityPeak(peakState, equity, { overridePeak })
      await setRuntimeState(STATE_KEYS.EQUITY_PEAK, reconciled.state)
      global.logger.warn('初始化权益峰值已按真实权益校准', {
        oldPeak: Number(peakState && peakState.equity) || 0,
        newPeak: reconciled.state.equity,
        reason: reconciled.reason
      })
    } else {
      global.errorLogger('初始化历史权益峰值失败: 账户信息为空')
    }
  }

  if (!getRuntimeStateSync('bootstrap_blacklist_initialized', false) && getSymbolListSync(LIST_TYPES.BLACK).length === 0) {
    await replaceSymbolList(LIST_TYPES.BLACK, ['USDCUSDT'])
  }
  await setRuntimeState('bootstrap_blacklist_initialized', true)

  if (!getRuntimeStateSync('bootstrap_whitelist_initialized', false) && getSymbolListSync(LIST_TYPES.WHITE).length === 0) {
    await replaceSymbolList(LIST_TYPES.WHITE, ['BTCUSDT'])
  }
  await setRuntimeState('bootstrap_whitelist_initialized', true)

  await updateAllExchangeInfo()
}

async function refreshMarketCacheJob() {
  try {
    const settings = await getSettings().catch(() => ({ runtime_primary_chain: 'db', runtime_force_file_rollback: false }))
    const chainStatus = await getRuntimeChainStatus(settings)
    if (chainStatus.fallbackReason === 'manual_force_file_rollback') {
      global.logger.warn('检测到手动文件链路回退开关，当前以兼容模式执行定时任务')
    }
    global.logger.info(`当前运行链路: ${chainStatus.effectiveChain}`)
    global.logger.info('更新合约对开始')
    await updateAllExchangeInfo()
    // 指标刷新可能在 updateAllExchangeInfo 里已异步启动，这里等待同一次执行完成
    const indicatorOk = await updateAllATR().catch(error => {
      global.errorLogger('指标刷新失败:', error?.message || error)
      return false
    })
    // 07:00 预计算当日品种池：直接复用刚刷新的 klineSnapshot（30 日 quoteVolume），
    // 08:00 策略只抓候选池，不再全市场拉 760 个品种。
    const universe = await refreshUniverseSnapshot().catch(error => {
      global.errorLogger('07:00 品种池预计算失败，08:00 将回退全市场抓取:', error?.message || error)
      return null
    })
    global.logger.info('07:00 数据刷新完成', {
      indicatorOk,
      universeComplete: Boolean(universe && universe.complete),
      universeCount: universe && Array.isArray(universe.symbols) ? universe.symbols.length : 0,
      universeReason: universe && universe.reason
    })
    // 盘前预检：只复用缓存 + 1 次账户查询，失败会在 08:00 之前告警
    await runPreflight({ stage: '07:00' })
  } catch (error) {
    global.errorLogger('更新合约对失败', error)
  }
}

async function runStep(name, step) {
  const startedAt = Date.now()
  try {
    await step()
    global.logger.info('后置任务完成', { name, costMs: Date.now() - startedAt })
    return { name, ok: true, costMs: Date.now() - startedAt }
  } catch (error) {
    global.errorLogger(`后置任务失败: ${name}`, error?.message || error)
    return { name, ok: false, costMs: Date.now() - startedAt, error: error?.message || String(error) }
  }
}

async function executeTradingJob() {
  let started = false
  try {
    const settings = await getSettings().catch(() => ({ trading_enabled: true, risk_control_enabled: true, runtime_primary_chain: 'db' }))
    const chainStatus = await getRuntimeChainStatus(settings)
    if (chainStatus.fallbackReason === 'manual_force_file_rollback') {
      global.logger.warn('检测到手动文件链路回退开关，当前以兼容模式执行交易任务')
    }
    global.logger.info(`当前运行链路: ${chainStatus.effectiveChain}`)
    if (!settings.trading_enabled) {
      global.logger.info('交易开关关闭，跳过本轮定时下单')
      return
    }

    global.logger.info('获取下单交易数据下单')
    await recordPostTradeStart({ tradingMode: process.env.TRADING_MODE || 'paper' })
    started = true

    await executeScheduledOrders()

    const steps = []
    if (!settings.risk_control_enabled) {
      global.logger.info('风险控制开关关闭，跳过止盈与无效委托清理')
      steps.push({ name: 'risk_control', ok: true, skipped: true })
    } else {
      // 保留原有节奏：先给交易所几秒钟结算，再设置止盈/移动止损
      await sleep(3000)
      steps.push(await runStep('setTakeProfit', setTakeProfit))
      await sleep(10000)
      steps.push(await runStep('deleteAllInvalidOrders', () => deleteAllInvalidOrders(true)))
    }

    const allOk = steps.every(step => step.ok)
    await recordPostTradeDone(allOk ? 'ok' : 'partial', { steps })
  } catch (error) {
    global.errorLogger('定时下单任务失败', error?.message || error)
    if (started) {
      await recordPostTradeDone('failed', { reason: error?.message || String(error) })
    }
    // 日线未收盘 / 行情全部不可用属于"主动放弃"，必须显式告警，避免静默错过当天
    if (error && (error.code === 'MARKET_DATA_NOT_ROLLED' || error.code === 'MARKET_DATA_UNAVAILABLE')) {
      await sendAlertForEvent({
        level: 'error',
        category: error.code === 'MARKET_DATA_NOT_ROLLED' ? 'market_data_not_rolled' : 'market_data_unavailable',
        message: error.message,
        payload: { reason: error.message }
      }).catch(() => {})
    }
  }
}

module.exports = async function startTimingJobs() {
  global.logger.info('定时交易策略开始')
  await initData().catch(error => {
    global.errorLogger('初始化数据失败', error)
  })
  await checkUnfinishedPostTrade().catch(error => {
    global.errorLogger('检查未完成后置任务失败:', error?.message || error)
  })

  schedule.scheduleJob('4 0 7 * * *', async function () {
    await refreshMarketCacheJob()
  })

  schedule.scheduleJob('10 0 8 * * *', async function () {
    await executeTradingJob()
  })
  global.logger.info('定时任务已注册', {
    preflightJob: '07:00:04 刷新交易对 + 指标 + 盘前预检',
    tradingJob: '08:00:10 信号 + 下单 + 止盈 + 清理'
  })
}

module.exports.updateTime = updateTime
module.exports.refreshMarketCacheJob = refreshMarketCacheJob
module.exports.executeTradingJob = executeTradingJob
