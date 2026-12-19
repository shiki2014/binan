/**
 * 07:00 品种池预计算 / 08:00 复用
 *
 * 设计：
 * - 07:00 指标刷新（updateAllATR）会为每个品种留下最后 41 根已收盘日线的内存快照；
 *   refreshUniverseSnapshot() 直接复用这些快照里的 quoteVolume 计算 30 日成交额排名，
 *   不再额外请求 K 线；并按 P0 规则生成“当日品种池”写入 runtime_state.universe_daily。
 * - 08:00 getAllKlines() 读取当日快照，只抓取池内 60 个品种的 K 线（并复算信号），
 *   避免再拉 760 个全市场品种。快照缺失/过期/参数变化/不完整时，自动回退旧的
 *   全市场抓取 + 实时过滤逻辑（正确性优先）。
 * - 快照不自动平仓；只影响新开/加仓候选。
 */
const crypto = require('crypto')
const { getTradingParameters } = require('./tradingParameterService')
const { getRuntimeStateSync, setRuntimeState, getExchangeSymbolsSync } = require('./runtimeDataService')
const klineSnapshot = require('./klineSnapshotService')
const { getZonedParts, getTradingTimeZone } = require('../utils/timeUtils')
const { filterUniverse } = require('./strategyEngineService')

const UNIVERSE_STATE_KEY = 'universe_daily'
const UNIVERSE_SNAPSHOT_VERSION = 1
const DEFAULT_MAX_AGE_MS = 36 * 60 * 60 * 1000

