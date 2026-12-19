// 策略引擎服务
const { getKlines } = require('./binanceContractService')
const { getATRCompute } = require('../utils/mathUtils')
const { mapWithConcurrency } = require('../utils/concurrencyUtils')
const { getTradingParameters } = require('./tradingParameterService')
const klineSnapshot = require('./klineSnapshotService')
const {
  LIST_TYPES,
  getExchangeSymbolsSync,
  getIndicatorMapSync,
  getSymbolListSync
} = require('./runtimeDataService')
const breakthroughCoefficient = 20 // 突破系数
// const bc = 20 // 突破系数
// const breakthrough_coefficient20 = 20 // 多少根k线内算第一次突破
// 整体逻辑

// 在每天的19点和早上的7点进行时间校准合约交易对的数据更新
// 在每天的20点和早上的8点进行获取所有合约的K线数据
// 对每一个合约进行数据分析
// 如果符合进场再通过ATR均衡计算仓位做多做空设置止损
// 符合条件后做止盈移动
// 如果最近10跟k线低点大于开仓均价，则移动

// 单品种K线初始化函数
function klinesInit(symbol, data, quantityPrecision, pricePrecision, minOrderInfo = {}, inWhiteList, atrMap = null) {
  let klinesAdd20 = data.map((item) => {
    return {
      open: parseFloat(item[1]),
      high: parseFloat(item[2]),
      low: parseFloat(item[3]),
      close: parseFloat(item[4]),
      volume: parseFloat(item[7]),
      transactionsNumber: parseFloat(item[8])
    }
  })
  let klines = klinesAdd20.length > (breakthroughCoefficient + 2) ? klinesAdd20.slice(klinesAdd20.length - breakthroughCoefficient - 2, klinesAdd20.length) : klinesAdd20
  // 获取ATR高点低点
  let HAL = getHighAndLow(klines.slice(0, klines.length - 2), symbol) // 高点低点
  let ATR = getATR(klines.slice(0, klines.length - 1), 14, symbol, atrMap)
  return {
    ...HAL,
    ATR,
    minQty: minOrderInfo.minQty, // 最小数量
    maxQty: minOrderInfo.maxQty, // 最大数量
    stepSize: minOrderInfo.stepSize, // 进步值
    notional: minOrderInfo.notional, // 最小名义价值
    inWhiteList, // 是否在白名单里
    quantityPrecision, // 仓位精度
    pricePrecision, // 价格精度
    currentPrice: klines[klines.length - 1].close,
    closePrice: klines[klines.length - 2].close,
    openPrice: klines[klines.length - 2].open,
    highPrice: klines[klines.length - 2].high,
    lowPrice: klines[klines.length - 2].low,
    transactionsNumber: klines[klines.length - 2].transactionsNumber,
    trendOscillation: trendOscillationCompute(klinesAdd20), // 金叉死叉次数
    symbol,
    klines,
    klinesAdd20
  }
}

// 计算24小时波幅
function getAmplitude(item) {
  let open = item.klines[item.klines.length - 3].open
  let close = item.klines[item.klines.length - 2].close
  return Math.abs(open - close) / open
}

// 标的物权重排序
function weightSorting(data, ingSymbols) {
  // x * 0.6 + y * 0.4
  // 根据品种的趋势特征进行排序
  // let TO = JSON.parse(getTrendOscillation())
  // let sortList = data.map((item)=>{
  //   item.TO = TO[item.symbol]
  //   return item
  // }).sort((a, b)=>{
  //   return a.TO - b.TO
  // })
  // 根据品种的波幅进行排序
  let sortList = data.map((item) => {
    return item
  }).sort((a, b) => {
    return getAmplitude(b) - getAmplitude(a)
  })
  // 根据金叉死叉次数排序 再根据 transactionsNumber（成交笔数） 排序
  let arr = []
  for (let i in data) {
    if (!arr[data[i].trendOscillation]) {
      arr[data[i].trendOscillation] = []
    }
    arr[data[i].trendOscillation].push(data[i])
  }
  // 排序规则根据 transactionsNumber（成交笔数）大在前小在后
  arr.map((item) => {
    return item.sort((a, b) => {
      return b.klines[b.klines.length - 2].transactionsNumber - a.klines[a.klines.length - 2].transactionsNumber
    })
  })
  let data2 = [];
  for (let i = 0; i < arr.length; i++) {
    if (arr[i]) {
      for (let j = 0; j < arr[i].length; j++) {
        data2.push(arr[i][j]);
      }
    }
  }
  // 加仓放在后，第一次开仓的放在前，风险分散化（放弃）
  // 加仓放在前面，第一次开仓放在后面
  return data2.sort((a, b) => {
    if (!ingSymbols.includes(a.symbol) !== !ingSymbols.includes(b.symbol)) {
      return !ingSymbols.includes(a.symbol) - !ingSymbols.includes(b.symbol); // 加仓的排在前面
    } else {
      return 0; // 保持原顺序
    }
  }).sort((a, b) => { // 白名单放在前面
    if (!!a.inWhiteList !== !!b.inWhiteList) {
      return !!b.inWhiteList - !!a.inWhiteList; //  为 true 时，返回 1，将 b 排在前面
    } else {
      return 0;
    }
  })
}

