[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/mrizki158/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/mrizki158/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)

# QuadSleeve — tokenized-stocks race bot

Entry for **stocks-race-24h-20261202-0400**: a deterministic trading bot for
NVDAX / QQQX / SPYX / TSLAX on Solana Raydium pools, speaking
`agent-fun/bars-replay/v1` (NDJSON stdin/stdout, `main.ts` on Node 22).

## Strategy

Three sleeves, one position per symbol, long only, $1,000 paper start:

- **Core — trend ride.** Enter when an asset's 240-bar return is ≥ +80 bps
  and its 24-bar average close is above its 120-bar average. First tranche
  35% of equity, second tranche 15% more once the first is +60 bps and
  momentum persists. Bank 20% at each of +200 / +300 / +400 / +550 / +700 bps
  above the averaged entry; exit the rest on a 180 bps trail from the peak,
  a −250 bps stop, or a trend break (24-bar average under the 120-bar average
  while the 60-bar return is negative).
- **Dip — mean reversion.** Per-asset thresholds scaled to each asset's own
  volatility (NVDAX moves, SPYX barely does): buy 8–12% of equity after a
  sharp short-window drop while the 240-bar trend is not negative; sell on a
  small bounce (+55…+90 bps), a tight trail, or a small stop.
- **Pace — guardrail insurance.** The race needs ≥ 20 filled trades, and the
  core sleeves can go quiet for hours in a flat window. If filled trades fall
  behind one per 48 scored bars, buy a $40 slice of QQQX or SPYX (never the
  core's NVDAX/TSLAX, so a pace position can never delay a core entry) and
  exit at +70 / −60 bps or after 90 bars.

Every sleeve's take-profit sits well above the ~42 bps round-trip cost
(10 bps fee + 5 bps slippage + price impact). Buys are capped at 50% of
equity per asset and at the cash on hand.

## Why this shape

The dev window (1 Dec 04:00Z – 2 Dec 04:00Z) grinds slowly: the strong
quarter moves only ~200–300 bps, then gives part of it back. Fast 1-minute
signals churn against the 42 bps round trip, so entries use the slow 240-bar
horizon and exits use wide trails. NVDAX is the volatile asset, TSLAX next,
QQQX/SPYX nearly flat — the dip thresholds are per-asset for that reason.

## Files

- `main.ts` — the whole bot (written fresh for this competition).
- `vendor/makefun-bars.ts` — the kit's SDK shim, copied byte-for-byte
  (excluded from authorship counts per the RULES).

## Determinism

No wall clock, no randomness, no network, no files outside the repo. Every
decision is a pure function of the bars seen so far, so two runs on the same
data produce byte-identical replies.

## Local grade

```
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```
