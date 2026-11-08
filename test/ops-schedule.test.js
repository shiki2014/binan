/**
 * 盘前预检 / 下单后置任务 的回归测试（不连网、不连库）
 *
 * 覆盖 B + C：
 * 1. 07:00 盘前预检：只做 2 次外部请求，检查项覆盖时间偏差、交易对、指标覆盖、账户权益
 * 2. 预检失败会写 error 级 monitor_events（并触发告警通道）
 * 3. 下单后置任务落库 pending/ok/partial/failed，便于重启后确认是否被中断
 * 4. 启动时能发现 24 小时内未完成的后置任务
 *
 * 运行：cd binan && npm run test:ops
 */
const assert = require('assert')
const path = require('path')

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
global.logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, trace: () => {}, fatal: () => {} }
global.errorLogger = () => {}

// ---------- dbClient 桩 ----------
const db = { execute: [], run: [], queryOneResult: null, queryOneCalls: [] }
const dbStub = {
  execute: async (sql, params) => {
    db.execute.push({ sql, params })
    return { lastID: db.execute.length, changes: 1 }
  },
  run: async (sql, params) => {
    db.run.push({ sql, params })
    return { lastID: db.run.length, changes: 1 }
  },
  queryOne: async (sql, params) => {
    db.queryOneCalls.push({ sql, params })
    return typeof db.queryOneResult === 'function' ? db.queryOneResult(sql, params) : db.queryOneResult
  },
  queryAll: async () => [],
  all: async () => [],
  get: async () => null,
  withTransaction: async work => work({ execute: dbStub.execute, queryOne: dbStub.queryOne, queryAll: dbStub.queryAll })
}
stubModule('core/dbClient.js', dbStub)

// ---------- 依赖桩 ----------
const alertEvents = []
stubModule('services/alertService.js', {
  sendAlertForEvent: async payload => {
    alertEvents.push(payload)
    return { sent: false, reason: 'test' }
  }
})

const state = {
  account: { totalMarginBalance: '3000', availableBalance: '2000', positions: [] },
  equity: { num: 666, withdrawalAmplitude: '0.100' },
  symbols: [{ symbol: 'BTCUSDT' }, { symbol: 'ETHUSDT' }, { symbol: 'SOLUSDT' }],
  blackList: [],
  whiteList: [],
  atrMap: { BTCUSDT: 10, ETHUSDT: 5, SOLUSDT: 1 },
  timeOffset: 120
}
stubModule('services/binanceContractService.js', {
  getAccountData: async () => state.account,
  getKlines: async () => ({ data: [] })
})
stubModule('services/positionStateService.js', {
  getEquityAmount: async () => state.equity
})
stubModule('services/runtimeDataService.js', {
  LIST_TYPES: { BLACK: 'blacklist', WHITE: 'whitelist' },
  STATE_KEYS: { EQUITY_PEAK: 'equity_peak' },
  getExchangeSymbolsSync: () => state.symbols,
  getSymbolListSync: type => (type === 'blacklist' ? state.blackList : state.whiteList),
  getIndicatorMapSync: () => state.atrMap
})
stubModule('axiosInstance/axiosInstance.js', {
  syncServerTime: async () => state.timeOffset,
  getServerTimeOffset: () => state.timeOffset,
  getSyncedNow: () => Date.now(),
  contractAxios: async () => ({ data: {} }),
  spotsAxios: async () => ({ data: {} }),
  publicContractAxios: async () => ({ data: {} })
})

const ops = require('../services/tradingOpsService')

function reset() {
  db.execute.length = 0
  db.run.length = 0
  db.queryOneCalls.length = 0
  db.queryOneResult = null
  alertEvents.length = 0
  state.account = { totalMarginBalance: '3000', availableBalance: '2000', positions: [] }
  state.equity = { num: 666, withdrawalAmplitude: '0.100' }
  state.symbols = [{ symbol: 'BTCUSDT' }, { symbol: 'ETHUSDT' }, { symbol: 'SOLUSDT' }]
  state.blackList = []
  state.atrMap = { BTCUSDT: 10, ETHUSDT: 5, SOLUSDT: 1 }
  state.timeOffset = 120
}

function findEventInserts() {
  return db.run
    .filter(item => item.sql.includes('monitor_events'))
    .map(item => item.params)
}

// ================= 1. 盘前预检 =================
test('预检：全部通过时写 info 事件并给出指标覆盖', async () => {
  reset()
  const summary = await ops.runPreflight({ stage: '07:00' })
  assert.strictEqual(summary.ok, true, JSON.stringify(summary.failed))
  assert.strictEqual(summary.totalSymbols, 3)
  assert.strictEqual(summary.candidateCount, 3)
  assert.strictEqual(summary.missingAtr, 0)
  assert.strictEqual(summary.equityNum, 666)
  const events = findEventInserts()
  assert.strictEqual(events.length, 1, '应写一条预检事件')
  assert.strictEqual(events[0][0], 'info')
  assert.strictEqual(events[0][1], 'pre_trade_preflight')
  assert.ok(summary.costMs >= 0)
})

