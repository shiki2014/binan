/**
 * 管理台手工仓位操作：平仓 / 加仓 / 更新止损 / 更新止盈
 *
 * 设计原则：
 * 1. 先预览（dryRun）再执行，预览会做完整校验，不发送任何订单
 * 2. 校验复用策略侧同一套规则（止损方向、单笔/持仓/当日限额、精度）
 * 3. 执行必须显式 confirm，并写入审计日志
 * 4. 平仓/加仓/止盈走市价单；止损复用 setStopPrice（自带冲突单替换与回滚）
 */
const {
  getAccountData,
  setStopPrice,
  validateStopPrice,
  getBookTicker,
  closePositionMarket,
  openPositionMarket,
  setTakeProfitPrice
} = require('./binanceContractService')
const { getExchangeSymbolsSync } = require('./runtimeDataService')
const { getTradingParameters } = require('./tradingParameterService')
const { getTodaySubmittedNotional } = require('./tradeJournalService')
const { getSettings } = require('./systemSettingsService')

const ACTION_CLOSE = 'close'
const ACTION_ADD = 'add'
const ACTION_STOP = 'update_stop'
const ACTION_TAKE_PROFIT = 'update_take_profit'
const ACTIONS = [ACTION_CLOSE, ACTION_ADD, ACTION_STOP, ACTION_TAKE_PROFIT]
// 币安 USDⓈ-M 标准费率（VIP0）：Maker 0.02% / Taker 0.05%
const MAKER_FEE_RATE = 0.0002
const TAKER_FEE_RATE = 0.0005
const CLOSE_TYPES = ['market', 'limit', 'counterparty', 'queue']

function toNumber(value, fallback = 0) {
  const num = Number(value)
  return Number.isFinite(num) ? num : fallback
}

function normalizeSide(value) {
  const text = String(value || '').trim().toUpperCase()
  if (text === 'LONG' || text === 'SHORT') return text
  return ''
}

function findExchangeSymbol(symbol) {
  const list = getExchangeSymbolsSync() || []
  return list.find(item => String(item && item.symbol) === String(symbol)) || null
}

function findFilter(filters, filterType) {
  const list = Array.isArray(filters) ? filters : []
  return list.find(item => String(item && item.filterType) === filterType) || null
}

function alignToTick(price, tickSize) {
  const tick = Number(tickSize)
  if (!Number.isFinite(tick) || tick <= 0) return price
  const decimals = Math.max(0, Math.round(-Math.log10(tick)))
  const aligned = Math.round(Number(price) / tick) * tick
  return Number(aligned.toFixed(decimals))
}

function floorToStep(quantity, stepSize) {
  const step = Number(stepSize)
  if (!Number.isFinite(step) || step <= 0) return quantity
  const precision = Math.max(0, Math.round(-Math.log10(step)))
  const factor = Math.pow(10, precision)
  return Math.floor(Number(quantity) * factor) / factor
}

async function loadPosition(symbol, positionSide) {
  const account = await getAccountData()
  const positions = Array.isArray(account && account.positions) ? account.positions : []
  const targetSide = normalizeSide(positionSide)
  const matched = positions.filter(item => String(item && item.symbol) === String(symbol))
  if (!matched.length) {
    return { position: null, account, reason: `${symbol} 当前没有持仓` }
  }
  if (targetSide) {
    const exact = matched.find(item => normalizeSide(item.positionSide) === targetSide)
    if (!exact) return { position: null, account, reason: `${symbol} 没有 ${targetSide} 方向持仓` }
    return { position: exact, account }
  }
  const nonZero = matched.filter(item => Math.abs(toNumber(item.positionAmt)) > 0)
  if (nonZero.length === 1) return { position: nonZero[0], account }
  if (nonZero.length > 1) {
    return { position: null, account, reason: `${symbol} 同时存在多空持仓，请指定 positionSide` }
  }
  return { position: matched[0], account }
}

function buildClientOrderId(action, symbol) {
  const shortSymbol = String(symbol || '').replace(/[^A-Z0-9]/gi, '').slice(0, 14)
  const actionCode = { [ACTION_CLOSE]: 'c', [ACTION_ADD]: 'a', [ACTION_STOP]: 's', [ACTION_TAKE_PROFIT]: 't' }[action] || 'x'
  return `m-${actionCode}-${shortSymbol}-${Date.now().toString(36)}`.slice(0, 36)
}

