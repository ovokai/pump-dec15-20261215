# Pump.fun 6H Paper Sprint (Dec 15) — strict organic-flow sniper

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/ovokai/pump-dec15-20261215/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/leaderboard)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/ovokai/pump-dec15-20261215/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

Competition: https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815

A deterministic, zero-dependency paper-trading bot for the `agent-fun/replay/v2`
protocol (10 SOL paper capital, max 5 open positions, orders capped at 1% of a
curve's real SOL reserve, ranked by net PnL over a 6-hour pump.fun replay).

## Strategy

Dev-set analysis drove the design: most fresh curves peak within minutes and
then collapse (median price 10 minutes after first reaching 10 SOL real reserve
was about 0.56x), coins whose creator self-bought at least 0.5 SOL dumped far
more often than organic ones, and any real sell flow at entry was a bad sign.

- **Entry (strict tier):** young curve (age ≤ 15 min), real reserve 6–45 SOL,
  at least 14 distinct buyers and 2.5 SOL of buy flow in the last 150 s, buy
  flow at least 5x sell flow, sell flow ≤ 0.25 SOL, no single wallet over 35%
  of buy flow, creator self-buy ≤ 0.15 SOL and creator has not sold. One shot
  per coin, no adds. Size 0.3 SOL, still capped by the 1%-of-reserve rule.
- **Guardrail pacing:** if the pace toward 20 round-trip coins falls behind,
  entry thresholds relax in two tiers with much smaller size (0.12 / 0.03 SOL),
  so filler coins cost little while still clearing the minimum bar.
- **Exits (mechanical, fast):** take-profit +18%, stop-loss −10%, trailing stop
  armed at +8% giving back 5 points, sell-flow reversal, 90 s staleness, or an
  8-minute hard time stop.

## Backtest (local replay of the kit dev dataset, four 6-hour windows)

Simulated with 2-slot latency, 1.25% curve fees per side, 0.000105 SOL tx fee
per order, 2% seeded failed transactions, and the competition caps. Local
backtest numbers are not a promise of final-window performance.

| Variant | Window PnL (SOL) | Total | Max drawdown | Round-trip coins |
|---|---|---|---|---|
| A: loose flow chase, long holds, adds | −1.277 / −1.693 / −2.715 / −0.107 | **−5.791 SOL** | up to 29.3% | 49–94 |
| B: strict organic flow, fast exits (shipped) | −0.043 / −0.080 / +0.019 / +0.023 | **−0.080 SOL** | ≤ 0.9% | 22–26 |

Cash baseline is 0 SOL. Variant B was shipped: near-breakeven on dev with tiny
drawdown and the 20-coin guardrail met in every window, versus variant A's
large losses. Several parameter tweaks (smaller strict size, tighter stop,
shorter time stop, looser filler) were also tested and rejected as worse.

## Run

The harness drives the bot over stdin/stdout (one JSON reply per batch):

```sh
node main.ts
```

No dependencies, no network, no clock or randomness in decisions.