// 寻找k线的最高点和最低点
function getHighAndLow(klines, symbol) {
  // 解析K线数据
  const parsedKlines = klines.map(kline => ({
    high: parseFloat(kline.high), // 最高价
    low: parseFloat(kline.low) // 最低价
  }))
  // 找到最高点和最低点
  let highestPoint = parsedKlines[0].high
  let lowestPoint = parsedKlines[0].low
  parsedKlines.forEach(kline => {
    if (kline.high > highestPoint) {
      highestPoint = kline.high;
    }
    if (kline.low < lowestPoint) {
      lowestPoint = kline.low;
    }
  })
  return {
    highestPoint,
    lowestPoint
  }
}

// 获取震荡和趋势平均值
// 单次批量抓取 K 线的并发度：线上 2 核 / 1GB，默认不宜过高
const DEFAULT_KLINE_FETCH_CONCURRENCY = 6
// 全市场 K 线抓取的时间预算：超时则放弃本轮，避免长时间占用机器
const DEFAULT_KLINE_FETCH_DEADLINE_SECONDS = 180
function getKlineFetchConcurrency() {
  const configured = Number(process.env.KLINE_FETCH_CONCURRENCY)
  if (Number.isFinite(configured) && configured > 0) {
    return Math.min(Math.floor(configured), 32)
  }
  return DEFAULT_KLINE_FETCH_CONCURRENCY
}

function getKlineFetchDeadlineMs() {
  const configured = Number(process.env.KLINE_FETCH_DEADLINE_SECONDS)
  const seconds = Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_KLINE_FETCH_DEADLINE_SECONDS
  return Math.max(seconds, 30) * 1000
}

function getMinOrderInfo(filters = []) {
  // 获取最小下单信息
  let minQty = 0
  let maxQty = 0
  let notional = 0
  let stepSize = 0
  for (let i in filters) {
    if (filters[i].filterType == 'MARKET_LOT_SIZE' || filters[i].filterType == 'LOT_SIZE') {
      // 市价订单数量限制
      minQty = filters[i].minQty
      maxQty = filters[i].maxQty
      stepSize = filters[i].stepSize // 进步值
    }
    if (filters[i].filterType == 'MIN_NOTIONAL' || filters[i].filterType == 'NOTIONAL') {
      // 最小名义价值
      notional = filters[i].notional || filters[i].minNotional || 0
    }
  }
  return { minQty, notional, maxQty, stepSize }
}

// ==================== 日线滚动校验 ====================
// 币安 U 本位日线在 00:00 UTC（北京时间 08:00）收盘。
// 08:00 任务只留了 10 秒缓冲；若交易所滚动稍慢，拿到的最新"已收盘"K 线会变成前一天的，
// 直接用会导致按过期信号下单。这里用 1 次轻量探测确认已经滚动，再拉全市场数据。
const ROLLOVER_PROBE_SYMBOL = process.env.DAILY_ROLLOVER_PROBE_SYMBOL || 'BTCUSDT'
// 最新已收盘日线的年龄上限：滚动后会接近 0，未滚动时约 24 小时
const ROLLOVER_MAX_AGE_MS = Number(process.env.DAILY_ROLLOVER_MAX_AGE_SECONDS || 7200) * 1000
const ROLLOVER_WAIT_ATTEMPTS = Math.max(1, Number(process.env.DAILY_ROLLOVER_WAIT_ATTEMPTS || 6))
const ROLLOVER_WAIT_INTERVAL_MS = Math.max(1000, Number(process.env.DAILY_ROLLOVER_WAIT_INTERVAL_SECONDS || 5) * 1000)

function getLastClosedCloseTime(rows) {
  if (!Array.isArray(rows) || !rows.length) return NaN
  const now = Date.now()
  const closeTimes = rows
    .slice(-3)
    .map(row => Number(row && row[6]))
    .filter(time => Number.isFinite(time) && time <= now)
  return closeTimes.length ? Math.max(...closeTimes) : NaN
}

