/**
 * ATR 口径修正的仓位影响回放（只读，不下单、不改库）
 *
 * 对比：
 *   旧口径：DB 里冻结的 ATR（556 个是 3 月的值、259 个是 NULL → 退化成 0）
 *   新口径：只用已收盘 K 线、标准 Wilder 递推算出的 ATR
 *
 * 输出每个标的的：ATR 变化、止损距离变化、仓位变化、是否会被单笔上限拦截。
 *
 * 用法（建议在生产机上跑，能读到真实 DB ATR 与真实权益）：
 *   cd /root/binan
 *   node tools/verify-atr-impact.js --limit=40 --days-ago=2
 *   node tools/verify-atr-impact.js --symbols=BTCUSDT,ETHUSDT --days-ago=2
 */
const path = require('path')
const ROOT = path.resolve(__dirname, '..')
require(path.join(ROOT, 'node_modules/dotenv')).config({ path: path.join(ROOT, '.env') })

const DAY = 24 * 60 * 60 * 1000
const SINGLE_ORDER_LIMIT = Number(process.env.SINGLE_ORDER_NOTIONAL_LIMIT || 200)

const { getKlines, getAccountData } = require(path.join(ROOT, 'services/binanceContractService'))
const { getEquityAmount } = require(path.join(ROOT, 'services/positionStateService'))
const { calculateATR } = require(path.join(ROOT, 'utils/mathUtils'))
const { getPosition } = require(path.join(ROOT, 'services/strategyEngineService'))
const { initDatabase } = require(path.join(ROOT, 'core/database'))
const { queryAll } = require(path.join(ROOT, 'core/dbClient'))

function parseArgs(argv) {
  const args = { limit: 40, daysAgo: 2, symbols: [], atrJson: '', equity: 0 }
  argv.forEach(item => {
    if (item.startsWith('--limit=')) args.limit = Number(item.split('=')[1]) || 40
    if (item.startsWith('--days-ago=')) args.daysAgo = Number(item.split('=')[1]) || 2
    if (item.startsWith('--symbols=')) {
      args.symbols = item.split('=')[1].split(',').map(s => s.trim()).filter(Boolean)
    }
    // 便于在"不连生产库"的临时副本里运行：直接喂 ATR 快照与权益
    if (item.startsWith('--atr-json=')) args.atrJson = item.split('=')[1]
    if (item.startsWith('--equity=')) args.equity = Number(item.split('=')[1]) || 0
  })
  return args
}

function resolveFixtureTime(daysAgo) {
  const now = new Date()
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  return midnight - daysAgo * DAY + 10 * 1000
}

function round6(value) {
  return Math.round(value * 1000000) / 1000000
}

function toOhlc(rows) {
  return rows.map(row => ({ high: Number(row[2]), low: Number(row[3]), close: Number(row[4]) }))
}

// 旧口径：DB ATR + 一次递推；缺失时退化成 0（这是要被替换掉的行为）
function computeOldATR(rows, dbATR) {
  const last = rows[rows.length - 1]
  const prev = rows[rows.length - 2]
  const tr = Math.max(
    Number(last[2]) - Number(last[3]),
    Math.abs(Number(last[2]) - Number(prev[4])),
    Math.abs(Number(last[3]) - Number(prev[4]))
  )
  if (Number.isFinite(dbATR) && dbATR > 0) {
    return { atr: round6((tr + 13 * dbATR) / 14), source: 'db' }
  }
  return { atr: round6(tr / 14), source: 'zero-fallback' }
}

