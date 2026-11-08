// signal() 首次突破判定：最近 20 根内出现过同向突破，就不算首次
global.logger = { info () {}, warn () {}, error () {} }
global.errorLogger = () => {}

const { signal, getHighAndLow } = require('../services/strategyEngineService')

const breakthroughCoefficient = 20
const cs = breakthroughCoefficient + 2

function bar (open, high, low, close) {
  return { open, high, low, close }
}

// 构造 42 根 K 线：
// - 第 20 根：向上突破（早于反向突破）
// - 第 30 根：向下突破（更近）
// - 第 40 根（当前信号）：向上突破
function buildKlines () {
  const rows = []
  for (let i = 0; i < 20; i++) rows.push(bar(9.8, 10, 9.5, 9.8))
  rows.push(bar(9.9, 11.2, 9.8, 11)) // 20: LONG
  for (let i = 21; i < 30; i++) rows.push(bar(11, 12, 10.5, 11.5))
  rows.push(bar(12, 12.1, 7.8, 8)) // 30: SHORT
  for (let i = 31; i < 40; i++) rows.push(bar(8.2, 8.6, 8.0, 8.2))
  rows.push(bar(12.9, 13.2, 12.8, 13)) // 40: 当前信号 LONG
  rows.push(bar(13, 13.1, 12.9, 13)) // 41: 未收盘
  return rows
}

function makeSymbolData (rows) {
  const HAL = getHighAndLow(rows.slice(0, rows.length - 2), 'TESTUSDT')
  return {
    ...HAL,
    symbol: 'TESTUSDT',
    klinesAdd20: rows,
    closePrice: rows[rows.length - 2].close,
    openPrice: rows[rows.length - 2].open,
    highPrice: rows[rows.length - 2].high,
    lowPrice: rows[rows.length - 2].low,
    currentPrice: rows[rows.length - 1].close
  }
}

// 旧逻辑：扫描遇到反向突破就 break，isOne 保持 true
function legacySignal (symbolData) {
  const klines20 = symbolData.klinesAdd20
  const ls = {
    LONG: symbolData.closePrice > symbolData.highestPoint && symbolData.closePrice >= symbolData.openPrice,
    SHORT: symbolData.closePrice < symbolData.lowestPoint && symbolData.closePrice <= symbolData.openPrice
  }
  if (!ls.LONG && !ls.SHORT) return false
  const name = ls.LONG ? 'LONG' : 'SHORT'
  const fname = ls.LONG ? 'SHORT' : 'LONG'
  const maxNum = klines20.length
  let isOne = true
  for (let i = maxNum - cs - 1; i >= 0; i--) {
    const win = klines20.slice(i, i + cs)
    const HAL = getHighAndLow(win.slice(0, win.length - 2), symbolData.symbol)
    const candidate = win[win.length - 2]
    const flags = {
      LONG: candidate.close > HAL.highestPoint && candidate.close >= candidate.open,
      SHORT: candidate.close < HAL.lowestPoint && candidate.close <= candidate.open
    }
    if (flags[name]) isOne = false
    if (flags[fname]) break
  }
  return isOne
}

const cases = []
function check (name, actual, expected) {
  cases.push({ name, actual, expected })
}

const symbolData = makeSymbolData(buildKlines())
check('旧逻辑把"更早的同向突破"误判为首次（返回 true）', legacySignal(symbolData), true)
check('新逻辑：20 根内已有同向突破，不算首次（返回 false）', signal(symbolData, []), false)

// 反向场景：最近 20 根内没有同向突破 → 两个逻辑都应为 true
const cleanRows = buildKlines().map(row => ({ ...row }))
for (let i = 20; i < 40; i++) cleanRows[i] = bar(9.8, 10, 9.5, 9.8)
cleanRows[40] = bar(12.9, 13.2, 12.8, 13)
const cleanData = makeSymbolData(cleanRows)
check('无历史同向突破时新逻辑返回 true', signal(cleanData, []), true)

let failed = 0
cases.forEach(item => {
  if (item.actual !== item.expected) {
    failed += 1
    console.log(`FAIL  ${item.name}  期望=${item.expected} 实际=${item.actual}`)
  } else {
    console.log(`PASS  ${item.name}`)
  }
})
console.log(`\n${cases.length - failed}/${cases.length} passed`)
process.exit(failed ? 1 : 0)
