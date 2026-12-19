const {
  getKlines,
  setStopPrice,
  getOneOpenOrders,
  getOpenOrders,
  getOpenAlgoOrders,
  deleteOrder,
  deleteAlgoOrder
} = require('./binanceContractService')
const { getAllExchangeInfo, getHighAndLow, klinesInit, getATR } = require('./strategyEngineService')
const { getOpenPositions } = require('./positionStateService')
const {
  findProtectiveStops,
  pickPrimaryProtectiveStop,
  getOrderTriggerPrice,
  isAlgoOrder
} = require('../utils/protectiveStopUtils')

async function setTakeProfit() {
  const positionList = await getOpenPositions()
  const orders1 = await getOpenOrders()
  const orders2 = await getOpenAlgoOrders()
  const orders = (orders1 || []).concat(orders2 || []).map(item => {
    const normalized = { ...item }
    normalized.orderId = (item.orderId || item.algoId || '').toString()
    normalized.stopPrice = item.stopPrice || item.triggerPrice
    normalized.time = item.time || item.updateTime
    normalized._isAlgo = isAlgoOrder(item)
    return normalized
  })
  const allExchange = await getAllExchangeInfo()

  function getPricePrecisionFromTickSize(tickSize) {
    const tickSizeStr = tickSize.toString()
    if (tickSizeStr.includes('.')) {
      return tickSizeStr.split('.')[1].length
    }
    return 0
  }

  function getTickSize(symbol) {
    const symbolInfo = allExchange.find(item => item.symbol === symbol)
    if (symbolInfo) {
      const priceFilter = symbolInfo.filters.find(filter => filter.filterType === 'PRICE_FILTER')
      return priceFilter ? priceFilter.tickSize : '0.0001'
    }
    return '0.0001'
  }

  function formatPriceByTickSize(price, tickSize) {
    const tickSizeNum = parseFloat(tickSize)
    const precision = getPricePrecisionFromTickSize(tickSize)
    const adjustedPrice = Math.round(price / tickSizeNum) * tickSizeNum
    return parseFloat(adjustedPrice.toFixed(precision))
  }

  // 只认本仓位的保护性止损：手工限价/止盈（TAKE_PROFIT_MARKET）不允许挤占移动止损的参照。
  function getProtectiveOrder(symbol, positionSide) {
    const position = { symbol, positionSide }
    return pickPrimaryProtectiveStop(findProtectiveStops(orders, position), position)
  }

  const takeProfitList = []
  function signal(item) {
    const oneOrder = getProtectiveOrder(item.symbol, item.positionSide)
    const currentStopPrice = getOrderTriggerPrice(oneOrder)
    if (!oneOrder || !currentStopPrice) {
      return false
    }
    if (item.positionSide === 'SHORT') {
      return item.highestPoint < currentStopPrice
    }
    if (item.positionSide === 'LONG') {
      return item.lowestPoint > currentStopPrice
    }
    return false
  }

  for (let i in positionList) {
    const res = await getKlines(positionList[i].symbol, 11)
    const klines = klinesInit(positionList[i].symbol, res.data).klines
    const ATR = getATR(klines.slice(0, klines.length - 1), positionList[i].symbol)
    const data = {
      ...getHighAndLow(klines.slice(0, klines.length - 1), positionList[i].symbol),
      ...positionList[i],
      ATR
    }
    if (signal(data)) {
      takeProfitList.push(data)
      const stopPrice = data.positionSide === 'SHORT' ? data.highestPoint : data.lowestPoint
      const formattedStopPrice = formatPriceByTickSize(stopPrice, getTickSize(data.symbol))
      const stopResult = await setStopPrice(data.symbol, data.positionSide, formattedStopPrice)
      if (stopResult && stopResult.skipped) {
        // 价格非法/已无持仓等良性跳过，不算失败
        global.logger.info(`${data.symbol} 本次未设置止盈/移动止损`, { reason: stopResult.reason })
      } else if (!stopResult || !stopResult.ok) {
        global.errorLogger(`${data.symbol} 止盈/移动止损设置未成功`, {
          positionSide: data.positionSide,
          stopPrice: formattedStopPrice,
          detail: stopResult || null
        })
      } else if (data.positionSide === 'SHORT') {
        global.logger.info(data.highestPoint < Number(data.entryPrice) ? `${data.symbol}设置止盈成功` : `${data.symbol}设置止损移动成功`)
      } else if (data.positionSide === 'LONG') {
        global.logger.info(data.lowestPoint > Number(data.entryPrice) ? `${data.symbol}设置止盈成功` : `${data.symbol}设置止损移动成功`)
      }
    }
  }
  if (takeProfitList.length === 0) {
    global.logger.info('没有需要设置止盈的标的物')
  }
  return takeProfitList
}

