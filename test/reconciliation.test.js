/**
 * 对账口径回归测试（不连网、不连库）
 *
 * 背景：持仓明细改为"每个整点写一份"之后，如果仍然用 LEFT JOIN 判断缺行，
 * 几乎每份账户快照都会被误判为不一致。这里锁定新口径：
 *   1. 只核对确实写了明细的快照（INNER JOIN），行数需等于当时的持仓数
 *   2. 额外给出"最近 24 小时有多少个整点写了明细"的覆盖率
 *   3. 不再从 payload 修复（payload 已停止写入）
 *
 * 运行：cd binan && npm run test:reconcile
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

global.logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, trace: () => {}, fatal: () => {} }
global.errorLogger = () => {}

// ---------- dbClient 桩 ----------
const db = {
  allCalls: [],
  allHandler: async () => [],
  getHandler: async () => null,
  writes: []
}
const dbStub = {
  all: async (sql, params) => {
    db.allCalls.push({ sql, params })
    return db.allHandler(sql, params)
  },
  queryAll: async (sql, params) => {
    db.allCalls.push({ sql, params })
    return db.allHandler(sql, params)
  },
  get: async (sql, params) => db.getHandler(sql, params),
  queryOne: async (sql, params) => db.getHandler(sql, params),
  run: async (sql, params) => {
    db.writes.push({ sql, params })
    return { lastID: db.writes.length, changes: 1 }
  },
  execute: async (sql, params) => {
    db.writes.push({ sql, params })
    return { lastID: db.writes.length, changes: 1 }
  }
}
stubModule('core/dbClient.js', dbStub)
stubModule('services/tradeJournalService.js', {
  mirrorMonitorEventToRiskEvent: async () => {},
  writePositionSnapshotRows: async () => 0
})

const reconciliation = require('../services/reconciliationService')

function resetDb() {
  db.allCalls = []
  db.writes = []
  db.allHandler = async () => []
  db.getHandler = async () => null
}

test('对账：只核对写了明细的快照，行数一致时无误报', async () => {
  resetDb()
  db.allHandler = async () => [
    { snapshot_id: 10, open_positions: 3, position_rows: 3 },
    { snapshot_id: 9, open_positions: 2, position_rows: 2 }
  ]
  db.getHandler = async () => ({ hours_with_positions: 24 })

  const result = await reconciliation.checkPositionSnapshotConsistency()
  assert.strictEqual(result.checked, 2)
  assert.strictEqual(result.mismatches, 0)
  assert.strictEqual(result.hoursWithPositions, 24)

  const checkSql = db.allCalls[0].sql
  assert.ok(checkSql.includes('JOIN position_snapshots'), '应使用内连接，只核对已写明细的快照')
  assert.ok(!checkSql.includes('LEFT JOIN'), '不能再按 LEFT JOIN 判断缺行')
  assert.ok(!checkSql.includes('payload'), '不应再依赖 payload 修复')
})

test('对账：行数与持仓数不一致时报出并给出样本', async () => {
  resetDb()
  db.allHandler = async () => [
    { snapshot_id: 12, open_positions: 4, position_rows: 3 }
  ]
  db.getHandler = async () => ({ hours_with_positions: 20 })

  const result = await reconciliation.checkPositionSnapshotConsistency()
  assert.strictEqual(result.mismatches, 1)
  assert.deepStrictEqual(result.sample[0], { snapshotId: 12, openPositions: 4, positionRows: 3 })
  assert.strictEqual(db.writes.length, 0, '不应再有“自动修复”写入')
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
