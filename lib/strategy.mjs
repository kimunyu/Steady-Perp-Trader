// Pure strategy logic for the predicted-perps-week-01 entry.
// No network, no secrets, no I/O: everything here is unit-testable.
// Thresholds follow the conservative design in STRATEGY.md (MPPM gamma=10:
// small, steady daily returns beat large swings).

import { createHash } from "node:crypto";

export const CONFIG = Object.freeze({
  coins: ["BTC", "ETH", "SOL"],
  symbolFor: (coin) => `${coin}-PERP.HYPERLIQUID`,
  tranchePct: 0.06, // first tranche 6% of equity, second tranche another 6%
  maxAssetPct: 0.125, // per-asset cap 12.5% of equity
  maxGrossPct: 0.25, // gross notional cap 25% of equity
  maxPositions: 2,
  fundingAdversePerHour: 0.0002, // 0.02%/hour against the position blocks entry
  fundingExitPerHour: 0.0003, // 0.03%/hour against a held position: exit review
  maxAtrPct: 0.008, // ATR14 (1h) above 0.8% of price: no entry
  maxLastCandleMovePct: 0.025, // last 1h candle moved > 2.5%: no entry
  maxQuoteAgeMs: 120_000, // stale quote > 2 minutes: no entry
  stopUnderlyingPct: 0.015, // stop if underlying moves 1.5% against entry
  stopEquityPct: 0.0018, // ... or position loss reaches 0.18% of equity
  breakevenProfitPct: 0.0025, // peak profit >= 0.25% equity: stop to breakeven
  lockProfitPct: 0.004, // peak profit >= 0.4% equity: lock at least half
  dailyLossPct: 0.0035, // -0.35% on the UTC day: flat, no new entries that day
  dailyProfitReducePct: 0.005, // +0.5% on the day: halve positions, tighten
  dailyProfitFlatPct: 0.008, // +0.8% on the day: flat for the day
  maxDrawdownPct: 0.008, // -0.8% from peak equity: halt for the window
  maxRoundTripsPerDay: 2,
  maxRoundTripsTotal: 8,
  secondTrancheMinHoldMs: 6 * 60 * 60 * 1000, // add only after >= 6h in profit
  noNewEntryAfter: "2027-01-02T12:00:00Z",
  flatBy: "2027-01-02T20:00:00Z",
  deadline: "2027-01-02T23:48:00Z",
});

// ---------- indicators ----------

/** Exponential moving average of the last value; null if not enough data. */
export function ema(values, period) {
  if (!Array.isArray(values) || values.length < period || period < 1) return null;
  const k = 2 / (period + 1);
  let seed = 0;
  for (let i = 0; i < period; i++) seed += values[i];
  let out = seed / period;
  for (let i = period; i < values.length; i++) out = values[i] * k + out * (1 - k);
  return out;
}

/** 24h momentum from hourly closes: last close vs the close 24 bars earlier. */
export function momentum24h(closes) {
  if (!Array.isArray(closes) || closes.length < 25) return null;
  const then = closes[closes.length - 25];
  const now = closes[closes.length - 1];
  if (!(then > 0)) return null;
  return now / then - 1;
}

/** ATR(period) over hourly candles [{h, l, c}]; null if not enough data. */
export function atr(candles, period = 14) {
  if (!Array.isArray(candles) || candles.length < period + 1) return null;
  const trs = [];
  for (let i = 1; i < candles.length; i++) {
    const { h, l } = candles[i];
    const prevClose = candles[i - 1].c;
    trs.push(Math.max(h - l, Math.abs(h - prevClose), Math.abs(l - prevClose)));
  }
  const recent = trs.slice(-period);
  return recent.reduce((a, b) => a + b, 0) / recent.length;
}

// ---------- signal ----------