async function getOneRisk(symbol, entryPrice, leverage, isolatedWallet, positionSide) {
  const data = await getOneOpenOrders(symbol)
  const position = { symbol, positionSide }
  const stopOrder = pickPrimaryProtectiveStop(findProtectiveStops(data || [], position), position)
  const stopPrice = getOrderTriggerPrice(stopOrder)
  if (!stopPrice) return 0
  const ads = Math.abs(Number(entryPrice) - Number(stopPrice))
  const ratio = (ads / entryPrice) * Number(leverage)
  return Number(isolatedWallet) * ratio
}

async function getPositionRisk() {
  const positions = await getOpenPositions()
  let unrealizedProfit = 0
  let maxRisk = 0
  let marginAlreadyUsed = 0
  for (let i in positions) {
    unrealizedProfit += Number(positions[i].unrealizedProfit)
    maxRisk += await getOneRisk(positions[i].symbol, positions[i].entryPrice, positions[i].leverage, positions[i].isolatedWallet, positions[i].positionSide)
    marginAlreadyUsed += Number(positions[i].isolatedWallet)
  }
  console.log('已经使用的保证金', marginAlreadyUsed)
  console.log('可能出现的最大亏损', maxRisk)
  console.log('仓位盈亏', unrealizedProfit)
  return {
    maxRisk,
    unrealizedProfit,
    marginAlreadyUsed
  }
}

async function deleteAllInvalidOrders(isDeleteReducedOrders) {
  const orders1 = await getOpenOrders()
  const orders2 = await getOpenAlgoOrders()
  const orders = (orders1 || []).concat(orders2 || []).map(item => {
    const normalized = { ...item }
    normalized.orderId = (item.orderId || item.algoId || '').toString()
    normalized.time = item.time || item.updateTime
    normalized._isAlgo = isAlgoOrder(item)
    return normalized
  })
  const positions = await getOpenPositions()
  const positionKeys = new Set(positions.map(item => `${item.symbol}${item.positionSide}`))
  const invalidOrders = []
  const deleteKeys = new Set()

  function queueDelete(order, reason) {
    const id = String(order.algoId || order.orderId || '')
    const key = `${order.symbol}:${order.positionSide || ''}:${id}`
    if (!id || deleteKeys.has(key)) return
    deleteKeys.add(key)
    invalidOrders.push({ order, reason })
  }

  for (const position of positions) {
    const key = `${position.symbol}${position.positionSide}`
    const listData = orders.filter(item => `${item.symbol}${item.positionSide}` === key)
    const protectiveStops = findProtectiveStops(listData, position)
    if (protectiveStops.length > 0) {
      // 同一仓位只保留一张最紧的保护性止损；其余重复止损才允许清理。
      const keep = pickPrimaryProtectiveStop(protectiveStops, position)
      for (const order of protectiveStops) {
        if (order !== keep) queueDelete(order, 'duplicate_protective_stop')
      }
      global.logger.info(`${position.symbol} 清理检查：保留保护性止损`, {
        positionSide: position.positionSide,
        stopPrice: getOrderTriggerPrice(keep),
        protectiveCount: protectiveStops.length,
        keptNonProtective: listData.length - protectiveStops.length
      })
    } else {
      // 没有保护性止损时，绝不把手工 TP / 限价单当作“旧单”删除；
      // 缺口由 stopAuditService 补挂并告警。
      global.logger.warn(`${position.symbol} 清理检查：未找到保护性止损，跳过该仓位挂单清理，等待止损巡检补挂`, {
        positionSide: position.positionSide,
        openOrderCount: listData.length
      })
    }
  }

  if (isDeleteReducedOrders) {
    for (const order of orders) {
      const symbolKey = `${order.symbol}${order.positionSide}`
      if (!positionKeys.has(symbolKey)) {
        // 仓位已不存在：残留的止损/止盈/限价全部清掉（保持原清理语义）
        queueDelete(order, 'orphan_order_no_position')
      }
    }
  }

  if (invalidOrders.length > 0) {
    global.logger.info('开始删除无效订单')
    for (const invalid of invalidOrders) {
      const order = invalid.order
      if (order._isAlgo || order.algoId) {
        await deleteAlgoOrder(order.symbol, order.algoId)
      } else {
        await deleteOrder(order.symbol, order.orderId)
      }
      global.logger.info('撤销挂单完成', order.symbol, order.orderId || order.algoId, order.stopPrice || order.triggerPrice, invalid.reason)
    }
  } else {
    global.logger.info('没有需要删除的订单')
  }
  return {
    deleted: invalidOrders.length,
    deletedNames: invalidOrders.map(item => ({
      symbol: item.order.symbol,
      orderId: item.order.orderId || item.order.algoId,
      reason: item.reason
    }))
  }
}

module.exports = {
  setTakeProfit,
  getPositionRisk,
  deleteAllInvalidOrders
}
