const { getAccountData } = require('./binanceContractService')
const { STATE_KEYS, getRuntimeStateSync, setRuntimeState } = require('./runtimeDataService')
const { resolveRiskConfig, reconcileEquityPeak, computeEquityRisk } = require('./riskBudgetService')

function normalizeAccountSnapshot(accountSnapshot) {
  if (!accountSnapshot || typeof accountSnapshot !== 'object') {
    return null
  }
  return accountSnapshot
}

async function getOpenPositions(accountSnapshot = null) {
  const res = normalizeAccountSnapshot(accountSnapshot) || await getAccountData()
  if (!res || !Array.isArray(res.positions)) return []
  return res.positions.filter(item => {
    return Math.abs(Number(item.positionAmt || 0)) > 0
  })
}

async function getRiskParameters() {
  try {
    const { getTradingParameters } = require('./tradingParameterService')
    return await getTradingParameters()
  } catch (error) {
    global.errorLogger && global.errorLogger('读取风险参数失败，使用 P0 默认风险预算:', error?.message || error)
    return { risk_budget_enabled: true }
  }
}

/**
 * P0 权益/风险预算：
 * - 真实权益：totalMarginBalance（wallet + unrealized）；无法取得时才回退 wallet + unrealized。
 * - 峰值：只认真实高水位；legacy/非法 8000 会被重置（或 EQUITY_PEAK_OVERRIDE 指定）。
 * - 默认 risk_budget_enabled=true：单笔风险 = 真实权益 × risk_per_trade_pct × 回撤系数；
 *   `num` 仍作为 getPosition 的“风险权益”参数（getPosition 按 2% × num 计算风险），所以 num = riskPerTrade / 0.02。
 * - 显式 risk_budget_enabled=false 时保留旧公式，便于回退对照；但峰值仍会被纠正/更新。
 */
async function getEquityAmount(accountSnapshot = null) {
  const res = normalizeAccountSnapshot(accountSnapshot) || await getAccountData()
  if (!res) {
    const error = new Error('获取账户信息失败，无法计算权益')
    error.code = 'ACCOUNT_DATA_UNAVAILABLE'
    throw error
  }

  const walletBalance = Number(res.totalWalletBalance || 0)
  const unrealizedPnl = Number(res.totalUnrealizedProfit || 0)
  const marginBalance = Number(res.totalMarginBalance || (walletBalance + unrealizedPnl) || 0)
  const availableBalance = Number(res.availableBalance || 0)
  const actualEquity = marginBalance > 0 ? marginBalance : (walletBalance + unrealizedPnl)

  const params = await getRiskParameters()
  const config = resolveRiskConfig(params)

  const peakState = getRuntimeStateSync(STATE_KEYS.EQUITY_PEAK, { equity: 0 })
  const overridePeakRaw = Number(process.env.EQUITY_PEAK_OVERRIDE || 0)
  const overridePeak = Number.isFinite(overridePeakRaw) && overridePeakRaw > 0 ? overridePeakRaw : 0
  const reconciled = reconcileEquityPeak(peakState, actualEquity, { overridePeak })
  if (reconciled.changed) {
    try {
      await setRuntimeState(STATE_KEYS.EQUITY_PEAK, reconciled.state)
      global.logger && global.logger.warn('权益峰值已按真实权益校准', {
        oldPeak: Number(peakState && peakState.equity) || 0,
        newPeak: reconciled.state.equity,
        reason: reconciled.reason
      })
    } catch (error) {
      global.errorLogger && global.errorLogger('写入校准后的权益峰值失败:', error?.message || error)
    }
  }

  const peak = Math.max(actualEquity, Number(reconciled.state.equity) || 0)

  if (config.riskBudgetEnabled) {
    const risk = computeEquityRisk({ equity: actualEquity, peak, params, peakState: reconciled.state })
    global.logger && global.logger.info('风险预算', {
      equity: Number(actualEquity.toFixed(2)),
      peak: Number(peak.toFixed(2)),
      drawdown: Number((risk.drawdown * 100).toFixed(2)) + '%',
      riskState: risk.riskState,
      riskPerTrade: Number(risk.riskPerTrade.toFixed(2)),
      maxOpenPositions: risk.maxOpenPositions,
      maxHeatAmount: Number(risk.maxHeatAmount.toFixed(2)),
      grossCap: Number(risk.maxGrossNotional.toFixed(2))
    })
    return {
      num: risk.riskEquityForSizing,
      // 以下为 P0 诊断/兼容字段
      equity: actualEquity,
      walletBalance,
      unrealizedPnl,
      marginBalance,
      availableBalance,
      peak,
      drawdown: risk.drawdown,
      withdrawalAmplitude: Number(risk.drawdown.toFixed(3)).toString(),
      riskState: risk.riskState,
      riskMultiplier: risk.riskMultiplier,
      riskPerTrade: risk.riskPerTrade,
      riskConfig: risk.config,
      maxOpenPositions: risk.maxOpenPositions,
      maxHeatAmount: risk.maxHeatAmount,
      maxGrossNotional: risk.maxGrossNotional,
      maxSingleOrderNotional: risk.maxSingleOrderNotional,
      maxSymbolNotional: risk.maxSymbolNotional,
      maxDailyNotional: risk.maxDailyNotional,
      riskBudgetEnabled: true
    }
  }

  // 回退：旧公式（仅用于显式 risk_budget_enabled=false 的对照/回滚）
  const legacyEquity = Math.min(marginBalance / 2, availableBalance)
  const drawdown = peak > 0 ? Math.max(0, (peak - actualEquity) / peak) : 0
  global.logger && global.logger.info('旧风险预算模式', {
    equity: Number(actualEquity.toFixed(2)),
    drawdown: drawdown.toFixed(3),
    legacyNum: Number(((legacyEquity / 3) * Math.pow(1 - Number(drawdown.toFixed(3)), 2)).toFixed(2))
  })
  return {
    num: (legacyEquity / 3) * Math.pow(1 - Number(drawdown.toFixed(3)), 2),
    withdrawalAmplitude: drawdown.toFixed(3),
    equity: actualEquity,
    peak,
    drawdown,
    riskBudgetEnabled: false
  }
}

module.exports = {
  getOpenPositions,
  getEquityAmount
}