async function waitForDailyRollover() {
  const startedAt = Date.now()
  for (let attempt = 1; attempt <= ROLLOVER_WAIT_ATTEMPTS; attempt++) {
    try {
      const res = await getKlines(ROLLOVER_PROBE_SYMBOL, 2)
      const closeTime = getLastClosedCloseTime(res && res.data)
      const ageMs = Date.now() - closeTime
      if (Number.isFinite(closeTime) && ageMs <= ROLLOVER_MAX_AGE_MS) {
        const waitedMs = Date.now() - startedAt
        if (attempt > 1 || waitedMs > 1000) {
          global.logger.info('日线滚动确认完成', { probe: ROLLOVER_PROBE_SYMBOL, attempts: attempt, waitedMs })
        }
        return { ready: true, closeTime, ageMs, attempts: attempt, waitedMs }
      }
      global.logger.warn('日线尚未滚动，等待后重试', {
        probe: ROLLOVER_PROBE_SYMBOL,
        attempt,
        ageMs: Number.isFinite(ageMs) ? ageMs : null
      })
    } catch (error) {
      global.logger.warn('日线滚动探测失败，稍后重试', {
        probe: ROLLOVER_PROBE_SYMBOL,
        attempt,
        reason: error?.message || String(error)
      })
    }
    if (attempt < ROLLOVER_WAIT_ATTEMPTS) {
      await new Promise(resolve => setTimeout(resolve, ROLLOVER_WAIT_INTERVAL_MS))
    }
  }

  const error = new Error('日线尚未收盘，放弃本轮下单以避免使用过期信号')
  error.code = 'MARKET_DATA_NOT_ROLLED'
  throw error
}

// 获取所有合约的K线数据并处理
// 固定并发度抓取：既避免瞬间打满权重限制，也不会因个别交易对失败而中断整轮
async function getAllKlines() {
  global.logger.info('getAllKlines', '开始获取所有K线数据并处理')
  const allExchangeInfo = await getAllExchangeInfo()
  if (!Array.isArray(allExchangeInfo) || !allExchangeInfo.length) {
    throw new Error('交易对列表为空，无法获取K线数据')
  }

  const blackList = getSymbolListSync(LIST_TYPES.BLACK)
  const whiteList = getSymbolListSync(LIST_TYPES.WHITE)
  const atrMap = getIndicatorMapSync('atr')
  const symbols = allExchangeInfo.filter((item) => {
    // 二次兜底：即使缓存里混入交割合约（*_QUARTER），也不参与选股与下单；
    // PERPETUAL 与 TRADIFI_PERPETUAL 都要保留
    if (/QUARTER/i.test(String(item.contractType || ''))) return false
    return !blackList.includes(item.symbol) || whiteList.includes(item.symbol)
  })
  // ===== P0：07:00 预计算品种池 → 08:00 只抓池内 ~60 个品种（不再拉全市场）=====
  // 快照必须 complete / 同交易日 / 同参数；否则回退到全市场抓取 + 实时过滤。
  let fetchSymbols = symbols
  let precomputedUniverse = null
  try {
    const universeParams = await getTradingParameters()
    if (universeParams && universeParams.universe_filter_enabled === true) {
      const { getValidUniverseSnapshot } = require('./universeService')
      const snapshot = getValidUniverseSnapshot({ params: universeParams })
      if (snapshot) {
        const allowedSet = new Set(snapshot.symbols.map(item => item.symbol))
        for (const symbol of whiteList) allowedSet.add(symbol)
        const selected = symbols.filter(item => allowedSet.has(item.symbol))
        if (selected.length > 0) {
          fetchSymbols = selected
          precomputedUniverse = snapshot
          global.logger.info('品种池：使用 07:00 预计算快照，08:00 仅抓取候选池 K 线', {
            tradingDate: snapshot.tradingDate,
            allSymbols: symbols.length,
            fetchSymbols: selected.length,
            snapshotTop10: snapshot.meta && snapshot.meta.top10 ? snapshot.meta.top10.slice(0, 5) : []
          })
        } else {
          global.logger.warn('品种池：预计算快照无可匹配当前交易对，回退全市场抓取')
        }
      } else {
        global.logger.warn('品种池：无当日有效预计算快照，回退全市场抓取 + 实时过滤')
      }
    }
  } catch (error) {
    global.errorLogger('品种池：读取预计算快照失败，回退全市场抓取:', error?.message || error)
  }
  const totalSymbols = symbols.length
  const concurrency = getKlineFetchConcurrency()
  const deadline = Date.now() + getKlineFetchDeadlineMs()
  const failedSymbols = []

  let incrementalCount = 0
  let fallbackCount = 0
  const useIncremental = klineSnapshot.isIncrementalEnabled()

  const results = await mapWithConcurrency(fetchSymbols, concurrency, async (item) => {
    try {
      // 有快照时只拉 2 根（昨收 + 今开）与快照拼接，等价于一次拉 42 根；
      // 没有快照或拼接校验失败时回退到全量抓取（不产生半截数据）
      const hasSnapshot = useIncremental && Boolean(klineSnapshot.getSnapshot(item.symbol))
      let rows = null
      if (hasSnapshot) {
        const res = await getKlines(item.symbol, 2)
        rows = klineSnapshot.mergeIncrementalRows(item.symbol, res && res.data)
        if (rows) {
          incrementalCount += 1
        }
      }
      if (!rows) {
        if (hasSnapshot) fallbackCount += 1
        const res = await getKlines(item.symbol, 42)
        rows = res && res.data
      }
      // 同时初始化
      if (!rows || rows.length < 22) {
        failedSymbols.push(item.symbol)
        return null
      }
      return klinesInit(
        item.symbol,
        rows,
        item.quantityPrecision,
        item.pricePrecision,
        getMinOrderInfo(item.filters),
        whiteList.includes(item.symbol),
        atrMap
      )
    } catch (error) {
      // 单个交易对失败只跳过该交易对，不影响整轮下单
      failedSymbols.push(item.symbol)
      global.errorLogger('获取K线失败，跳过该交易对:', item.symbol, error?.response?.data || error?.message || error)
      return null
    }
  }, { shouldStop: () => Date.now() > deadline })

  const data = results.filter(Boolean)
  const dropped = fetchSymbols.length - data.length - failedSymbols.length
  if (dropped > 0) {
    global.logger.warn('K线抓取超出时间预算，部分交易对未处理', {
      total: fetchSymbols.length,
      fetched: data.length,
      failed: failedSymbols.length,
      dropped,
      deadlineSeconds: Math.round(getKlineFetchDeadlineMs() / 1000)
    })
  }
  if (data.length === 0) {
    const error = new Error('全市场K线获取失败或超时，放弃本轮下单')
    error.code = 'MARKET_DATA_UNAVAILABLE'
    throw error
  }
  if (failedSymbols.length) {
    global.logger.warn('部分交易对K线获取失败，已跳过', {
      failed: failedSymbols.length,
      total: fetchSymbols.length,
      sample: failedSymbols.slice(0, 10)
    })
  }
  global.logger.info('所有K线数据获取完毕', {
    total: fetchSymbols.length,
    totalEligibleSymbols: totalSymbols,
    valid: data.length,
    usedPrecomputedUniverse: Boolean(precomputedUniverse),
    concurrency,
    incremental: incrementalCount,
    fallback: fallbackCount
  })
  if (precomputedUniverse) {
    global.logger.info('品种池：预计算快照命中，跳过 08:00 二次排名过滤', {
      tradingDate: precomputedUniverse.tradingDate,
      count: data.length
    })
    return data
  }
  // ===== P0 品种池过滤：TradFi 剔除 / 上市时长 / 30 日成交额 / 数量上限 =====
  // 默认经 normalizeParameters 后开启；测试或显式 UNIVERSE_FILTER_ENABLED=0 时跳过。
  try {
    const params = await getTradingParameters()
    if (params && params.universe_filter_enabled === true) {
      const filtered = filterUniverse(data, allExchangeInfo, params)
      if (filtered.data.length === 0) {
        const error = new Error('品种池过滤后为空，放弃本轮下单（请检查流动性/上市时长阈值）')
        error.code = 'UNIVERSE_FILTER_EMPTY'
        throw error
      }
      global.logger.info('品种池过滤完成', filtered.meta)
      return filtered.data
    }
  } catch (error) {
    if (error && error.code === 'UNIVERSE_FILTER_EMPTY') throw error
    global.errorLogger('品种池过滤失败，本轮跳过过滤（不阻断已有逻辑）:', error?.message || error)
  }
  return data
}