async function buildPreview({ action, symbol, positionSide, quantity, price, closeType, postOnly }) {
  const normalizedAction = String(action || '').trim()
  if (!ACTIONS.includes(normalizedAction)) {
    throw new Error(`不支持的操作: ${action}`)
  }
  if (!symbol) throw new Error('缺少 symbol')

  const { position, reason } = await loadPosition(symbol, positionSide)
  if (!position) throw new Error(reason || '未找到持仓')

  const realSide = normalizeSide(position.positionSide) || normalizeSide(positionSide)
  const positionAmt = Math.abs(toNumber(position.positionAmt))
  const markPrice = toNumber(position.markPrice) || toNumber(position.entryPrice)
  if (!(positionAmt > 0)) throw new Error('持仓数量为 0，无法操作')
  if (!(markPrice > 0)) throw new Error('无法获取有效标记价格')

  const exchangeSymbol = findExchangeSymbol(symbol)
  const filters = exchangeSymbol ? exchangeSymbol.filters : []
  const lotSize = findFilter(filters, 'LOT_SIZE') || findFilter(filters, 'MARKET_LOT_SIZE')
  const priceFilter = findFilter(filters, 'PRICE_FILTER')
  const minNotionalFilter = findFilter(filters, 'MIN_NOTIONAL')
  const stepSize = lotSize ? lotSize.stepSize : 0
  const params = await getTradingParameters()
  const singleLimit = toNumber(params.single_order_notional_limit, 200)
  const positionLimit = toNumber(params.max_position_notional_limit, 1000)
  const dailyLimit = toNumber(params.daily_order_notional_limit, 2000)
  const minNotional = Math.max(toNumber(params.min_order_notional, 5), toNumber(minNotionalFilter && minNotionalFilter.notional, 0))

  const errors = []
  const preview = {
    action: normalizedAction,
    symbol,
    positionSide: realSide,
    positionAmt,
    markPrice,
    pricePrecision: exchangeSymbol ? Number(exchangeSymbol.pricePrecision || 2) : 2
  }

  if (normalizedAction === ACTION_CLOSE) {
    const normalizedCloseType = String(closeType || 'market').toLowerCase()
    if (!CLOSE_TYPES.includes(normalizedCloseType)) {
      errors.push(`不支持的平仓方式: ${closeType}`)
    }
    let resolvedPrice = 0
    if (normalizedCloseType === 'limit') {
      resolvedPrice = toNumber(price)
      if (!(resolvedPrice > 0)) errors.push('限价必须大于 0')
      resolvedPrice = alignToTick(resolvedPrice, priceFilter ? priceFilter.tickSize : 0)
    } else if (normalizedCloseType === 'counterparty' || normalizedCloseType === 'queue') {
      const ticker = await getBookTicker(symbol)
      if (normalizedCloseType === 'counterparty') {
        resolvedPrice = realSide === 'LONG' ? ticker.bidPrice : ticker.askPrice
      } else {
        resolvedPrice = realSide === 'LONG' ? ticker.askPrice : ticker.bidPrice
      }
      if (!(resolvedPrice > 0)) errors.push('无法获取盘口价格，请改用限价')
    }
    // 只做 Maker（GTX）时，价格若会立即成交会被交易所拒单（-5022），提前拦下
    if (normalizedCloseType === 'limit' && postOnly === true && resolvedPrice > 0) {
      const ticker = await getBookTicker(symbol)
      const isBuy = realSide === 'SHORT'
      if (isBuy && resolvedPrice >= ticker.askPrice) {
        errors.push(`只做 Maker：买入限价必须低于卖一 ${ticker.askPrice}，当前价格会立即成交（交易所会拒单 -5022）`)
      }
      if (!isBuy && resolvedPrice <= ticker.bidPrice) {
        errors.push(`只做 Maker：卖出限价必须高于买一 ${ticker.bidPrice}，当前价格会立即成交（交易所会拒单 -5022）`)
      }
    }
    const maker = normalizedCloseType === 'queue' || (normalizedCloseType === 'limit' && postOnly === true)
    preview.closeType = normalizedCloseType
    preview.price = resolvedPrice > 0 ? resolvedPrice : null
    preview.maker = maker
    preview.feeRate = maker ? MAKER_FEE_RATE : TAKER_FEE_RATE
  }

  if (normalizedAction === ACTION_CLOSE || normalizedAction === ACTION_ADD) {
    let qty = quantity === undefined || quantity === null || quantity === ''
      ? (normalizedAction === ACTION_CLOSE ? positionAmt : 0)
      : toNumber(quantity)
    qty = floorToStep(qty, stepSize)
    if (!(qty > 0)) errors.push('数量必须大于 0')
    if (normalizedAction === ACTION_CLOSE && qty > positionAmt) errors.push(`平仓数量不能超过持仓 ${positionAmt}`)
    const notional = qty * markPrice
    if (notional < minNotional) errors.push(`名义价值 ${notional.toFixed(2)} 低于最小要求 ${minNotional}`)
    if (normalizedAction === ACTION_ADD) {
      if (notional > singleLimit) errors.push(`名义价值 ${notional.toFixed(2)} 超过单笔上限 ${singleLimit}`)
      const currentNotional = toNumber(position.notional, positionAmt * markPrice)
      if (currentNotional + notional > positionLimit) {
        errors.push(`加仓后持仓名义 ${(currentNotional + notional).toFixed(2)} 超过持仓上限 ${positionLimit}`)
      }
      const submittedToday = await getTodaySubmittedNotional().catch(() => 0)
      if (submittedToday + notional > dailyLimit) {
        errors.push(`加仓后当日名义 ${(submittedToday + notional).toFixed(2)} 超过当日上限 ${dailyLimit}`)
      }
    }
    preview.quantity = qty
    preview.notional = Number(notional.toFixed(2))
    preview.fullClose = normalizedAction === ACTION_CLOSE && qty >= positionAmt - 1e-12
    if (normalizedAction === ACTION_CLOSE) {
      const feeBase = preview.price ? qty * preview.price : notional
      preview.estimatedFee = Number((feeBase * (preview.feeRate || TAKER_FEE_RATE)).toFixed(4))
    }
  }

  if (normalizedAction === ACTION_STOP) {
    const stopPrice = toNumber(price)
    if (!(stopPrice > 0)) {
      errors.push('止损价必须大于 0')
    } else {
      const side = realSide === 'LONG' ? 'SELL' : 'BUY'
      const check = validateStopPrice(stopPrice, markPrice, side)
      if (!check.ok) errors.push(check.reason || '止损价非法')
      preview.price = stopPrice
    }
  }

  if (normalizedAction === ACTION_TAKE_PROFIT) {
    const takeProfitPrice = toNumber(price)
    if (!(takeProfitPrice > 0)) {
      errors.push('止盈价必须大于 0')
    } else if (realSide === 'LONG' && takeProfitPrice <= markPrice) {
      errors.push(`多单止盈价必须高于现价 ${markPrice}`)
    } else if (realSide === 'SHORT' && takeProfitPrice >= markPrice) {
      errors.push(`空单止盈价必须低于现价 ${markPrice}`)
    }
    preview.price = takeProfitPrice
  }

  preview.errors = errors
  preview.ok = errors.length === 0
  return preview
}

