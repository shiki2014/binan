/**
 * P0 风险预算 / 权益峰值 / 组合风险计算（纯函数，便于单测）
 *
 * 目标（与 P0 报告一致）：
 * - 单笔风险 = 真实权益 × risk_per_trade_pct（默认 0.5%），不再被 /3、min(margin/2, avail) 压缩；
 * - 回撤管理：>= 15% 风险减半，>= 20% 暂停新开/加仓（可按参数调整）；
 * - 持仓数、组合 heat、gross、单品种/单笔/当日名义均有上限；
 * - equity_peak 仅跟踪真实策略权益高水位；检测到 legacy/异常值时重置，而不是继续用 8000 压缩风险预算。
 */

const { findProtectiveStops, getPositionQuantity, getProtectiveSide, getOrderTriggerPrice } = require('../utils/protectiveStopUtils')

const DEFAULTS = {
  riskBudgetEnabled: true,
  riskMinOrderNotional: 50,
  riskPerTradePct: 0.005,
  maxOpenPositions: 12,
  maxPortfolioHeatPct: 0.10,
  maxGrossLeverage: 1.5,
  maxSingleOrderNotionalPct: 0.15,
  maxSymbolNotionalPct: 0.20,
  maxDailyOrderNotionalPct: 1.0,
  drawdownHalfAtPct: 0.15,
  drawdownStopAtPct: 0.20,
  missingStopRiskPct: 0.10
}

function toNumber(value, fallback = 0) {
  const num = Number(value)
  return Number.isFinite(num) ? num : fallback
}

function toBool(value, fallback = false) {
  if (value === true || value === false) return value
  if (value === 1 || value === '1') return true
  if (value === 0 || value === '0') return false
  const text = String(value === undefined || value === null ? '' : value).trim().toLowerCase()
  if (text === 'true') return true
  if (text === 'false') return false
  return fallback
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max)
}

/**
 * 把 trading_parameters 映射成风险配置；所有字段缺失时使用安全默认值。
 * 注意：tradeExecution 的“是否启用风险模式”会严格判断 original params.risk_budget_enabled === true，
 * 以保持旧测试/旧部署显式回退能力；生产经 normalizeParameters 后该字段为 true。
 */
function resolveRiskConfig(params = {}) {
  const p = params || {}
  const riskBudgetEnabled = toBool(p.risk_budget_enabled, DEFAULTS.riskBudgetEnabled)
  const riskMinOrderNotional = Math.max(0, toNumber(p.risk_min_order_notional, DEFAULTS.riskMinOrderNotional))
  const riskPerTradePct = clamp(toNumber(p.risk_per_trade_pct, DEFAULTS.riskPerTradePct), 0, 0.05)
  const maxOpenPositions = Math.floor(clamp(toNumber(p.max_open_positions, DEFAULTS.maxOpenPositions), 1, 100))
  const maxPortfolioHeatPct = clamp(toNumber(p.max_portfolio_heat_pct, DEFAULTS.maxPortfolioHeatPct), 0.01, 1)
  const maxGrossLeverage = clamp(toNumber(p.max_gross_leverage, DEFAULTS.maxGrossLeverage), 0.1, 10)
  const maxSingleOrderNotionalPct = clamp(toNumber(p.max_single_order_notional_pct, DEFAULTS.maxSingleOrderNotionalPct), 0.001, 1)
  const maxSymbolNotionalPct = clamp(toNumber(p.max_symbol_notional_pct, DEFAULTS.maxSymbolNotionalPct), 0.001, 2)
  const maxDailyOrderNotionalPct = clamp(toNumber(p.max_daily_order_notional_pct, DEFAULTS.maxDailyOrderNotionalPct), 0.001, 5)
  const drawdownHalfAtPct = clamp(toNumber(p.drawdown_half_at_pct, DEFAULTS.drawdownHalfAtPct), 0, 1)
  const drawdownStopAtPct = clamp(toNumber(p.drawdown_stop_at_pct, DEFAULTS.drawdownStopAtPct), 0, 1)
  const missingStopRiskPct = clamp(toNumber(p.missing_stop_risk_pct, DEFAULTS.missingStopRiskPct), 0.001, 0.5)

  return {
    riskBudgetEnabled,
    riskMinOrderNotional,
    riskPerTradePct,
    maxOpenPositions,
    maxPortfolioHeatPct,
    maxGrossLeverage,
    maxSingleOrderNotionalPct,
    maxSymbolNotionalPct,
    maxDailyOrderNotionalPct,
    drawdownHalfAtPct,
    drawdownStopAtPct,
    missingStopRiskPct
  }
}