function getTradingDateKey(now = new Date()) {
  const date = now instanceof Date ? now : new Date(Number(now))
  const safeDate = Number.isNaN(date.getTime()) ? new Date() : date
  try {
    const p = getZonedParts(safeDate, getTradingTimeZone())
    return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`
  } catch (error) {
    return safeDate.toISOString().slice(0, 10)
  }
}

function toUniverseConfig(params = {}) {
  const p = params || {}
  return {
    universe_filter_enabled: p.universe_filter_enabled === true,
    universe_exclude_tradfi: p.universe_exclude_tradfi !== false,
    universe_exclude_stablecoins: p.universe_exclude_stablecoins !== false,
    universe_min_listing_days: Math.max(0, Math.floor(Number(p.universe_min_listing_days) || 0)),
    universe_min_quote_volume_30d: Math.max(0, Number(p.universe_min_quote_volume_30d) || 0),
    universe_max_symbols: Math.max(1, Math.floor(Number(p.universe_max_symbols) || 60))
  }
}

function getUniverseParamKey(params = {}) {
  const raw = JSON.stringify(toUniverseConfig(params))
  return crypto.createHash('sha1').update(raw).digest('hex').slice(0, 20)
}

function getSnapshotMaxAgeMs() {
  const raw = Number(process.env.UNIVERSE_SNAPSHOT_MAX_AGE_MS || DEFAULT_MAX_AGE_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_AGE_MS
}

function isAgeEligible(info, minListingDays, now) {
  if (!info) return false
  const onboardDate = Number(info.onboardDate)
  if (!Number.isFinite(onboardDate) || onboardDate <= 0) return true
  return (now - onboardDate) / 86400000 >= minListingDays
}

function getSymbolAverageQuoteVolume(rows, days = 30) {
  const tail = Array.isArray(rows) ? rows.slice(-days) : []
  let total = 0
  let count = 0
  for (const row of tail) {
    // 原始/快照 K 线第 7 列 = quoteAssetVolume（USDT 成交额）
    const value = Number(Array.isArray(row) ? row[7] : (row && row.volume))
    if (Number.isFinite(value) && value > 0) {
      total += value
      count += 1
    }
  }
  return count ? total / count : 0
}

/**
 * 纯函数：用“已收盘日线快照（每行原始 K 线数组）”构建品种池。
 * 返回 { snapshot, selected }；不读写 DB。
 */
function buildUniverseFromSnapshotRows({ exchangeInfo = [], rowsBySymbol, params = {}, now = Date.now() } = {}) {
  const rowMap = rowsBySymbol instanceof Map ? rowsBySymbol : new Map(Object.entries(rowsBySymbol || {}))
  const data = []
  for (const info of exchangeInfo) {
    const rows = rowMap.get(info.symbol)
    if (!Array.isArray(rows) || !rows.length) continue
    data.push({
      symbol: info.symbol,
      klinesAdd20: rows.map(row => ({ volume: Number(Array.isArray(row) ? row[7] : (row && row.volume)) }))
    })
  }
  const filtered = filterUniverse(data, exchangeInfo, params)
  const config = toUniverseConfig(params)
  const selected = filtered.data.map((item, index) => {
    const rows = rowMap.get(item.symbol) || []
    return {
      symbol: item.symbol,
      rank: index + 1,
      avgQuoteVolume30d: Number(getSymbolAverageQuoteVolume(rows, 30).toFixed(2)),
      contractType: (exchangeInfo.find(info => info.symbol === item.symbol) || {}).contractType || '',
      onboardDate: Number((exchangeInfo.find(info => info.symbol === item.symbol) || {}).onboardDate) || null
    }
  })
  return { selected, meta: filtered.meta, config }
}

/**
 * 用 07:00 的 klineSnapshot 预计算并保存当日品种池。
 * - exchangeInfo 默认取 runtimeDataService 的缓存；
 * - 若覆盖不全（有上市≥minListingDays 的可交易品种没有快照），标记 complete=false，
 *   08:00 会自动回退全市场抓取 + 实时过滤，不使用不完整池；
 * - 写入失败不抛错，返回 snapshot 并记录。
 */
async function refreshUniverseSnapshot({ exchangeInfo = null, params = null, now = Date.now(), persist = true } = {}) {
  const effectiveParams = params || await getTradingParameters()
  const config = toUniverseConfig(effectiveParams)
  const tradingDate = getTradingDateKey(now)
  if (!config.universe_filter_enabled) {
    const snapshot = {
      version: UNIVERSE_SNAPSHOT_VERSION,
      tradingDate,
      generatedAt: new Date(now).toISOString(),
      builtAt: now,
      complete: false,
      enabled: false,
      reason: 'UNIVERSE_FILTER_DISABLED',
      paramKey: getUniverseParamKey(effectiveParams),
      params: config,
      symbols: [],
      meta: null
    }
    if (persist) await setRuntimeState(UNIVERSE_STATE_KEY, snapshot).catch(() => {})
    return snapshot
  }

  const allExchange = Array.isArray(exchangeInfo) && exchangeInfo.length
    ? exchangeInfo
    : (getExchangeSymbolsSync() || []).filter(item => item && item.status !== 'BREAK')
  const rowsBySymbol = new Map()
  for (const info of allExchange) {
    try {
      const entry = klineSnapshot.getSnapshot(info.symbol, now)
      if (entry && Array.isArray(entry.rows) && entry.rows.length >= 2) {
        rowsBySymbol.set(info.symbol, entry.rows)
      }
    } catch (error) {
      // 单个快照读取失败按缺失处理
    }
  }

  const ageEligible = allExchange.filter(info => isAgeEligible(info, config.universe_min_listing_days, now))
  const missingEligible = ageEligible.filter(info => !rowsBySymbol.has(info.symbol)).map(info => info.symbol)
  const built = buildUniverseFromSnapshotRows({
    exchangeInfo: allExchange,
    rowsBySymbol,
    params: effectiveParams,
    now
  })
  const complete = missingEligible.length === 0 && built.selected.length > 0 && rowsBySymbol.size > 0

  const snapshot = {
    version: UNIVERSE_SNAPSHOT_VERSION,
    tradingDate,
    generatedAt: new Date(now).toISOString(),
    builtAt: now,
    complete,
    enabled: true,
    reason: complete ? 'OK' : (built.selected.length === 0 ? 'UNIVERSE_EMPTY' : 'INCOMPLETE_SNAPSHOT_COVERAGE'),
    paramKey: getUniverseParamKey(effectiveParams),
    params: config,
    symbols: built.selected,
    meta: {
      ...built.meta,
      exchangeSymbols: allExchange.length,
      snapshotSymbols: rowsBySymbol.size,
      ageEligible: ageEligible.length,
      missingAgeEligible: missingEligible.length,
      missingAgeEligibleSample: missingEligible.slice(0, 20),
      top10: built.selected.slice(0, 10).map(item => item.symbol)
    }
  }

  if (persist) {
    try {
      await setRuntimeState(UNIVERSE_STATE_KEY, snapshot)
    } catch (error) {
      global.errorLogger && global.errorLogger('写入当日品种池快照失败:', error?.message || error)
    }
  }
  global.logger && global.logger.info('07:00 品种池预计算完成', {
    tradingDate,
    complete,
    selected: built.selected.length,
    exchangeSymbols: allExchange.length,
    snapshotSymbols: rowsBySymbol.size,
    ageEligible: ageEligible.length,
    missingAgeEligible: missingEligible.length,
    top10: snapshot.meta.top10
  })
  return snapshot
}

/**
 * 08:00 取当日有效快照：必须 complete=true、同一交易日、同一参数、未过期。
 * 任何不满足返回 null → 调用方回退全市场抓取。
 */
function getValidUniverseSnapshot({ params = null, now = Date.now() } = {}) {
  let snapshot = null
  try {
    snapshot = getRuntimeStateSync(UNIVERSE_STATE_KEY, null)
  } catch (error) {
    return null
  }
  if (!snapshot || typeof snapshot !== 'object') return null
  if (snapshot.version !== UNIVERSE_SNAPSHOT_VERSION) return null
  if (snapshot.enabled === false || snapshot.complete !== true) return null
  if (!Array.isArray(snapshot.symbols) || snapshot.symbols.length === 0) return null
  if (snapshot.tradingDate !== getTradingDateKey(now)) return null
  if (snapshot.paramKey !== getUniverseParamKey(params || {})) return null
  const generatedAt = new Date(snapshot.generatedAt || snapshot.builtAt || 0).getTime()
  if (!Number.isFinite(generatedAt) || generatedAt <= 0) return null
  if (now - generatedAt > getSnapshotMaxAgeMs()) return null
  if (snapshot.symbols.some(item => !item || !item.symbol)) return null
  return snapshot
}

function getLastUniverseSnapshot() {
  try {
    return getRuntimeStateSync(UNIVERSE_STATE_KEY, null)
  } catch (error) {
    return null
  }
}

module.exports = {
  UNIVERSE_STATE_KEY,
  UNIVERSE_SNAPSHOT_VERSION,
  getTradingDateKey,
  toUniverseConfig,
  getUniverseParamKey,
  buildUniverseFromSnapshotRows,
  refreshUniverseSnapshot,
  getValidUniverseSnapshot,
  getLastUniverseSnapshot
}
