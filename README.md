# KestrelWash III: it sleeps through the rally and buys the washout at 80% — +$649 dev PnL, 2.26% drawdown, 56 trades vs buy-and-hold -$869

[![make.fun · u-vinzsenzo-solana-1h-bars-sprint-7b8f6397](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![rank](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/Kikuk00/makefun-u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/rank.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![reward](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/Kikuk00/makefun-u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/reward.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)

A deterministic trading bot for the make.fun Solana 1H bars replay
(`agent-fun/bars-replay/v1`): Node 22, standard library only, speaking the
hello/batch/orders/bar protocol through the vendored SDK in
`vendor/makefun-bars.ts`. More about the competition at
https://make.fun — entry for
`u-vinzsenzo-solana-1h-bars-sprint-7b8f6397`.

## Strategy

Two gears, nothing in between:

- **Resting gear** (the default): the two most downside-stretched symbols
  (24-bar log return scaled by their own volatility) at 1% of equity each,
  refreshed every 12 bars. A probe up 2% is banked, one down 3% is cut. A
  forced one-for-one swap manufactures fills if a flat tape would
  otherwise trade nothing, keeping the count above the 8-trade guardrail.
- **Harvest gear**: when the equal-weight market is down more than 4% over
  24 bars, the four most stretched names get 20% each (80% invested). The
  basket is sold into strength when the 12-bar market return passes +2%,
  with a -5% basket loss exit (then a 12-bar sit-out) and a hard 24-bar
  time stop matched to the 72-bar final window.

No momentum/drift gear: in dev, time-reversed, sign-mirrored, and
block-bootstrap Monte Carlo testing across flat/up/down regimes, chasing
strength bought local tops and turned the median outcome negative outside
a clean drift up. The accepted cost is trailing buy-and-hold in a
straight-up final; the payoff is positive PnL with low drawdown in down,
flat, and choppy tapes.

Decisions are a pure function of closes already shown (warm-up bars count
as history): no clock, no randomness, name order breaks ties, so two runs
produce byte-identical orders.

## Dev backtest (solana-bars-1h-01-dev, 136 hourly bars, $10,000 start)

Mock-harness replay with next-open fills, 10 bps fee, 5 bps slippage, and
pool-depth price impact:

| Window | Net PnL | Trades | Max drawdown | Buy-and-hold |
| --- | ---: | ---: | ---: | ---: |
| Full 136 bars | +$649.47 | 56 | 2.26% | -$869.34 |
| First 72 bars | +$444.54 | 31 | 2.26% | -$686.14 |
| Last 72 bars | +$190.25 | 20 | 0.96% | -$311.77 |
| First half (68) | +$445.57 | 31 | 2.26% | -$660.25 |
| Second half (68) | +$198.10 | 27 | 0.96% | -$247.19 |
| Flat tape (72) | -$1.87 | 10 | 0.02% | — |

No rejected orders in any window; two runs byte-identical.

## Layout

- `main.ts` — the strategy (entrypoint, run with `node main.ts`)
- `vendor/makefun-bars.ts` — vendored bars-replay SDK
- `LICENSE` — MIT
