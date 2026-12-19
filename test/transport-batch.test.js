/**
 * 批量抓取 / 传输层统一 的回归测试（不连网、不连库）
 *
 * 覆盖第 2 批修复：
 * 1. 趋势过滤统一走公共传输层（不签名、走代理与队列），不再自建 axios
 * 2. K 线批量抓取使用固定并发度，单标的失败只跳过、不中断整轮
 * 3. 指标批量刷新：单标的失败不再让任务永久停在“未完成”，且不写入 0 指标
 * 4. 交易所信息刷新：异步子任务异常必须被消费（不再产生未处理 rejection）
 *
 * 运行：cd binan && npm run test:batch
 */
const assert = require('assert')
const path = require('path')

process.env.KLINE_FETCH_CONCURRENCY = '4'
process.env.INDICATOR_FETCH_CONCURRENCY = '3'
process.env.DAILY_ROLLOVER_WAIT_ATTEMPTS = '2'
process.env.DAILY_ROLLOVER_WAIT_INTERVAL_SECONDS = '1'

const results = []
function test(name, fn) {
  results.push({ name, fn })
}

function stubModule(relativePath, exports) {
  const resolved = require.resolve(path.join(__dirname, '..', relativePath))
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports, children: [], paths: [] }
  return exports
}

// ---------- 全局桩 ----------
const unhandled = []
process.on('unhandledRejection', reason => {
  unhandled.push(reason)
})

const logLines = { info: [], warn: [], error: [] }
const makeLogger = () =>
  ['trace', 'debug', 'info', 'warn', 'error', 'fatal'].reduce((acc, level) => {
    acc[level] = (...args) => {
      if (logLines[level]) logLines[level].push(args)
    }
    return acc
  }, {})
global.logger = makeLogger()
global.errorLogger = () => {}

// ---------- 传输层桩 ----------
const transport = {
  publicCalls: [],
  signedCalls: [],
  publicHandler: null
}

const publicContractAxios = async config => {
  transport.publicCalls.push(config)
  const data = await (transport.publicHandler ? transport.publicHandler(config) : [])
  return { data, status: 200, statusText: 'OK', headers: {}, config }
}
const signedContractAxios = async config => {
  transport.signedCalls.push(config)
  return { data: {}, status: 200, statusText: 'OK', headers: {}, config }
}

stubModule('axiosInstance/axiosInstance.js', {
  publicContractAxios,
  contractAxios: signedContractAxios,
  spotsAxios: signedContractAxios,
  healthCheck: async () => true
})

// ---------- 交易参数桩 ----------
const trendParams = {
  trend_filter_enabled: true,
  trend_filter_timeframe: '1d',
  trend_filter_ma_type: 'EMA',
  trend_filter_fast_period: 10,
  trend_filter_slow_period: 20,
  trend_filter_slope_lookback: 3,
  trend_filter_deadband_pct: 0.001,
  trend_filter_neutral_policy: 'allow',
  trend_filter_fail_mode: 'block'
}
const paramStub = stubModule('services/tradingParameterService.js', {
  getTradingParameters: async () => ({ ...trendParams, ...(market.universeParams || {}) }),
  getTradingParameterValue: async () => 0.001
})

// ---------- 行情数据桩 ----------
const market = {
  exchangeSymbols: [],
  exchangeInfoHandler: null,
  accountHandler: null,
  klinesHandler: null,
  upserted: null,
  universeParams: {},
  runtimeState: {}
}

stubModule('services/binanceContractService.js', {
  getKlines: async (symbol, limit) => market.klinesHandler(symbol, limit),
  getExchangeInfo: async () => market.exchangeInfoHandler(),
  getAccountData: async () => (market.accountHandler ? market.accountHandler() : null)
})

stubModule('services/runtimeDataService.js', {
  LIST_TYPES: { BLACK: 'blacklist', WHITE: 'whitelist' },
  STATE_KEYS: { EQUITY_PEAK: 'equity_peak' },
  getExchangeSymbolsSync: () => market.exchangeSymbols,
  getIndicatorMapSync: () => ({}),
  getSymbolListSync: () => [],
  replaceExchangeSymbols: async items => {
    market.replaced = items
  },
  upsertSymbolIndicators: async payload => {
    market.upserted = payload
  },
  setRuntimeState: async () => {},
  getRuntimeStateSync: key => (market.runtimeState && market.runtimeState[key]) || null,
  replaceSymbolList: async () => {}
})

