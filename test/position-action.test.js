/**
 * 手工仓位操作（dryRun 预览）测试（不连网、不连库）
 *
 * 覆盖：
 * 1. 平仓：默认全平、数量按步长向下取整、超过持仓报错
 * 2. 加仓：单笔/持仓/当日限额校验
 * 3. 止损/止盈：方向校验
 * 4. 执行必须显式 confirm；dryRun 不会调用任何下单函数
 *
 * 运行：cd binan && npm run test:position-action
 */
const assert = require('assert')
const path = require('path')

// 本文件验证“live 确认后执行”的调用编排；paper 拦截由 p0-risk-safety.test.js 单独覆盖。
process.env.TRADING_MODE = 'live'
process.env.LIVE_TRADING_CONFIRMED = '1'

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

const calls = { close: 0, add: 0, stop: 0, tp: 0 }

stubModule('services/binanceContractService.js', {
  getAccountData: async () => ({
    positions: [
      {
        symbol: 'BTCUSDT',
        positionSide: 'LONG',
        positionAmt: '0.012',
        markPrice: '70000',
        entryPrice: '69000',
        notional: '861'
      }
    ]
  }),
  validateStopPrice: (trigger, latest, side) => {
    const price = Number(trigger)
    if (!(price > 0)) return { ok: false, reason: '止损价必须大于 0' }
    if (side === 'SELL' && price >= latest) return { ok: false, reason: `止损价必须低于现价 ${latest}` }
    if (side === 'BUY' && price <= latest) return { ok: false, reason: `止损价必须高于现价 ${latest}` }
    return { ok: true }
  },
  getBookTicker: async () => ({ symbol: 'BTCUSDT', bidPrice: 69990, askPrice: 70010, bidQty: 10, askQty: 10 }),
  setStopPrice: async () => {
    calls.stop += 1
    return { ok: true }
  },
  closePositionMarket: async () => {
    calls.close += 1
    return { orderId: 1 }
  },
  openPositionMarket: async () => {
    calls.add += 1
    return { orderId: 2 }
  },
  setTakeProfitPrice: async () => {
    calls.tp += 1
    return { ok: true }
  }
})

