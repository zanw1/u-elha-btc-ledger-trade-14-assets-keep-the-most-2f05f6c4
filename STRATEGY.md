# Strategy — BTC Ledger bot

## Summary

A two-mode strategy: a **deep-dip leg** that buys sharp dips in a single asset
and a **confirmed multi-asset basket ride** that buys the late upswing when at
least two assets trend together. Everything is sized off total holdings, with
a hard exposure cap and an equity drawdown brake. No leverage, no randomness,
no look-ahead: every decision uses only candles seen so far plus the bot's own
fill tracking.

## Rules of the game (as implemented)

- Start 1 BTC. Trade ETH / SOL / RAY against BTC; prices in pBTC.
- One decision per candle line, in step order (ETH, SOL, RAY). Orders fill at
  the next candle's open with a 0.3% fee; a buy is rejected if its spend
  exceeds the BTC balance minus waiting buys. A sell of 100% moves the whole
  position. Orders on the last step never fill.
- Score = final BTC × (1 − worst equity drawdown). Hold-only scores exactly
  1.0000; at least one filled trade is required for prize eligibility.

## The two modes

### 1. Deep-dip leg (50% of holdings)

Buy when an asset has fallen **3% below its trailing 32-step high** AND its
48-step return is ≥ −2% (not in a clear downtrend) AND its 4-step return is
≥ −1% (a fast crash is not a dip). Exit on:

- take-profit **+4%** above the entry close, or
- stop-loss **−1.5%** below the entry close, or
- a **3% trailing stop** from the peak close since entry.

After a dip-leg exit the same asset may not be dip-bought for 48 steps
(a 2-step general cooldown also applies after any exit).

### 2. Confirmed basket ride (25% of holdings per asset)

An asset is *armed* when its 8-step return exceeds **+1.8%**. Once at least
two assets are armed within 4 steps, each is bought at 25% of holdings. The
ride exits only on a **1.5% stop-loss** or a **5% trailing stop** — there is no
take-profit, so a real upswing is ridden to the end of the window. A dip leg
that is still held when at least two assets trend is upgraded to basket mode
(its stop switches to the looser basket settings).

The two-asset confirmation is the key filter: single-asset bounces are
frequent in the chop and never buy on their own.

**Follow-on sizing:** a confirming asset that cannot fit a full 25% buy
takes the remaining balance headroom instead (minimum 20%, the rules'
smallest buy size), rather than being shut out entirely. At 33% buys the
third asset was blocked once exposure reached 83%; at 25% all three assets
fit under the 100% cap once a dip leg is already held. The stop-loss is
1.5% rather than 1% because a 1% stop is wicked out by ordinary 15-minute
noise on a ride meant to be held to the end (on the practice window the
1% stop sold ETH one step after buying it, then it had to be re-bought);
1.2–2.5% all score identically, so this is not a knife-edge value.

## Risk controls

- **Exposure cap 100%** of total holdings; a buy that would exceed it is skipped.
- **Equity brake:** if total holdings fall more than **8%** below their running
  peak, everything is liquidated and no new entries are taken for 24 steps.
- **No new buys in the last 4 steps** of the 288-step window (an order there
  would fill too late to earn its fee back).
- **Dust:** a position worth less than 10^6 pBTC after a sell is treated as
  flat, so no second sell is issued for a rounding remainder.
- **Fill tracking:** the bot keeps an exact integer (BigInt) shadow ledger of
  its BTC balance and positions, applying the same floors and 0.3% fee as the
  replay engine and settling pending orders at the next candle's open (or
  marking them rejected if that candle never arrives). A buy is issued only
  when the ledger proves the balance covers it, so the replay never rejects
  one. Warm-up: no trading before step 49 (needs a full 48-step history).

## Why this shape

On the practice window (2026-12-01–2026-12-04, 288 steps) the three assets
are flat for ~228 steps, then rise ~9–10% in the last ~48 steps. A naive
momentum bot trades 440 times and scores 0.6209 (fees and whipsaw). An
all-knowing oracle reaches F 1.4373 in 24 round trips, but its edge is mostly
foresight: it buys after down moves and sells into strength at local tops.
Causal signals capture only part of that, so the design deliberately trades
rarely (4 trades on the practice window) and only on the two highest-conviction
setups: a deep, non-crashing dip, and a multi-asset confirmed trend.

## Measured performance (exact integer replay engine)

| Window | Score | Final BTC | Max DD | Trades |
|---|---|---|---|---|
| Full practice window | 1.0780 | 1.1017 | 2.15% | 5 |
| First half (chop) | 1.0124 | 1.0168 | 0.44% | 2 |
| Second half (trend) | 1.0601 | 1.0834 | 2.15% | 3 |
| Mirror (bear stress test) | 0.9931 | 1.0060 | 1.28% | 4 |
| Time-reversed window | 1.0000 | 1.0000 | 0.00% | 0 |
| Chop-only first 228 steps | 1.0051 | 1.0185 | 1.32% | 3 |
| Trend-only last 60 steps | 1.0377 | 1.0535 | 1.50% | 3 |

The full-window figures are the lab exact engine; grade-local on the shipped
`main.ts` confirms **1.077954** (final BTC 1.101663, DD 2.1521%, 5 trades:
ETH 1, SOL 1, RAY 3, 0 rejected, L1 regrade reproduced byte for byte) — a
0.00005 gap from the lab's 1.0780, from the lab's float equity brake versus
the bot's integer one. The v2 baseline was 1.071437, so the v3 change is a
real +0.0065 on the practice window, with the mirror unchanged at 0.9931.

The trade sequence is: step 92 RAY dip buy 50% → step 127 sell (+3.7%);
step 185 RAY dip buy 50% (upgraded to basket mode) → step 231 SOL basket
buy 25% → step 232 ETH basket buy 25% (the follow-on: it now fits). The
v3 gain comes entirely from ETH joining the late rally. Caveat, recorded
honestly: on the synthetic trend-only slice (a window that *starts* in the
rally, with no dip leg already held) the smaller basket size scores lower
than v2 (1.0377 vs 1.0498), so part of the gain is specific to the practice
window's shape — a dip leg already holding when the basket confirms.

The bear-mirror test inverts the practice window's log returns: the strategy
still ends with final BTC above 1.0 (1.0060) and only loses on the drawdown
term. The time-reversed window (downtrend first) correctly stays in BTC and
trades nothing.

## Parameter sensitivity

The chosen parameters sit on a flat plateau, not a sharp peak: varying the
dip threshold 2.5–3.5%, the trend trigger 1.8–2.2%, the basket size 20–25%
and the trailing-high window 24/32 steps keeps the full-window score in
1.070–1.078 and the mirror score at 0.993; the basket stop-loss is equally
flat at 1.2–2.5% (all 1.0780). That stability — not the practice score
alone — is why these values were chosen. The one parameter that is not
flat is the basket size at 30% with the follow-on (1.0697): at 30% the
third asset's headroom is exactly 20% but the appreciated dip leg pushes
exposure over the cap, so it stays shut out — the 25% size is what lets
all three assets in.

## Determinism

No randomness, no clock, no network. The same candle stream always produces
the same decisions (verified by running the replay twice).
