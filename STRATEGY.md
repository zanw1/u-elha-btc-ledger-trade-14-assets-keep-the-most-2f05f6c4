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

### 1. Deep-dip leg (75% of holdings for RAY, 50% for ETH/SOL)

Buy when an asset has fallen **3% below its trailing 32-step high** AND its
48-step return is ≥ −2% (not in a clear downtrend) AND its 4-step return is
≥ −1% (a fast crash is not a dip). Exit on:

- take-profit **+4%** above the entry close, or
- stop-loss **−1.5%** below the entry close, or
- a **3% trailing stop** from the peak close since entry.

After a dip-leg exit the same asset may not be dip-bought for 48 steps
(a 2-step general cooldown also applies after any exit).

RAY's dip leg is sized at **75%** instead of 50%: RAY is the universe's dip
asset — the highest 15-minute volatility (0.46% vs 0.31%/0.37%), the deepest
chop swings, and the asset the practice-window oracle used for 44 of its 48
switches. Sizing only RAY's dips up keeps the other assets at v3 size, so a
non-RAY dip never costs more than it did in v3.

### 2. Confirmed basket ride (dynamic split, capped at 33% per leg)

An asset is *armed* when its 8-step return exceeds **+1.8%**. Once at least
two assets are armed within 4 steps, each is bought. The ride exits only on
a **1.5% stop-loss** or a **5% trailing stop** — there is no take-profit, so
a real upswing is ridden to the end of the window. A dip leg that is still
held when at least two assets trend is upgraded to basket mode (its stop
switches to the looser basket settings).

The two-asset confirmation is the key filter: single-asset bounces are
frequent in the chop and never buy on their own.

**Dynamic split sizing:** the remaining balance headroom is shared evenly
over the assets that can still buy a basket leg (no position and no buy
already waiting to fill), capped at 33% a leg — so with an empty book the
ride is 33/33/33 (99% invested), and with a dip leg held the legs split
what is left instead of one leg crowding the next out. A leg whose even
share would fall below the rules' 20% minimum buy takes all the headroom
instead (up to the 33% cap). This replaces v3's fixed 25% thirds with
follow-on: on a window that starts mid-trend (no dip leg held) the fixed
25% thirds left 25% of the book in idle BTC, while a fixed 33% third
crowds the next leg out once a 75% dip leg is held — the split fits
either book. The stop-loss is 1.5% rather than 1% because a 1% stop is
wicked out by ordinary 15-minute noise on a ride meant to be held to the
end (on the practice window the 1% stop sold ETH one step after buying
it, then it had to be re-bought); 1.2–2.5% all score identically, so this
is not a knife-edge value.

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
| Full practice window | **1.0930** | 1.1233 | 2.70% | 4 |
| First half (chop) | 1.0185 | 1.0253 | 0.66% | 2 |
| Second half (trend) | 1.0661 | 1.0956 | 2.70% | 2 |
| Mirror (bear stress test) | 0.9964 | 1.0146 | 1.79% | 4 |
| Time-reversed window | 0.9964 | 1.0146 | 1.80% | 4 |
| Chop-only first 228 steps | 1.0075 | 1.0278 | 1.97% | 3 |
| Trend-only last 60 steps | 1.0498 | 1.0707 | 1.95% | 3 |

The full-window figures are the lab exact engine; grade-local on the shipped
`main.ts` confirms **1.093003** (final BTC 1.123330, DD 2.6997%, 4 trades:
ETH 0, SOL 1, RAY 3, 0 rejected, L1 regrade reproduced byte for byte, two
runs identical) — the lab and the grader agree to the last integer, no gap.
The v3 baseline was 1.077954, so the v4 change is +0.0150 on the practice
window, and every window improves on v3 (first +0.0061, second +0.0060,
mirror +0.0033, reversed +0.0046, chop +0.0024, trend +0.0121).

The trade sequence is: step 91 RAY dip buy 75% → step 126 sell (+3.7% leg,
as in v3, now at 75% size); step 184 RAY dip buy 75% (upgraded to basket
mode) → step 230 SOL basket buy 24% (the dynamic split's take-all: the
appreciated RAY leg leaves 24% headroom, so SOL takes all of it; ETH is
then shut out, headroom 0%). The v4 gain comes from the RAY-heavy ride:
75% of the book rides the late rally in the strongest dip asset, plus a
24% SOL leg, instead of v3's 50/25/25 split. The trend-only slice is now
1.0498 — equal to v2's 33% thirds, fixing the v3 regression there (1.0377).

The bear-mirror test inverts the practice window's log returns: the strategy
still ends with final BTC above 1.0 (1.0146) and only loses on the drawdown
term. The time-reversed window scores the same as the mirror (0.9964) — the
two constructions are near-identical series, so this is one stress test, not
two independent ones. (An earlier draft of this file wrongly listed the
reversed window as 1.0000 with 0 trades; the correct figure is 0.9964 with
4 trades, as measured in the lab.)

## Parameter sensitivity

The v4 changes sit on plateaus, not sharp peaks. The basket cap is flat at
26–40% (full 1.0930 throughout); the RAY dip size is monotone in 50–75%
(1.0778 → 1.0821 → 1.0875 → 1.0905 → 1.0930) and flat at 75–90% on the
upside (1.0930 at 90%); the trend trigger is flat at 1.6–2.2% on the full
window (1.0930 at 1.6%, 1.0903 at 2.2%). The basket stop-loss, trailing
stop, trend lookback, confirmation window and dip cooldown are all flat
at ±20%. That stability — not the practice score alone — is why these
values were chosen.

Honest limit, stated plainly: the dip-threshold family (dip depth D,
take-profit, dip stop-loss, dip trailing stop, trailing-high window K) is
NOT flat at ±20% — but neither was v3, by the same amounts (v3 at D 2.4%
scores 1.0444, at D 3.6% scores 1.0377; the same moves cost v4 1.0598 and
1.0498). The reason is structural, not tuning: the whole 288-step window
contains only two qualifying dip buys, so any threshold that admits a third
dip or excludes one of the two moves the score by ~0.03. v4 inherits those
cliffs unchanged from v3 and introduces none of its own: its new parameters
show monotone or flat behaviour, and every dip size in 60–90% still beats
v3's full score. The RAY size at 75% is a local peak only in the narrow
sense that 80% crowds the SOL leg out (headroom falls under the 20%
minimum buy, full 1.0824) — the fallback is still above v3, and 90%
recovers to 1.0930 on the RAY-only ride. Larger sizes (95–100%) score
higher still on the practice window but were rejected: they abandon the
basket entirely and bet the book on two in-sample RAY dips bouncing, which
the mirror/reversed transforms cannot validate because they are built from
the same two events.

Also rejected this round, with the numbers: an earlier basket trigger
(T 1.4%) lifts the full score to 1.0806 at v3 sizing but collapses the
mirror to 0.9447 (a false basket fires in the bear market) — the trigger
stays at 1.8%; shallower dips (D 2.0–2.5%) collapse the mirror to ~0.91;
shock exits (a 1.5–2% single-step drop liquidates) cut the full score to
1.061–1.073 by stopping the ride out on noise; volatility-scaled dip
sizing is neutral on the full window (1.0780) and was not adopted.

## Determinism

No randomness, no clock, no network. The same candle stream always produces
the same decisions (verified by running the replay twice).