// ---------- 工具桩 ----------
function klineRow(close, closeTime) {
  return [
    closeTime - 86400000,
    String(close),
    String(Number((close * 1.01).toFixed(6))),
    String(Number((close * 0.99).toFixed(6))),
    String(close),
    '1234',
    closeTime,
    '10',
    '20'
  ]
}

function buildKlines(count, { start = 100, step = 1 } = {}) {
  const now = Date.now()
  return Array.from({ length: count }, (_, index) => {
    return klineRow(start + index * step, now - (count - index) * 60000)
  })
}

market.klinesHandler = async () => ({ data: buildKlines(30) })

const { mapWithConcurrency } = require('../utils/concurrencyUtils')
const klineSnapshot = require('../services/klineSnapshotService')
const { shouldAllowOrderByTrend } = require('../services/trendFilterService')
const strategyEngine = require('../services/strategyEngineService')

// ================= 1. 并发控制 =================
test('mapWithConcurrency：并发不超过上限且结果顺序保持', async () => {
  const items = Array.from({ length: 20 }, (_, index) => index)
  let inFlight = 0
  let maxInFlight = 0
  const output = await mapWithConcurrency(items, 4, async item => {
    inFlight += 1
    maxInFlight = Math.max(maxInFlight, inFlight)
    await new Promise(resolve => setTimeout(resolve, 5))
    inFlight -= 1
    return item * 2
  })
  assert.ok(maxInFlight <= 4, `并发超限: ${maxInFlight}`)
  assert.deepStrictEqual(output, items.map(item => item * 2))
})

test('mapWithConcurrency：空列表直接返回', async () => {
  assert.deepStrictEqual(await mapWithConcurrency([], 4, async () => 1), [])
})

test('mapWithConcurrency：shouldStop 触发后不再拉取新任务（时间预算）', async () => {
  const items = Array.from({ length: 50 }, (_, index) => index)
  let processed = 0
  let stop = false
  const output = await mapWithConcurrency(items, 2, async item => {
    processed += 1
    if (processed >= 6) stop = true
    await new Promise(resolve => setTimeout(resolve, 2))
    return item
  }, { shouldStop: () => stop })
  assert.ok(processed < items.length, `应提前终止，实际处理 ${processed}`)
  assert.ok(processed >= 6)
  assert.strictEqual(output.filter(item => item !== undefined).length, processed)
})

// ================= 2. 趋势过滤传输层 =================
test('趋势过滤：走公共传输层（不签名、不用签名实例）', async () => {
  transport.publicCalls.length = 0
  transport.signedCalls.length = 0
  transport.publicHandler = async () => buildKlines(60)
  const result = await shouldAllowOrderByTrend({ symbol: 'TSTUSDT', positionSide: 'LONG' })
  assert.strictEqual(result.allowed, true, '上涨趋势应允许做多')
  assert.strictEqual(result.trend, 'up')
  assert.strictEqual(transport.signedCalls.length, 0, '不得使用签名实例拉公共行情')
  assert.strictEqual(transport.publicCalls.length, 1)
  const call = transport.publicCalls[0]
  assert.strictEqual(call.url, '/fapi/v1/klines')
  assert.strictEqual(call.params.signature, undefined, '公共请求不应带签名')
})

test('趋势过滤：下跌趋势禁止做多', async () => {
  transport.publicHandler = async () => buildKlines(60, { start: 200, step: -1 })
  const result = await shouldAllowOrderByTrend({ symbol: 'TSTDOWNUSDT', positionSide: 'LONG' })
  assert.strictEqual(result.blocked, true)
  assert.strictEqual(result.trend, 'down')
})

test('趋势过滤：取数失败且 fail_mode=block 时仍然拦住下单', async () => {
  transport.publicHandler = async () => {
    throw new Error('network down')
  }
  const result = await shouldAllowOrderByTrend({ symbol: 'TSTFAILUSDT', positionSide: 'LONG' })
  assert.strictEqual(result.allowed, false, 'fail_mode=block 必须默认拦截')
  assert.ok(String(result.reason).includes('失败'), `reason=${result.reason}`)
})

