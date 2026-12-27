// Live paper-trading bot for predicted-perps-week-01 (Steady Perp Trader).
//
// Plain JavaScript in a .ts file, no external dependencies (Node 22.18+
// global fetch, type-stripping runs it directly).
//
// SAFETY MODEL
// - Default is DRY-RUN: decisions are printed, no order is ever sent.
// - Live trading requires ALL of: LIVE=1, an API key in env
//   (PREDICTED_API_KEY or the starter alias CT_API_KEY), and
//   COMMIT8 = first 8 hex chars of the frozen, submitted commit SHA.
//   The API key is only read from the environment and never logged.
// - Before any live order, the venue instrument list is fetched with the key
//   and only confirmed tradable *-PERP.HYPERLIQUID symbols for BTC/ETH/SOL
//   are whitelisted. An unconfirmed symbol stops the cycle with no orders.
// - Every race order is tagged client_order_id = mf1.<commit8>.<seq> with a
//   persistent monotonic seq. No other orders are placed by this bot.
// - State (seq, day-open equity, peak, round trips, position metadata) is a
//   JSON file OUTSIDE the repo (STATE_PATH env, default ./state.json in the
//   runtime cwd; .gitignore covers it), written atomically (tmp + rename)
//   before and after every order. A lock file enforces a single instance.
// - On start/cycle the bot reconciles with venue account + positions and
//   trusts the venue over local state. filled_qty is always read back.
//
// Usage:
//   node bot.ts --once     one evaluation cycle (dry-run unless LIVE=1)
//   node bot.ts            loop every 15 minutes
//   BOT_OFFLINE=1 node bot.ts --once   no network at all (smoke test)

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  CONFIG,
  atr,
  clientOrderId,
  ema,
  fundingExit,
  liveGuard,
  momentum24h,
  positionExit,
  predictedApiKey,
  riskGates,
  signal,
  trancheNotional,
} from "./lib/strategy.mjs";
import {
  fetchAccount,
  fetchCandles,
  fetchMarksAndFunding,
  fetchPerpInstruments,
  fetchPositions,
  placeOrder,
  roundQtyDown,
} from "./lib/client.mjs";

const args = new Set(process.argv.slice(2));
const ONCE = args.has("--once");
const OFFLINE = process.env.BOT_OFFLINE === "1";
const STATE_PATH = resolve(process.env.STATE_PATH || join(process.cwd(), "state.json"));
const LOG_PATH = process.env.LOG_PATH || join(dirname(STATE_PATH), "bot.log.jsonl");
const CYCLE_MS = 15 * 60 * 1000;

const guard = liveGuard(process.env);
const LIVE = guard.live;

// Refuse a half-configured live run before touching the network.
if (process.env.LIVE === "1" && !LIVE) {
  console.error(`[bot] REFUSING live mode: ${guard.problems.join("; ")}`);
  process.exit(2);
}

function log(event, data = {}) {
  const row = { ts: new Date().toISOString(), event, live: LIVE, ...data };
  console.log(JSON.stringify(row));
  try {
    mkdirSync(dirname(LOG_PATH), { recursive: true });
    appendFileSync(LOG_PATH, JSON.stringify(row) + "\n");
  } catch {
    // Logging must never kill the bot.
  }
}

// ---------- state ----------

function defaultState() {
  return {
    seq: 0,
    dayUtc: null,
    dayOpenEquity: null,
    peakEquity: null,
    halted: false,
    roundTripsToday: 0,
    roundTripsTotal: 0,
    fillsTagged: 0,
    positionsMeta: {},
  };
}

function loadState() {
  try {
    return { ...defaultState(), ...JSON.parse(readFileSync(STATE_PATH, "utf8")) };
  } catch {
    return defaultState();
  }
}

