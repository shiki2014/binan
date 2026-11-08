/**
 * 管理台手工仓位操作接口
 * - dryRun=true：只做校验并返回预览，不发送任何订单
 * - 真正执行：必须 confirm=true、必须带 X-Operation-Reason、必须带 operator，
 *   执行结果写入操作审计
 */
const { executePositionAction } = require('../services/positionActionService')
const { getBookTicker, getTicker24h, getLatestPrice } = require('../services/binanceContractService')
const { addAuditLog } = require('../services/auditService')
const { requireHighRiskAcknowledgement } = require('../services/securityService')

function describeError(error) {
  const data = error && error.response && error.response.data
  if (data && typeof data === 'object' && (data.msg || data.code)) {
    return `${data.code ? `[${data.code}] ` : ''}${data.msg || ''}`.trim()
  }
  if (typeof data === 'string' && data.trim()) {
    return data.trim()
  }
  return (error && error.message) || '手工仓位操作失败'
}

function getReason(req) {
  try {
    return decodeURIComponent(String(req.headers['x-operation-reason'] || '')).trim()
  } catch (error) {
    return String(req.headers['x-operation-reason'] || '').trim()
  }
}

async function runPositionAction(req, res) {
  const body = req.body || {}
  const dryRun = body.dryRun === true || req.query.dryRun === '1'
  try {
    if (!dryRun) {
      requireHighRiskAcknowledgement(req, '手工仓位操作')
      if (body.confirm !== true && String(body.confirm) !== 'true') {
        return res.status(400).send('执行仓位操作必须显式确认（confirm=true）')
      }
      if (!getReason(req)) {
        return res.status(400).send('执行仓位操作必须填写操作原因')
      }
    }

    const result = await executePositionAction({
      action: body.action,
      symbol: body.symbol,
      positionSide: body.positionSide,
      quantity: body.quantity,
      price: body.price,
      closeType: body.closeType,
      postOnly: body.postOnly === true || String(body.postOnly) === 'true',
      confirm: body.confirm === true || String(body.confirm) === 'true',
      dryRun
    })

    if (!dryRun && result.executed) {
      await addAuditLog({
        action: `position_${String(body.action || '').trim()}`,
        target: String(body.symbol || ''),
        req,
        beforeData: result.preview,
        afterData: result.result,
        metadata: {
          reason: getReason(req),
          clientOrderId: result.clientOrderId
        }
      })
      global.logger && global.logger.info('手工仓位操作完成', {
        action: body.action,
        symbol: body.symbol,
        positionSide: result.preview && result.preview.positionSide,
        clientOrderId: result.clientOrderId
      })
    }

    res.send(result)
  } catch (error) {
    global.errorLogger('手工仓位操作失败:', describeError(error))
    res.status(400).send(describeError(error))
  }
}

// 简易行情：最新价 / 涨跌幅 / 买一卖一 / 标记价
async function getMarketQuote(req, res) {
  const symbol = String(req.query.symbol || '').trim().toUpperCase()
  if (!symbol) {
    res.status(400).send('缺少 symbol')
    return
  }
  try {
    const [ticker, book, markPrice] = await Promise.all([
      getTicker24h(symbol),
      getBookTicker(symbol),
      getLatestPrice(symbol).catch(() => 0)
    ])
    res.send({
      symbol,
      lastPrice: ticker.lastPrice,
      priceChangePercent: ticker.priceChangePercent,
      highPrice: ticker.highPrice,
      lowPrice: ticker.lowPrice,
      quoteVolume: ticker.quoteVolume,
      bidPrice: book.bidPrice,
      askPrice: book.askPrice,
      markPrice: Number(markPrice) || 0,
      time: new Date().toISOString()
    })
  } catch (error) {
    global.errorLogger('获取行情失败:', error?.message || error)
    res.status(500).send('获取行情失败')
  }
}

module.exports = {
  runPositionAction,
  getMarketQuote
}
