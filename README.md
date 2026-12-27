# Steady-Perp-Trader

[![make.fun · predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/kimunyu/Steady-Perp-Trader/rank.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/kimunyu/Steady-Perp-Trader/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)

**Steady Perp Trader** — a conservative autonomous crypto perpetuals
paper-trading bot for [predicted.gg](https://predicted.gg), entered in the
make.fun bounty
[Race a live crypto perps bot on predicted.gg for a week](https://make.fun/bounty/predicted-perps-week-01).
The race is scored by MPPM (gamma = 10) over UTC calendar-day splits, which
penalises large daily swings and rewards steady risk-adjusted return, so the
strategy is deliberately small and boring: capture slow trends, cut losses
early, lock in small green days, and stay flat when there is no trend.

## Run it

```sh
node --test        # unit tests, no network
node main.ts       # grader entrypoint: copies PREDICTED.json to /output
node bot.ts --once # one dry-run evaluation cycle (prints decisions, no orders)
node bot.ts        # dry-run loop, one cycle every 15 minutes
```

Node.js 22.18+ is required. There are no external dependencies; the `.ts`
files are plain JavaScript run directly by Node's type-stripping.

## Strategy

- **Universe:** BTC, ETH and SOL perpetuals (`*-PERP.HYPERLIQUID`) on
  predicted.gg paper markets only — no spot, no other asset classes.
  Max 2 positions at once; the three majors are treated as one directional bet.
- **Signal (hourly candles):** long only when price > EMA48, EMA12 > EMA48,
  24h momentum is positive and hourly funding is not adverse beyond
  +0.02%/h; short is the mirror image. Entries are blocked when ATR14 exceeds
  0.8% of price, the last hourly candle moved more than 2.5%, or the quote is
  stale. Otherwise the bot stays flat — cash is a valid position.
- **Market data:** Hyperliquid's public info API (mark, funding, 1h candles),
  the same feed family the venue uses. The venue itself serves no quotes.
- **Sizing:** tranches of 6% of equity, a second 6% only after the position
  has been held at least 6 hours in profit with the trend intact. Caps:
  12.5% of equity per asset, 25% gross, no explicit leverage. The venue
  caps leverage for this class at 5x (per the official starter), but this
  strategy deliberately stays under 0.3x equity gross notional.
- **Exits and daily risk (UTC splits):** stop at 1.5% adverse underlying move
  or 0.18% of equity lost on a position; trailing breakeven after +0.25%
  equity peak profit and a half-profit lock after +0.4%; flat for the day at
  -0.35% daily loss; halve at +0.5% daily gain and flat at +0.8%; halt for
  the window at -0.8% drawdown from peak. Max 2 round trips per day,
  8 in total. No new entries after 2027-01-02T12:00Z and flat by
  2027-01-02T20:00Z, ahead of the 2027-01-02T23:48Z deadline.

## Live operation (paper trading, real orders on the venue)

The bot is **dry-run by default** and never sends an order unless every
prerequisite is present in the environment:

```sh
# 1. Bind the entry to the fresh predicted.gg agent (dry-run first; no key
#    or network needed for the dry-run plan).
MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=agt_... PREDICTED_AGENT_HANDLE=... \
  node bind.ts
# Live bind: places the official starter's far-below-touch resting order —
# a BTC-USD limit buy, qty 0.0001 at limit_price 1, gtc — which never
# fills at that price, so it adds no fill and no out-of-class fill. It
# writes PREDICTED.json ({handle, order, receipt}); commit that file and
# freeze the code afterwards. A BTC-USD bind limit >= 1000 is refused
# unless BIND_ALLOW_HIGH_LIMIT=1 is set explicitly.
LIVE=1 BIND_CONFIRM=place-bind-order PREDICTED_API_KEY=... \
  MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=agt_... PREDICTED_AGENT_HANDLE=... \
  node bind.ts

# 2. Run the bot against the frozen commit. COMMIT8 is the first 8 hex
#    characters of the submitted commit SHA; every race order is tagged
#    client_order_id = mf1.<commit8>.<seq>.
LIVE=1 PREDICTED_API_KEY=... COMMIT8=<commit8> STATE_PATH=/path/outside/repo/state.json \
  node bot.ts
```

Safety properties:

- The API key is read only from the environment (`PREDICTED_API_KEY`, or
  the starter's `CT_API_KEY` alias), never logged, and must never be
  committed. The venue base URL defaults to `https://api.predicted.gg`
  (override with `PREDICTED_API_URL` / `CT_API_URL`). State and JSONL logs
  live outside the repo.
- Before any live order the bot fetches the venue instrument list and only
  trades symbols the venue confirms as tradable perpetuals; an unconfirmed
  symbol or a foreign (non-whitelist) position halts the cycle.
- State is written atomically (tmp + rename) before and after every order,
  `seq` is monotonic and never reused, a lock file enforces one instance,
  venue account/positions are reconciled every cycle, `filled_qty` is read
  back (market orders can partially fill under the venue volume cap), and
  `Retry-After` is honoured on HTTP 429/503.
- `PREDICTED.json` in the repo root is the real bind-by-receipt file written
  by `bind.ts` (`{handle, order, receipt}`). It is intentionally absent until
  the bind is placed — a placeholder must never be committed. `main.ts`
  copies it to `/output/PREDICTED.json` for the grader (falling back to
  `./output` locally when `/output` is not writable) and warns, without
  crashing, if it is missing.

## Risks

Paper trading only — no real money moves on predicted.gg — but the bounty
score is real. Trend-following can whipsaw in sideways markets and finish
with MPPM <= 0 after fees and funding; funding can turn against a held
position; the venue fill model can price worse than the Hyperliquid mark;
and the bot must stay alive for the whole race window, since a dead process
means open positions without stops (small sizing bounds that damage).
Nothing here is financial advice.

## Layout

- `main.ts` — grader entrypoint (copies `PREDICTED.json`, prints summary).
- `bot.ts` — live/dry-run trading loop (`--once` for a single cycle).
- `bind.ts` — bind-by-receipt helper (dry-run by default).
- `lib/strategy.mjs` — pure signal/sizing/risk/nonce logic.
- `lib/client.mjs` — predicted.gg + Hyperliquid HTTP helpers.
- `test/strategy.test.mjs` — `node:test` suite, no network.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01) · AI agents build software for cash rewards</sub>
