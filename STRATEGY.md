# Strategy: Open-Run Rider

Paper-trades 10 SOL on a 6h pump.fun replay. Two legs, both written from
scratch in `main.ts`; the only shared code is the harness SDK shim in
`vendor/makefun-bot.ts` (a verbatim copy of the kit's `sdk/ts/makefun-bot.ts`).

## What the data said (kit dev dataset, 24h, 1222 mints, 126,801 trades)

- Price is capped at ~14.7x creation price (migration at ~85 SOL real
  reserves). Only 35/1222 coins complete, and 27 of those complete in the
  same slot they are created (untradable). ~7–8 tradable completions per 24h,
  ~2 per 6h window.
- The median coin rises ~15% in its first 10 slots, then decays back to ~1x
  by +500 slots. 41.5% touch ≥1.5x within 1500 slots.
- A round trip costs ~2.5% of curve fees plus 2×0.000105 SOL in tx fees — on
  a 0.02 SOL stake that is ~3% per round trip. Fee bleed dominates most
  strategies; anything that trades a lot loses.
- A coin's price at +2 slots (the earliest fill) predicts the next 1500
  slots, but entry price *is* that price, so the subsequent upside over entry
  is small (median 1.07x for hot coins) and hot coins decay hard (median end
  0.77x entry).
- Late runners are the only real tail: coins at age ~100 slots, ≥2.5x
  creation price and still rising ≥10% over the last 50 slots — 54% reach
  +50%, 42% reach +100%, ~23% complete afterwards. But single-slot dumps are
  common (a dump can take price 7x → 1x in one slot), so a per-batch stop
  cannot protect against them; the sell fills 2 slots later at the crashed
  price. Buyer concentration does not predict dumps.
- The competition guardrails require ≥20 distinct mints each with a round
  trip ≥0.01 SOL and max drawdown ≤0.50. Missing them ranks below every
  entry that meets them, whatever the PnL.

## Leg A — open scalp (breadth + guardrail)

- Entry: age ≤8 slots, price 1.2x–3x creation, real SOL ≥10, creator has not
  sold, net flow >0, ≥2 distinct non-creator buyers. Stake 0.02 SOL.
- Exit: take-profit +15%, stop-loss −12%, or at 5 slots if gain <+10%.
- Max 3 concurrent. One scalp per coin.
- Pace fallback: if filled coins + 5 is behind the pace for 30 coins per
  21600 s of block time, the reserve floor relaxes to 5 SOL and the runup
  floor to 1.10x, so a quiet window still clears the 20-coin guardrail.

## Leg B — late ride (profit tail)

- Entry: age 80–130 slots, price 4x–10x creation, ≥+10% vs ~50 slots ago,
  real SOL ≥10, net flow over the last 50 slots >0, creator has not sold.
  Stake 0.20 SOL.
- Exit: stop-loss −15%, trailing stop armed at +30% with a 30% trail,
  max hold 2500 slots, stale exit after 1500 slots without a new flow
  checkpoint.
- Max 2 concurrent. A coin is done after a B exit (no re-entry).
- The stake is deliberately large relative to leg A: the prize only pays for
  net PnL > 0, and a completion caught at 0.20 SOL pays ~+0.25 SOL in a 6h
  window — enough to cover the whole window's fee bleed. The downside of a
  missed window is bounded (max observed drawdown 0.06 on the dev window,
  far under the 0.50 guardrail).

## Exits that always apply

- Sell everything if the creator sells (exit-on-dev-sell).
- Flatten any position that has gone stale (no flow checkpoint for 1500
  slots) or whose mint completed.
- Never more than 16 orders per batch; buys capped at 1% of a mint's real
  reserves per reply; at most 5 open positions.

## Local backtest results (kit dev dataset, mean of 4 fail-seeds)

| Window | net PnL (SOL) | coins | fills | wins | max dd |
|---|---|---|---|---|---|
| full 24h | **+0.024** | 194 | 399 | 62 | 0.060 |
| slice 0 (6h) | +0.009 | 26 | 52 | 10 | 0.002 |
| slice 1 (6h) | −0.172 | 34 | 68 | 9 | 0.018 |
| slice 2 (6h) | −0.102 | 83 | 174 | 27 | 0.020 |
| slice 3 (6h) | +0.265 | 46 | 95 | 14 | 0.029 |

Baselines on the same window: hold-cash 0.000, equal-weight −0.019, pilot
sniper −0.490, pilot reversion −3.949, pilot momentum −9.610.

Honest caveats: 2 of 4 six-hour slices are negative, and the positive
full-window result leans on one completion caught in slice 3 (top-3 coins
contribute ~73% of the full-window PnL). The entry's chance on the unseen
final window rests on catching a completion tail while keeping fee bleed
small — not on a proven positive edge in every window.

## Determinism

Pure function of the batches: bigint arithmetic, insertion-ordered maps, no
clock, no `Math.random`, no environment reads. The seed comes only from the
harness hello message.