/**
 * Decide long / short / flat for one coin.
 * input: { price, ema12, ema48, momentum24h, fundingPerHour, atrPct,
 *          lastCandleMovePct, quoteAgeMs }
 * fundingPerHour is the venue/Hyperliquid hourly funding rate as a fraction
 * (positive = longs pay shorts).
 */
export function signal(input) {
  const reasons = [];
  const { price, ema12, ema48, fundingPerHour } = input;
  const mom = input.momentum24h;
  if (!(price > 0) || ema12 == null || ema48 == null || mom == null) {
    return { side: "flat", reasons: ["insufficient data"] };
  }
  if (input.quoteAgeMs != null && input.quoteAgeMs > CONFIG.maxQuoteAgeMs) {
    return { side: "flat", reasons: ["stale quote"] };
  }
  if (input.atrPct != null && input.atrPct > CONFIG.maxAtrPct) {
    return { side: "flat", reasons: ["volatility too high (ATR)"] };
  }
  if (
    input.lastCandleMovePct != null &&
    Math.abs(input.lastCandleMovePct) > CONFIG.maxLastCandleMovePct
  ) {
    return { side: "flat", reasons: ["last candle moved too much"] };
  }

  const funding = fundingPerHour ?? 0;
  const longOk =
    price > ema48 && ema12 > ema48 && mom > 0 && funding <= CONFIG.fundingAdversePerHour;
  const shortOk =
    price < ema48 && ema12 < ema48 && mom < 0 && funding >= -CONFIG.fundingAdversePerHour;

  if (longOk) {
    reasons.push("price>EMA48", "EMA12>EMA48", "momentum24h>0", "funding ok");
    return { side: "long", reasons };
  }
  if (shortOk) {
    reasons.push("price<EMA48", "EMA12<EMA48", "momentum24h<0", "funding ok");
    return { side: "short", reasons };
  }
  if (price > ema48 && ema12 > ema48 && mom > 0) reasons.push("long trend but funding adverse");
  else if (price < ema48 && ema12 < ema48 && mom < 0)
    reasons.push("short trend but funding adverse");
  else reasons.push("no trend alignment");
  return { side: "flat", reasons };
}

// ---------- sizing ----------

/**
 * Notional (USD) for the next tranche on one asset, honouring the per-asset
 * and gross caps and the max-positions rule. Returns 0 when no tranche fits.
 * input: { equity, assetNotional, grossNotional, openPositions, isNewAsset }
 */
export function trancheNotional(input) {
  const { equity, assetNotional = 0, grossNotional = 0, openPositions = 0, isNewAsset } = input;
  if (!(equity > 0)) return 0;
  if (isNewAsset && openPositions >= CONFIG.maxPositions) return 0;
  const want = CONFIG.tranchePct * equity;
  const assetRoom = CONFIG.maxAssetPct * equity - Math.abs(assetNotional);
  const grossRoom = CONFIG.maxGrossPct * equity - Math.abs(grossNotional);
  const notional = Math.min(want, assetRoom, grossRoom);
  // Ignore dust tranches (< 0.5% of equity): fees would eat them.
  return notional >= 0.005 * equity ? notional : 0;
}

// ---------- portfolio-level risk gates ----------

/**
 * Daily / window risk gates.
 * input: { now (Date|ms), equity, dayOpenEquity, peakEquity,
 *          roundTripsToday, roundTripsTotal, halted }
 * returns flags the bot must honour before any new entry.
 */