// 旧口径的仓位公式（与 HEAD 版本一致，无任何守卫）
function oldGetPosition(atr, price, equity, direction, pricePrecision, leverageIng) {
  const quotaRatio = 0.1
  const stopMargin = 0.02
  let leverage = 1
  const ATR14 = 2 * atr
  const stopPrice = (direction > 0 ? price - ATR14 : price + ATR14).toFixed(pricePrecision)
  const decline = ATR14 / price
  if (decline > 0.2) {
    const position = leverageIng > leverage
      ? (leverage / leverageIng) * ((equity * stopMargin) / decline)
      : (equity * stopMargin) / decline
    return { leverage: leverageIng > 1 ? leverageIng : 1, position, stopPrice }
  }
  leverage = Math.floor((equity * stopMargin) / (quotaRatio * equity * decline))
  const position = leverageIng > leverage
    ? (leverage / leverageIng) * (equity * quotaRatio * leverage)
    : equity * quotaRatio * leverage
  return { leverage: leverageIng > leverage ? leverageIng : leverage, position, stopPrice }
}

// 粗略模拟币安的 pricePrecision（真实值来自 exchangeInfo），避免用 2 位精度把低价币止损抹成 0
function pricePrecisionFor(price) {
  if (!Number.isFinite(price) || price <= 0) return 2
  if (price >= 100) return 2
  if (price >= 1) return 4
  if (price >= 0.01) return 5
  if (price >= 0.0001) return 6
  return 8
}

function fmt(value, digits = 2) {
  if (!Number.isFinite(value)) return '∞'
  return Number(value).toFixed(digits)
}