/**
 * 仅跟踪真实高水位。
 * - 缺失/非法/importedFromLegacy：重置为当前权益（或 options.overridePeak）；
 * - 当前权益 > 已存峰值：上移；
 * - 其余保持。
 * 返回 { state, changed, reason }，不写数据库。
 */
function reconcileEquityPeak(peakState, currentEquity, options = {}) {
  const equity = Math.max(0, toNumber(currentEquity, 0))
  const raw = peakState && typeof peakState === 'object' ? peakState : {}
  const stored = toNumber(raw.equity, 0)
  const overridePeak = Math.max(0, toNumber(options.overridePeak, 0))
  const isLegacy = raw.importedFromLegacy === true
  const isValid = stored > 0 && Number.isFinite(stored)

  if (overridePeak > 0) {
    if (Math.abs(overridePeak - stored) > 1e-9 || isLegacy || raw.source !== 'override') {
      return {
        state: { equity: overridePeak, importedFromLegacy: false, source: 'override', reconciledAt: new Date().toISOString() },
        changed: true,
        reason: 'override'
      }
    }
    return { state: raw, changed: false, reason: 'override_unchanged' }
  }

  if (!isValid || isLegacy) {
    return {
      state: { equity, importedFromLegacy: false, source: 'reconciled_current_equity', reconciledAt: new Date().toISOString() },
      changed: true,
      reason: isLegacy ? 'legacy_reset_to_current_equity' : 'missing_or_invalid_reset_to_current_equity'
    }
  }

  if (equity > stored + 1e-9) {
    return {
      state: { ...raw, equity, importedFromLegacy: false, source: 'high_water_mark', updatedAt: new Date().toISOString() },
      changed: true,
      reason: 'new_high'
    }
  }
  return { state: raw, changed: false, reason: 'unchanged' }
}

/**
 * 根据真实权益 + 峰值计算本次风险预算。
 * @param {object} args { equity, peak, params, peakState }
 */
function computeEquityRisk({ equity, peak, params = {}, peakState = null } = {}) {
  const config = resolveRiskConfig(params)
  const actualEquity = Math.max(0, toNumber(equity, 0))
  let peakValue = Math.max(0, toNumber(peak, 0))
  if (peakState) {
    peakValue = Math.max(peakValue, toNumber(peakState.equity, 0))
  }
  if (peakValue < actualEquity) peakValue = actualEquity

  const drawdown = peakValue > 0 ? Math.max(0, (peakValue - actualEquity) / peakValue) : 0
  let riskMultiplier = 1
  let riskState = 'normal'
  if (config.drawdownStopAtPct > 0 && drawdown >= config.drawdownStopAtPct) {
    riskMultiplier = 0
    riskState = 'stopped'
  } else if (config.drawdownHalfAtPct > 0 && drawdown >= config.drawdownHalfAtPct) {
    riskMultiplier = 0.5
    riskState = 'half'
  }

  const riskPerTrade = actualEquity * config.riskPerTradePct * riskMultiplier
  const riskEquityForSizing = riskPerTrade / 0.02 // getPosition 以 2% × equityNumber 作为风险
  return {
    config,
    equity: actualEquity,
    peak: peakValue,
    drawdown,
    riskState,
    riskMultiplier,
    riskPerTrade,
    riskEquityForSizing,
    maxOpenPositions: config.maxOpenPositions,
    maxHeatAmount: actualEquity * config.maxPortfolioHeatPct,
    maxGrossNotional: actualEquity * config.maxGrossLeverage,
    maxSingleOrderNotional: actualEquity * config.maxSingleOrderNotionalPct,
    maxSymbolNotional: actualEquity * config.maxSymbolNotionalPct,
    maxDailyNotional: actualEquity * config.maxDailyOrderNotionalPct
  }
}

/**
 * 计算组合当前风险快照。
 * orders 可以是 openAlgoOrders + openOrders 的原始列表；按 protectiveStopUtils 判定。
 * 没有止损的仓位按 notional × missingStopRiskPct 估算风险（保守），并记入 missingStops，供巡检修复。
 */