// ================= 3. 批量 K 线 =================
test('getAllKlines：单标的失败只跳过，不影响整轮', async () => {
  market.exchangeSymbols = Array.from({ length: 20 }, (_, index) => ({
    symbol: `S${index}USDT`,
    status: 'TRADING',
    quantityPrecision: 3,
    pricePrecision: 2,
    filters: [
      { filterType: 'LOT_SIZE', minQty: '0.001', maxQty: '1000', stepSize: '0.001' },
      { filterType: 'MIN_NOTIONAL', notional: 5 }
    ]
  }))

  let inFlight = 0
  let maxInFlight = 0
  market.klinesHandler = async symbol => {
    inFlight += 1
    maxInFlight = Math.max(maxInFlight, inFlight)
    await new Promise(resolve => setTimeout(resolve, 3))
    inFlight -= 1
    if (symbol === 'S3USDT') throw new Error('rate limited')
    if (symbol === 'S5USDT') return { data: buildKlines(5) }
    return { data: buildKlines(30) }
  }

  const data = await strategyEngine.getAllKlines()
  assert.strictEqual(data.length, 18, `应跳过 2 个标的，实际 ${data.length}`)
  assert.ok(!data.some(item => item.symbol === 'S3USDT'))
  assert.ok(!data.some(item => item.symbol === 'S5USDT'))
  assert.ok(maxInFlight <= 4, `并发超限: ${maxInFlight}`)
})

test('getAllKlines：全部标的失败时抛出 MARKET_DATA_UNAVAILABLE', async () => {
  market.exchangeSymbols = Array.from({ length: 5 }, (_, index) => ({
    symbol: `F${index}USDT`,
    status: 'TRADING',
    quantityPrecision: 3,
    pricePrecision: 2,
    filters: []
  }))
  market.klinesHandler = async () => {
    throw new Error('network down')
  }
  let caught = null
  try {
    await strategyEngine.getAllKlines()
  } catch (error) {
    caught = error
  }
  assert.ok(caught && caught.code === 'MARKET_DATA_UNAVAILABLE', `实际: ${caught && caught.message}`)
})

test('getAllKlines：交易对列表为空时抛出明确错误', async () => {
  market.exchangeSymbols = []
  let caught = null
  try {
    await strategyEngine.getAllKlines()
  } catch (error) {
    caught = error
  }
  assert.ok(caught && caught.message.includes('交易对列表为空'))
})

// ================= 4. 指标批量刷新 =================
test('updateAllATR：单标的失败不卡死，且不写入 0 指标', async () => {
  market.upserted = null
  logLines.info.length = 0
  logLines.warn.length = 0
  const strategyEngineStub = stubModule('services/strategyEngineService.js', {
    getAllExchangeInfo: async () => ['AUSDT', 'BUSDT', 'CUSDT', 'DUSDT', 'EUSDT'].map(symbol => ({ symbol })),
    getOneIndex: async (symbol, options = {}) => {
      await new Promise(resolve => setTimeout(resolve, 5))
      if (symbol === 'BUSDT') throw new Error('kline failed')
      if (symbol === 'CUSDT') return 0 // 数据不足
      const result = { ATR: 1, vol: 0.1, averageAmplitude: 2, trendOscillation: 3 }
      if (options.includeRaw) result.rawRows = buildKlines(60)
      return result
    }
  })
  delete require.cache[require.resolve(path.join(__dirname, '../services/marketCacheService.js'))]
  const marketCache = require('../services/marketCacheService')

  const ok = await marketCache.updateAllATR()
  assert.strictEqual(ok, true)
  assert.ok(market.upserted, '应写入有效指标')
  assert.deepStrictEqual(Object.keys(market.upserted).sort(), ['AUSDT', 'DUSDT', 'EUSDT'])
  // 同时为成功标的建立内存快照（供 08:00 增量抓取复用）
  // 历史不足与真实失败必须分开记录，避免把新上市标的当成告警
  const insufficientLog = logLines.info.find(args => String(args[0]).includes('历史不足'))
  assert.ok(insufficientLog, '应有「历史不足」的 info 日志')
  assert.deepStrictEqual(insufficientLog[1].sample, ['CUSDT'])
  assert.strictEqual(insufficientLog[1].insufficient, 1)
  const failedLog = logLines.warn.find(args => String(args[0]).includes('指标更新失败'))
  assert.ok(failedLog, '应有「指标更新失败」的 warn 日志')
  assert.deepStrictEqual(failedLog[1].sample, ['BUSDT'])
  // 历史不足/失败都属于"已处理"，不应触发超预算告警
  const budgetWarn = logLines.warn.find(args => String(args[0]).includes('超出时间预算'))
  assert.strictEqual(budgetWarn, undefined, '不应出现超预算误报')

  const snapshotStats = klineSnapshot.getStats()
  assert.strictEqual(snapshotStats.symbols, 3, `快照标的数应为 3，实际 ${snapshotStats.symbols}`)
  const entry = klineSnapshot.getSnapshot('AUSDT')
  assert.ok(entry && entry.rows.length > 0 && entry.rows.length <= 41, '快照行数应不超过 41')
  assert.strictEqual(strategyEngineStub.getAllExchangeInfo !== undefined, true)
})

