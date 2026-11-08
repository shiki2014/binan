/**
 * 增量 K 线（快照 + 2 根）等价性验证工具（需要网络，不参与 npm test）
 *
 * 目的：确认「07:00 快照 + 08:00 增量」拼出的数据窗口，与「08:00 直接拉 42 根」完全一致。
 * 做法：选一个历史时刻 T（UTC 00:00:10，即北京 08:00:10），分别模拟两条路径：
 *   全量：getKlines(42, endTime=T)
 *   快照：getKlines(120, endTime=T-1h) -> 去掉进行中那根 -> 41 根
 *   增量：getKlines(2,   endTime=T)
 *   合并：快照 41 + 增量 2，取最后 42 根
 *
 * 用法：
 *   cd binan
 *   node tools/verify-snapshot-merge.js                 # 默认 20 个标的、2 天前
 *   node tools/verify-snapshot-merge.js --limit=50 --days-ago=3
 *   node tools/verify-snapshot-merge.js --symbols=BTCUSDT,ETHUSDT,SOLUSDT
 */
const path = require('path')
const ROOT = path.resolve(__dirname, '..')
require(path.join(ROOT, 'node_modules/dotenv')).config({ path: path.join(ROOT, '.env') })

const { getKlines } = require(path.join(ROOT, 'services/binanceContractService'))
const klineSnapshot = require(path.join(ROOT, 'services/klineSnapshotService'))
const { klinesInit } = require(path.join(ROOT, 'services/strategyEngineService'))

const DAY = 24 * 60 * 60 * 1000

function parseArgs(argv) {
  const args = { limit: 20, daysAgo: 2, symbols: [] }
  argv.forEach(item => {
    if (item.startsWith('--limit=')) args.limit = Number(item.split('=')[1]) || 20
    if (item.startsWith('--days-ago=')) args.daysAgo = Number(item.split('=')[1]) || 2
    if (item.startsWith('--symbols=')) {
      args.symbols = item.split('=')[1].split(',').map(s => s.trim()).filter(Boolean)
    }
  })
  return args
}

// 取一个稳定的历史时刻：N 天前的 UTC 00:00:10
function resolveFixtureTime(daysAgo) {
  const now = new Date()
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  const t = midnight - daysAgo * DAY + 10 * 1000
  if (t >= Date.now()) throw new Error('给定的历史时刻不合法')
  return t
}

function pickRows(rows) {
  return (rows || []).map(row => [
    Number(row[0]), Number(row[1]), Number(row[2]), Number(row[3]),
    Number(row[4]), Number(row[5]), Number(row[6]), Number(row[7]), Number(row[8])
  ])
}

function compareRows(fullRows, mergedRows) {
  if (!Array.isArray(fullRows) || !Array.isArray(mergedRows)) return '数据缺失'
  if (fullRows.length !== mergedRows.length) {
    return `长度不一致 full=${fullRows.length} merged=${mergedRows.length}`
  }
  for (let i = 0; i < fullRows.length; i++) {
    const a = fullRows[i]
    const b = mergedRows[i]
    for (let j = 0; j < 9; j++) {
      if (Number(a[j]) !== Number(b[j])) {
        return `第 ${i} 行第 ${j} 列不一致: ${a[j]} vs ${b[j]}（openTime=${a[0]}）`
      }
    }
  }
  return null
}

function compareSignals(fullRows, mergedRows) {
  // 传空 atrMap，避免依赖运行时数据缓存（本工具可脱离数据库运行）
  const a = klinesInit('VERIFYUSDT', fullRows, undefined, undefined, {}, false, {})
  const b = klinesInit('VERIFYUSDT', mergedRows, undefined, undefined, {}, false, {})
  const fields = ['closePrice', 'openPrice', 'highPrice', 'lowPrice', 'highestPoint', 'lowestPoint', 'ATR', 'currentPrice', 'transactionsNumber']
  for (const field of fields) {
    const x = Number(a[field])
    const y = Number(b[field])
    if (!(x === y || Math.abs(x - y) < 1e-12)) {
      return `${field} 不一致: ${x} vs ${y}`
    }
  }
  return null
}

