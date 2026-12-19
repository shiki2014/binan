const { getExchangeInfo, getAccountData } = require('./binanceContractService')
const { getAllExchangeInfo, getOneIndex } = require('./strategyEngineService')
const { mapWithConcurrency } = require('../utils/concurrencyUtils')
const klineSnapshot = require('./klineSnapshotService')
const {
  LIST_TYPES,
  STATE_KEYS,
  replaceExchangeSymbols,
  upsertSymbolIndicators,
  replaceSymbolList,
  setRuntimeState,
  getRuntimeStateSync
} = require('./runtimeDataService')
const { reconcileEquityPeak } = require('./riskBudgetService')

// 线上机器为 2 核 / 1GB，默认并发不宜过高；可用 INDICATOR_FETCH_CONCURRENCY 调整
const DEFAULT_INDICATOR_FETCH_CONCURRENCY = 4
// 指标刷新总时间预算：网络异常时避免 760 个请求各等 30s 把 2 核机器拖住
const DEFAULT_INDICATOR_REFRESH_DEADLINE_SECONDS = 300
let updateAllATRRunning = null

function getIndicatorRefreshDeadlineMs() {
  const configured = Number(process.env.INDICATOR_REFRESH_DEADLINE_SECONDS)
  const seconds = Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_INDICATOR_REFRESH_DEADLINE_SECONDS
  return Math.max(seconds, 30) * 1000
}

function getIndicatorFetchConcurrency() {
  const configured = Number(process.env.INDICATOR_FETCH_CONCURRENCY)
  if (Number.isFinite(configured) && configured > 0) {
    return Math.min(Math.floor(configured), 32)
  }
  return DEFAULT_INDICATOR_FETCH_CONCURRENCY
}

// 批量刷新 ATR / 波动率 / 金叉死叉次数
// 说明：
// 1. 固定并发度，避免几百个请求瞬间打满权重限制；
// 2. 单个交易对失败只跳过该交易对，不会让整个任务永远停在“未完成”；
// 3. getOneIndex 在数据不足时返回 0，这类结果不写库，避免 ATR=0 污染指标表。
async function updateAllATR(callback) {
  // 已有任务在跑时直接复用（await 语义）：调用方可以确认“指标已刷新完成”，
  // 同时避免重复触发导致并发翻倍（2 核机器上尤其重要）
  if (updateAllATRRunning) {
    return updateAllATRRunning
  }

  updateAllATRRunning = doUpdateAllATR(callback).finally(() => {
    updateAllATRRunning = null
  })
  return updateAllATRRunning
}

async function doUpdateAllATR(callback) {
  const startedAt = Date.now()
  try {
    // 重建内存快照：复用本次指标请求返回的原始 K 线，不额外发请求
    klineSnapshot.clear()
    let snapshotCount = 0
    const exchangeInfo = await getAllExchangeInfo()
    const symbols = (Array.isArray(exchangeInfo) ? exchangeInfo : []).map(item => item.symbol)
    const concurrency = getIndicatorFetchConcurrency()
    const deadline = startedAt + getIndicatorRefreshDeadlineMs()
    const failedSymbols = []
    const insufficientSymbols = []

    const results = await mapWithConcurrency(symbols, concurrency, async (symbol) => {
      try {
        const indicators = await getOneIndex(symbol, { includeRaw: true })
        // getOneIndex 返回 0 表示历史 K 线不足（新上市标的），与真正的请求失败区分开
        if (indicators === 0) {
          insufficientSymbols.push(symbol)
          return null
        }
        if (!indicators || typeof indicators !== 'object') {
          failedSymbols.push(symbol)
          return null
        }
        const rawRows = indicators.rawRows
        delete indicators.rawRows
        if (Array.isArray(rawRows) && rawRows.length) {
          if (klineSnapshot.buildSnapshot(symbol, rawRows)) snapshotCount += 1
        }
        return [symbol, indicators]
      } catch (error) {
        failedSymbols.push(symbol)
        global.errorLogger('获取指标失败，跳过该交易对:', symbol, error?.message || error)
        return null
      }
    }, { shouldStop: () => Date.now() > deadline })

    // 未处理的位置是 undefined；返回 null 的（失败/历史不足）也算"已处理"
    const processed = results.filter(item => item !== undefined).length
    if (processed < symbols.length) {
      global.logger.warn('指标刷新超出时间预算，未处理部分将在下一轮刷新', {
        total: symbols.length,
        processed,
        deadlineSeconds: Math.round(getIndicatorRefreshDeadlineMs() / 1000)
      })
    }

    const indexObject = {}
    results.filter(Boolean).forEach(([symbol, indicators]) => {
      indexObject[symbol] = indicators
    })

    const updated = Object.keys(indexObject).length
    if (updated > 0) {
      await upsertSymbolIndicators(indexObject)
    }
    if (insufficientSymbols.length) {
      global.logger.info('部分交易对历史不足（新上市），暂不计算指标', {
        insufficient: insufficientSymbols.length,
        total: symbols.length,
        sample: insufficientSymbols.slice(0, 10)
      })
    }
    if (failedSymbols.length) {
      global.logger.warn('部分交易对指标更新失败，已跳过', {
        failed: failedSymbols.length,
        total: symbols.length,
        sample: failedSymbols.slice(0, 10)
      })
    }
    global.logger.info('更新 ATR/波动率/趋势震荡指标成功', {
      total: symbols.length,
      updated,
      failed: failedSymbols.length,
      insufficient: insufficientSymbols.length,
      concurrency,
      snapshot: snapshotCount,
      costMs: Date.now() - startedAt
    })
    if (typeof callback === 'function') callback(true)
    return true
  } catch (error) {
    global.errorLogger('更新 ATR/波动率/趋势震荡指标失败:', error?.message || error)
    if (typeof callback === 'function') callback(false)
    return false
  }
}