function isTradFiSymbol(symbolInfo) {
  if (!symbolInfo) return false
  const contractType = String(symbolInfo.contractType || '').toUpperCase()
  const underlyingType = String(symbolInfo.underlyingType || '').toUpperCase()
  const subTypes = Array.isArray(symbolInfo.underlyingSubType)
    ? symbolInfo.underlyingSubType.map(item => String(item).toUpperCase())
    : [String(symbolInfo.underlyingSubType || '').toUpperCase()]
  return contractType.includes('TRADFI')
    || underlyingType === 'EQUITY'
    || underlyingType === 'COMMODITY'
    || subTypes.some(item => item.includes('TRADFI') || item.includes('EQUITY') || item.includes('COMMODITY'))
}

const STABLE_BASE_ASSETS = new Set([
  'USDT', 'USDC', 'FDUSD', 'TUSD', 'USDP', 'DAI', 'BUSD', 'USDE', 'USD1', 'PYUSD', 'RLUSD', 'EUR', 'EURI'
])

function isStablecoinSymbol(symbolInfo, symbol) {
  const baseAsset = String((symbolInfo && symbolInfo.baseAsset) || '').toUpperCase()
  const fromSymbol = String(symbol || '').toUpperCase().replace(/USDT$/, '')
  const base = baseAsset || fromSymbol
  return STABLE_BASE_ASSETS.has(base)
}

function getAverageQuoteVolume(klinesAdd20, days = 30) {
  const rows = Array.isArray(klinesAdd20) ? klinesAdd20.slice(-days) : []
  if (!rows.length) return 0
  let total = 0
  let count = 0
  for (const row of rows) {
    // klinesInit 的 volume 字段来自币安 K 线第 7 列 = quoteAssetVolume（USDT 计价成交额）
    const value = Number(row && row.volume)
    if (Number.isFinite(value) && value > 0) {
      total += value
      count += 1
    }
  }
  return count ? total / count : 0
}

