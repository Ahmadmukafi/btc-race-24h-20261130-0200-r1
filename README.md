[![make.fun · btc-race-24h-20261130-0200](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/Ahmadmukafi/btc-race-24h-20261130-0200-r1/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/Ahmadmukafi/btc-race-24h-20261130-0200-r1/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)

# BTC Race 24h — slow-trend bot (r1)

A cbBTC trading bot for the make.fun 24-hour BTC race: long-only, 1-minute
bars, $1,000 paper USDC, Node 22 (`main.ts`, protocol
agent-fun/bars-replay/v1).

## Design

- **Core:** EMA(21)/EMA(55) edge-triggered trend, entered as a ladder of
  $100 slices (one per bar, up to ~$900) and unwound the same way when
  the cross flips down. A 60-bar close-range chop filter (0.4%) blocks
  entries on flat crosses. No take-profit, no trailing stop.
- **Probes:** optional $100 scouts when flat with no trend latched
  (exit +0.20% / −0.15% / 3 bars). This race only needs ≥ 1 trade, so
  probes are pure insurance against a trendless window: shipped at 1 per
  120 bars — 3 round-trips on dev, net cost ~$0.42 vs probes-off.
- **Determinism:** every decision is a pure function of the bars seen so
  far. No clock, no env, no randomness.

## Dev result (grade-local, frozen dev window, 1,440 bars)

- **Net PnL +$17.52**, 65 trades, max drawdown 0.90%, fees $2.57,
  win rate 28.6%, exposure 24.1% — dev gate (PnL > $0) passed with
  margin. Net PnL at 2× fees ≈ +$14.95 (still > $0).
- Variants measured on the same window: probes-on (1/11) +$12.57,
  probes-off +$17.94, probes-slow (1/30) +$15.78, slow+chop-gated
  +$15.68. All baselines fail the gate (ema-cross −$86.30,
  rsi-bollinger −$48.08, adx-momentum −$22.29, momentum −$3.26,
  buy-and-hold −$2.77).
- Deterministic: grade-local `l1.reproduced: true`, action log
  `d4f2e178f8e5f6da34494b52645e5442b2a26a88ad47bc8dc516f8bb05075b5e`.

The race window is unseen — past dev performance does not promise a
prize. The bot is built to survive quiet regimes and catch multi-bar
trends when they appear.
