/**
 * P0：把 runtime_state.equity_peak 校准到真实权益高水位。
 *
 * 默认只预览，不写库；加 --apply 才写入。
 *
 * 用法：
 *   node tools/p0-set-equity-peak.js --peak=5378.88            # 预览
 *   node tools/p0-set-equity-peak.js --peak=5378.88 --apply    # 写入
 *   node tools/p0-set-equity-peak.js --current --apply          # 以当前账户权益作为起点（无历史峰值时）
 *
 * 说明：5378.88 是本账户 2024-12-28 的真实策略权益峰值（由两年实盘分析得到）。
 * 生产环境请核对后使用生产账户自己的真实 HWM；未知时应先以当前权益为起点，后续自动上移。
 */
const path = require('path')
const ROOT = path.resolve(__dirname, '..')
require(path.join(ROOT, 'node_modules/dotenv')).config({ path: path.join(ROOT, '.env') })

const { initDatabase } = require(path.join(ROOT, 'core/database'))
const { STATE_KEYS, getRuntimeStateSync, setRuntimeState } = require(path.join(ROOT, 'services/runtimeDataService'))
const { getAccountData } = require(path.join(ROOT, 'services/binanceContractService'))

function parseArgs(argv) {
  const args = { peak: 0, apply: false, current: false }
  for (const item of argv) {
    if (item.startsWith('--peak=')) args.peak = Number(item.split('=')[1]) || 0
    if (item === '--apply') args.apply = true
    if (item === '--current') args.current = true
  }
  return args
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  await initDatabase()
  const currentState = getRuntimeStateSync(STATE_KEYS.EQUITY_PEAK, { equity: 0 })
  console.log('当前 equity_peak:', JSON.stringify(currentState))

  let currentEquity = 0
  try {
    const account = await getAccountData()
    currentEquity = Number(account && (account.totalMarginBalance || 0)) || 0
    console.log('当前账户权益:', currentEquity)
  } catch (error) {
    console.warn('读取账户失败，仅按 --peak 值处理:', error?.message || error)
  }

  let target = args.current ? currentEquity : args.peak
  if (!args.current && args.peak > 0) {
    target = Math.max(args.peak, currentEquity || 0)
  }
  if (!(target > 0)) {
    console.error('缺少有效的目标峰值：请传 --peak=真实HWM 或 --current')
    process.exitCode = 2
    return
  }
  const nextState = {
    equity: Number(target),
    importedFromLegacy: false,
    source: args.current ? 'manual_current_equity' : 'manual_verified_hwm',
    reconciledAt: new Date().toISOString()
  }
  console.log('目标 equity_peak:', JSON.stringify(nextState))
  if (!args.apply) {
    console.log('预览模式，未写库。确认后加 --apply。')
    return
  }
  await setRuntimeState(STATE_KEYS.EQUITY_PEAK, nextState)
  console.log('已写入 runtime_state.equity_peak。')
}

main().catch(error => {
  console.error(error?.message || error)
  process.exit(1)
})