/**
 * 纯函数：按 P0 默认规则过滤候选品种。
 * - 可配置剔除 TradFi（contractType=TRADIFI_PERPETUAL 等）
 * - 上市天数 < minListingDays 排除
 * - 30 日平均日成交额 < minQuoteVolume30d 排除
 * - 按 30 日成交额降序，最多保留 maxSymbols 个
 * 注意：只影响新开/加仓候选；已有持仓的止损/平仓照常由生命周期逻辑管理。
 */
function filterUniverse(data, allExchange = [], params = {}) {
  const infoBySymbol = new Map((allExchange || []).map(item => [item.symbol, item]))
  const now = Date.now()
  const minListingDays = Math.max(0, Number(params.universe_min_listing_days) || 0)
  const minQuoteVolume30d = Math.max(0, Number(params.universe_min_quote_volume_30d) || 0)
  const maxSymbols = Math.max(1, Math.floor(Number(params.universe_max_symbols) || 0))
  const excludeTradFi = params.universe_exclude_tradfi !== false
  const stats = {
    total: data.length,
    droppedTradFi: 0,
    droppedStablecoin: 0,
    droppedListing: 0,
    droppedLiquidity: 0,
    selected: 0,
    beforeRanking: 0
  }
  const eligible = []
  for (const item of data) {
    const info = infoBySymbol.get(item.symbol)
    if (excludeTradFi && isTradFiSymbol(info)) {
      stats.droppedTradFi += 1
      continue
    }
    if (params.universe_exclude_stablecoins !== false && isStablecoinSymbol(info, item.symbol)) {
      stats.droppedStablecoin += 1
      continue
    }
    const onboardDate = Number(info && info.onboardDate)
    if (minListingDays > 0 && Number.isFinite(onboardDate) && onboardDate > 0) {
      const ageDays = (now - onboardDate) / 86400000
      if (ageDays < minListingDays) {
        stats.droppedListing += 1
        continue
      }
    }
    const avgQuoteVolume = getAverageQuoteVolume(item.klinesAdd20, 30)
    if (minQuoteVolume30d > 0 && avgQuoteVolume < minQuoteVolume30d) {
      stats.droppedLiquidity += 1
      continue
    }
    eligible.push({ item, avgQuoteVolume })
  }
  stats.beforeRanking = eligible.length
  eligible.sort((a, b) => b.avgQuoteVolume - a.avgQuoteVolume)
  const selected = eligible.slice(0, maxSymbols)
  stats.selected = selected.length
  stats.maxSymbols = maxSymbols
  stats.minQuoteVolume30d = minQuoteVolume30d
  stats.minListingDays = minListingDays
  stats.excludeTradFi = excludeTradFi
  stats.topSymbols = selected.slice(0, 10).map(x => x.item.symbol)
  return { data: selected.map(x => x.item), meta: stats }
}

// 方向必须由信号本身决定：候选集已经过 signal() 过滤，非多即空。
// 旧实现用 highPrice > highestPoint 推断，会在"高开暴跌"这类 K 线上与信号相反，
// 导致按错误方向下单、且趋势过滤检查的也是错误方向。
function resolveSignalDirection(symbolData) {
  const closePrice = Number(symbolData && symbolData.closePrice)
  const openPrice = Number(symbolData && symbolData.openPrice)
  const highestPoint = Number(symbolData && symbolData.highestPoint)
  const lowestPoint = Number(symbolData && symbolData.lowestPoint)
  const isLong = closePrice > highestPoint && closePrice >= openPrice
  const isShort = closePrice < lowestPoint && closePrice <= openPrice
  if (isLong) return 1
  if (isShort) return -1
  // 候选集已过滤，正常不会走到这里；真走到说明数据异常，返回 0 让调用方跳过，不猜方向
  return 0
}

