/**
 * P0 一次性减仓工具（默认 dry-run；必须明确 --apply --confirm=CLOSE_LISTED 且 live）
 *
 * 只平掉 --symbols 明确列出的品种；--keep 列表中的品种绝不触碰。
 * 不自动清 TradFi / 不自动发现其它品种；避免误平。
 *
 * 用法：
 *   node tools/p0-close-positions.js --symbols=AUSDT,BUSDT --keep=CUSDT
 *   node tools/p0-close-positions.js --symbols=AUSDT,BUSDT --keep=CUSDT --apply --confirm=CLOSE_LISTED
 */
const path = require('path')
const ROOT = path.resolve(__dirname, '..')
require(path.join(ROOT, 'node_modules/dotenv')).config({ path: path.join(ROOT, '.env') })

const { getAccountData, closePositionMarket } = require(path.join(ROOT, 'services/binanceContractService'))

function parseArgs(argv) {
  const args = { symbols: [], keep: [], apply: false, confirm: '', sleepMs: 900 }
  for (const item of argv) {
    if (item.startsWith('--symbols=')) args.symbols = item.slice('--symbols='.length).split(',').map(s => s.trim().toUpperCase()).filter(Boolean)
    if (item.startsWith('--keep=')) args.keep = item.slice('--keep='.length).split(',').map(s => s.trim().toUpperCase()).filter(Boolean)
    if (item === '--apply') args.apply = true
    if (item.startsWith('--confirm=')) args.confirm = item.slice('--confirm='.length)
    if (item.startsWith('--sleepMs=')) args.sleepMs = Number(item.slice('--sleepMs='.length)) || 900
  }
  return args
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function summarizePositions(positions) {
  return positions.map(p => ({
    symbol: p.symbol,
    side: p.positionSide,
    quantity: Math.abs(Number(p.positionAmt || 0)),
    notional: Number(p.notional || 0),
    upnl: Number(p.unrealizedProfit || 0)
  }))
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (!args.symbols.length) throw new Error('必须用 --symbols= 明确列出要平仓的品种')
  const overlap = args.keep.filter(s => args.symbols.includes(s))
  if (overlap.length) throw new Error(`--symbols 与 --keep 冲突: ${overlap.join(', ')}`)

  const beforeAccount = await getAccountData()
  if (!beforeAccount || !Array.isArray(beforeAccount.positions)) throw new Error('获取账户失败')
  const beforePositions = beforeAccount.positions.filter(p => Math.abs(Number(p.positionAmt || 0)) > 0)
  const beforeBySymbol = new Map(beforePositions.map(p => [p.symbol, p]))
  const plan = []
  for (const symbol of args.symbols) {
    const p = beforeBySymbol.get(symbol)
    if (!p) {
      plan.push({ symbol, action: 'skip_no_position' })
      continue
    }
    plan.push({
      symbol,
      action: 'close',
      positionSide: p.positionSide,
      quantity: Math.abs(Number(p.positionAmt || 0)),
      notional: Math.abs(Number(p.notional || 0)),
      upnl: Number(p.unrealizedProfit || 0)
    })
  }
  const closable = plan.filter(p => p.action === 'close')
  const totals = {
    count: closable.length,
    notional: Number(closable.reduce((s, p) => s + p.notional, 0).toFixed(2)),
    upnl: Number(closable.reduce((s, p) => s + p.upnl, 0).toFixed(2))
  }
  console.log(JSON.stringify({ mode: args.apply ? 'APPLY' : 'DRY_RUN', keep: args.keep, totals, plan }, null, 2))

  if (!args.apply) {
    console.log('DRY_RUN：没有发任何订单。加 --apply --confirm=CLOSE_LISTED 才会执行。')
    return
  }
  if (String(process.env.TRADING_MODE || 'paper').toLowerCase() !== 'live') {
    throw new Error('TRADING_MODE 不是 live，拒绝发真实平仓单')
  }
  if (process.env.LIVE_TRADING_CONFIRMED !== '1') {
    throw new Error('LIVE_TRADING_CONFIRMED!=1，拒绝发真实平仓单')
  }
  if (args.confirm !== 'CLOSE_LISTED') {
    throw new Error('必须显式确认 --confirm=CLOSE_LISTED')
  }

  const results = []
  for (const item of closable) {
    const clientOrderId = `p0c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.slice(0, 36)
    try {
      const data = await closePositionMarket({
        symbol: item.symbol,
        positionSide: item.positionSide,
        quantity: item.quantity,
        orderType: 'market',
        clientOrderId
      })
      results.push({
        symbol: item.symbol,
        positionSide: item.positionSide,
        quantity: item.quantity,
        orderId: data && (data.orderId || data.orderID),
        status: data && data.status,
        clientOrderId
      })
      console.log('CLOSED', item.symbol, item.positionSide, item.quantity, data && data.orderId, data && data.status)
    } catch (error) {
      results.push({
        symbol: item.symbol,
        positionSide: item.positionSide,
        error: error?.response?.data || error?.message || String(error)
      })
      console.error('CLOSE_FAILED', item.symbol, item.positionSide, JSON.stringify(error?.response?.data || error?.message || error))
    }
    await sleep(Math.max(100, args.sleepMs))
  }

  await sleep(2500)
  const afterAccount = await getAccountData()
  const afterPositions = (afterAccount.positions || []).filter(p => Math.abs(Number(p.positionAmt || 0)) > 0)
  const remainingTargets = afterPositions.filter(p => args.symbols.includes(p.symbol))
  const keepStillOpen = args.keep.filter(s => afterPositions.some(p => p.symbol === s))
  const failed = results.filter(r => r.error || !r.orderId)
  console.log(JSON.stringify({
    applied: true,
    attempted: closable.length,
    succeeded: results.filter(r => r.orderId && !r.error).length,
    failed,
    remainingTargets: summarizePositions(remainingTargets),
    keepStillOpen,
    afterPositionCount: afterPositions.length
  }, null, 2))
  if (failed.length || remainingTargets.length) {
    process.exitCode = 2
  }
}

main().catch(error => {
  console.error('P0_CLOSE_ERROR', error?.response?.data || error?.message || error)
  process.exit(1)
})