test('updateAllATR：并发触发复用同一次执行（2 核机器上不会翻倍）', async () => {
  let runs = 0
  stubModule('services/strategyEngineService.js', {
    getAllExchangeInfo: async () => ['AUSDT', 'BUSDT'].map(symbol => ({ symbol })),
    getOneIndex: async () => {
      runs += 1
      await new Promise(resolve => setTimeout(resolve, 20))
      return { ATR: 1, vol: 0.1, averageAmplitude: 2, trendOscillation: 3 }
    }
  })
  delete require.cache[require.resolve(path.join(__dirname, '../services/marketCacheService.js'))]
  const marketCache = require('../services/marketCacheService')

  const first = marketCache.updateAllATR()
  const second = marketCache.updateAllATR()
  const [firstResult, secondResult] = await Promise.all([first, second])
  assert.strictEqual(firstResult, true)
  assert.strictEqual(secondResult, true, '并发调用应等待同一次执行完成')
  assert.strictEqual(runs, 2, '两个标的各抓一次，不应重复执行')
})

// ================= 4.5 日线滚动校验 =================
const { waitForDailyRollover, getLastClosedCloseTime } = strategyEngine

test('日线滚动：取最近一根已收盘 K 线的 closeTime', () => {
  const now = Date.now()
  const rows = [
    [0, '1', '1', '1', '1', '0', now - 86400000, '0', '0'],       // 前一根已收盘
    [0, '1', '1', '1', '1', '0', now - 10 * 1000, '0', '0'],      // 刚收盘
    [0, '1', '1', '1', '1', '0', now + 3600 * 1000, '0', '0']     // 进行中
  ]
  const closeTime = getLastClosedCloseTime(rows)
  assert.ok(Math.abs(closeTime - (now - 10 * 1000)) < 1000)
})

test('日线滚动：已滚动时探测一次即通过（不额外等待）', async () => {
  transport.publicCalls.length = 0
  market.klinesHandler = async () => ({ data: buildKlines(2, { start: 100, step: 1 }) })
  const result = await waitForDailyRollover()
  assert.strictEqual(result.ready, true)
  assert.strictEqual(result.attempts, 1)
})

test('日线滚动：未滚动时重试后放弃并抛出 MARKET_DATA_NOT_ROLLED', async () => {
  const stale = Date.now() - 24 * 3600 * 1000
  market.klinesHandler = async () => ({
    data: [
      [stale - 86400000, '1', '2', '0.5', '1', '0', stale, '0', '0'],
      [stale, '1', '2', '0.5', '1', '0', Date.now() + 3600 * 1000, '0', '0']
    ]
  })
  let caught = null
  try {
    await waitForDailyRollover()
  } catch (error) {
    caught = error
  }
  assert.ok(caught && caught.code === 'MARKET_DATA_NOT_ROLLED', `实际: ${caught && caught.message}`)
})

