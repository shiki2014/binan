/**
 * SQLite 事务串行化测试
 *
 * 背景：生产上"维护任务（快照聚合）"与"启动初始化（交易对替换）"会并发开启事务，
 * SQLite 单连接下会报 "cannot start a transaction within a transaction"，
 * 导致保证金趋势聚合失败。这里验证 dbClient 已把事务串行化。
 *
 * 运行：cd binan && npm run test:tx
 */
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const tempDb = path.join(os.tmpdir(), `binan-tx-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = tempDb
process.env.DB_DIALECT = 'sqlite'

global.logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, trace: () => {}, fatal: () => {} }
global.errorLogger = () => {}

const results = []
function test(name, fn) {
  results.push({ name, fn })
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

let database = null
let dbClient = null

test('并发 withTransaction 不会互相嵌套（串行执行）', async () => {
  const events = []
  let active = 0

  const worker = async name => {
    return dbClient.withTransaction(async tx => {
      active += 1
      assert.strictEqual(active, 1, `${name} 进入事务时不应有其他事务在进行`)
      events.push(`${name}-begin`)
      await sleep(30)
      events.push(`${name}-end`)
      active -= 1
      return name
    })
  }

  const results = await Promise.all([worker('A'), worker('B'), worker('C')])
  assert.deepStrictEqual(results.sort(), ['A', 'B', 'C'])
  assert.deepStrictEqual(events, ['A-begin', 'A-end', 'B-begin', 'B-end', 'C-begin', 'C-end'])
})

test('事务失败后队列仍可继续使用', async () => {
  await assert.rejects(
    dbClient.withTransaction(async () => {
      throw new Error('boom')
    }),
    /boom/
  )
  const value = await dbClient.withTransaction(async () => 'ok')
  assert.strictEqual(value, 'ok')
})

test('事务内的写入可见且可回滚', async () => {
  await database.run('CREATE TABLE IF NOT EXISTS tx_probe (id INTEGER PRIMARY KEY, note TEXT)')
  await dbClient.withTransaction(async tx => {
    await tx.execute('INSERT INTO tx_probe(note) VALUES (?)', ['committed'])
  })
  const committed = await database.all('SELECT note FROM tx_probe')
  assert.ok(committed.some(item => item.note === 'committed'))

  await assert.rejects(
    dbClient.withTransaction(async tx => {
      await tx.execute('INSERT INTO tx_probe(note) VALUES (?)', ['rolled-back'])
      throw new Error('rollback')
    }),
    /rollback/
  )
  const after = await database.all('SELECT note FROM tx_probe')
  assert.ok(!after.some(item => item.note === 'rolled-back'), '失败事务必须回滚')
})

;(async () => {
  database = require('../core/database')
  await database.initDatabase()
  dbClient = require('../core/dbClient')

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

  try {
    await new Promise(resolve => setTimeout(resolve, 50))
    ;['', '-wal', '-shm'].forEach(suffix => {
      try { fs.unlinkSync(tempDb + suffix) } catch (e) { /* ignore */ }
    })
  } catch (error) {
    // ignore cleanup errors
  }
  process.exit(failed === 0 ? 0 : 1)
})()