function saveState(state) {
  mkdirSync(dirname(STATE_PATH), { recursive: true });
  const tmp = `${STATE_PATH}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n");
  renameSync(tmp, STATE_PATH); // atomic on the same filesystem
}

// ---------- single-instance lock ----------

const LOCK_PATH = `${STATE_PATH}.lock`;
function acquireLock() {
  mkdirSync(dirname(STATE_PATH), { recursive: true });
  try {
    writeFileSync(LOCK_PATH, String(process.pid), { flag: "wx" });
    return true;
  } catch {
    try {
      const pid = Number(readFileSync(LOCK_PATH, "utf8"));
      process.kill(pid, 0); // throws if the owner is gone
      log("lock_held", { pid });
      return false;
    } catch {
      // Stale lock from a dead process: take it over.
      writeFileSync(LOCK_PATH, String(process.pid));
      return true;
    }
  }
}
function releaseLock() {
  try {
    if (Number(readFileSync(LOCK_PATH, "utf8")) === process.pid) unlinkSync(LOCK_PATH);
  } catch {}
}
process.on("SIGINT", () => {
  releaseLock();
  process.exit(0);
});
process.on("SIGTERM", () => {
  releaseLock();
  process.exit(0);
});

// ---------- market snapshot ----------

async function marketSnapshot() {
  const fetchedAt = Date.now();
  const marks = await fetchMarksAndFunding();
  const perCoin = {};
  await Promise.all(
    CONFIG.coins.map(async (coin) => {
      const candles = await fetchCandles(coin, 96);
      const closes = candles.map((c) => c.c);
      const mark = marks.get(coin);
      const price = mark?.markPx > 0 ? mark.markPx : closes[closes.length - 1];
      const atrValue = atr(candles, 14);
      const last = candles[candles.length - 1];
      const input = {
        price,
        ema12: ema(closes, 12),
        ema48: ema(closes, 48),
        momentum24h: momentum24h(closes),
        fundingPerHour: mark?.fundingPerHour ?? null,
        atrPct: atrValue != null && price > 0 ? atrValue / price : null,
        lastCandleMovePct: last && last.o > 0 ? last.c / last.o - 1 : null,
        quoteAgeMs: Date.now() - fetchedAt,
      };
      perCoin[coin] = { coin, symbol: CONFIG.symbolFor(coin), price, input, decision: signal(input) };
    })
  );
  return perCoin;
}

// ---------- orders ----------

async function sendOrder(state, order, intent) {
  if (!LIVE) {
    log("dry_run_order", { intent, order });
    return { dryRun: true, filledQty: 0 };
  }
  state.seq += 1;
  order.client_order_id = clientOrderId(process.env.COMMIT8, state.seq);
  saveState(state); // persist seq BEFORE sending: ids are never reused
  log("order_send", { intent, order });
  const result = await placeOrder(predictedApiKey(process.env), order);
  const filledQty = Number(result?.order?.filled_qty ?? 0);
  if (filledQty > 0) state.fillsTagged += 1;
  saveState(state);
  log("order_result", {
    intent,
    client_order_id: order.client_order_id,
    status: result?.order?.status ?? null,
    filled_qty: result?.order?.filled_qty ?? null,
    fees: result?.order?.fees ?? null,
  });
  return { dryRun: false, filledQty, result };
}

function marketOrder(symbol, side, qty, positionEffect) {
  return {
    client_order_id: "dry-run", // replaced with mf1.<commit8>.<seq> when live
    symbol,
    asset_class: "crypto",
    side,
    qty: String(qty),
    type: "market",
    time_in_force: "gtc",
    position_effect: positionEffect,
  };
}

// ---------- one cycle ----------

async function cycle(state) {
  const now = new Date();
  const dayUtc = now.toISOString().slice(0, 10);

  if (OFFLINE) {
    log("offline_cycle", {
      note: "BOT_OFFLINE=1: no market data fetched, no orders. " +
        (LIVE ? "Live prerequisites present." : `Dry-run; missing for live: ${guard.problems.join("; ")}`),
    });
    return;
  }

  const market = await marketSnapshot();
  for (const coin of CONFIG.coins) {
    const m = market[coin];
    log("signal", {
      coin,
      price: m.price,
      side: m.decision.side,
      reasons: m.decision.reasons,
      fundingPerHour: m.input.fundingPerHour,
    });
  }

  // Equity + positions: venue is authoritative when live; dry-run assumes a
  // flat paper account (PAPER_EQUITY overrides the $100k default).
  let equity = Number(process.env.PAPER_EQUITY || 100000);
  let positions = []; // {symbol, coin, side, qtyAbs, qtyRaw, entryPrice, notional, profitUsd}
  let instruments = null;

  if (LIVE) {
    const apiKey = predictedApiKey(process.env);
    instruments = await fetchPerpInstruments(apiKey);
    const whitelist = CONFIG.coins.map((c) => CONFIG.symbolFor(c));
    const unconfirmed = whitelist.filter((s) => !instruments.has(s));
    if (unconfirmed.length > 0) {
      log("halt_unconfirmed_symbols", { unconfirmed });
      return; // never order a symbol the venue has not confirmed as perp
    }
    const account = await fetchAccount(apiKey);
    equity = Number(account.equity);
    const venuePositions = await fetchPositions(apiKey);
    for (const p of venuePositions) {
      const qty = Number(p.qty);
      if (!qty) continue;
      if (!whitelist.includes(p.symbol)) {
        log("halt_foreign_position", { symbol: p.symbol, qty: p.qty });
        return; // out-of-class risk: human must look before we trade
      }
      const coin = CONFIG.coins.find((c) => CONFIG.symbolFor(c) === p.symbol);
      const price = market[coin].price;
      const side = qty > 0 ? "long" : "short";
      positions.push({
        symbol: p.symbol,
        coin,
        side,
        qtyAbs: Math.abs(qty),
        qtyRaw: String(Math.abs(qty)),
        entryPrice: Number(p.avg_cost),
        notional: Math.abs(qty) * price,
        profitUsd:
          p.unrealized_pnl != null
            ? Number(p.unrealized_pnl)
            : Math.abs(qty) * (price - Number(p.avg_cost)) * (side === "long" ? 1 : -1),
      });
      // Reconcile metadata: venue wins, missing meta is rebuilt from venue.
      if (!state.positionsMeta[p.symbol]) {
        state.positionsMeta[p.symbol] = {
          side,
          entryPrice: Number(p.avg_cost),
          openedAt: now.toISOString(),
          tranches: 1,
          peakProfitUsd: 0,
          fundingAdverseSince: null,
          reducedHalfDay: null,
        };
      }
    }
    for (const symbol of Object.keys(state.positionsMeta)) {
      if (!positions.some((p) => p.symbol === symbol)) delete state.positionsMeta[symbol];
    }
  }

  // Day rollover (UTC splits are what the scorer uses).
  if (state.dayUtc !== dayUtc) {
    state.dayUtc = dayUtc;
    state.dayOpenEquity = equity;
    state.roundTripsToday = 0;
  }
  if (state.dayOpenEquity == null) state.dayOpenEquity = equity;
  state.peakEquity = Math.max(state.peakEquity ?? equity, equity);

  const gates = riskGates({
    now,
    equity,
    dayOpenEquity: state.dayOpenEquity,
    peakEquity: state.peakEquity,
    roundTripsToday: state.roundTripsToday,
    roundTripsTotal: state.roundTripsTotal,
    halted: state.halted,
  });
  if (gates.halted) state.halted = true;
  log("risk_gates", { equity, ...gates });

  const closePosition = async (pos, fraction, reason) => {
    const qty =
      fraction >= 1 ? pos.qtyRaw : String(Number((pos.qtyAbs * fraction).toFixed(10)));
    const side = pos.side === "long" ? "sell" : "buy";
    const { filledQty } = await sendOrder(
      state,
      marketOrder(pos.symbol, side, qty, "close"),
      `close ${pos.symbol} x${fraction}: ${reason}`
    );
    if (LIVE && fraction >= 1 && filledQty > 0) {
      state.roundTripsToday += 1;
      state.roundTripsTotal += 1;
      delete state.positionsMeta[pos.symbol];
    }
    return filledQty;
  };

  // Portfolio-level exits first.
  if (gates.flatAll) {
    for (const pos of positions) await closePosition(pos, 1, gates.reasons.join(", "));
    positions = [];
  } else if (gates.reduceHalf) {
    for (const pos of positions) {
      const meta = state.positionsMeta[pos.symbol];
      if (meta && meta.reducedHalfDay !== dayUtc) {
        await closePosition(pos, 0.5, "daily profit lock: reduce half");
        meta.reducedHalfDay = dayUtc;
        pos.qtyAbs /= 2;
        pos.qtyRaw = String(pos.qtyAbs);
        pos.notional /= 2;
      }
    }
  }

  // Per-position exits: stops, trailing locks, funding, signal flip.
  const stillOpen = [];
  for (const pos of positions) {
    const meta = state.positionsMeta[pos.symbol] ?? { peakProfitUsd: pos.profitUsd, openedAt: now.toISOString(), tranches: 1 };
    meta.peakProfitUsd = Math.max(meta.peakProfitUsd ?? 0, pos.profitUsd);
    state.positionsMeta[pos.symbol] = meta;

    const m = market[pos.coin];
    let exitReason = null;
    const stop = positionExit({
      side: pos.side,
      entryPrice: pos.entryPrice,
      price: m.price,
      equity,
      profitUsd: pos.profitUsd,
      peakProfitUsd: meta.peakProfitUsd,
    });
    if (stop.exit) exitReason = stop.reasons.join(", ");

    if (!exitReason && fundingExit(pos.side, m.input.fundingPerHour)) {
      meta.fundingAdverseSince ??= now.toISOString();
      if (now - Date.parse(meta.fundingAdverseSince) >= 3 * 60 * 60 * 1000) {
        exitReason = "funding adverse >0.03%/h for 3h";
      }
    } else {
      meta.fundingAdverseSince = null;
    }

    if (!exitReason) {
      const heldMs = now - Date.parse(meta.openedAt);
      if (m.decision.side !== "flat" && m.decision.side !== pos.side) {
        exitReason = "signal flipped against position";
      } else if (m.decision.side === "flat" && heldMs >= CONFIG.secondTrancheMinHoldMs) {
        exitReason = "trend gone (flat signal after >=6h)";
      }
    }

    if (exitReason) {
      await closePosition(pos, 1, exitReason);
    } else {
      stillOpen.push(pos);
    }
  }
  positions = stillOpen;

  // Entries / second tranches.
  if (!gates.noNewEntries && !gates.flatAll) {
    let grossNotional = positions.reduce((sum, p) => sum + p.notional, 0);
    for (const coin of CONFIG.coins) {
      const m = market[coin];
      if (m.decision.side === "flat") continue;
      const existing = positions.find((p) => p.coin === coin);
      if (existing && existing.side !== m.decision.side) continue;

      if (existing) {
        const meta = state.positionsMeta[existing.symbol];
        const heldMs = now - Date.parse(meta.openedAt);
        if (meta.tranches >= 2 || heldMs < CONFIG.secondTrancheMinHoldMs || existing.profitUsd <= 0) {
          continue; // second tranche only after >=6h in profit, trend intact
        }
      }

      const notional = trancheNotional({
        equity,
        assetNotional: existing?.notional ?? 0,
        grossNotional,
        openPositions: positions.length,
        isNewAsset: !existing,
      });
      if (notional <= 0) continue;

      let qty = notional / m.price;
      if (LIVE) {
        const inst = instruments.get(m.symbol);
        qty = roundQtyDown(qty, inst.qty_increment);
        if (qty < Number(inst.min_qty)) {
          log("skip_below_min_qty", { symbol: m.symbol, qty, min_qty: inst.min_qty });
          continue;
        }
      }
      const side = m.decision.side === "long" ? "buy" : "sell";
      const { filledQty } = await sendOrder(
        state,
        marketOrder(m.symbol, side, Number(qty.toFixed(10)), "open"),
        `${existing ? "add tranche" : "open"} ${m.decision.side} ${m.symbol} ~$${notional.toFixed(0)}`
      );
      grossNotional += notional; // count intended exposure within this cycle
      if (LIVE && filledQty > 0) {
        if (existing) {
          state.positionsMeta[existing.symbol].tranches += 1;
        } else {
          state.positionsMeta[m.symbol] = {
            side: m.decision.side,
            entryPrice: m.price,
            openedAt: now.toISOString(),
            tranches: 1,
            peakProfitUsd: 0,
            fundingAdverseSince: null,
            reducedHalfDay: null,
          };
          positions.push({ symbol: m.symbol, coin, side: m.decision.side, qtyAbs: filledQty, qtyRaw: String(filledQty), entryPrice: m.price, notional, profitUsd: 0 });
        }
      }
    }
  }

  if (LIVE) saveState(state);
  log("cycle_done", {
    equity,
    openPositions: positions.map((p) => p.symbol),
    fillsTagged: state.fillsTagged,
    roundTripsToday: state.roundTripsToday,
    roundTripsTotal: state.roundTripsTotal,
    dryRun: !LIVE,
  });
}

// ---------- main ----------

async function main() {
  if (!acquireLock()) {
    console.error("[bot] another instance holds the lock; exiting");
    process.exit(3);
  }
  try {
    const state = loadState();
    log("start", {
      mode: LIVE ? "live" : "dry-run",
      once: ONCE,
      offline: OFFLINE,
      statePath: STATE_PATH,
      missingForLive: LIVE ? [] : guard.problems,
    });
    await cycle(state);
    while (!ONCE) {
      await new Promise((r) => setTimeout(r, CYCLE_MS));
      await cycle(state);
    }
  } finally {
    releaseLock();
  }
}

main().catch((err) => {
  log("fatal", { error: String(err?.message ?? err) });
  releaseLock();
  process.exit(1);
});