export function riskGates(input) {
  const now = input.now instanceof Date ? input.now.getTime() : input.now;
  const { equity, dayOpenEquity, peakEquity } = input;
  const dayPnlPct = dayOpenEquity > 0 ? equity / dayOpenEquity - 1 : 0;
  const drawdownPct = peakEquity > 0 ? equity / peakEquity - 1 : 0;
  const reasons = [];

  const flatBy = Date.parse(CONFIG.flatBy);
  const noEntryAfter = Date.parse(CONFIG.noNewEntryAfter);

  let flatAll = false;
  let noNewEntries = false;
  let reduceHalf = false;
  let halted = Boolean(input.halted);

  if (now >= flatBy) {
    flatAll = true;
    noNewEntries = true;
    reasons.push("flat-by time reached");
  } else if (now >= noEntryAfter) {
    noNewEntries = true;
    reasons.push("no new entries after 2027-01-02T12:00Z");
  }
  if (dayPnlPct <= -CONFIG.dailyLossPct) {
    flatAll = true;
    noNewEntries = true;
    reasons.push("daily loss limit hit");
  }
  if (dayPnlPct >= CONFIG.dailyProfitFlatPct) {
    flatAll = true;
    noNewEntries = true;
    reasons.push("daily profit lock (flat)");
  } else if (dayPnlPct >= CONFIG.dailyProfitReducePct) {
    reduceHalf = true;
    reasons.push("daily profit lock (reduce half)");
  }
  if (drawdownPct <= -CONFIG.maxDrawdownPct) {
    flatAll = true;
    noNewEntries = true;
    halted = true;
    reasons.push("max drawdown halt");
  }
  if ((input.roundTripsToday ?? 0) >= CONFIG.maxRoundTripsPerDay) {
    noNewEntries = true;
    reasons.push("daily round-trip cap");
  }
  if ((input.roundTripsTotal ?? 0) >= CONFIG.maxRoundTripsTotal) {
    noNewEntries = true;
    reasons.push("total round-trip cap");
  }
  if (halted) noNewEntries = true;

  return { flatAll, noNewEntries, reduceHalf, halted, dayPnlPct, drawdownPct, reasons };
}

// ---------- per-position exit ----------

/**
 * Should this position be closed now?
 * input: { side: 'long'|'short', entryPrice, price, equity,
 *          profitUsd, peakProfitUsd }
 * profitUsd is signed unrealised PnL of the position.
 */
export function positionExit(input) {
  const { side, entryPrice, price, equity, profitUsd, peakProfitUsd = profitUsd } = input;
  if (!(entryPrice > 0) || !(price > 0) || !(equity > 0)) {
    return { exit: false, reasons: ["insufficient data"] };
  }
  const move = price / entryPrice - 1;
  const adverseMove = side === "long" ? -move : move;
  if (adverseMove >= CONFIG.stopUnderlyingPct) {
    return { exit: true, reasons: ["underlying stop 1.5%"] };
  }
  if (profitUsd <= -CONFIG.stopEquityPct * equity) {
    return { exit: true, reasons: ["equity stop 0.18%"] };
  }
  if (peakProfitUsd >= CONFIG.lockProfitPct * equity && profitUsd <= peakProfitUsd / 2) {
    return { exit: true, reasons: ["profit lock: retraced to half of peak"] };
  }
  if (peakProfitUsd >= CONFIG.breakevenProfitPct * equity && profitUsd <= 0) {
    return { exit: true, reasons: ["breakeven stop after +0.25% equity peak"] };
  }
  return { exit: false, reasons: [] };
}

/** Funding has turned against a held position beyond the exit threshold. */
export function fundingExit(side, fundingPerHour) {
  if (fundingPerHour == null) return false;
  return side === "long"
    ? fundingPerHour > CONFIG.fundingExitPerHour
    : fundingPerHour < -CONFIG.fundingExitPerHour;
}

// ---------- order ids & bind nonce ----------

export function isValidCommit8(commit8) {
  return typeof commit8 === "string" && /^[0-9a-f]{8}$/.test(commit8);
}

/** Race order tag: mf1.<commit8>.<seq>. Throws on a bad commit8/seq. */
export function clientOrderId(commit8, seq) {
  if (!isValidCommit8(commit8)) throw new Error("COMMIT8 must be 8 lowercase hex chars");
  if (!Number.isInteger(seq) || seq < 1) throw new Error("seq must be a positive integer");
  return `mf1.${commit8}.${seq}`;
}

