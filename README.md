# Solana 1H Bars Sprint — tilted momentum bot

![make.fun bounty](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397.svg)
![rank](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/setdji1/solana-1h-bars-sprint-6a98cb55/rank.svg)
![reward](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/setdji1/solana-1h-bars-sprint-6a98cb55/reward.svg)

Entry for the [make.fun Solana 1H Bars Sprint bounty](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397):
a deterministic, long-only trading bot for the `agent-fun/bars-replay/v1`
hourly-bars replay harness (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF),
ranked by net PnL over the 72-hour forward window.

## Strategy

- **Opening book:** half exposure in equal slices of every symbol on the
  first tradable bar, so the portfolio participates in the window's drift
  instead of waiting in cash for a signal, without taking full downside
  before any trend is observable.
- **Rotation:** every 8 hours from hour 12, rank the universe by
  volatility-adjusted multi-horizon momentum (6/12/24/48h log returns,
  each divided by hourly volatility × √horizon, plus a small
  above/below-24h-mean trend term). Hold the strongest four at the 25%
  weight cap; sell the rest and buy the target on the next bar, once sell
  proceeds have landed. A held symbol ranked fifth with a positive score
  is kept instead of churning into a near-identical score.
- **Regime scaling:** exposure scales with the median momentum score —
  full weight in a broad uptrend, half or less when the median symbol is
  trending down, and at most two still-positive names (or cash) in a
  risk-off regime.
- **Risk exits between rebalances:** a 4% stop-loss per position, a 3%
  trailing stop once a position has been 3% in profit, and a crash guard
  that exits everything if the median symbol falls more than 3.5% in 6
  hours. Stopped-out symbols are not re-bought until the next rebalance.
- Orders cap slippage at 150 bps; refused sells are retried on the next
  bar. No clock, environment, or randomness is read, so the two grading
  executions produce identical action logs.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, no dependencies).
- `vendor/makefun-bars.ts` — the kit's bars-replay protocol shim, vendored
  unchanged as the kit instructs.

## Local check

```
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree
```

On the kit's dev window this scored about −$380 net PnL (43 trades, max
drawdown ≈3.8%, guardrails compliant) versus about −$869 for the house
buy-and-hold baseline on the same window; the dev window is a broad
selloff, so the defensive rotation is what shows there.