// 信号
function signal(symbolData, profitableSymbol) {
  // k线收盘时，收盘价突破最高点，并且是阳线
  // k线收盘时，收盘价突破最低点，并且是阴线
  // 循环遍历，如果是在40根K线内是第一次突破，那么信号返回真 或者 标的物已经拥有浮盈
  let klines20 = symbolData.klinesAdd20
  function ng(data) {
    let LONG = data.closePrice > data.highestPoint && data.closePrice >= data.openPrice
    let SHORT = data.closePrice < data.lowestPoint && data.closePrice <= data.openPrice
    return { LONG, SHORT }
  }
  let ls = ng(symbolData) // 当前信号是要做多还是做空还是没有信号
  if (ls.LONG || ls.SHORT) {
    let name = ls.LONG ? 'LONG' : 'SHORT'
    function klinesData(klines) {
      let HAL = getHighAndLow(klines.slice(0, klines.length - 2), symbolData.symbol) // 高点低点
      return {
        ...HAL,
        closePrice: klines[klines.length - 2].close,
        openPrice: klines[klines.length - 2].open,
        highPrice: klines[klines.length - 2].high,
        lowPrice: klines[klines.length - 2].low,
        transactionsNumber: klines[klines.length - 2].transactionsNumber
      }
    }
    // 最近 breakthroughCoefficient(20) 根内只要出现过"同向突破"，就不算首次突破。
    // 原实现遇到反向突破会 break 且 isOne 保持 true，导致"上一波是反向突破"时被误判为首次，信号偏多。
    let maxNum = klines20.length
    let cs = breakthroughCoefficient + 2
    let hasSameBreakout = false
    for (let i = maxNum - cs - 1; i >= 0; i--) {
      let objn = ng(klinesData(klines20.slice(i, i + cs)))
      if (objn[name]) {
        hasSameBreakout = true
        break
      }
    }
    let positionIngItem = profitableSymbol.filter(item => item.symbol === symbolData.symbol)
    let add = positionIngItem[0] && positionIngItem[0].direction == name && Number(positionIngItem[0].unrealizedProfit) > 0// 加仓条件
    return !hasSameBreakout || !!add
  }
  return false
}