async function executePositionAction({ action, symbol, positionSide, quantity, price, confirm, dryRun, closeType, postOnly }) {
  const preview = await buildPreview({ action, symbol, positionSide, quantity, price, closeType, postOnly })
  if (dryRun) {
    return { dryRun: true, executed: false, preview }
  }
  if (!preview.ok) {
    const error = new Error(preview.errors.join('；'))
    error.preview = preview
    throw error
  }
  if (!confirm) {
    const error = new Error('执行仓位操作必须显式确认（confirm=true）')
    error.preview = preview
    throw error
  }

  // P0：paper 模式手工操作不得真下单（此前手工平仓/加仓会绕过 TRADING_MODE 直接发交易所）。
  // 平仓在 live 下即使 emergency_stop 也允许（降风险）；加仓必须 trading_enabled 且未停机。
  const tradingMode = String(process.env.TRADING_MODE || 'paper').toLowerCase()
  if (tradingMode !== 'live') {
    return {
      dryRun: false,
      executed: false,
      simulated: true,
      preview,
      message: '当前为 paper 模式：手工操作仅模拟，未向交易所发送任何订单；真实执行需切换 TRADING_MODE=live 并确认'
    }
  }
  if (preview.action === ACTION_ADD) {
    const settings = await getSettings().catch(error => {
      global.errorLogger('手工加仓读取系统配置失败，已拒绝:', error?.message || error)
      return null
    })
    if (!settings) throw new Error('读取系统配置失败，已拒绝手工加仓')
    if (settings.trading_enabled === false) throw new Error('交易已禁用，拒绝手工加仓')
    if (settings.emergency_stop_enabled) throw new Error('紧急停机已启用，拒绝手工加仓')
    if (settings.live_trade_confirm_required !== false && process.env.LIVE_TRADING_CONFIRMED !== '1') {
      throw new Error('实盘确认未完成，拒绝手工加仓（需 LIVE_TRADING_CONFIRMED=1）')
    }
  }

  const clientOrderId = buildClientOrderId(preview.action, symbol)
  let result = null

  if (preview.action === ACTION_CLOSE) {
    const data = await closePositionMarket({
      symbol,
      positionSide: preview.positionSide,
      quantity: preview.quantity,
      orderType: preview.closeType,
      limitPrice: preview.price,
      postOnly: preview.maker === true && preview.closeType === 'limit',
      clientOrderId
    })
    result = { type: 'market_close', data }
  } else if (preview.action === ACTION_ADD) {
    const data = await openPositionMarket({
      symbol,
      positionSide: preview.positionSide,
      quantity: preview.quantity,
      clientOrderId
    })
    result = { type: 'market_add', data }
  } else if (preview.action === ACTION_STOP) {
    const stopResult = await setStopPrice(symbol, preview.positionSide, preview.price)
    result = { type: 'stop_price', data: stopResult }
  } else if (preview.action === ACTION_TAKE_PROFIT) {
    const tpResult = await setTakeProfitPrice({
      symbol,
      positionSide: preview.positionSide,
      price: preview.price,
      clientOrderId
    })
    result = { type: 'take_profit', data: tpResult }
  }

  return { dryRun: false, executed: true, preview, result, clientOrderId }
}

module.exports = {
  ACTIONS,
  CLOSE_TYPES,
  ACTION_CLOSE,
  ACTION_ADD,
  ACTION_STOP,
  ACTION_TAKE_PROFIT,
  buildPreview,
  executePositionAction
}