test('预检：账户取不到时报 error 并标记 account 失败', async () => {
  reset()
  state.account = null
  const summary = await ops.runPreflight({ stage: '07:00' })
  assert.strictEqual(summary.ok, false)
  assert.ok(summary.failed.includes('account'))
  const events = findEventInserts()
  assert.strictEqual(events[0][0], 'error')
  assert.strictEqual(alertEvents.length, 1, '预检失败应触发告警')
  assert.strictEqual(alertEvents[0].level, 'error')
})

test('预检：候选标的全部缺 ATR 时 indicators 失败', async () => {
  reset()
  state.atrMap = {}
  const summary = await ops.runPreflight({ stage: '07:00' })
  assert.strictEqual(summary.ok, false)
  assert.ok(summary.failed.includes('indicators'))
  assert.strictEqual(summary.missingAtr, 3)
})

test('预检：时间偏差超过 3 秒时 timeSync 失败', async () => {
  reset()
  state.timeOffset = 8000
  const summary = await ops.runPreflight({ stage: '07:00' })
  assert.strictEqual(summary.ok, false)
  assert.ok(summary.failed.includes('timeSync'))
})

// ================= 2. 后置任务登记 =================
test('后置任务：开始写入 pending，结束时把该行更新为 ok', async () => {
  reset()
  await ops.recordPostTradeStart({ tradingMode: 'live' })
  // 模拟存在本次的 pending 行
  db.queryOneResult = { id: 42 }
  await ops.recordPostTradeDone('ok', { steps: [{ name: 'setTakeProfit', ok: true }] })
  const inserts = db.execute.filter(item => item.sql.trim().toUpperCase().startsWith('INSERT INTO MAINTENANCE_RUNS'))
  const updates = db.execute.filter(item => item.sql.trim().toUpperCase().startsWith('UPDATE MAINTENANCE_RUNS'))
  assert.strictEqual(inserts.length, 1, '只应有一次 pending 插入')
  assert.strictEqual(inserts[0].params[1], 'pending')
  assert.strictEqual(updates.length, 1, '结束时应更新同一条记录，而不是再插一条')
  assert.strictEqual(updates[0].params[0], 'ok')
  assert.strictEqual(updates[0].params[2], 42)
})

test('后置任务：没有 pending 行时退化为插入', async () => {
  reset()
  db.queryOneResult = null
  await ops.recordPostTradeDone('failed', { reason: 'boom' })
  const inserts = db.execute.filter(item => item.sql.trim().toUpperCase().startsWith('INSERT INTO MAINTENANCE_RUNS'))
  assert.strictEqual(inserts.length, 1)
  assert.strictEqual(inserts[0].params[1], 'failed')
})

test('后置任务：启动时能发现 24 小时内未完成的记录', async () => {
  reset()
  db.queryOneResult = { id: 7, status: 'pending', detail: '{}', created_at: '2026-11-05 00:00:00' }
  const row = await ops.checkUnfinishedPostTrade()
  assert.ok(row && row.id === 7, '应返回未完成记录')
  const events = findEventInserts()
  assert.strictEqual(events.length, 1)
  assert.strictEqual(events[0][0], 'warn')
  assert.strictEqual(events[0][1], 'post_trade_incomplete')
  assert.strictEqual(alertEvents.length, 1)
})

test('后置任务：没有历史遗留时不告警', async () => {
  reset()
  db.queryOneResult = null
  const row = await ops.checkUnfinishedPostTrade()
  assert.strictEqual(row, null)
  assert.strictEqual(findEventInserts().length, 0)
  assert.strictEqual(alertEvents.length, 0)
})

test('后置任务：查询只覆盖最近 24 小时（避免历史记录反复告警）', async () => {
  reset()
  db.queryOneResult = null
  await ops.checkUnfinishedPostTrade()
  const call = db.queryOneCalls[0]
  assert.ok(call.sql.includes('created_at >='), '查询必须带时间窗口')
  assert.strictEqual(call.params[0], ops.POST_TRADE_JOB)
  assert.ok(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(call.params[1]), `时间格式异常: ${call.params[1]}`)
})

test('后置任务：已有完成记录的 pending 行不算中断（避免收尾遗漏导致误报）', async () => {
  reset()
  db.queryOneResult = null
  await ops.checkUnfinishedPostTrade()
  const call = db.queryOneCalls[0]
  assert.ok(call.sql.includes('NOT EXISTS'), '查询必须排除已有后续完成记录的 pending 行')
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
