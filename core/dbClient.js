const sqliteDatabase = require('./database')

function getActiveDialect() {
  return String(process.env.DB_DIALECT || 'sqlite').trim().toLowerCase()
}

function normalizePostgresSql(sql) {
  let index = 0
  return String(sql || '')
    .replace(/datetime\('now'\)/g, 'CURRENT_TIMESTAMP')
    .replace(/\?/g, () => {
      index += 1
      return `$${index}`
    })
}

function shouldAppendReturning(sql) {
  const normalized = String(sql || '').trim().toUpperCase()
  if (!normalized.startsWith('INSERT INTO')) return false
  return !/\bRETURNING\b/i.test(normalized)
}

async function execute(sql, params = [], client = null) {
  const dialect = getActiveDialect()
  if (dialect === 'postgres') {
    const postgresDatabase = require('./postgresDatabase')
    let compiledSql = normalizePostgresSql(sql)
    if (shouldAppendReturning(compiledSql)) {
      compiledSql = `${compiledSql.trim()} RETURNING *`
    }
    const result = await postgresDatabase.query(compiledSql, params, client)
    return {
      lastID: result.rows?.[0]?.id || null,
      changes: result.rowCount || 0,
      rows: result.rows || []
    }
  }
  return sqliteDatabase.run(sql, params)
}

async function queryOne(sql, params = [], client = null) {
  const dialect = getActiveDialect()
  if (dialect === 'postgres') {
    const postgresDatabase = require('./postgresDatabase')
    const compiledSql = normalizePostgresSql(sql)
    const result = await postgresDatabase.query(compiledSql, params, client)
    return result.rows[0] || null
  }
  return sqliteDatabase.get(sql, params)
}

async function queryAll(sql, params = [], client = null) {
  const dialect = getActiveDialect()
  if (dialect === 'postgres') {
    const postgresDatabase = require('./postgresDatabase')
    const compiledSql = normalizePostgresSql(sql)
    const result = await postgresDatabase.query(compiledSql, params, client)
    return result.rows || []
  }
  return sqliteDatabase.all(sql, params)
}

function createScopedAdapter(client = null) {
  return {
    dialect: getActiveDialect(),
    execute: (sql, params = []) => execute(sql, params, client),
    queryOne: (sql, params = []) => queryOne(sql, params, client),
    queryAll: (sql, params = []) => queryAll(sql, params, client)
  }
}

// SQLite 全进程共用一个连接：并发 BEGIN 会直接报
// "cannot start a transaction within a transaction"（启动时维护任务与初始化交易对会撞上）。
// 这里把所有 SQLite 事务串行化；本项目的 withTransaction 不会嵌套调用。
let sqliteTransactionChain = Promise.resolve()

async function withSqliteTransaction(work) {
  const runExclusive = async () => {
    await sqliteDatabase.run('BEGIN IMMEDIATE TRANSACTION')
    try {
      const result = await work(createScopedAdapter())
      await sqliteDatabase.run('COMMIT')
      return result
    } catch (error) {
      try {
        await sqliteDatabase.run('ROLLBACK')
      } catch (rollbackError) {
        global.errorLogger && global.errorLogger('回滚事务失败:', rollbackError?.message || rollbackError)
      }
      throw error
    }
  }
  const next = sqliteTransactionChain.then(runExclusive, runExclusive)
  // 队列本身不能因为某个事务失败而中断
  sqliteTransactionChain = next.then(() => undefined, () => undefined)
  return next
}

async function withTransaction(work) {
  if (typeof work !== 'function') {
    throw new Error('withTransaction 需要传入函数')
  }

  const dialect = getActiveDialect()
  if (dialect === 'postgres') {
    const postgresDatabase = require('./postgresDatabase')
    const pool = await postgresDatabase.getPool()
    const client = await pool.connect()
    const adapter = createScopedAdapter(client)
    try {
      await client.query('BEGIN')
      const result = await work(adapter)
      await client.query('COMMIT')
      return result
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }

  return withSqliteTransaction(work)
}

module.exports = {
  getActiveDialect,
  execute,
  queryOne,
  queryAll,
  withTransaction,
  run: execute,
  get: queryOne,
  all: queryAll
}