async function setBlackList(volatilityObject) {
  const symbols = Object.keys(volatilityObject || {})
  const blockList = []
  for (const symbol of symbols) {
    const volatility = volatilityObject[symbol]
    if (volatility < 0.001) {
      blockList.push(symbol)
    }
  }
  await replaceSymbolList(LIST_TYPES.BLACK, blockList)
  global.logger.info('设置黑名单成功')
}

async function setUpdateEquity() {
  const res = await getAccountData()
  if (!res) {
    global.errorLogger('账号历史最大权益更新失败: 账户信息为空')
    return false
  }
  const equity = Number(res.totalMarginBalance || 0) || (Number(res.totalWalletBalance || 0) + Number(res.totalUnrealizedProfit || 0))
  const oldState = getRuntimeStateSync(STATE_KEYS.EQUITY_PEAK, { equity: 0 })
  const overrideRaw = Number(process.env.EQUITY_PEAK_OVERRIDE || 0)
  const overridePeak = Number.isFinite(overrideRaw) && overrideRaw > 0 ? overrideRaw : 0
  const reconciled = reconcileEquityPeak(oldState, equity, { overridePeak })
  if (reconciled.changed) {
    await setRuntimeState(STATE_KEYS.EQUITY_PEAK, reconciled.state)
    global.logger.warn('账号历史最大权益已校准', {
      oldPeak: Number(oldState && oldState.equity) || 0,
      newPeak: reconciled.state.equity,
      reason: reconciled.reason
    })
  }
  global.logger.info('账号历史最大权益更新成功', { equity, peak: reconciled.state.equity })
  return true
}

async function updateAllExchangeInfo() {
  const res = await getExchangeInfo()
  const symbols = res && res.data && res.data.symbols
  if (!Array.isArray(symbols)) {
    global.logger.info('更新交易对失败')
    return false
  }
  // 排除交割合约（CURRENT_QUARTER / NEXT_QUARTER）：到期强制交割、无资金费率、盘口浅，
  // 与海龟趋势策略不匹配（历史上误下过 ETHUSDT_260925）。
  // 注意：币安除 PERPETUAL 外还有 TRADIFI_PERPETUAL（股票类永续），两者都必须保留，
  // 因此这里按"是否含 QUARTER"排除，而不是只放行 PERPETUAL。
  const data = symbols
    .filter(item => item.symbol.includes('USDT'))
    .filter(item => item.status === 'TRADING')
    .filter(item => !/QUARTER/i.test(String(item.contractType || '')))
  await replaceExchangeSymbols(data)
  global.logger.info('更新交易对成功')

  // 权益峰值：仅一次请求，失败不影响交易对缓存
  await setUpdateEquity().catch(error => {
    global.errorLogger('更新历史权益峰值失败:', error?.message || error)
  })
  // 指标刷新耗时较长，不阻塞调用方；用 in-flight 保护避免任务叠加，异常必须显式消费
  updateAllATR().catch(error => {
    global.errorLogger('更新指标任务异常:', error?.message || error)
  })
  return true
}

module.exports = {
  updateAllATR,
  setBlackList,
  setUpdateEquity,
  updateAllExchangeInfo
}