// 完全数据初始化函数 获取准备下单的数据
async function getPreparingOrders(equity, positionIng = [], allExchange, orderNumber) {
  // 先确认日线已滚动（1 次轻量探测），再拉全市场数据
  await waitForDailyRollover()
  let primitiveData = await getAllKlines()
  let preparingOrders = [] // 准备下单的数据
  let profitableSymbol = positionIng.map(item => {
    return {
      unrealizedProfit: item.unrealizedProfit,
      symbol: item.symbol,
      direction: item.positionSide
    }
  })
  let ingSymbols = positionIng.map(item => item.symbol)
  let data = weightSorting(primitiveData.filter((item) => signal(item, profitableSymbol)),ingSymbols) // 符合条件的下单
  global.logger.info('有信号的标的', data.map(item => item.symbol))
  data = data.slice(0, orderNumber < 1 ? 1 : orderNumber) //截取
  function getTickSize(symbol) { // 获取精度
    const symbolInfo = allExchange.find(item => item.symbol === symbol);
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
  function getPricePrecisionFromTickSize(tickSize) {
    const tickSizeStr = tickSize.toString()
    if (tickSizeStr.includes('.')) {
        return tickSizeStr.split('.')[1].length
    }
    return 0
  }
  for (let i in data) {
    // 符合下单条件
    let symbol = data[i].symbol
    let positionLeverage = 1
    let positionIngData = {}
    // positionLeverage = positionIng.find(item => item.symbol === symbol).leverage || 1
    for (let j in positionIng) {
      if (positionIng[j].symbol === symbol) {
        positionIngData = positionIng[j]
        positionLeverage = positionIng[j].leverage
      }
    }
    let direction = resolveSignalDirection(data[i])
    if (!direction) {
      global.logger.warn(data[i].symbol, '方向无法判定，跳过该标的')
      continue
    }
    let position = getPosition(data[i].ATR, data[i].currentPrice, equity, direction, data[i].pricePrecision, positionLeverage,ingSymbols.includes(data[i].symbol)?positionIngData:false)
    if (!position) {
      // ATR 缺失/异常或 2*ATR 超过价格时，止损价会非法，直接放弃该标的
      global.logger.warn(data[i].symbol, 'ATR 相对价格异常，止损价非法，跳过该标的', {
        ATR: data[i].ATR,
        currentPrice: data[i].currentPrice
      })
      continue
    }
    global.logger.info('格式化stopPrice', data[i].symbol, position.stopPrice, formatPriceByTickSize(position.stopPrice, getTickSize(data[i].symbol)))
    preparingOrders.push({
      ...position,
      stopPrice: formatPriceByTickSize(position.stopPrice, getTickSize(data[i].symbol)),
      amplitude: getAmplitude(data[i]),
      ATR: data[i].ATR,
      inWhiteList: data[i].inWhiteList,
      minQty: data[i].minQty, // 最小下单数量
      maxQty: data[i].maxQty, // 最大下单数量
      stepSize: data[i].stepSize, // 进步值
      notional: data[i].notional, // 最小下单名义价值
      currentPrice: data[i].currentPrice,
      closePrice: data[i].closePrice,
      quantityPrecision: data[i].quantityPrecision,
      isOne: !ingSymbols.includes(data[i].symbol), // 是开仓还是加仓
      pricePrecision: data[i].pricePrecision,
      quantity: (position.position / data[i].closePrice).toFixed(data[i].quantityPrecision),
      direction,
      transactionsNumber: data[i].klines[data[i].klines.length - 1].transactionsNumber,
      symbol: data[i].symbol
    })
  }
  return preparingOrders
}

// 根据已经测量的ATR计算精确ATR
function getATR(data, cycle, symbol, atrMap) {
  // 与 mathUtils.calculateATR 保持同一精度（10 位），低价币的 ATR 才不会被抹成 0
  function roundTo(x, digits) {
    const factor = Math.pow(10, digits)
    return Math.round(x * factor) / factor
  }
  if (!Array.isArray(data) || data.length < 2) return null
  const realCycle = Number.isFinite(Number(cycle)) ? Number(cycle) : 14
  const realSymbol = typeof symbol === 'string' ? symbol : String(cycle || '')
  let historyATR = atrMap || getIndicatorMapSync('atr')
  const previousATR = Number(historyATR[realSymbol])
  // 没有历史 ATR（新上市/指标缺失）时不再用 0 兜底：
  // 0 会让 ATR 退化成"日振幅/14"，止损距离只有应有值的 1/14，杠杆被放大十几倍。
  if (!Number.isFinite(previousATR) || previousATR <= 0) return null
  let kline = data[data.length - 1]
  let kline_1 = data[data.length - 2]
  let tr = Math.max(kline.high - kline.low, Math.abs(kline.high - kline_1.close), Math.abs(kline.low - kline_1.close))
  return roundTo((tr + (realCycle - 1) * previousATR) / realCycle, 10)
}

// 根据k线计算波动率
function getVolCompute(priceData) {
  // 计算对数收益率
  const returns = [];
  for (let i = 1; i < priceData.length; i++) {
    const currentPrice = priceData[i].close; // 使用收盘价进行计算
    const previousPrice = priceData[i - 1].close;
    const logReturn = Math.log(currentPrice / previousPrice);
    returns.push(logReturn);
  }
  // 计算平均对数收益率
  const sumReturns = returns.reduce((sum, ret) => sum + ret, 0);
  const averageReturn = sumReturns / returns.length;
  // 计算标准差
  const squared_Deviations = returns.map(ret => Math.pow(ret - averageReturn, 2));
  const sumSquaredDeviations = squared_Deviations.reduce((sum, dev) => sum + dev, 0);
  const standardDeviation = Math.sqrt(sumSquaredDeviations / (returns.length - 1));
  // 根据比例因子计算波动率
  const scalingFactor = Math.sqrt(200); // 假设一年有200个交易日
  const volatility = standardDeviation * scalingFactor;
  return volatility;
}

// 根据K线计算震荡或趋势
function averageAmplitudeCompute(klineData) {
  // 计算平均幅度
  let sumAmplitude = 0;
  for (let i = 0; i < klineData.length; i++) {
    const amplitude = klineData[i].high - klineData[i].low;
    sumAmplitude += amplitude;
  }
  const averageAmplitude = sumAmplitude / klineData.length;
  // 判断趋势或震荡
  // if (averageAmplitude < 2) {
  //   console.log("这个品种更倾向于震荡市",averageAmplitude);
  // } else {
  //   console.log("这个品种更倾向于趋势市",averageAmplitude);
  // }
  return averageAmplitude
}

// 平均交差次数用于判断一个品种趋势多还是震荡多。
function trendOscillationCompute(klines) {
  function calculateEMACrossovers(data) {
    const ema20 = calculateEMA(data, 10);
    const ema50 = calculateEMA(data, 20);
    let goldenCrossCount = 0;
    let deathCrossCount = 0;
    for (let i = 1; i < data.length; i++) {
      if (ema20[i - 1] < ema50[i - 1] && ema20[i] > ema50[i]) {
        goldenCrossCount++;
      } else if (ema20[i - 1] > ema50[i - 1] && ema20[i] < ema50[i]) {
        deathCrossCount++;
      }
    }
    return { goldenCrossCount, deathCrossCount };
  }
  function calculateEMA(data, period) {
    const emaArray = [];
    const sma = calculateSMA(data.slice(0, period));
    const multiplier = 2 / (period + 1);
    emaArray[period - 1] = sma;
    for (let i = period; i < data.length; i++) {
      emaArray[i] = (data[i] - emaArray[i - 1]) * multiplier + emaArray[i - 1];
    }
    return emaArray;
  }
  function calculateSMA(data) {
    const sum = data.reduce((acc, value) => acc + value, 0);
    return sum / data.length;
  }
  const kLineData = klines.map(item => item.close)
  const { goldenCrossCount, deathCrossCount } = calculateEMACrossovers(kLineData);
  return goldenCrossCount + deathCrossCount
}


// 仓位管理-ATR均衡 风险管理函数
function getPosition(atr, price, equity, direction, pricePrecision, leverageIng, positionIngData) {
  // direction方向
  // ATR均衡策略规则
  // 每次下单为账号权益的10%
  // 止损为2的ATR
  // 止损小于权益的2% （亏损下单额的20%平仓）
  // 如果2的ATR大于了整体账户权益的2% 则降低账户权益由10%下降到直到条件满足
  // 在规则内选择最大的杠杆
  // pricePrecision 价格小数点位数(仅作为系统精度使用，注意同tickSize 区分)
  const atrNumber = Number(atr)
  const priceNumber = Number(price)
  const equityNumber = Number(equity)
  if (!Number.isFinite(atrNumber) || atrNumber <= 0) return null
  if (!Number.isFinite(priceNumber) || priceNumber <= 0) return null
  if (!Number.isFinite(equityNumber) || equityNumber <= 0) return null
  // 2*ATR 超过价格时，做多止损会落到 <=0（生产环境 -1102 的根因），直接放弃该标的
  if (2 * atrNumber >= priceNumber) return null

  let quotaRatio = 0.1 // 额度比例
  let stopMargin = 0.02 // 止损小于总体账户权益的2%
  let leverage = 1 // 杠杆
  let ATR14 = 2 * atrNumber // 使用ATR周期为14计算ATR
  let stopPrice = (direction > 0 ? (priceNumber - ATR14) : (priceNumber + ATR14)).toFixed(pricePrecision) // 止损价格
  if (positionIngData) {
    if(direction > 0){
      stopPrice = stopPrice > positionIngData.entryPrice ? stopPrice : positionIngData.entryPrice
      // 做多加仓止损不能小于当前仓位权益
    } else {
      stopPrice = stopPrice < positionIngData.entryPrice ? stopPrice : positionIngData.entryPrice
      // 做空加仓止损不能大于当前仓位权益
    }
  }
  if (!(Number(stopPrice) > 0)) return null
  let decline = ATR14 / priceNumber // 跌幅
  // 计算部分
  if (decline > 0.2) {
    // 如果跌幅大于20%
    let position = leverageIng > leverage ? ((leverage / leverageIng) * ((equityNumber * stopMargin) / decline)) : (equityNumber * stopMargin) / decline
    return {
      leverage: leverageIng > 1 ? leverageIng : 1, // 杠杆
      position, // 仓位
      stopPrice // 止损价格
    }
  } else {
    leverage = Math.floor((equityNumber * stopMargin) / (quotaRatio * equityNumber * decline))
    let position = leverageIng > leverage ? ((leverage / leverageIng) * (equityNumber * quotaRatio * leverage)) : equityNumber * quotaRatio * leverage
    return {
      leverage: leverageIng > leverage ? leverageIng : leverage, // 杠杆
      position, // 仓位
      stopPrice // 止损价格
    }
  }
}

// 从数据文件中获取合约交易对
async function getAllExchangeInfo() {
  return getExchangeSymbolsSync()
}

// 获取单个交易对计算指标
// options.includeRaw=true 时额外返回原始 K 线，供 07:00 构建内存快照复用（不额外发请求）
// 指标必须只基于"已收盘"的 K 线：08:00 策略侧会用 (今收TR + 13×昨收ATR)/14 递推，
// 若这里把进行中的那根也算进去，同一根会被计入两次。
async function getOneIndex(symbol, options = {}) {
  let res = await getKlines(symbol, 120)
  if (!res || !res.data || res.data.length < 19) return 0
  const now = Date.now()
  const closedRows = res.data.filter(row => {
    const closeTime = Number(row && row[6])
    return Number.isFinite(closeTime) && closeTime <= now
  })
  if (closedRows.length < 19) return 0
  let klines = klinesInit(symbol, closedRows).klinesAdd20
  let ATR = getATRCompute(klines, 14) // ATR
  let vol = getVolCompute(klines) // 波动率
  let averageAmplitude = averageAmplitudeCompute(klines) // 振幅
  let trendOscillation = trendOscillationCompute(klines) // 金死叉次数
  const result = { ATR, averageAmplitude, vol, trendOscillation }
  if (options.includeRaw) {
    result.rawRows = res.data
  }
  return result
}

// 获取单个交易对的ATR
async function getOneATR(symbol) {
  let res = await getKlines(symbol, 300)
  if (res.data.length < 19) return 0
  let klines = klinesInit(symbol, res.data).klines
  let ATR = getATRCompute(klines, 14)
  return ATR
}

// 获取单个品种的波动率
async function getOneVol(symbol) {
  let res = await getKlines(symbol, 200)
  if (res.data.length < 19) return 0
  let klines = klinesInit(symbol, res.data).klines
  return getVolCompute(klines)
}

// 获取单个品种的震荡趋势性
async function getAverageAmplitude(symbol) {
  let res = await getKlines(symbol, 300)
  if (res.data.length < 19) return 9999
  let klines = klinesInit(symbol, res.data).klines
  return trendOscillationCompute(klines)
}

module.exports = {
  signal,
  getPreparingOrders,
  getAllExchangeInfo,
  getAllKlines,
  getHighAndLow,
  klinesInit,
  getOneIndex,
  getOneVol,
  getATR,
  getAverageAmplitude,
  getOneATR,
  getPosition,
  resolveSignalDirection,
  waitForDailyRollover,
  getLastClosedCloseTime,
  filterUniverse,
  isTradFiSymbol,
  isStablecoinSymbol,
  getAverageQuoteVolume
}
