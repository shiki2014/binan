const { all, run } = require('../core/dbClient')
const { formatDbDate } = require('../utils/timeUtils')

const DEFAULT_TRADING_PARAMETERS = {
  min_order_notional: Number(process.env.MIN_ORDER_NOTIONAL || 5),
  stop_trigger_buffer: Number(process.env.STOP_TRIGGER_BUFFER || 0.001),
  max_add_order_ratio: 1,
  single_order_notional_limit: Number(process.env.SINGLE_ORDER_NOTIONAL_LIMIT || 200),
  daily_order_notional_limit: Number(process.env.DAILY_ORDER_NOTIONAL_LIMIT || 2000),
  max_position_notional_limit: Number(process.env.MAX_POSITION_NOTIONAL_LIMIT || 1000),
  trend_filter_enabled: process.env.TREND_FILTER_ENABLED !== '0',
  trend_filter_timeframe: process.env.TREND_FILTER_TIMEFRAME || '1d',
  trend_filter_ma_type: process.env.TREND_FILTER_MA_TYPE || 'EMA',
  trend_filter_fast_period: Number(process.env.TREND_FILTER_FAST_PERIOD || 20),
  trend_filter_slow_period: Number(process.env.TREND_FILTER_SLOW_PERIOD || 60),
  trend_filter_slope_lookback: Number(process.env.TREND_FILTER_SLOPE_LOOKBACK || 5),
  trend_filter_deadband_pct: Number(process.env.TREND_FILTER_DEADBAND_PCT || 0.002),
  trend_filter_neutral_policy: process.env.TREND_FILTER_NEUTRAL_POLICY || 'allow',
  trend_filter_fail_mode: process.env.TREND_FILTER_FAIL_MODE || 'block',
  // ===== P0 风险预算 / 仓位限制（默认开启；显式 RISK_BUDGET_ENABLED=0 可回退旧公式）=====
  risk_budget_enabled: process.env.RISK_BUDGET_ENABLED !== '0',
  risk_min_order_notional: Number(process.env.RISK_MIN_ORDER_NOTIONAL || 50),
  risk_per_trade_pct: Number(process.env.RISK_PER_TRADE_PCT || 0.005),
  max_open_positions: Number(process.env.MAX_OPEN_POSITIONS || 12),
  max_portfolio_heat_pct: Number(process.env.MAX_PORTFOLIO_HEAT_PCT || 0.10),
  max_gross_leverage: Number(process.env.MAX_GROSS_LEVERAGE || 1.5),
  max_single_order_notional_pct: Number(process.env.MAX_SINGLE_ORDER_NOTIONAL_PCT || 0.15),
  max_symbol_notional_pct: Number(process.env.MAX_SYMBOL_NOTIONAL_PCT || 0.20),
  max_daily_order_notional_pct: Number(process.env.MAX_DAILY_ORDER_NOTIONAL_PCT || 1.0),
  drawdown_half_at_pct: Number(process.env.DRAWDOWN_HALF_AT_PCT || 0.15),
  drawdown_stop_at_pct: Number(process.env.DRAWDOWN_STOP_AT_PCT || 0.20),
  missing_stop_risk_pct: Number(process.env.MISSING_STOP_RISK_PCT || 0.10),
  // ===== P0 品种池过滤（不满足条件的不参与新开/加仓；已有持仓仍可管理/移动止损）=====
  universe_filter_enabled: process.env.UNIVERSE_FILTER_ENABLED !== '0',
  universe_exclude_tradfi: process.env.UNIVERSE_EXCLUDE_TRADFI !== '0',
  universe_exclude_stablecoins: process.env.UNIVERSE_EXCLUDE_STABLECOINS !== '0',
  universe_min_listing_days: Number(process.env.UNIVERSE_MIN_LISTING_DAYS || 90),
  universe_min_quote_volume_30d: Number(process.env.UNIVERSE_MIN_QUOTE_VOLUME_30D || 10000000),
  universe_max_symbols: Number(process.env.UNIVERSE_MAX_SYMBOLS || 60)
}

function parseValue(raw) {
  try {
    return JSON.parse(raw)
  } catch (error) {
    return raw
  }
}

function toBoolean(value, fallback = true) {
  if (value === true || value === false) return value
  if (value === 1 || value === '1') return true
  if (value === 0 || value === '0') return false
  const text = String(value || '').trim().toLowerCase()
  if (text === 'true') return true
  if (text === 'false') return false
  return fallback
}