// ================= 5. 交易所信息刷新 =================
test('updateAllExchangeInfo：保留两类永续、过滤交割合约', async () => {
  market.replaced = null
  market.exchangeInfoHandler = async () => ({
    data: {
      symbols: [
        { symbol: 'BTCUSDT', status: 'TRADING', contractType: 'PERPETUAL' },
        { symbol: 'AAPLUSDT', status: 'TRADING', contractType: 'TRADIFI_PERPETUAL' },
        { symbol: 'ETHUSDT_261225', status: 'TRADING', contractType: 'CURRENT_QUARTER' },
        { symbol: 'ETHUSDT_270326', status: 'TRADING', contractType: 'NEXT_QUARTER' },
        { symbol: 'OLDUSDT', status: 'BREAK', contractType: 'PERPETUAL' }
      ]
    }
  })
  market.accountHandler = async () => ({ totalMarginBalance: '1000' })
  stubModule('services/strategyEngineService.js', {
    getAllExchangeInfo: async () => ['BTCUSDT'],
    getOneIndex: async () => ({ ATR: 1, vol: 0.1, averageAmplitude: 2, trendOscillation: 3 })
  })
  delete require.cache[require.resolve(path.join(__dirname, '../services/marketCacheService.js'))]
  const marketCache = require('../services/marketCacheService')

  assert.strictEqual(await marketCache.updateAllExchangeInfo(), true)
  assert.ok(Array.isArray(market.replaced), '应调用 replaceExchangeSymbols')
  assert.deepStrictEqual(market.replaced.map(item => item.symbol), ['BTCUSDT', 'AAPLUSDT'])
})

test('getAllKlines：缓存里混入交割合约也不会拉取', async () => {
  market.exchangeSymbols = [
    { symbol: 'PERP1USDT', status: 'TRADING', contractType: 'PERPETUAL', quantityPrecision: 3, pricePrecision: 2, filters: [] },
    { symbol: 'STOCK1USDT', status: 'TRADING', contractType: 'TRADIFI_PERPETUAL', quantityPrecision: 3, pricePrecision: 2, filters: [] },
    { symbol: 'FUT1USDT', status: 'TRADING', contractType: 'CURRENT_QUARTER', quantityPrecision: 3, pricePrecision: 2, filters: [] }
  ]
  const calls = []
  market.klinesHandler = async symbol => {
    calls.push(symbol)
    return { data: buildKlines(30) }
  }
  const data = await strategyEngine.getAllKlines()
  assert.deepStrictEqual(calls, ['PERP1USDT', 'STOCK1USDT'], '只应拉取两类永续合约')
  assert.deepStrictEqual(data.map(item => item.symbol), ['PERP1USDT', 'STOCK1USDT'])
})

test('updateAllExchangeInfo：响应异常返回 false，不崩溃', async () => {
  market.exchangeInfoHandler = async () => ({})
  delete require.cache[require.resolve(path.join(__dirname, '../services/marketCacheService.js'))]
  const marketCache = require('../services/marketCacheService')
  assert.strictEqual(await marketCache.updateAllExchangeInfo(), false)
})

test('updateAllExchangeInfo：指标子任务失败不会产生未处理 rejection', async () => {
  market.exchangeInfoHandler = async () => ({
    data: {
      symbols: [
        { symbol: 'BTCUSDT', status: 'TRADING' },
        { symbol: 'ETHUSDT', status: 'TRADING' },
        { symbol: 'ABCUSDT', status: 'BREAK' }
      ]
    }
  })
  market.accountHandler = async () => ({ totalMarginBalance: '1000' })
  stubModule('services/strategyEngineService.js', {
    getAllExchangeInfo: async () => ['BTCUSDT'],
    getOneIndex: async () => {
      throw new Error('boom')
    }
  })
  delete require.cache[require.resolve(path.join(__dirname, '../services/marketCacheService.js'))]
  const marketCache = require('../services/marketCacheService')

  assert.strictEqual(await marketCache.updateAllExchangeInfo(), true)
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.deepStrictEqual(unhandled, [], `出现未处理 rejection: ${unhandled.map(String).join(' | ')}`)
})

