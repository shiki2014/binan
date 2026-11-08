/**
 * K 线快照服务（纯内存，不落库）
 *
 * 用途：07:00 指标刷新时，顺手把每个标的"最后 41 根已收盘日线"留在内存；
 * 08:00 只需拉 2 根（昨收 + 今开）即可拼出与"一次拉 42 根"完全相同的数据窗口。
 *
 * 约束（线上 2 核 / 1GB）：
 * - 单标的只保留 41 行、每行 9 个数字，760 个标的约 5–8MB
 * - 超过有效期（默认 6 小时）自动视为不可用，调用方回退到全量抓取
 * - 任何异常一律返回 null，由调用方回退，绝不产生"半截数据"
 */

const KEEP_CLOSED_ROWS = 41
const MAX_SNAPSHOT_AGE_MS = 6 * 60 * 60 * 1000
const MAX_SYMBOLS = 1500
const MAX_INTERVAL_MS = 2 * 24 * 60 * 60 * 1000

const store = new Map()

function normalizeSymbol(symbol) {
  return String(symbol || '').trim().toUpperCase()
}

function isIncrementalEnabled() {
  return String(process.env.KLINE_INCREMENTAL_FETCH_ENABLED || '1') !== '0'
}

// 与币安原始 K 线保持同样的 9 列：[openTime, open, high, low, close, volume, closeTime, quoteVolume, trades]
// 只做数值化，保证拼接结果与全量抓取逐列一致
function toCompactRow(row) {
  if (!Array.isArray(row) || row.length < 9) return null
  const values = [0, 1, 2, 3, 4, 5, 6, 7, 8].map(index => Number(row[index]))
  if (!values.every(Number.isFinite)) return null
  return values
}

/**
 * 用一次性抓到的历史 K 线重建快照（只保留已收盘部分）
 */
function buildSnapshot(symbol, rawRows, now = Date.now()) {
  const key = normalizeSymbol(symbol)
  if (!key || !Array.isArray(rawRows) || !rawRows.length) return false
  if (store.size >= MAX_SYMBOLS && !store.has(key)) return false

  const closed = rawRows
    .map(toCompactRow)
    .filter(row => row && row[6] <= now)
  if (closed.length < 2) return false

  store.set(key, {
    rows: closed.slice(-KEEP_CLOSED_ROWS),
    builtAt: now
  })
  return true
}

function getSnapshot(symbol, now = Date.now()) {
  const key = normalizeSymbol(symbol)
  const entry = store.get(key)
  if (!entry) return null
  if (now - entry.builtAt > MAX_SNAPSHOT_AGE_MS) {
    store.delete(key)
    return null
  }
  return entry
}

/**
 * 用快照 + 增量（通常 2 根）拼出与全量抓取等价的数据窗口
 * 任何校验不通过都返回 null，调用方回退到全量抓取
 */
function mergeIncrementalRows(symbol, latestRows, now = Date.now()) {
  const entry = getSnapshot(symbol, now)
  if (!entry || !entry.rows.length) return null
  if (!Array.isArray(latestRows) || latestRows.length < 2) return null

  const latest = latestRows.map(toCompactRow).filter(Boolean)
  if (latest.length < 2) return null

  const lastSnapshotRow = entry.rows[entry.rows.length - 1]
  const firstLatestRow = latest[0]
  // 快照最后一根必须正好是新数据的上一根，否则说明中间缺 K 线（停牌/新上市/数据回补）
  if (!(firstLatestRow[0] > lastSnapshotRow[0])) return null
  if (firstLatestRow[0] - lastSnapshotRow[0] > MAX_INTERVAL_MS) return null

  const merged = entry.rows.concat(latest)
  // 与"一次性拉 42 根"等价：快照(已收盘) + 最新 2 根，取最后 42 根
  return merged.slice(-42)
}

function clear() {
  store.clear()
}

function getStats() {
  let rows = 0
  let builtAt = 0
  for (const entry of store.values()) {
    rows += entry.rows.length
    if (entry.builtAt > builtAt) builtAt = entry.builtAt
  }
  return {
    symbols: store.size,
    rows,
    latestBuiltAt: builtAt
  }
}

module.exports = {
  KEEP_CLOSED_ROWS,
  MAX_SNAPSHOT_AGE_MS,
  isIncrementalEnabled,
  buildSnapshot,
  getSnapshot,
  mergeIncrementalRows,
  clear,
  getStats,
  toCompactRow
}