function normalizeOption(value, allowedValues, fallbackValue) {
  const text = String(value || '').trim().toLowerCase()
  return allowedValues.includes(text) ? text : fallbackValue
}

function normalizeParameters(input = {}) {
  const minOrderNotional = Number(input.min_order_notional)
  const stopTriggerBuffer = Number(input.stop_trigger_buffer)
  const maxAddOrderRatio = Number(input.max_add_order_ratio)
  const singleOrderNotionalLimit = Number(input.single_order_notional_limit)
  const dailyOrderNotionalLimit = Number(input.daily_order_notional_limit)
  const maxPositionNotionalLimit = Number(input.max_position_notional_limit)
  const trendFilterFastPeriod = Math.floor(Number(input.trend_filter_fast_period))
  const trendFilterSlowPeriod = Math.floor(Number(input.trend_filter_slow_period))
  const normalizedFastPeriod = Number.isFinite(trendFilterFastPeriod) && trendFilterFastPeriod >= 2 ? trendFilterFastPeriod : 20
  const normalizedSlowPeriod = Number.isFinite(trendFilterSlowPeriod) && trendFilterSlowPeriod > normalizedFastPeriod
    ? trendFilterSlowPeriod
    : Math.max(60, normalizedFastPeriod + 1)
  const trendFilterSlopeLookback = Math.floor(Number(input.trend_filter_slope_lookback))
  const trendFilterDeadbandPct = Number(input.trend_filter_deadband_pct)
  const positiveOr = (value, fallback) => {
    const num = Number(value)
    return Number.isFinite(num) && num > 0 ? num : fallback
  }
  const nonNegativeOr = (value, fallback) => {
    const num = Number(value)
    return Number.isFinite(num) && num >= 0 ? num : fallback
  }
  const percentOr = (value, fallback, max) => {
    const num = Number(value)
    return Number.isFinite(num) && num > 0 && num <= max ? num : fallback
  }

  return {
    min_order_notional: Number.isFinite(minOrderNotional) && minOrderNotional > 0 ? minOrderNotional : 5,
    stop_trigger_buffer: Number.isFinite(stopTriggerBuffer) && stopTriggerBuffer > 0 ? stopTriggerBuffer : 0.001,
    max_add_order_ratio: Number.isFinite(maxAddOrderRatio) && maxAddOrderRatio >= 0 && maxAddOrderRatio <= 1 ? maxAddOrderRatio : 1,
    single_order_notional_limit: Number.isFinite(singleOrderNotionalLimit) && singleOrderNotionalLimit > 0 ? singleOrderNotionalLimit : 200,
    daily_order_notional_limit: Number.isFinite(dailyOrderNotionalLimit) && dailyOrderNotionalLimit > 0 ? dailyOrderNotionalLimit : 2000,
    max_position_notional_limit: Number.isFinite(maxPositionNotionalLimit) && maxPositionNotionalLimit > 0 ? maxPositionNotionalLimit : 1000,
    trend_filter_enabled: toBoolean(input.trend_filter_enabled, true),
    trend_filter_timeframe: normalizeOption(input.trend_filter_timeframe, ['1d', '1h'], '1d'),
    trend_filter_ma_type: normalizeOption(input.trend_filter_ma_type, ['ema', 'sma'], 'ema').toUpperCase(),
    trend_filter_fast_period: normalizedFastPeriod,
    trend_filter_slow_period: normalizedSlowPeriod,
    trend_filter_slope_lookback: Number.isFinite(trendFilterSlopeLookback) && trendFilterSlopeLookback >= 1 ? trendFilterSlopeLookback : 5,
    trend_filter_deadband_pct: Number.isFinite(trendFilterDeadbandPct) && trendFilterDeadbandPct >= 0 && trendFilterDeadbandPct <= 0.05 ? trendFilterDeadbandPct : 0.002,
    trend_filter_neutral_policy: normalizeOption(input.trend_filter_neutral_policy, ['allow', 'block'], 'allow'),
    trend_filter_fail_mode: normalizeOption(input.trend_filter_fail_mode, ['allow', 'block'], 'block'),
    risk_budget_enabled: toBoolean(input.risk_budget_enabled, true),
    risk_min_order_notional: positiveOr(input.risk_min_order_notional, 50),
    risk_per_trade_pct: percentOr(input.risk_per_trade_pct, 0.005, 0.05),
    max_open_positions: Math.floor(positiveOr(input.max_open_positions, 12)),
    max_portfolio_heat_pct: percentOr(input.max_portfolio_heat_pct, 0.10, 1),
    max_gross_leverage: positiveOr(input.max_gross_leverage, 1.5),
    max_single_order_notional_pct: percentOr(input.max_single_order_notional_pct, 0.15, 1),
    max_symbol_notional_pct: percentOr(input.max_symbol_notional_pct, 0.20, 2),
    max_daily_order_notional_pct: percentOr(input.max_daily_order_notional_pct, 1.0, 5),
    drawdown_half_at_pct: nonNegativeOr(input.drawdown_half_at_pct, 0.15),
    drawdown_stop_at_pct: nonNegativeOr(input.drawdown_stop_at_pct, 0.20),
    missing_stop_risk_pct: percentOr(input.missing_stop_risk_pct, 0.10, 0.5),
    universe_filter_enabled: toBoolean(input.universe_filter_enabled, true),
    universe_exclude_tradfi: toBoolean(input.universe_exclude_tradfi, true),
    universe_exclude_stablecoins: toBoolean(input.universe_exclude_stablecoins, true),
    universe_min_listing_days: Math.floor(nonNegativeOr(input.universe_min_listing_days, 90)),
    universe_min_quote_volume_30d: nonNegativeOr(input.universe_min_quote_volume_30d, 10000000),
    universe_max_symbols: Math.floor(positiveOr(input.universe_max_symbols, 60))
  }
}

