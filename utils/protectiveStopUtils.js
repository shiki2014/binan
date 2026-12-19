/**
 * 保护性止损判定工具（纯函数，无 IO）
 *
 * 兼容两类订单：
 * 1) 2025-12-10 之前普通订单：type=STOP_MARKET，closePosition=true，stopPrice
 * 2) 当前 algo 条件单：orderType/type=STOP_MARKET，closePosition=true，triggerPrice
 *
 * 重要：手工止盈（TAKE_PROFIT_MARKET）、普通限价单、普通市价单都不算保护性止损；
 * 清理/巡检不得用它们替代或挤掉止损。
 */

function normalizeText(value) {
  return String(value === undefined || value === null ? '' : value).trim().toUpperCase()
}

function normalizeOrderType(order) {
  if (!order || typeof order !== 'object') return ''
  return normalizeText(order.orderType || order.type || '')
}

function normalizeOrderSide(order) {
  return normalizeText(order && order.side)
}

function normalizeOrderPositionSide(order) {
  return normalizeText(order && order.positionSide)
}

function isTruthyFlag(value) {
  if (value === true || value === 1) return true
  const text = String(value === undefined || value === null ? '' : value).trim().toLowerCase()
  return text === 'true' || text === '1'
}

function toPositiveNumber(value) {
  const num = Number(value)
  return Number.isFinite(num) && num > 0 ? num : 0
}

function getOrderTriggerPrice(order) {
  if (!order || typeof order !== 'object') return 0
  return toPositiveNumber(order.triggerPrice) || toPositiveNumber(order.stopPrice)
}

function getOrderQuantity(order) {
  if (!order || typeof order !== 'object') return 0
  return toPositiveNumber(order.origQty) || toPositiveNumber(order.quantity) || toPositiveNumber(order.amount)
}

function getOrderTime(order) {
  if (!order || typeof order !== 'object') return 0
  const raw = order.updateTime || order.time || order.createTime || order.triggerTime || 0
  const num = Number(raw)
  return Number.isFinite(num) ? num : 0
}

function getPositionDirection(position) {
  const side = normalizeText(position && position.positionSide)
  if (side === 'LONG' || side === 'SHORT') return side
  const amt = Number(position && position.positionAmt)
  if (Number.isFinite(amt) && amt !== 0) return amt > 0 ? 'LONG' : 'SHORT'
  return ''
}

function getProtectiveSide(position) {
  const direction = getPositionDirection(position)
  if (direction === 'LONG') return 'SELL'
  if (direction === 'SHORT') return 'BUY'
  return ''
}

function getPositionQuantity(position) {
  return Math.abs(Number(position && position.positionAmt) || 0)
}

function isStopType(type) {
  const t = normalizeText(type)
  if (!t) return false
  if (t.includes('TAKE_PROFIT')) return false
  return t === 'STOP_MARKET' || t === 'STOP' || t === 'STOP_LIMIT'
}

/**
 * 是否为本仓位提供完整保护的条件止损单。
 * - 方向必须与持仓相反
 * - positionSide 必须匹配（BOTH/缺省时按方向匹配）
 * - 必须是 STOP/STOP_MARKET，不能是 TAKE_PROFIT
 * - 优先 closePosition=true；兼容 reduceOnly=true 且数量 >= 持仓数量的全量止损
 */
function isProtectiveStopForPosition(order, position) {
  if (!order || typeof order !== 'object' || !position) return false
  const orderSymbol = normalizeText(order.symbol)
  const positionSymbol = normalizeText(position.symbol)
  if (!orderSymbol || !positionSymbol || orderSymbol !== positionSymbol) return false
  const orderType = normalizeOrderType(order)
  if (!isStopType(orderType)) return false

  const protectiveSide = getProtectiveSide(position)
  if (!protectiveSide) return false
  if (normalizeOrderSide(order) !== protectiveSide) return false

  const positionSide = normalizeText(position.positionSide)
  const orderPositionSide = normalizeOrderPositionSide(order)
  if (orderPositionSide && orderPositionSide !== 'BOTH' && positionSide && positionSide !== 'BOTH') {
    if (orderPositionSide !== positionSide) return false
  } else if (orderPositionSide && orderPositionSide !== 'BOTH' && positionSide === 'BOTH') {
    // 单向持仓模式下，order.positionSide 通常为 BOTH；这里不额外限制，按方向匹配
  }

  if (getOrderTriggerPrice(order) <= 0) return false

  if (isTruthyFlag(order.closePosition)) return true

  // 兼容旧版/手工全量 reduceOnly 止损单：reduceOnly 且数量覆盖当前持仓
  if (isTruthyFlag(order.reduceOnly)) {
    const orderQty = getOrderQuantity(order)
    const positionQty = getPositionQuantity(position)
    if (positionQty > 0 && orderQty >= positionQty - 1e-12) return true
  }
  return false
}

function findProtectiveStops(orders, position) {
  const list = Array.isArray(orders) ? orders : []
  return list.filter(order => isProtectiveStopForPosition(order, position))
}

/**
 * 同一仓位若有多张保护性止损，选择“最紧”的一张作为主止损：
 * - LONG：触发价越高越紧
 * - SHORT：触发价越低越紧
 * 价格相同时取更新时间更新的。
 */
function pickPrimaryProtectiveStop(stops, position) {
  const list = Array.isArray(stops) ? stops.filter(Boolean) : []
  if (!list.length) return null
  const direction = getPositionDirection(position)
  return list.slice().sort((a, b) => {
    const pa = getOrderTriggerPrice(a)
    const pb = getOrderTriggerPrice(b)
    if (pa !== pb) {
      return direction === 'SHORT' ? pa - pb : pb - pa
    }
    return getOrderTime(b) - getOrderTime(a)
  })[0] || null
}

function getStopKey(orders) {
  return (Array.isArray(orders) ? orders : [])
    .map(order => String(order.algoId || order.orderId || order.orderNo || order.clientAlgoId || ''))
    .join(',')
}

function isAlgoOrder(order) {
  if (!order || typeof order !== 'object') return false
  return Boolean(order.algoId || order.algoid || order.algoType || order.clientAlgoId)
}

module.exports = {
  normalizeText,
  normalizeOrderType,
  normalizeOrderSide,
  normalizeOrderPositionSide,
  getOrderTriggerPrice,
  getOrderQuantity,
  getOrderTime,
  getPositionDirection,
  getProtectiveSide,
  getPositionQuantity,
  isStopType,
  isTruthyFlag,
  isProtectiveStopForPosition,
  findProtectiveStops,
  pickPrimaryProtectiveStop,
  getStopKey,
  isAlgoOrder
}