async function fetchRows(symbol, limit, startTime, endTime) {
  const res = await getKlines(symbol, limit, '1d', { startTime, endTime })
  if (!res || !Array.isArray(res.data)) return []
  return res.data
}

async function verifySymbol(symbol, fixtureTime) {
  // 模拟 08:00：一次拉 42 根
  const fullRows = await fetchRows(symbol, 42, fixtureTime - 42 * DAY, fixtureTime)
  if (fullRows.length < 22) {
    return { symbol, skipped: true, reason: `历史不足 (${fullRows.length})` }
  }

  // 模拟 07:00：拉 120 根，并只用"已收盘"部分建快照
  const snapshotTime = fixtureTime - 60 * 60 * 1000
  const snapshotRows = await fetchRows(symbol, 120, snapshotTime - 120 * DAY, snapshotTime)
  const built = klineSnapshot.buildSnapshot(symbol, snapshotRows, snapshotTime)
  if (!built) {
    return { symbol, failed: true, reason: '快照构建失败' }
  }
  const stats = klineSnapshot.getSnapshot(symbol, snapshotTime)
  if (!stats || stats.rows.length < 2) {
    return { symbol, failed: true, reason: '快照行数不足' }
  }

  // 模拟 08:00：只拉 2 根
  const latestRows = await fetchRows(symbol, 2, fixtureTime - 2 * DAY, fixtureTime)
  const mergedRows = klineSnapshot.mergeIncrementalRows(symbol, latestRows, fixtureTime)
  if (!mergedRows) {
    return { symbol, failed: true, reason: '快照拼接被拒绝（会回退到全量抓取）' }
  }

  const rowError = compareRows(pickRows(fullRows), mergedRows)
  if (rowError) return { symbol, failed: true, reason: rowError }

  const signalError = compareSignals(pickRows(fullRows), mergedRows)
  if (signalError) return { symbol, failed: true, reason: signalError }

  return {
    symbol,
    passed: true,
    snapshotRows: stats.rows.length,
    mergedRows: mergedRows.length,
    fullRows: fullRows.length
  }
}

;(async () => {
  const args = parseArgs(process.argv.slice(2))
  const fixtureTime = resolveFixtureTime(args.daysAgo)
  const fixtureIso = new Date(fixtureTime).toISOString()

  let symbols = args.symbols
  if (!symbols.length) {
    const { getExchangeSymbolsSync } = require(path.join(ROOT, 'services/runtimeDataService'))
    const { initDatabase } = require(path.join(ROOT, 'core/database'))
    await initDatabase()
    symbols = getExchangeSymbolsSync().map(item => item.symbol).slice(0, args.limit)
  }

  console.log(`验证时刻(UTC)=${fixtureIso}  标的数=${symbols.length}`)

  const results = []
  for (const symbol of symbols) {
    klineSnapshot.clear()
    try {
      results.push(await verifySymbol(symbol, fixtureTime))
    } catch (error) {
      results.push({ symbol, failed: true, reason: error?.message || String(error) })
    }
  }

  const passed = results.filter(item => item.passed)
  const skipped = results.filter(item => item.skipped)
  const failed = results.filter(item => item.failed)

  for (const item of failed) console.log(`FAIL  ${item.symbol}  ${item.reason}`)
  for (const item of skipped) console.log(`SKIP  ${item.symbol}  ${item.reason}`)

  console.log(`\n通过 ${passed.length} / 失败 ${failed.length} / 跳过 ${skipped.length}`)
  if (passed.length) {
    const sample = passed[0]
    console.log(`样例 ${sample.symbol}: 快照 ${sample.snapshotRows} 行 + 增量 2 行 -> 合并 ${sample.mergedRows} 行，全量 ${sample.fullRows} 行`)
  }
  process.exit(failed.length === 0 && passed.length > 0 ? 0 : 1)
})().catch(error => {
  console.error('验证失败:', error?.message || error)
  process.exit(1)
})
