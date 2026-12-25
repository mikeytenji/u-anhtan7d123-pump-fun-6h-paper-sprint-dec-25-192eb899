# Ignition Pyramid with Crowd-Dip Sleeve — Pump.fun Paper Sprint (Dec 25)

[![make.fun competition](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![make.fun rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/mikeytenji/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![make.fun reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/mikeytenji/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

A deterministic paper-trading bot for the make.fun pump.fun bonding-curve replay
(`agent-fun/replay/v2`): 10 SOL capital, at most 5 open positions, each buy capped at
1% of a curve's real SOL reserve, 2-slot latency, protocol + creator curve fees and a
per-order transaction fee on every fill.

## Strategy

Two proven-flow entries, both small seeds:

- **Ignition** — a curve at most 50 slots old whose real SOL reserve prints a fresh
  peak inside 16–25 SOL, with at most 11 distinct non-creator buyers and a clean
  creator (no creator sell, at most 0.1 SOL creator buying). Seed 0.15 SOL.
- **Crowd dip** — a mature curve with at least 180 distinct buyers, real reserve
  20–72 SOL, pulled back 8–38% from a reserve peak of at least 28 SOL while recent
  flow (120 slots) is still net buying. Seed 0.2 SOL.

Positions pyramid fast (5-slot add cooldown) only into fresh reserve peaks or into
dips that stay at least 2x above the seed reserve level, capped at 50% of equity per
position and 75% total exposure. Half the bag is banked once its liquidation value
reaches 1.68x cost; the rest rides toward graduation (no reserve-tier skimming —
locally that cut winners early). Exits are mechanical: silence (800 slots), collapse
from peak, no-progress, a 45% value stop, and a 40% trailing stop armed at 2x cost,
disarmed near graduation so the replay's completion close can pay. Sells are chunked
so a bag never asks a drained curve for more than it can pay, with exponential
backoff after a refused sell.

Brakes: buys halt 15% below peak equity (the brake re-arms when flat, so it cannot
end the run), 65% of any gain above bankroll stays locked as cash so a late
collapse cannot hand the whole win back, and a hard de-risk exits everything 35%
below the all-time equity peak. Tiny 0.015 SOL pacing probes on liquid curves keep
the distinct-coin guardrail (round trips of at least 0.01 SOL on at least 20
coins) met with the least possible bleed; main entries alone trade far more.

Break-even discipline: a round trip pays about 2.5% in curve fees plus two
transaction fees, so real entries never go below 0.02 SOL; only the guardrail
probes go smaller, and they stay above the 0.01 SOL round-trip floor.

## Determinism

Decisions come only from harness batches: no clock, no randomness, no network, no
files. Candidate order is fully sorted. Two executions produce byte-identical
action logs.

## Local measurement (dev window, local sim port of the harness engine)

Net +26.36 SOL, 450 fills, 108 coins, max drawdown 0.272 in the local sim;
the kit's own grade-local (process driver) records +22.78 SOL, 471 fills, 108
coins, 130 round trips, max drawdown 0.323, guardrails met. Seed variation
(failed-transaction draw): +22.9 to +26.4 SOL. At 2x fees: +23.78 SOL. The
first two quarters of the dev window lose a little (-0.16 / -0.25 SOL) — most
of the edge is riding the few organic graduations, so the final window can
differ a lot; the profit lock and leaner probes exist to shrink that bleed
without giving up the graduation ride.

## Layout

- `main.ts` — the bot (strategy + parameters, run by the grader as `node main.ts`)
- `vendor/makefun-bot.ts` — the kit SDK shim, vendored byte for byte
- `LICENSE` — MIT