stubModule('services/runtimeDataService.js', {
  getExchangeSymbolsSync: () => [
    {
      symbol: 'BTCUSDT',
      pricePrecision: 2,
      filters: [
        { filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001' },
        { filterType: 'MIN_NOTIONAL', notional: '5' }
      ]
    }
  ]
})

stubModule('services/tradingParameterService.js', {
  getTradingParameters: async () => ({
    min_order_notional: 5,
    single_order_notional_limit: 200,
    max_position_notional_limit: 3000,
    daily_order_notional_limit: 2000
  })
})

stubModule('services/tradeJournalService.js', {
  getTodaySubmittedNotional: async () => 0
})

const { buildPreview, executePositionAction } = require('../services/positionActionService')

async function expectReject(promise, pattern) {
  try {
    await promise
  } catch (error) {
    assert.ok(pattern.test(error.message), `错误信息不匹配: ${error.message}`)
    return error
  }
  throw new Error('预期抛出异常但没有')
}

// ================= 平仓 =================
test('平仓预览：默认全平，数量按步长取整', async () => {
  const preview = await buildPreview({ action: 'close', symbol: 'BTCUSDT', positionSide: 'LONG' })
  assert.strictEqual(preview.ok, true)
  assert.strictEqual(preview.quantity, 0.012)
  assert.strictEqual(preview.fullClose, true)
  assert.strictEqual(preview.notional, 840)
})

test('平仓预览：超过持仓数量报错', async () => {
  const preview = await buildPreview({ action: 'close', symbol: 'BTCUSDT', positionSide: 'LONG', quantity: 1 })
  assert.strictEqual(preview.ok, false)
  assert.ok(preview.errors.join().includes('不能超过持仓'))
})

// ================= 加仓 =================
test('加仓预览：超过单笔上限报错', async () => {
  const preview = await buildPreview({ action: 'add', symbol: 'BTCUSDT', positionSide: 'LONG', quantity: 0.01 })
  assert.strictEqual(preview.ok, false)
  assert.ok(preview.errors.join().includes('超过单笔上限'))
})

test('加仓预览：正常数量通过', async () => {
  const preview = await buildPreview({ action: 'add', symbol: 'BTCUSDT', positionSide: 'LONG', quantity: 0.002 })
  assert.strictEqual(preview.ok, true)
  assert.strictEqual(preview.notional, 140)
})

test('加仓预览：数量按步长取整后为 0 时报错', async () => {
  const preview = await buildPreview({ action: 'add', symbol: 'BTCUSDT', positionSide: 'LONG', quantity: 0.0004 })
  assert.strictEqual(preview.ok, false)
  assert.ok(preview.errors.join().includes('数量必须大于 0'))
})

// ================= 止损 / 止盈 =================
test('止损预览：多单止损必须低于现价', async () => {
  const bad = await buildPreview({ action: 'update_stop', symbol: 'BTCUSDT', positionSide: 'LONG', price: 80000 })
  assert.strictEqual(bad.ok, false)
  const good = await buildPreview({ action: 'update_stop', symbol: 'BTCUSDT', positionSide: 'LONG', price: 65000 })
  assert.strictEqual(good.ok, true)
})

test('止盈预览：多单止盈必须高于现价', async () => {
  const bad = await buildPreview({ action: 'update_take_profit', symbol: 'BTCUSDT', positionSide: 'LONG', price: 60000 })
  assert.strictEqual(bad.ok, false)
  const good = await buildPreview({ action: 'update_take_profit', symbol: 'BTCUSDT', positionSide: 'LONG', price: 80000 })
  assert.strictEqual(good.ok, true)
})

// ================= 平仓方式 =================
test('平仓方式：市价吃单，按 Taker 费率估算', async () => {
  const preview = await buildPreview({ action: 'close', symbol: 'BTCUSDT', positionSide: 'LONG' })
  assert.strictEqual(preview.closeType, 'market')
  assert.strictEqual(preview.maker, false)
  assert.strictEqual(preview.feeRate, 0.0005)
  assert.strictEqual(preview.estimatedFee, 0.42)
})

test('平仓方式：限价 + 只做 Maker 走 Maker 费率', async () => {
  const preview = await buildPreview({
    action: 'close',
    symbol: 'BTCUSDT',
    positionSide: 'LONG',
    price: 70500,
    closeType: 'limit',
    postOnly: true
  })
  assert.strictEqual(preview.ok, true)
  assert.strictEqual(preview.price, 70500)
  assert.strictEqual(preview.maker, true)
  assert.strictEqual(preview.feeRate, 0.0002)
  assert.strictEqual(preview.estimatedFee, 0.1692)
})

test('平仓方式：对手价取买一（多单卖出）', async () => {
  const preview = await buildPreview({
    action: 'close',
    symbol: 'BTCUSDT',
    positionSide: 'LONG',
    closeType: 'counterparty'
  })
  assert.strictEqual(preview.price, 69990)
  assert.strictEqual(preview.maker, false)
})

test('平仓方式：排队价取卖一（多单卖出）并标记 Maker', async () => {
  const preview = await buildPreview({
    action: 'close',
    symbol: 'BTCUSDT',
    positionSide: 'LONG',
    closeType: 'queue'
  })
  assert.strictEqual(preview.price, 70010)
  assert.strictEqual(preview.maker, true)
})

test('平仓方式：非法类型直接报错', async () => {
  const preview = await buildPreview({
    action: 'close',
    symbol: 'BTCUSDT',
    positionSide: 'LONG',
    closeType: 'iceberg'
  })
  assert.strictEqual(preview.ok, false)
  assert.ok(preview.errors.join().includes('不支持的平仓方式'))
})

// ================= 执行保护 =================
test('dryRun 只返回预览，不调用任何下单函数', async () => {
  calls.close = 0
  const result = await executePositionAction({
    action: 'close',
    symbol: 'BTCUSDT',
    positionSide: 'LONG',
    dryRun: true
  })
  assert.strictEqual(result.executed, false)
  assert.strictEqual(result.preview.ok, true)
  assert.strictEqual(calls.close, 0)
})

test('执行未确认时拒绝下单', async () => {
  calls.close = 0
  await expectReject(
    executePositionAction({ action: 'close', symbol: 'BTCUSDT', positionSide: 'LONG', dryRun: false }),
    /必须显式确认/
  )
  assert.strictEqual(calls.close, 0)
})

test('确认后执行平仓', async () => {
  calls.close = 0
  const result = await executePositionAction({
    action: 'close',
    symbol: 'BTCUSDT',
    positionSide: 'LONG',
    confirm: true,
    dryRun: false
  })
  assert.strictEqual(result.executed, true)
  assert.strictEqual(calls.close, 1)
  assert.ok(result.clientOrderId.startsWith('m-c-'))
})

test('缺少持仓时给出明确错误', async () => {
  await expectReject(
    buildPreview({ action: 'close', symbol: 'ETHUSDT', positionSide: 'LONG' }),
    /没有持仓|没有 LONG/
  )
})

test('paper 模式手工操作只模拟，不调用任何下单函数', async () => {
  const previousMode = process.env.TRADING_MODE
  process.env.TRADING_MODE = 'paper'
  calls.close = 0
  try {
    const result = await executePositionAction({
      action: 'close',
      symbol: 'BTCUSDT',
      positionSide: 'LONG',
      confirm: true,
      dryRun: false
    })
    assert.strictEqual(result.simulated, true)
    assert.strictEqual(result.executed, false)
    assert.strictEqual(calls.close, 0)
  } finally {
    process.env.TRADING_MODE = previousMode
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