async function getTradingParameters() {
  const rows = await all('SELECT key, value FROM trading_parameters')
  const fromDb = {}
  for (const row of rows) {
    fromDb[row.key] = parseValue(row.value)
  }
  return normalizeParameters({
    ...DEFAULT_TRADING_PARAMETERS,
    ...fromDb
  })
}

function validateTradingParameterUpdate(payload = {}) {
  const output = {}

  if (Object.prototype.hasOwnProperty.call(payload, 'min_order_notional')) {
    const value = Number(payload.min_order_notional)
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error('min_order_notional 必须是大于 0 的数字')
    }
    output.min_order_notional = value
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'stop_trigger_buffer')) {
    const value = Number(payload.stop_trigger_buffer)
    if (!Number.isFinite(value) || value <= 0 || value > 0.1) {
      throw new Error('stop_trigger_buffer 必须在 (0, 0.1] 范围内')
    }
    output.stop_trigger_buffer = value
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'max_add_order_ratio')) {
    const value = Number(payload.max_add_order_ratio)
    if (!Number.isFinite(value) || value < 0 || value > 1) {
      throw new Error('max_add_order_ratio 必须在 [0, 1] 范围内')
    }
    output.max_add_order_ratio = value
  }
  const positiveLimitFields = [
    'single_order_notional_limit',
    'daily_order_notional_limit',
    'max_position_notional_limit'
  ]
  for (const field of positiveLimitFields) {
    if (!Object.prototype.hasOwnProperty.call(payload, field)) continue
    const value = Number(payload[field])
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`${field} 必须是大于 0 的数字`)
    }
    output[field] = value
  }
  // ===== P0 风险预算 / 品种池参数 =====
  const booleanRiskFields = ['risk_budget_enabled', 'universe_filter_enabled', 'universe_exclude_tradfi', 'universe_exclude_stablecoins']
  for (const field of booleanRiskFields) {
    if (Object.prototype.hasOwnProperty.call(payload, field)) {
      output[field] = toBoolean(payload[field], true)
    }
  }
  const riskPercentRanges = {
    risk_per_trade_pct: [0, 0.05],
    max_portfolio_heat_pct: [0.01, 1],
    max_single_order_notional_pct: [0.001, 1],
    max_symbol_notional_pct: [0.001, 2],
    max_daily_order_notional_pct: [0.001, 5],
    drawdown_half_at_pct: [0, 1],
    drawdown_stop_at_pct: [0, 1],
    missing_stop_risk_pct: [0.001, 0.5]
  }
  for (const [field, [min, max]] of Object.entries(riskPercentRanges)) {
    if (!Object.prototype.hasOwnProperty.call(payload, field)) continue
    const value = Number(payload[field])
    if (!Number.isFinite(value) || value < min || value > max) {
      throw new Error(`${field} 必须在 [${min}, ${max}] 范围内`)
    }
    output[field] = value
  }
  const positiveRiskFields = ['max_open_positions', 'max_gross_leverage', 'universe_max_symbols', 'risk_min_order_notional']
  for (const field of positiveRiskFields) {
    if (!Object.prototype.hasOwnProperty.call(payload, field)) continue
    const value = Number(payload[field])
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`${field} 必须是大于 0 的数字`)
    }
    output[field] = field === 'max_open_positions' || field === 'universe_max_symbols' ? Math.floor(value) : value
  }
  const nonNegativeRiskFields = ['universe_min_listing_days', 'universe_min_quote_volume_30d']
  for (const field of nonNegativeRiskFields) {
    if (!Object.prototype.hasOwnProperty.call(payload, field)) continue
    const value = Number(payload[field])
    if (!Number.isFinite(value) || value < 0) {
      throw new Error(`${field} 必须是非负数字`)
    }
    output[field] = field === 'universe_min_listing_days' ? Math.floor(value) : value
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'trend_filter_enabled')) {
    output.trend_filter_enabled = toBoolean(payload.trend_filter_enabled, true)
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'trend_filter_timeframe')) {
    const value = normalizeOption(payload.trend_filter_timeframe, ['1d', '1h'], '')
    if (!value) {
      throw new Error('trend_filter_timeframe 必须是 1d 或 1h')
    }
    output.trend_filter_timeframe = value
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'trend_filter_ma_type')) {
    const value = normalizeOption(payload.trend_filter_ma_type, ['ema', 'sma'], '')
    if (!value) {
      throw new Error('trend_filter_ma_type 必须是 EMA 或 SMA')
    }
    output.trend_filter_ma_type = value.toUpperCase()
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'trend_filter_fast_period')) {
    const value = Number(payload.trend_filter_fast_period)
    if (!Number.isInteger(value) || value < 2 || value > 500) {
      throw new Error('trend_filter_fast_period 必须是 2 到 500 之间的整数')
    }
    output.trend_filter_fast_period = value
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'trend_filter_slow_period')) {
    const value = Number(payload.trend_filter_slow_period)
    const fastPeriod = Number(output.trend_filter_fast_period || payload.trend_filter_fast_period || DEFAULT_TRADING_PARAMETERS.trend_filter_fast_period)
    if (!Number.isInteger(value) || value <= fastPeriod || value > 500) {
      throw new Error('trend_filter_slow_period 必须是大于快线周期且不超过 500 的整数')
    }
    output.trend_filter_slow_period = value
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'trend_filter_slope_lookback')) {
    const value = Number(payload.trend_filter_slope_lookback)
    if (!Number.isInteger(value) || value < 1 || value > 100) {
      throw new Error('trend_filter_slope_lookback 必须是 1 到 100 之间的整数')
    }
    output.trend_filter_slope_lookback = value
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'trend_filter_deadband_pct')) {
    const value = Number(payload.trend_filter_deadband_pct)
    if (!Number.isFinite(value) || value < 0 || value > 0.05) {
      throw new Error('trend_filter_deadband_pct 必须在 [0, 0.05] 范围内')
    }
    output.trend_filter_deadband_pct = value
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'trend_filter_neutral_policy')) {
    const value = normalizeOption(payload.trend_filter_neutral_policy, ['allow', 'block'], '')
    if (!value) {
      throw new Error('trend_filter_neutral_policy 必须是 allow 或 block')
    }
    output.trend_filter_neutral_policy = value
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'trend_filter_fail_mode')) {
    const value = normalizeOption(payload.trend_filter_fail_mode, ['allow', 'block'], '')
    if (!value) {
      throw new Error('trend_filter_fail_mode 必须是 allow 或 block')
    }
    output.trend_filter_fail_mode = value
  }
  return output
}

async function updateTradingParameters(payload = {}) {
  const updates = validateTradingParameterUpdate(payload)
  const entries = Object.entries(updates)
  if (!entries.length) {
    return getTradingParameters()
  }

  const now = formatDbDate()
  for (const [key, value] of entries) {
    await run(
      `
      INSERT INTO trading_parameters(key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        value = excluded.value,
        updated_at = excluded.updated_at
      `,
      [key, JSON.stringify(value), now]
    )
  }

  return getTradingParameters()
}

async function getTradingParameterValue(key, fallbackValue) {
  const params = await getTradingParameters()
  if (Object.prototype.hasOwnProperty.call(params, key)) {
    return params[key]
  }
  return fallbackValue
}

module.exports = {
  DEFAULT_TRADING_PARAMETERS,
  validateTradingParameterUpdate,
  getTradingParameters,
  updateTradingParameters,
  getTradingParameterValue
}
