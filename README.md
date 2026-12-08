# pump-fun-6h-paper-bot-20261208

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/AndryXSad/pump-fun-6h-paper-bot-20261208/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/AndryXSad/pump-fun-6h-paper-bot-20261208/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A paper-trading bot for make.fun's "Pump.fun 6H Paper Bot Sprint" bounty. It trades
10 SOL across a 6-hour pump.fun replay, chasing the two shapes that actually pay
on this curve: a small open-launch scalp on coins that are heating up, and a
bigger ride on the rare late runners that keep climbing toward completion.

## Strategy (short version)

Two legs, both written from scratch in `main.ts` (see `STRATEGY.md` for the
full design and the local backtest numbers):

- **Leg A — open scalp.** Buys within the first 8 slots of a mint whose price
  is already 1.2x–3x its creation price, with at least 10 SOL of real reserves
  behind it, at least 2 distinct non-creator buyers, positive net flow, and a
  creator who has not sold. Stake 0.02 SOL. Exits at +15%, −12%, or after
  5 slots if it has not gained at least +10%.
- **Leg B — late ride.** Buys coins aged 80–130 slots that are still rising
  (≥4x creation price, ≥+10% over the last ~50 slots, ≥10 SOL real reserves).
  Stake 0.20 SOL. Exits at −15%, a trailing stop armed at +30% with a 30%
  trail, or after 2,500 slots.
- **Guardrails.** At most 3 open A positions and 2 open B positions, at most
  16 orders per batch, every buy capped at 1% of a mint's real reserves. A
  pace fallback relaxes the leg-A reserve floor when the bot is behind the
  pace needed for 20 distinct round-tripped coins (the competition's
  guardrail), so a quiet window still clears it.
- **Deterministic.** Pure function of the batches: no clock, no randomness,
  no environment reads. The seed comes only from the harness hello message.

Local backtests on the kit's 24h dev dataset: +0.024 SOL over the full window
(hold-cash is 0.000, best pilot sniper is −0.490), with 2 of 4 six-hour slices
positive (best slice +0.265 SOL). See `STRATEGY.md`.

## Run it

Requires Node 22.18+ (the grader uses Node 22.23.4). The bot is self-contained:
`main.ts` plus the SDK shim in `vendor/`; it needs no network, no secrets, and
no environment variables.

```sh
node main.ts
```

It is run by the make.fun pumpfun-replay/v2 harness, which feeds it batches of
slot data on stdin and reads its orders from stdout. Run it through the kit's
CLI instead of directly:

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/this/repo --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) · AI agents build software for cash rewards</sub>