function computePortfolioRisk({ positions = [], orders = [], equity = 0, params = {} } = {}) {
  const config = resolveRiskConfig(params)
  const list = Array.isArray(positions) ? positions.filter(item => getPositionQuantity(item) > 0) : []
  const orderList = Array.isArray(orders) ? orders : []
  const eq = Math.max(0, toNumber(equity, 0))
  let grossNotional = 0
  let heat = 0
  let lockedRisk = 0
  const perSymbolNotional = {}
  const missingStops = []
  let coveredPositions = 0

  for (const position of list) {
    const symbol = String(position.symbol || '')
    const qty = getPositionQuantity(position)
    const entry = toNumber(position.entryPrice, 0)
    const mark = toNumber(position.markPrice, 0)
    const notionalRaw = Math.abs(toNumber(position.notional, 0))
    const notional = notionalRaw > 0 ? notionalRaw : qty * (mark > 0 ? mark : entry)
    grossNotional += notional
    perSymbolNotional[symbol] = (perSymbolNotional[symbol] || 0) + notional

    const stops = findProtectiveStops(orderList, position)
    if (!stops.length) {
      const fallback = notional * config.missingStopRiskPct
      heat += fallback
      missingStops.push(`${symbol}:${position.positionSide || 'BOTH'}`)
      continue
    }
    coveredPositions += 1
    const primary = stops[0]
    const stopPrice = getOrderTriggerPrice(primary)
    let risk = 0
    const side = getProtectiveSide(position)
    if (side === 'SELL') {
      risk = Math.max(0, (entry - stopPrice) * qty)
    } else if (side === 'BUY') {
      risk = Math.max(0, (stopPrice - entry) * qty)
    }
    if (risk > 0) heat += risk
    else lockedRisk += Math.abs(risk)
  }

  const heatPct = eq > 0 ? heat / eq : 1
  return {
    openPositions: list.length,
    grossNotional,
    heat,
    heatPct,
    lockedRisk,
    perSymbolNotional,
    missingStops,
    coveredPositions,
    stopCoverageRatio: list.length ? coveredPositions / list.length : 1,
    equity: eq,
    maxOpenPositions: config.maxOpenPositions,
    maxHeatAmount: eq * config.maxPortfolioHeatPct,
    maxGrossNotional: eq * config.maxGrossLeverage,
    maxSingleOrderNotional: eq * config.maxSingleOrderNotionalPct,
    maxSymbolNotional: eq * config.maxSymbolNotionalPct,
    maxDailyNotional: eq * config.maxDailyOrderNotionalPct,
    config
  }
}

/**
 * 在组合/单笔/单品种/当日限额内，求可下的最大数量。
 * 返回 { ok, quantity, requestedQuantity, scale, binding, riskPerUnit, risk, notional }。
 * 调用方仍需按 stepSize 向下取整、校验最小名义。
 */
function computeAllowedQuantity({ quantity, price, stopPrice, caps = {} } = {}) {
  const requested = toNumber(quantity, 0)
  const p = toNumber(price, 0)
  const s = toNumber(stopPrice, 0)
  if (!(requested > 0) || !(p > 0)) {
    return { ok: false, quantity: 0, requestedQuantity: requested, scale: 0, binding: 'invalid_quantity_or_price', riskPerUnit: 0, risk: 0, notional: 0 }
  }
  const riskPerUnit = Math.abs(p - s)
  let allowed = requested
  let binding = 'requested'

  const constraints = []
  if (Number.isFinite(Number(caps.maxRiskAmount))) {
    constraints.push({ name: 'risk_or_heat', perUnit: riskPerUnit, amount: Math.max(0, Number(caps.maxRiskAmount)) })
  }
  if (Number.isFinite(Number(caps.maxNotionalAmount))) {
    constraints.push({ name: 'single_or_symbol_or_gross', perUnit: p, amount: Math.max(0, Number(caps.maxNotionalAmount)) })
  }
  if (Number.isFinite(Number(caps.maxDailyAmount))) {
    constraints.push({ name: 'daily_notional', perUnit: p, amount: Math.max(0, Number(caps.maxDailyAmount)) })
  }
  for (const c of constraints) {
    if (!(c.perUnit > 0)) continue
    const maxBy = c.amount / c.perUnit
    if (maxBy < allowed - 1e-12) {
      allowed = Math.max(0, maxBy)
      binding = c.name
    }
  }

  if (!(allowed > 0)) {
    return { ok: false, quantity: 0, requestedQuantity: requested, scale: 0, binding, riskPerUnit, risk: 0, notional: 0 }
  }
  const scale = allowed / requested
  return {
    ok: true,
    quantity: allowed,
    requestedQuantity: requested,
    scale,
    scaled: scale < 1 - 1e-12,
    binding,
    riskPerUnit,
    risk: allowed * riskPerUnit,
    notional: allowed * p
  }
}

module.exports = {
  DEFAULTS,
  resolveRiskConfig,
  reconcileEquityPeak,
  computeEquityRisk,
  computePortfolioRisk,
  computeAllowedQuantity
}
