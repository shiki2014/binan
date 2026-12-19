/**
 * P0 上线前/上线后核对（默认只读账户，不改挂单；会初始化 DB 并补齐缺失的 P0 默认参数）
 *
 * 核对：
 * - 当前 TRADING_MODE 与账户是否一致（local paper / 实盘真实持仓）
 * - 风险预算参数与有效上限（0.5% risk、12 positions、10% heat、1.5x gross、$50 min）
 * - equity_peak 是否仍是 legacy 8000（以及使用真实峰值后的 riskPerTrade / 回撤档位）
 * - 当前持仓 vs 保护性止损覆盖（57/57？缺失/重复？）
 * - 当前组合 gross / heat / 每品种名义；新规则下是否还会新开/加仓
 *
 * 用法：
 *   node tools/p0-audit.js
 *   node tools/p0-audit.js --peak=5378.88       # 按已知真实 HWM 计算
 *   node tools/p0-audit.js --no-account         # 只读 DB 配置，不请求账户
 *   node tools/p0-audit.js --out=../analysis/p0/p0_audit.json
 */
const fs = require('fs')
const path = require('path')
const ROOT = path.resolve(__dirname, '..')
require(path.join(ROOT, 'node_modules/dotenv')).config({ path: path.join(ROOT, '.env') })

const { initDatabase } = require(path.join(ROOT, 'core/database'))
const { getTradingParameters } = require(path.join(ROOT, 'services/tradingParameterService'))
const { getRuntimeStateSync, STATE_KEYS } = require(path.join(ROOT, 'services/runtimeDataService'))
const { getAccountData } = require(path.join(ROOT, 'services/binanceContractService'))
const { computePortfolioRisk, resolveRiskConfig, computeEquityRisk } = require(path.join(ROOT, 'services/riskBudgetService'))
const { auditPositionProtection } = require(path.join(ROOT, 'services/stopAuditService'))
const { findProtectiveStops } = require(path.join(ROOT, 'utils/protectiveStopUtils'))
const { getExchangeSymbolsSync } = require(path.join(ROOT, 'services/runtimeDataService'))
const { isTradFiSymbol, isStablecoinSymbol } = require(path.join(ROOT, 'services/strategyEngineService'))
const { getLastUniverseSnapshot, getValidUniverseSnapshot } = require(path.join(ROOT, 'services/universeService'))

function parseArgs(argv) {
  const args = { peak: 0, noAccount: false, out: '', json: false }
  for (const item of argv) {
    if (item.startsWith('--peak=')) args.peak = Number(item.split('=')[1]) || 0
    if (item === '--no-account') args.noAccount = true
    if (item === '--json') args.json = true
    if (item.startsWith('--out=')) args.out = item.split('=')[1]
  }
  return args
}