// ================= 5. P0 07:00 品种池预计算复用 =================
test('getAllKlines：有当日有效品种池快照时，08:00 只抓池内品种', async () => {
  const universeService = require('../services/universeService')
  const oldOnboard = Date.now() - 365 * 86400000
  market.exchangeSymbols = ['AUSDT', 'BUSDT', 'CUSDT', 'DUSDT'].map(symbol => ({
    symbol,
    status: 'TRADING',
    contractType: 'PERPETUAL',
    onboardDate: oldOnboard,
    quantityPrecision: 3,
    pricePrecision: 2,
    filters: []
  }))
  market.universeParams = {
    universe_filter_enabled: true,
    universe_exclude_tradfi: true,
    universe_exclude_stablecoins: true,
    universe_min_listing_days: 90,
    universe_min_quote_volume_30d: 0,
    universe_max_symbols: 2
  }
  const params = await require('../services/tradingParameterService').getTradingParameters()
  market.runtimeState = {
    universe_daily: {
      version: universeService.UNIVERSE_SNAPSHOT_VERSION,
      tradingDate: universeService.getTradingDateKey(new Date()),
      generatedAt: new Date().toISOString(),
      builtAt: Date.now(),
      complete: true,
      enabled: true,
      paramKey: universeService.getUniverseParamKey(params),
      params: universeService.toUniverseConfig(params),
      symbols: [{ symbol: 'AUSDT', rank: 1 }, { symbol: 'BUSDT', rank: 2 }],
      meta: { top10: ['AUSDT', 'BUSDT'] }
    }
  }
  const calls = []
  market.klinesHandler = async symbol => {
    calls.push(symbol)
    return { data: buildKlines(30) }
  }
  try {
    const data = await strategyEngine.getAllKlines()
    assert.deepStrictEqual(calls, ['AUSDT', 'BUSDT'], '只应抓取预计算品种池内的品种')
    assert.deepStrictEqual(data.map(item => item.symbol), ['AUSDT', 'BUSDT'])
  } finally {
    market.universeParams = {}
    market.runtimeState = {}
  }
})

test('getAllKlines：品种池快照参数已变化/过期时回退全市场', async () => {
  const universeService = require('../services/universeService')
  market.exchangeSymbols = ['AUSDT', 'BUSDT', 'CUSDT'].map(symbol => ({
    symbol,
    status: 'TRADING',
    contractType: 'PERPETUAL',
    onboardDate: Date.now() - 365 * 86400000,
    quantityPrecision: 3,
    pricePrecision: 2,
    filters: []
  }))
  market.universeParams = {
    universe_filter_enabled: true,
    universe_exclude_tradfi: true,
    universe_exclude_stablecoins: true,
    universe_min_listing_days: 90,
    universe_min_quote_volume_30d: 0,
    universe_max_symbols: 2
  }
  const params = await require('../services/tradingParameterService').getTradingParameters()
  market.runtimeState = {
    universe_daily: {
      version: universeService.UNIVERSE_SNAPSHOT_VERSION,
      tradingDate: universeService.getTradingDateKey(new Date()),
      generatedAt: new Date().toISOString(),
      builtAt: Date.now(),
      complete: true,
      enabled: true,
      // 故意写一个不同的参数指纹：maxSymbols 改了，旧快照必须作废
      paramKey: 'stale-param-key',
      symbols: [{ symbol: 'AUSDT' }],
      meta: { top10: ['AUSDT'] }
    }
  }
  const calls = []
  market.klinesHandler = async symbol => {
    calls.push(symbol)
    return { data: buildKlines(30) }
  }
  try {
    await strategyEngine.getAllKlines()
    assert.deepStrictEqual(calls.sort(), ['AUSDT', 'BUSDT', 'CUSDT'], '快照失效时必须回退全市场抓取')
  } finally {
    market.universeParams = {}
    market.runtimeState = {}
  }
})

;(async () => {
  let failed = 0
  for (const item of results) {
    try {
      await item.fn()
      console.log(`PASS  ${item.name}`)
    } catch (error) {
      failed += 1
      console.log(`FAIL  ${item.name}\n      ${error && error.message}`)
    }
  }
  console.log(`\n${results.length - failed}/${results.length} passed`)
  process.exit(failed === 0 ? 0 : 1)
})()
