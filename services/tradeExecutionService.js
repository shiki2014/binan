const {
  contractOrder,
  getAccountData,
  getOpenOrders,
  getOpenAlgoOrders
} = require('./binanceContractService')
const { getTradingParameters } = require('./tradingParameterService')
const { getSettings } = require('./systemSettingsService')
const { getTodaySubmittedNotional } = require('./tradeJournalService')
const { getPreparingOrders, getAllExchangeInfo } = require('./strategyEngineService')
const { getOpenPositions, getEquityAmount } = require('./positionStateService')
const {
  resolveRiskConfig,
  computePortfolioRisk,
  computeAllowedQuantity
} = require('./riskBudgetService')

const TRADING_MODE = String(process.env.TRADING_MODE || 'paper').toLowerCase()
const MIN_ORDER_NOTIONAL_BUFFER_RATIO = Number(process.env.MIN_ORDER_NOTIONAL_BUFFER_RATIO || 1.05)

async function executeScheduledOrders() {
  const accountData = await getAccountData()
  if (!accountData || typeof accountData !== 'object') {
    throw new Error('获取账户信息失败，无法执行本轮定时下单')
  }
  const positions = await getOpenPositions(accountData)
  const equityAmount = await getEquityAmount(accountData)
  const allExchange = await getAllExchangeInfo()
  const settings = await getSettings().catch(error => {
    global.errorLogger('读取系统配置失败，使用默认安全配置', error)
    return {
      emergency_stop_enabled: false,
      live_trade_confirm_required: true
    }
  })
  if (settings.emergency_stop_enabled) {
    global.logger.warn('紧急停机已启用，阻止本轮下单')
    return []
  }
  if (TRADING_MODE === 'live' && settings.live_trade_confirm_required && process.env.LIVE_TRADING_CONFIRMED !== '1') {
    global.errorLogger('实盘确认未完成，阻止本轮下单。请设置 LIVE_TRADING_CONFIRMED=1 后再执行实盘策略。')
    return []
  }
  const tradingParameters = await getTradingParameters().catch(error => {
    global.errorLogger('读取交易参数失败，使用默认参数', error)
    return {
      min_order_notional: Number(process.env.MIN_ORDER_NOTIONAL || 5),
      max_add_order_ratio: 1,
      single_order_notional_limit: Number(process.env.SINGLE_ORDER_NOTIONAL_LIMIT || 200),
      daily_order_notional_limit: Number(process.env.DAILY_ORDER_NOTIONAL_LIMIT || 2000),
      max_position_notional_limit: Number(process.env.MAX_POSITION_NOTIONAL_LIMIT || 1000)
    }
  })

  // P0：严格判断，只有经 normalizeParameters 的 true 才启用新风险预算；
  // 旧测试/显式回退（risk_budget_enabled 缺失或 false）走原有路径。
  const riskMode = tradingParameters.risk_budget_enabled === true
  const riskConfig = riskMode ? resolveRiskConfig(tradingParameters) : null
  const actualEquity = Number(equityAmount && equityAmount.equity) || Number(accountData.totalMarginBalance) || 0
  const riskPerTrade = Number(equityAmount && equityAmount.riskPerTrade)

  if (riskMode) {
    if (!(actualEquity > 0)) {
      global.errorLogger('风险预算模式：账户权益无效，跳过本轮下单')
      return []
    }
    if (!(riskPerTrade > 0) || (equityAmount && equityAmount.riskState === 'stopped')) {
      global.logger.warn('风险预算：回撤达到停止阈值或单笔风险为 0，本暂停新开/加仓', {
        riskState: equityAmount && equityAmount.riskState,
        drawdown: equityAmount && equityAmount.drawdown,
        riskPerTrade
      })
      return []
    }
  }

  const minOrderNotional = Number(tradingParameters.min_order_notional)
  const baseMinOrderNotional = Number.isFinite(minOrderNotional) && minOrderNotional > 0 ? minOrderNotional : 5
  // 风险模式下用 P0 的 $50 最小名义（避免再次碎成 $5–20 的小单）；显式关闭 risk_budget 时沿用旧值。
  const validMinOrderNotional = riskMode
    ? Math.max(baseMinOrderNotional, riskConfig.riskMinOrderNotional)
    : baseMinOrderNotional
  const maxAddOrderRatio = Number(tradingParameters.max_add_order_ratio)
  const validMaxAddOrderRatio = Number.isFinite(maxAddOrderRatio) && maxAddOrderRatio >= 0 && maxAddOrderRatio <= 1
    ? maxAddOrderRatio
    : 1

  // 兼容旧路径的固定名义上限；风险模式下改用“权益百分比”动态上限。
  const legacySingleLimitRaw = Number(tradingParameters.single_order_notional_limit)
  const validLegacySingleLimit = Number.isFinite(legacySingleLimitRaw) && legacySingleLimitRaw > 0 ? legacySingleLimitRaw : 200
  const legacyDailyLimitRaw = Number(tradingParameters.daily_order_notional_limit)
  const validLegacyDailyLimit = Number.isFinite(legacyDailyLimitRaw) && legacyDailyLimitRaw > 0 ? legacyDailyLimitRaw : 2000
  const legacyMaxPositionRaw = Number(tradingParameters.max_position_notional_limit)
  const validLegacyMaxPositionLimit = Number.isFinite(legacyMaxPositionRaw) && legacyMaxPositionRaw > 0 ? legacyMaxPositionRaw : 1000

  const singleOrderNotionalLimit = riskMode
    ? actualEquity * riskConfig.maxSingleOrderNotionalPct
    : validLegacySingleLimit
  const dailyOrderNotionalLimit = riskMode
    ? actualEquity * riskConfig.maxDailyOrderNotionalPct
    : validLegacyDailyLimit
  const maxPositionNotionalLimit = riskMode
    ? actualEquity * riskConfig.maxGrossLeverage
    : validLegacyMaxPositionLimit

  const validMinOrderNotionalBufferRatio = Number.isFinite(MIN_ORDER_NOTIONAL_BUFFER_RATIO) && MIN_ORDER_NOTIONAL_BUFFER_RATIO >= 1
    ? MIN_ORDER_NOTIONAL_BUFFER_RATIO
    : 1.05

  let submittedTodayNotional = await getTodaySubmittedNotional().catch(error => {
    global.errorLogger('读取当日下单名义价值失败，使用 0 继续', error)
    return 0
  })
  let projectedPositionNotional = positions.reduce((sum, item) => {
    return sum + Math.abs(Number(item.notional || 0))
  }, 0)

  // ---------- P0 组合风险快照（持仓数 / heat / gross / 每品种名义）----------
  let riskState = null
  if (riskMode) {
    let orders = []
    try {
      const results = await Promise.all([
        typeof getOpenAlgoOrders === 'function' ? getOpenAlgoOrders() : Promise.resolve([]),
        typeof getOpenOrders === 'function' ? getOpenOrders() : Promise.resolve([])
      ])
      orders = [].concat(results[0] || [], results[1] || [])
    } catch (error) {
      global.errorLogger('风险预算：读取挂单失败，按无止损保守估算 heat', error?.message || error)
    }
    const snapshot = computePortfolioRisk({
      positions,
      orders,
      equity: actualEquity,
      params: tradingParameters
    })
    riskState = {
      openPositions: snapshot.openPositions,
      openSymbols: new Set(positions.map(p => String(p.symbol))),
      symbolNotional: snapshot.perSymbolNotional || {},
      grossNotional: snapshot.grossNotional,
      heat: snapshot.heat,
      riskPerTrade: Number(equityAmount.riskPerTrade) || riskPerTrade,
      maxOpenPositions: riskConfig.maxOpenPositions,
      maxHeat: actualEquity * riskConfig.maxPortfolioHeatPct,
      maxGrossNotional: actualEquity * riskConfig.maxGrossLeverage,
      maxSingleOrderNotional: actualEquity * riskConfig.maxSingleOrderNotionalPct,
      maxSymbolNotional: actualEquity * riskConfig.maxSymbolNotionalPct,
      maxDailyNotional: actualEquity * riskConfig.maxDailyOrderNotionalPct,
      missingStops: snapshot.missingStops,
      stopCoverageRatio: snapshot.stopCoverageRatio
    }
    global.logger.info('风险预算：本轮组合快照', {
      equity: Number(actualEquity.toFixed(2)),
      peak: Number((Number(equityAmount.peak) || actualEquity).toFixed(2)),
      drawdown: equityAmount.drawdown,
      riskState: equityAmount.riskState,
      riskPerTrade: Number((riskState.riskPerTrade || 0).toFixed(2)),
      openPositions: riskState.openPositions,
      maxOpenPositions: riskState.maxOpenPositions,
      grossNotional: Number(riskState.grossNotional.toFixed(2)),
      heat: Number(riskState.heat.toFixed(2)),
      heatPct: actualEquity > 0 ? Number((riskState.heat / actualEquity * 100).toFixed(2)) : null,
      maxHeat: Number(riskState.maxHeat.toFixed(2)),
      maxGrossNotional: Number(riskState.maxGrossNotional.toFixed(2)),
      stopCoverageRatio: riskState.stopCoverageRatio,
      missingStops: riskState.missingStops.slice(0, 10)
    })
    if (riskState.missingStops.length > 0) {
      global.errorLogger('风险预算：存在缺少保护性止损的持仓，heat 使用保守估算；请运行止损巡检', {
        missingStops: riskState.missingStops
      })
    }
  }

  const tradingExchangeNum = allExchange.filter(symbol => symbol.status === 'TRADING').length
  const baseOrderNumber = parseInt(tradingExchangeNum / 24 * (1 - Number(equityAmount.withdrawalAmplitude)))
  const orderNumber = riskMode
    ? Math.max(1, Math.min(Number.isFinite(baseOrderNumber) ? baseOrderNumber : 1, riskConfig.maxOpenPositions))
    : baseOrderNumber
  const orderList = await getPreparingOrders(equityAmount.num, positions, allExchange, orderNumber)
  if (orderList.length === 0) {
    global.logger.info('没有符合条件的标的')
    return []
  }

  const addOrderNumber = orderList.reduce((total, item) => {
    return !item.isOne ? total + 1 : total
  }, 0)
  let maxAddOrderNumber = Math.floor(addOrderNumber * validMaxAddOrderRatio)
  if (addOrderNumber > 0 && validMaxAddOrderRatio > 0 && maxAddOrderNumber === 0) {
    maxAddOrderNumber = 1
  }
  let addCount = 0
  global.logger.info('交易参数', {
    mode: riskMode ? 'risk_budget' : 'legacy',
    minOrderNotional: validMinOrderNotional,
    minOrderNotionalBufferRatio: validMinOrderNotionalBufferRatio,
    maxAddOrderRatio: validMaxAddOrderRatio,
    maxAddOrderNumber,
    singleOrderNotionalLimit: Number(singleOrderNotionalLimit.toFixed(2)),
    dailyOrderNotionalLimit: Number(dailyOrderNotionalLimit.toFixed(2)),
    maxPositionNotionalLimit: Number(maxPositionNotionalLimit.toFixed(2)),
    submittedTodayNotional: Number(submittedTodayNotional.toFixed(2)),
    projectedPositionNotional: Number(projectedPositionNotional.toFixed(2)),
    grossCap: riskMode ? Number(riskState.maxGrossNotional.toFixed(2)) : null,
    maxSymbolNotional: riskMode ? Number(riskState.maxSymbolNotional.toFixed(2)) : null
  })
  global.logger.info('开始下单', orderList.map(item => item.symbol).join(', '))

  function generateArray(length) {
    if (length === 1) {
      return [1]
    }
    const startValue = 1.2
    const endValue = 0.8
    const step = (startValue - endValue) / (length - 1)
    const resultArray = []
    for (let i = 0; i < length; i++) {
      resultArray.push(parseFloat((startValue - i * step).toFixed(4)))
    }
    return resultArray
  }

  function getNum(num, refNum) {
    const precision = global.utils.getPrecision(refNum)
    return global.utils.truncateDecimal(num, precision)
  }

  function getReferencePrice(item) {
    const closePrice = Number(item.closePrice)
    const currentPrice = Number(item.currentPrice)
    const prices = [closePrice, currentPrice].filter(price => Number.isFinite(price) && price > 0)
    return prices.length ? Math.min(...prices) : 0
  }

  function alignQuantityByStep(quantity, stepSize, roundUp = false) {
    const validStepSize = Number(stepSize)
    if (!Number.isFinite(validStepSize) || validStepSize <= 0) {
      return Number(quantity)
    }
    const precision = global.utils.getPrecision(validStepSize)
    const scaled = Number(quantity) / validStepSize
    const units = roundUp ? Math.ceil(scaled - 1e-12) : Math.floor(scaled + 1e-12)
    return Number((units * validStepSize).toFixed(precision))
  }

  function getRequiredMinNotional(item) {
    const symbolMinNotional = Number(item.notional)
    const baseMinNotional = Number.isFinite(symbolMinNotional) && symbolMinNotional > 0
      ? Math.max(symbolMinNotional, validMinOrderNotional)
      : validMinOrderNotional
    return Number((baseMinNotional * validMinOrderNotionalBufferRatio).toFixed(8))
  }

  function getQuantity(item, ratio) {
    const referencePrice = getReferencePrice(item)
    if (!Number.isFinite(referencePrice) || referencePrice <= 0) {
      global.errorLogger(item.symbol, '价格异常，跳过下单')
      return 0
    }
    let quantity = getNum(parseFloat(item.quantity) * ratio, parseFloat(item.quantity))
    let minQuantity = 0
    let minQty = parseFloat(item.minQty)
    let maxQty = parseFloat(item.maxQty)
    let stepSize = parseFloat(item.stepSize)
    const requiredMinNotional = getRequiredMinNotional(item)

    if (!Number.isFinite(minQty) || minQty <= 0) minQty = 0
    if (!Number.isFinite(maxQty) || maxQty <= 0) maxQty = Number.MAX_SAFE_INTEGER
    if (!Number.isFinite(stepSize) || stepSize <= 0) {
      const quantityPrecision = Number(item.quantityPrecision || 3)
      stepSize = 1 / Math.pow(10, quantityPrecision)
    }

    quantity = alignQuantityByStep(quantity, stepSize)

    if (minQty * referencePrice <= requiredMinNotional) {
      minQuantity = alignQuantityByStep(requiredMinNotional / referencePrice, stepSize, true)
    } else {
      minQuantity = alignQuantityByStep(minQty, stepSize, true)
    }
    if (quantity < minQuantity) quantity = minQuantity
    if (quantity > maxQty) quantity = alignQuantityByStep(maxQty, stepSize)
    if (quantity * referencePrice < requiredMinNotional) {
      quantity = alignQuantityByStep(requiredMinNotional / referencePrice, stepSize, true)
    }
    if (quantity > maxQty) {
      global.logger.info(item.symbol, `最小名义价值要求(${requiredMinNotional})超过最大下单数量，跳过`)
      return 0
    }
    const finalQuantity = getNum(alignQuantityByStep(quantity, stepSize), parseFloat(item.quantity))
    const finalNotional = finalQuantity * referencePrice
    if (!Number.isFinite(finalNotional) || finalNotional < requiredMinNotional) {
      global.logger.warn(item.symbol, '最小名义价值缓冲校验未通过，跳过下单', {
        finalQuantity,
        finalNotional,
        requiredMinNotional,
        referencePrice,
        closePrice: item.closePrice,
        currentPrice: item.currentPrice
      })
      return 0
    }
    global.logger.info(item.symbol, '下单处理的数量', finalQuantity, getNum(finalQuantity, parseFloat(item.quantity)), {
      referencePrice,
      requiredMinNotional
    })
    return finalQuantity
  }

  const generatedArray = generateArray(orderList.length)

  // 判断异常是否“确定没有发出订单”，用于决定是否退回预占的额度
  function isDefiniteNoOrder(error) {
    if (!error) return true // 返回 null 表示趋势拦截等，明确未下单
    if (error.code === 'ORDER_INTENT_WRITE_FAILED') return true // 意图未落库，根本没发单
    if (error.response) return true // 交易所明确拒绝（带响应），订单未成交
    return false // 网络/超时：执行状态未知，保守保留额度占用
  }

  function estimateRiskForOrder(quantity, referencePrice, stopPrice) {
    const riskPerUnit = Math.abs(Number(referencePrice) - Number(stopPrice))
    if (!Number.isFinite(riskPerUnit) || riskPerUnit <= 0) return 0
    return Number(quantity) * riskPerUnit
  }

  function reserveRisk(item, orderNotional, riskAmount, isNewPosition) {
    if (!riskMode) return
    riskState.heat += riskAmount
    riskState.grossNotional += orderNotional
    riskState.symbolNotional[item.symbol] = (riskState.symbolNotional[item.symbol] || 0) + orderNotional
    if (isNewPosition) {
      riskState.openPositions += 1
      riskState.openSymbols.add(item.symbol)
    }
  }

  function releaseRisk(item, orderNotional, riskAmount, isNewPosition) {
    if (!riskMode) return
    riskState.heat = Math.max(0, riskState.heat - riskAmount)
    riskState.grossNotional = Math.max(0, riskState.grossNotional - orderNotional)
    const next = Math.max(0, (riskState.symbolNotional[item.symbol] || 0) - orderNotional)
    if (next > 0) riskState.symbolNotional[item.symbol] = next
    else delete riskState.symbolNotional[item.symbol]
    if (isNewPosition) {
      riskState.openPositions = Math.max(0, riskState.openPositions - 1)
      riskState.openSymbols.delete(item.symbol)
    }
  }

  async function setOrder(item, ratio) {
    try {
      const referencePrice = getReferencePrice(item)
      if (!Number.isFinite(referencePrice) || referencePrice <= 0) {
        global.errorLogger(item.symbol, '价格异常，跳过下单')
        return false
      }
      const stopPrice = Number(item.stopPrice)
      if (!Number.isFinite(stopPrice) || stopPrice <= 0) {
        global.logger.warn(item.symbol, '止损价非法，跳过下单')
        return false
      }

      let quantity = getQuantity(item, ratio)
      const requiredMinNotional = getRequiredMinNotional(item)
      if (quantity === 0) {
        global.logger.info(item.symbol, '数量为0不再下单')
        return false
      }

      const isNewPosition = Boolean(item.isOne)
      let riskAmount = estimateRiskForOrder(quantity, referencePrice, stopPrice)

      // ===== P0：组合级限额与缩量 =====
      if (riskMode) {
        if (riskState.openPositions >= riskState.maxOpenPositions) {
          // 超出最大持仓数时，新开仓与加仓都停止：先把 32–57 个碎片仓降到 10–15 个，再恢复新增风险。
          global.logger.warn(item.symbol, '风险预算：达到最大持仓数，跳过新开仓/加仓', {
            openPositions: riskState.openPositions,
            maxOpenPositions: riskState.maxOpenPositions
          })
          return false
        }
        const remainingHeat = Math.max(0, riskState.maxHeat - riskState.heat)
        const remainingGross = Math.max(0, riskState.maxGrossNotional - riskState.grossNotional)
        const symbolExisting = Number(riskState.symbolNotional[item.symbol] || 0)
        const remainingSymbol = Math.max(0, riskState.maxSymbolNotional - symbolExisting)
        const remainingSingle = Math.max(0, riskState.maxSingleOrderNotional)
        const remainingDaily = Math.max(0, riskState.maxDailyNotional - submittedTodayNotional)
        const maxRiskAmount = Math.min(riskState.riskPerTrade, remainingHeat)
        const maxNotionalAmount = Math.min(remainingSingle, remainingGross, remainingSymbol, remainingDaily)
        if (!(maxRiskAmount > 1e-9) || !(maxNotionalAmount > 0)) {
          global.logger.warn(item.symbol, '风险预算：剩余 heat/名义额度不足，跳过', {
            remainingHeat: Number(remainingHeat.toFixed(4)),
            remainingGross: Number(remainingGross.toFixed(2)),
            remainingSymbol: Number(remainingSymbol.toFixed(2)),
            remainingDaily: Number(remainingDaily.toFixed(2))
          })
          return false
        }
        const allowed = computeAllowedQuantity({
          quantity,
          price: referencePrice,
          stopPrice,
          caps: { maxRiskAmount, maxNotionalAmount }
        })
        if (!allowed.ok) {
          global.logger.warn(item.symbol, '风险预算：数量裁剪后为 0，跳过', { binding: allowed.binding })
          return false
        }
        if (allowed.scaled) {
          let stepSize = parseFloat(item.stepSize)
          if (!Number.isFinite(stepSize) || stepSize <= 0) {
            const quantityPrecision = Number(item.quantityPrecision || 3)
            stepSize = 1 / Math.pow(10, quantityPrecision)
          }
          const scaledQty = getNum(alignQuantityByStep(allowed.quantity, stepSize), parseFloat(item.quantity))
          global.logger.info(item.symbol, '风险预算：按组合限额缩量', {
            requestedQuantity: quantity,
            allowedQuantity: allowed.quantity,
            scaledQuantity: scaledQty,
            binding: allowed.binding,
            maxRiskAmount: Number(maxRiskAmount.toFixed(4)),
            maxNotionalAmount: Number(maxNotionalAmount.toFixed(2))
          })
          quantity = scaledQty
          riskAmount = estimateRiskForOrder(quantity, referencePrice, stopPrice)
        }
        if (!(quantity > 0) || quantity * referencePrice < requiredMinNotional) {
          global.logger.warn(item.symbol, '风险预算：缩量后低于最小名义价值，跳过', {
            quantity,
            notional: Number((quantity * referencePrice).toFixed(4)),
            requiredMinNotional
          })
          return false
        }
        // 再次核对：取整后的风险/名义不得越界
        if (riskAmount > maxRiskAmount + 1e-6 || quantity * referencePrice > maxNotionalAmount + 1e-6) {
          global.logger.warn(item.symbol, '风险预算：取整后仍超限，跳过', { riskAmount, maxRiskAmount, notional: quantity * referencePrice, maxNotionalAmount })
          return false
        }
      }

      const orderNotional = quantity * referencePrice
      if (!Number.isFinite(orderNotional) || orderNotional <= 0) {
        global.logger.warn(item.symbol, '名义价值异常，跳过下单', {
          quantity,
          closePrice: item.closePrice,
          currentPrice: item.currentPrice,
          referencePrice
        })
        return false
      }
      if (orderNotional < requiredMinNotional) {
        global.logger.warn(item.symbol, `低于最小名义价值缓冲(${requiredMinNotional})，跳过`, {
          orderNotional,
          referencePrice,
          closePrice: item.closePrice,
          currentPrice: item.currentPrice
        })
        return false
      }
      if (!riskMode) {
        if (orderNotional > validLegacySingleLimit) {
          global.logger.warn(item.symbol, `超过单笔名义价值上限(${validLegacySingleLimit})，跳过`, { orderNotional })
          return false
        }
        if ((submittedTodayNotional + orderNotional) > validLegacyDailyLimit) {
          global.logger.warn(item.symbol, `超过当日名义价值上限(${validLegacyDailyLimit})，跳过`, {
            submittedTodayNotional,
            orderNotional
          })
          return false
        }
        if ((projectedPositionNotional + orderNotional) > validLegacyMaxPositionLimit) {
          global.logger.warn(item.symbol, `超过最大持仓名义价值上限(${validLegacyMaxPositionLimit})，跳过`, {
            projectedPositionNotional,
            orderNotional
          })
          return false
        }
      }

      // 先预占额度再发单：即使后续并发/异常，也不会因为读到同一份旧快照而突破上限
      submittedTodayNotional += orderNotional
      projectedPositionNotional += orderNotional
      reserveRisk(item, orderNotional, riskAmount, isNewPosition)

      let orderResult = null
      try {
        orderResult = await contractOrder({
          symbol: item.symbol,
          positionSide: item.direction > 0 ? 'LONG' : 'SHORT',
          quantity,
          notional: orderNotional,
          stopPrice: item.stopPrice,
          leverage: item.leverage
        })
      } catch (error) {
        if (isDefiniteNoOrder(error)) {
          submittedTodayNotional -= orderNotional
          projectedPositionNotional -= orderNotional
          releaseRisk(item, orderNotional, riskAmount, isNewPosition)
        } else {
          global.logger.warn(item.symbol, '下单异常且执行状态未知，已保留额度占用', {
            orderNotional,
            reason: error?.message || String(error)
          })
        }
        throw error
      }

      const duplicated = Boolean(orderResult && orderResult.data && orderResult.data.duplicated)
      if (!orderResult || duplicated) {
        // 明确未下单（趋势拦截/交易所拒单）或命中本地幂等，退回预占
        submittedTodayNotional -= orderNotional
        projectedPositionNotional -= orderNotional
        releaseRisk(item, orderNotional, riskAmount, isNewPosition)
      }
      return Boolean(orderResult) && !duplicated
    } catch (error) {
      global.errorLogger(item.symbol, '下单执行异常', error?.message || error)
      return false
    }
  }

  // 串行下单：并发提交会让日额度/持仓上限基于同一份快照判断，从而被突破
  let placedCount = 0
  for (let i = 0; i < orderList.length; i++) {
    const item = orderList[i]
    if (!item.isOne) {
      addCount++
      if (addCount > maxAddOrderNumber) {
        global.logger.info(item.symbol, '不再加仓')
        continue
      }
    }
    const placed = await setOrder(item, generatedArray[i])
    if (placed) placedCount++
  }
  global.logger.info('下单完毕', {
    planned: orderList.length,
    placed: placedCount,
    submittedTodayNotional: Number(submittedTodayNotional.toFixed(2)),
    projectedPositionNotional: Number(projectedPositionNotional.toFixed(2)),
    riskMode,
    riskHeat: riskMode ? Number(riskState.heat.toFixed(2)) : null,
    riskGross: riskMode ? Number(riskState.grossNotional.toFixed(2)) : null,
    riskOpenPositions: riskMode ? riskState.openPositions : null
  })
  return orderList
}

module.exports = {
  executeScheduledOrders
}