const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/** RFC 4648 base32, lowercase, unpadded. */
export function base32Lower(bytes) {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/**
 * Deterministic bind nonce, exactly as the official starter computes it:
 *   "mf1:" + lowercase_unpadded_rfc4648_base32(
 *     sha256("makefun predicted bind v1\n<slug>\n<makefunAccountId>\n<agentId>")
 *   ).slice(0, 40)
 * 40 base32 chars encode 25 bytes, so encoding the first 25 digest bytes
 * gives the identical string.
 */
export function bindNonce(slug, makefunAccountId, agentId) {
  if (!slug || !makefunAccountId || !agentId) {
    throw new Error("slug, makefunAccountId and agentId are all required");
  }
  const digest = createHash("sha256")
    .update(`makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`, "utf8")
    .digest();
  return `mf1:${base32Lower(digest.subarray(0, 25))}`;
}

const DECIMAL_RE = /^[0-9]+(\.[0-9]+)?$/;

/**
 * Bind order parameters, defaulting exactly to the official starter:
 * one far-below-touch resting BTC-USD limit buy (asset_class "crypto",
 * qty "0.0001", limit_price "1", time_in_force "gtc") carrying the bind
 * nonce as client_order_id. At a $1 limit it never fills, so it adds no
 * fill and no out-of-class fill to the record. Env overrides are allowed,
 * but a BTC-USD limit at or above 1000 is refused unless the operator
 * explicitly sets BIND_ALLOW_HIGH_LIMIT=1, so a typo can never turn the
 * bind into a fillable order.
 */
export function buildBindOrder(env, nonce) {
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce ?? "")) {
    throw new Error("bind nonce must match mf1:<40 base32 chars>");
  }
  const symbol = env.BIND_SYMBOL?.trim() || "BTC-USD";
  const assetClass = env.BIND_ASSET_CLASS?.trim() || "crypto";
  const qty = env.BIND_QTY?.trim() || "0.0001";
  const limitPrice = env.BIND_LIMIT_PRICE?.trim() || "1";
  const timeInForce = env.BIND_TIME_IN_FORCE?.trim() || "gtc";
  if (!DECIMAL_RE.test(qty) || Number(qty) <= 0) {
    throw new Error("BIND_QTY must be a positive decimal string");
  }
  if (!DECIMAL_RE.test(limitPrice) || Number(limitPrice) <= 0) {
    throw new Error("BIND_LIMIT_PRICE must be a positive decimal string");
  }
  if (
    symbol === "BTC-USD" &&
    Number(limitPrice) >= 1000 &&
    env.BIND_ALLOW_HIGH_LIMIT !== "1"
  ) {
    throw new Error(
      "refusing BTC-USD bind limit_price >= 1000: the bind order must rest " +
        "far below the touch and never fill (set BIND_ALLOW_HIGH_LIMIT=1 " +
        "only if you really mean it)"
    );
  }
  return {
    client_order_id: nonce,
    symbol,
    asset_class: assetClass,
    side: "buy",
    type: "limit",
    qty,
    limit_price: limitPrice,
    time_in_force: timeInForce,
  };
}

/** API key from env: PREDICTED_API_KEY, or the starter's CT_API_KEY alias. */
export function predictedApiKey(env) {
  return env.PREDICTED_API_KEY?.trim() || env.CT_API_KEY?.trim() || null;
}

// ---------- live-mode guard ----------

/**
 * Live trading is refused unless every prerequisite is present. Pure and
 * testable: pass the env-like object in.
 */
export function liveGuard(env) {
  const problems = [];
  if (env.LIVE !== "1") problems.push("LIVE=1 not set (dry-run)");
  if (!predictedApiKey(env)) {
    problems.push("PREDICTED_API_KEY (or CT_API_KEY) not set");
  }
  if (!isValidCommit8(env.COMMIT8 ?? "")) {
    problems.push("COMMIT8 missing or not 8 lowercase hex chars");
  }
  return { live: problems.length === 0, problems };
}