;(async () => {
  const args = parseArgs(process.argv.slice(2))
  const fixtureTime = resolveFixtureTime(args.daysAgo)

  let dbATRMap = null
  let symbols = args.symbols
  let equityNum = Number(args.equity) || 0

  // 优先使用外部快照（可在不影响生产库的临时副本里运行）
  if (args.atrJson) {
    const fs = require('fs')
    const raw = JSON.parse(fs.readFileSync(args.atrJson, 'utf8'))
    const entries = Array.isArray(raw)
      ? raw.map(row => [String(row.symbol), Number(row.atr)])
      : Object.entries(raw).map(([symbol, atr]) => [symbol, Number(atr)])
    dbATRMap = new Map(entries)
    if (!symbols.length) symbols = entries.slice(0, args.limit).map(([symbol]) => symbol)
  }

  if (!dbATRMap || !equityNum) {
    await initDatabase()
    if (!equityNum) {
      const account = await getAccountData()
      const equity = await getEquityAmount(account)
      equityNum = Number(equity.num)
    }
    if (!dbATRMap) {
      const atrRows = await queryAll('SELECT symbol, atr FROM symbol_indicators')
      dbATRMap = new Map(atrRows.map(row => [String(row.symbol), Number(row.atr)]))
      if (!symbols.length) symbols = atrRows.slice(0, args.limit).map(row => String(row.symbol))
    }
  }

  console.log(`验证时刻(UTC)=${new Date(fixtureTime).toISOString()}  equityNum=${equityNum.toFixed(1)}  标的数=${symbols.length}\n`)

  const results = []
  for (const symbol of symbols) {
    try {
      const res = await getKlines(symbol, 42, '1d', { startTime: fixtureTime - 42 * DAY, endTime: fixtureTime })
      const rows = (res && res.data ? res.data : []).filter(row => Number(row[6]) <= fixtureTime)
      if (rows.length < 22) {
        results.push({ symbol, skipped: true, reason: `已收盘不足 (${rows.length})` })
        continue
      }
      const price = Number(rows[rows.length - 1][4])
      const dbATR = dbATRMap.get(symbol)
      const old = computeOldATR(rows, dbATR)
      const newATR = calculateATR(toOhlc(rows).slice(-22), 14)
      const pricePrecision = pricePrecisionFor(price)
      const oldPos = oldGetPosition(old.atr, price, equityNum, 1, pricePrecision, 1)
      const newPos = getPosition(newATR, price, equityNum, 1, pricePrecision, 1, false)
      const newRejected = !newPos
      const newBlockedByLimit = Boolean(newPos) && !(newPos.position <= SINGLE_ORDER_LIMIT)
      results.push({
        symbol,
        price,
        dbATR: Number.isFinite(dbATR) && dbATR > 0 ? dbATR : null,
        oldATR: old.atr,
        newATR,
        oldSource: old.source,
        oldNotional: oldPos.position,
        newNotional: newPos ? newPos.position : null,
        oldStopDist: 2 * old.atr,
        newStopDist: 2 * newATR,
        oldBlocked: !(oldPos.position <= SINGLE_ORDER_LIMIT),
        newRejected,
        newBlocked: newRejected || newBlockedByLimit
      })
    } catch (error) {
      results.push({ symbol, skipped: true, reason: error?.message || String(error) })
    }
  }

  const valid = results.filter(item => !item.skipped)
  const skipped = results.filter(item => item.skipped)

  const status = (r) => {
    if (r.newRejected) return '拒绝'
    return r.newBlocked ? '超限' : '可下'
  }
  const oldStatus = (r) => (r.oldBlocked ? '拦截' : '可下')
  console.log('symbol        price        DB-ATR      旧ATR        新ATR       旧仓位   新仓位    旧止损距    新止损距   旧->新')
  for (const r of valid.slice(0, 15)) {
    console.log(
      r.symbol.padEnd(12),
      fmt(r.price, 4).padStart(10),
      (r.dbATR ? fmt(r.dbATR) : 'NULL').padStart(11),
      fmt(r.oldATR).padStart(11),
      fmt(r.newATR).padStart(11),
      fmt(r.oldNotional, 0).padStart(10),
      fmt(r.newNotional, 0).padStart(10),
      fmt(r.oldStopDist, 4).padStart(10),
      fmt(r.newStopDist, 4).padStart(10),
      `${oldStatus(r)}->${status(r)}`
    )
  }

  const withDbATR = valid.filter(r => r.oldSource === 'db')
  const zeroFallback = valid.filter(r => r.oldSource === 'zero-fallback')
  const ratios = withDbATR.map(r => r.newATR / r.oldATR).sort((a, b) => a - b)
  const bigger = valid.filter(r => Number.isFinite(r.newNotional) && Number.isFinite(r.oldNotional) && r.newNotional > r.oldNotional).length
  const smaller = valid.filter(r => Number.isFinite(r.newNotional) && Number.isFinite(r.oldNotional) && r.newNotional < r.oldNotional).length
  const becameTradable = valid.filter(r => r.oldBlocked && !r.newBlocked).length
  const newRejected = valid.filter(r => r.newRejected).length
  const newBlockedByLimit = valid.filter(r => !r.newRejected && r.newBlocked).length

  console.log('\n=== 汇总 ===')
  console.log(`有效样本 ${valid.length}（跳过 ${skipped.length}）`)
  console.log(`  旧口径用 DB ATR: ${withDbATR.length}，旧口径退化成 0: ${zeroFallback.length}`)
  if (ratios.length) {
    const median = ratios[Math.floor(ratios.length / 2)]
    console.log(`  ATR 新旧比 中位=${median.toFixed(2)}x  最小=${ratios[0].toFixed(2)}x  最大=${ratios[ratios.length - 1].toFixed(2)}x`)
  }
  console.log(`  仓位变大 ${bigger} / 变小 ${smaller}`)
  console.log(`  新口径结果：拒绝开仓(ATR无效) ${newRejected}，超单笔上限 ${newBlockedByLimit}，可下单 ${valid.length - newRejected - newBlockedByLimit}`)
  console.log(`  由"拦截"变为"可下" ${becameTradable}`)
  const rejected = valid.filter(r => r.newRejected)
  if (rejected.length) {
    console.log('  拒绝样本: ' + rejected.slice(0, 8).map(r => `${r.symbol}(price=${r.price}, newATR=${r.newATR})`).join(', '))
  }
  if (skipped.length) console.log(`  跳过样本: ${skipped.slice(0, 5).map(s => s.symbol + '=' + s.reason).join(', ')}`)
})().catch(error => {
  console.error('回放失败:', error?.message || error)
  process.exit(1)
})