function round2(value) {
  return Math.round(Number(value || 0) * 100) / 100
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  await initDatabase()

  const params = await getTradingParameters()
  const config = resolveRiskConfig(params)
  const peakState = getRuntimeStateSync(STATE_KEYS.EQUITY_PEAK, { equity: 0 })
  const envPeak = Number(process.env.EQUITY_PEAK_OVERRIDE || 0)
  const peakOverride = args.peak || (Number.isFinite(envPeak) && envPeak > 0 ? envPeak : 0)
  const mode = String(process.env.TRADING_MODE || 'paper').toLowerCase()

  const report = {
    generatedAt: new Date().toISOString(),
    host: process.env.HOSTNAME || '',
    tradingModeEnv: mode,
    liveTradingConfirmed: process.env.LIVE_TRADING_CONFIRMED === '1',
    riskModeEnabled: config.riskBudgetEnabled,
    riskConfig: config,
    peakState,
    peakOverrideUsed: peakOverride || null,
    envEquityPeakOverride: envPeak || null,
    params: {
      legacy: {
        min_order_notional: params.min_order_notional,
        single_order_notional_limit: params.single_order_notional_limit,
        daily_order_notional_limit: params.daily_order_notional_limit,
        max_position_notional_limit: params.max_position_notional_limit,
        max_add_order_ratio: params.max_add_order_ratio
      },
      p0: {
        risk_budget_enabled: params.risk_budget_enabled,
        risk_min_order_notional: params.risk_min_order_notional,
        risk_per_trade_pct: params.risk_per_trade_pct,
        max_open_positions: params.max_open_positions,
        max_portfolio_heat_pct: params.max_portfolio_heat_pct,
        max_gross_leverage: params.max_gross_leverage,
        max_single_order_notional_pct: params.max_single_order_notional_pct,
        max_symbol_notional_pct: params.max_symbol_notional_pct,
        max_daily_order_notional_pct: params.max_daily_order_notional_pct,
        drawdown_half_at_pct: params.drawdown_half_at_pct,
        drawdown_stop_at_pct: params.drawdown_stop_at_pct,
        universe_filter_enabled: params.universe_filter_enabled,
        universe_exclude_tradfi: params.universe_exclude_tradfi,
        universe_exclude_stablecoins: params.universe_exclude_stablecoins,
        universe_min_listing_days: params.universe_min_listing_days,
        universe_min_quote_volume_30d: params.universe_min_quote_volume_30d,
        universe_max_symbols: params.universe_max_symbols
      }
    },
    checks: [],
    account: null,
    stops: null,
    portfolio: null
  }

  const addCheck = (name, ok, detail, level = 'error') => {
    report.checks.push({ name, ok: Boolean(ok), level: ok ? 'ok' : level, detail })
  }
  addCheck('risk_budget_enabled', config.riskBudgetEnabled, '默认应为 true；显式 0 才走旧公式')
  addCheck('risk_per_trade_pct', config.riskPerTradePct > 0 && config.riskPerTradePct <= 0.01, `当前 ${config.riskPerTradePct * 100}%`)
  addCheck('max_open_positions', config.maxOpenPositions >= 10 && config.maxOpenPositions <= 15, `当前 ${config.maxOpenPositions}`)
  addCheck('max_portfolio_heat_pct', config.maxPortfolioHeatPct >= 0.08 && config.maxPortfolioHeatPct <= 0.12, `当前 ${config.maxPortfolioHeatPct * 100}%`)
  addCheck('universe_filter_enabled', params.universe_filter_enabled !== false, 'TradFi/稳定币/上市时长/30日成交额/前 N 过滤')
  addCheck('equity_peak_not_legacy_8000', peakState.importedFromLegacy !== true && Number(peakState.equity) > 0, `当前 ${JSON.stringify(peakState)}；请用真实 HWM 或 set-peak 工具校准`)

  const universeSnapshot = getLastUniverseSnapshot()
  const validUniverseSnapshot = getValidUniverseSnapshot({ params })
  report.universeSnapshot = universeSnapshot
    ? {
        tradingDate: universeSnapshot.tradingDate,
        generatedAt: universeSnapshot.generatedAt,
        complete: universeSnapshot.complete,
        reason: universeSnapshot.reason,
        count: Array.isArray(universeSnapshot.symbols) ? universeSnapshot.symbols.length : 0,
        top10: universeSnapshot.meta && universeSnapshot.meta.top10 ? universeSnapshot.meta.top10 : [],
        coverage: universeSnapshot.meta ? {
          exchangeSymbols: universeSnapshot.meta.exchangeSymbols,
          snapshotSymbols: universeSnapshot.meta.snapshotSymbols,
          ageEligible: universeSnapshot.meta.ageEligible,
          missingAgeEligible: universeSnapshot.meta.missingAgeEligible
        } : null,
        validForNextRun: Boolean(validUniverseSnapshot)
      }
    : null
  addCheck('universe_snapshot_ready', Boolean(validUniverseSnapshot),
    universeSnapshot
      ? `快照 ${universeSnapshot.tradingDate || '-'} complete=${universeSnapshot.complete} count=${Array.isArray(universeSnapshot.symbols) ? universeSnapshot.symbols.length : 0}；无效时 08:00 会回退全市场抓取 + 实时过滤。`
      : '尚无 07:00 预计算快照（07:00 任务或手动 refreshUniverseSnapshot 后生成）；08:00 会回退全市场抓取。', 'warn')

  if (!args.noAccount) {
    try {
      const account = await getAccountData()
      if (!account || typeof account !== 'object') {
        addCheck('account_readable', false, 'getAccountData 无返回')
      } else {
        const positions = (account.positions || []).filter(item => Math.abs(Number(item.positionAmt || 0)) > 0)
        const equity = Number(account.totalMarginBalance || 0) || (Number(account.totalWalletBalance || 0) + Number(account.totalUnrealizedProfit || 0))
        const [algoOrders, normalOrders] = await Promise.all([
          Promise.resolve().then(() => require(path.join(ROOT, 'services/binanceContractService')).getOpenAlgoOrders()).catch(() => null),
          Promise.resolve().then(() => require(path.join(ROOT, 'services/binanceContractService')).getOpenOrders()).catch(() => null)
        ])
        const orders = [].concat(Array.isArray(algoOrders) ? algoOrders : [], Array.isArray(normalOrders) ? normalOrders : [])
        const stopAudit = auditPositionProtection(positions, orders)
        const portfolio = computePortfolioRisk({ positions, orders, equity, params })
        report.account = {
          totalMarginBalance: round2(equity),
          totalWalletBalance: round2(account.totalWalletBalance),
          totalUnrealizedProfit: round2(account.totalUnrealizedProfit),
          availableBalance: round2(account.availableBalance),
          positionCount: positions.length,
          grossNotional: round2(portfolio.grossNotional),
          unrealizedPnl: round2(positions.reduce((sum, item) => sum + Number(item.unrealizedProfit || 0), 0))
        }
        report.stops = stopAudit.summary
        const exchangeInfo = getExchangeSymbolsSync() || []
        const infoBySymbol = new Map(exchangeInfo.map(item => [item.symbol, item]))
        const tradfiPositions = positions.filter(item => isTradFiSymbol(infoBySymbol.get(item.symbol)))
        const stablecoinPositions = positions.filter(item => isStablecoinSymbol(infoBySymbol.get(item.symbol), item.symbol))
        const symbolNotionalList = Object.entries(portfolio.perSymbolNotional || {}).sort((a, b) => b[1] - a[1])
        const top5Notional = symbolNotionalList.slice(0, 5).reduce((sum, item) => sum + item[1], 0)
        report.assetMix = {
          tradFiPositions: tradfiPositions.length,
          tradFiNotional: round2(tradfiPositions.reduce((sum, item) => sum + Math.abs(Number(item.notional || 0)), 0)),
          stablecoinPositions: stablecoinPositions.length,
          top5Symbols: symbolNotionalList.slice(0, 5).map(item => item[0]),
          top5Notional: round2(top5Notional),
          top5SharePct: portfolio.grossNotional > 0 ? Number((top5Notional / portfolio.grossNotional * 100).toFixed(1)) : 0
        }
        report.portfolio = {
          openPositions: portfolio.openPositions,
          grossNotional: round2(portfolio.grossNotional),
          heat: round2(portfolio.heat),
          heatPct: Number((portfolio.heatPct * 100).toFixed(2)),
          maxHeatAmount: round2(portfolio.maxHeatAmount),
          maxGrossNotional: round2(portfolio.maxGrossNotional),
          maxSymbolNotional: round2(portfolio.maxSymbolNotional),
          maxSingleOrderNotional: round2(portfolio.maxSingleOrderNotional),
          maxDailyNotional: round2(portfolio.maxDailyNotional),
          missingStops: portfolio.missingStops,
          coveredPositions: portfolio.coveredPositions,
          stopCoverageRatio: portfolio.stopCoverageRatio,
          perSymbolNotional: portfolio.perSymbolNotional
        }

        const peakForRisk = Math.max(equity, peakOverride || Number(peakState.equity) || 0)
        const risk = computeEquityRisk({ equity, peak: peakForRisk, params })
        report.effectiveRisk = {
          equity: round2(equity),
          peakUsed: round2(risk.peak),
          drawdownPct: Number((risk.drawdown * 100).toFixed(2)),
          riskState: risk.riskState,
          riskMultiplier: risk.riskMultiplier,
          riskPerTrade: round2(risk.riskPerTrade),
          riskPerTradePct: Number((risk.riskPerTrade / equity * 100).toFixed(3)),
          maxOpenPositions: risk.maxOpenPositions,
          maxHeatAmount: round2(risk.maxHeatAmount),
          maxGrossNotional: round2(risk.maxGrossNotional),
          minOrderNotional: config.riskMinOrderNotional
        }

        addCheck('account_readable', true, `equity ${round2(equity)}，${positions.length} 个持仓`)
        addCheck('stop_coverage_100pct', stopAudit.summary.missing === 0 && stopAudit.summary.duplicate === 0,
          `covered ${stopAudit.summary.covered}/${stopAudit.summary.totalPositions}，missing ${stopAudit.summary.missing}，duplicate ${stopAudit.summary.duplicate}`)
        addCheck('open_positions_within_max', positions.length <= config.maxOpenPositions,
          `当前 ${positions.length} / 上限 ${config.maxOpenPositions}。超出时新开仓与加仓都会被阻止，只允许减仓/止损/止盈。`, 'warn')
        addCheck('heat_within_max', portfolio.heatPct <= config.maxPortfolioHeatPct + 1e-9,
          `当前 ${(portfolio.heatPct * 100).toFixed(2)}% / 上限 ${(config.maxPortfolioHeatPct * 100).toFixed(2)}%`)
        addCheck('gross_within_max', portfolio.grossNotional <= portfolio.maxGrossNotional + 1e-6,
          `当前 ${round2(portfolio.grossNotional)} / 上限 ${round2(portfolio.maxGrossNotional)}`)
        addCheck('tradfi_removed_from_new_entries', params.universe_exclude_tradfi === true,
          `当前仍有 ${tradfiPositions.length} 个 TradFi 持仓 / 名义 ${round2(tradfiPositions.reduce((sum, item) => sum + Math.abs(Number(item.notional || 0)), 0))}；新开仓/加仓已被品种池排除，存量需人工减仓。`, 'warn')
        addCheck('top5_concentration_within_50pct', report.assetMix.top5SharePct <= 50,
          `top5 ${report.assetMix.top5Symbols.join(', ')} 占名义 ${report.assetMix.top5SharePct}%`, 'warn')
        addCheck('trading_mode_matches_account', !(mode !== 'live' && positions.length > 0),
          `TRADING_MODE=${mode}；若为 paper 但读到真实持仓，说明本机变量与生产不一致。止损巡检在 paper 下只审计不补挂。`, 'warn')
      }
    } catch (error) {
      addCheck('account_readable', false, `账户读取失败: ${error?.message || String(error)}`)
    }
  }

  if (args.json) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log('=== P0 核对 ===')
    console.log(`生成时间: ${report.generatedAt}`)
    console.log(`TRADING_MODE=${mode}  LIVE_TRADING_CONFIRMED=${report.liveTradingConfirmed}`)
    console.log(`风险预算: ${config.riskBudgetEnabled ? 'ON' : 'OFF'} | 单笔 ${config.riskPerTradePct * 100}% | 最大持仓 ${config.maxOpenPositions} | heat ${config.maxPortfolioHeatPct * 100}% | gross ${config.maxGrossLeverage}x | 最小名义 $${config.riskMinOrderNotional}`)
    console.log(`品种池: filter=${params.universe_filter_enabled} | 排除TradFi=${params.universe_exclude_tradfi} | 排除稳定币=${params.universe_exclude_stablecoins} | 上市≥${params.universe_min_listing_days}天 | 30日成交额≥${params.universe_min_quote_volume_30d} | 最多${params.universe_max_symbols}个`)
    console.log(`equity_peak: ${JSON.stringify(peakState)}${peakOverride ? `（本次按 ${peakOverride} 计算）` : ''}`)
    if (report.universeSnapshot) {
      console.log(`品种池快照: ${report.universeSnapshot.tradingDate} complete=${report.universeSnapshot.complete} count=${report.universeSnapshot.count} valid=${report.universeSnapshot.validForNextRun} top10=${report.universeSnapshot.top10.join(', ')}`)
    } else {
      console.log('品种池快照: 尚未生成（07:00 预计算后可用）')
    }
    if (report.account) {
      console.log(`账户: equity ${report.account.totalMarginBalance} | ${report.account.positionCount} 仓 | gross ${report.account.grossNotional} | 浮盈 ${report.account.unrealizedPnl}`)
      console.log(`止损覆盖: ${report.stops.covered}/${report.stops.totalPositions} | missing ${report.stops.missing} | duplicate ${report.stops.duplicate}`)
      console.log(`组合: heat ${report.portfolio.heat} (${report.portfolio.heatPct}%) / 上限 ${report.portfolio.maxHeatAmount} | gross ${report.portfolio.grossNotional} / ${report.portfolio.maxGrossNotional}`)
      console.log(`结构: TradFi ${report.assetMix.tradFiPositions} 仓 / ${report.assetMix.tradFiNotional} 名义 | top5 名义占比 ${report.assetMix.top5SharePct}%`)
      console.log(`当前新开/加仓状态: ${report.account.positionCount >= report.effectiveRisk.maxOpenPositions ? 'BLOCKED（持仓数已满，先减仓）' : 'ALLOWED（受 heat/gross/风险预算约束）'}`)
      console.log(`新规则下: 单笔风险 $${report.effectiveRisk.riskPerTrade} (${report.effectiveRisk.riskPerTradePct}%) | 回撤 ${report.effectiveRisk.drawdownPct}% → ${report.effectiveRisk.riskState} | 最大持仓 ${report.effectiveRisk.maxOpenPositions}`)
    }
    console.log('\n检查项:')
    for (const item of report.checks) {
      console.log(`  [${item.ok ? 'OK' : item.level.toUpperCase()}] ${item.name}: ${item.detail}`)
    }
  }

  if (args.out) {
    const outPath = path.resolve(process.cwd(), args.out)
    fs.mkdirSync(path.dirname(outPath), { recursive: true })
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n')
    console.log(`\n已写入 ${outPath}`)
  }
  const failed = report.checks.filter(item => !item.ok && item.level === 'error')
  if (failed.length) process.exitCode = 2
}

main().catch(error => {
  console.error('P0 核对失败:', error?.message || error)
  process.exit(1)
})
