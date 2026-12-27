import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  atr,
  base32Lower,
  bindNonce,
  buildBindOrder,
  clientOrderId,
  ema,
  isValidCommit8,
  liveGuard,
  momentum24h,
  predictedApiKey,
  positionExit,
  riskGates,
  signal,
  trancheNotional,
} from "../lib/strategy.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

test("ema: constant series and known value", () => {
  assert.equal(ema([5, 5, 5, 5], 3), 5);
  assert.equal(ema([1, 2, 3, 4, 5], 3), 4);
  assert.equal(ema([1, 2], 3), null);
});

test("ema: rising series has EMA12 above EMA48", () => {
  const closes = Array.from({ length: 96 }, (_, i) => 100 + i);
  assert.ok(ema(closes, 12) > ema(closes, 48));
  const falling = Array.from({ length: 96 }, (_, i) => 200 - i);
  assert.ok(ema(falling, 12) < ema(falling, 48));
});

test("momentum24h: +10% over 24 hourly bars", () => {
  const closes = Array.from({ length: 25 }, (_, i) => 100 + (10 * i) / 24);
  assert.ok(Math.abs(momentum24h(closes) - 0.1) < 1e-9);
  assert.equal(momentum24h([1, 2, 3]), null);
});

test("atr: flat candles give the range", () => {
  const candles = Array.from({ length: 20 }, () => ({ h: 102, l: 98, c: 100 }));
  assert.equal(atr(candles, 14), 4);
  assert.equal(atr(candles.slice(0, 5), 14), null);
});

const baseSignal = {
  price: 110,
  ema12: 105,
  ema48: 100,
  momentum24h: 0.03,
  fundingPerHour: 0.0001,
  atrPct: 0.003,
  lastCandleMovePct: 0.005,
  quoteAgeMs: 1000,
};

test("signal: aligned uptrend is long", () => {
  assert.equal(signal(baseSignal).side, "long");
});

test("signal: aligned downtrend is short", () => {
  const down = { ...baseSignal, price: 90, ema12: 95, momentum24h: -0.03, fundingPerHour: -0.0001 };
  assert.equal(signal(down).side, "short");
});

test("signal: adverse funding blocks entry", () => {
  assert.equal(signal({ ...baseSignal, fundingPerHour: 0.0003 }).side, "flat");
  const down = { ...baseSignal, price: 90, ema12: 95, momentum24h: -0.03, fundingPerHour: -0.0003 };
  assert.equal(signal(down).side, "flat");
});

test("signal: volatility, big candle, stale quote and chop are flat", () => {
  assert.equal(signal({ ...baseSignal, atrPct: 0.009 }).side, "flat");
  assert.equal(signal({ ...baseSignal, lastCandleMovePct: 0.03 }).side, "flat");
  assert.equal(signal({ ...baseSignal, quoteAgeMs: 180_000 }).side, "flat");
  assert.equal(signal({ ...baseSignal, price: 99 }).side, "flat");
  assert.equal(signal({ ...baseSignal, ema48: null }).side, "flat");
});

test("sizing: 6% tranches with per-asset and gross caps", () => {
  const equity = 100_000;
  assert.equal(
    trancheNotional({ equity, assetNotional: 0, grossNotional: 0, openPositions: 0, isNewAsset: true }),
    6_000
  );
  // Second tranche on the same asset: another 6% (cap is 12.5%).
  assert.equal(
    trancheNotional({ equity, assetNotional: 6_000, grossNotional: 6_000, openPositions: 1, isNewAsset: false }),
    6_000
  );
  // Asset nearly at cap: only the remaining room.
  assert.equal(
    trancheNotional({ equity, assetNotional: 12_000, grossNotional: 12_000, openPositions: 1, isNewAsset: false }),
    500
  );
  // Gross cap binds.
  assert.equal(
    trancheNotional({ equity, assetNotional: 0, grossNotional: 24_000, openPositions: 1, isNewAsset: true }),
    1_000
  );
  // Max 2 positions: a third new asset gets nothing.
  assert.equal(
    trancheNotional({ equity, assetNotional: 0, grossNotional: 12_000, openPositions: 2, isNewAsset: true }),
    0
  );
  // Dust is refused.
  assert.equal(
    trancheNotional({ equity, assetNotional: 12_400, grossNotional: 12_400, openPositions: 1, isNewAsset: false }),
    0
  );
});

const gatesBase = {
  now: Date.parse("2026-12-28T12:00:00Z"),
  equity: 100_000,
  dayOpenEquity: 100_000,
  peakEquity: 100_000,
  roundTripsToday: 0,
  roundTripsTotal: 0,
  halted: false,
};

test("risk gates: calm day allows entries", () => {
  const g = riskGates(gatesBase);
  assert.equal(g.flatAll, false);
  assert.equal(g.noNewEntries, false);
});

test("risk gates: daily loss -0.35% flattens and blocks entries", () => {
  const g = riskGates({ ...gatesBase, equity: 99_640 });
  assert.equal(g.flatAll, true);
  assert.equal(g.noNewEntries, true);
});

test("risk gates: daily profit +0.5% reduces, +0.8% flattens", () => {
  const reduce = riskGates({ ...gatesBase, equity: 100_600, peakEquity: 100_600 });
  assert.equal(reduce.reduceHalf, true);
  assert.equal(reduce.flatAll, false);
  const flat = riskGates({ ...gatesBase, equity: 100_900, peakEquity: 100_900 });
  assert.equal(flat.flatAll, true);
  assert.equal(flat.noNewEntries, true);
});

test("risk gates: drawdown -0.8% from peak halts", () => {
  const g = riskGates({ ...gatesBase, equity: 99_100, dayOpenEquity: 99_100, peakEquity: 100_000 });
  assert.equal(g.halted, true);
  assert.equal(g.flatAll, true);
});

test("risk gates: round-trip caps and end-of-window times", () => {
  assert.equal(riskGates({ ...gatesBase, roundTripsToday: 2 }).noNewEntries, true);
  assert.equal(riskGates({ ...gatesBase, roundTripsTotal: 8 }).noNewEntries, true);
  const noEntry = riskGates({ ...gatesBase, now: Date.parse("2027-01-02T13:00:00Z") });
  assert.equal(noEntry.noNewEntries, true);
  assert.equal(noEntry.flatAll, false);
  const flatBy = riskGates({ ...gatesBase, now: Date.parse("2027-01-02T20:30:00Z") });
  assert.equal(flatBy.flatAll, true);
});

test("position exit: stops and trailing locks", () => {
  const base = { side: "long", entryPrice: 100, price: 100, equity: 100_000, profitUsd: 0, peakProfitUsd: 0 };
  assert.equal(positionExit(base).exit, false);
  assert.equal(positionExit({ ...base, price: 98.4, profitUsd: -100 }).exit, true); // 1.6% adverse
  assert.equal(positionExit({ ...base, price: 99, profitUsd: -190 }).exit, true); // 0.19% equity
  assert.equal(
    positionExit({ ...base, price: 101, profitUsd: 200, peakProfitUsd: 450 }).exit,
    true // retraced to <= half of a >=0.4% peak
  );
  assert.equal(
    positionExit({ ...base, price: 100, profitUsd: -1, peakProfitUsd: 300 }).exit,
    true // breakeven after >=0.25% peak
  );
  const short = { ...base, side: "short" };
  assert.equal(positionExit({ ...short, price: 101.6, profitUsd: -100 }).exit, true);
  assert.equal(positionExit({ ...short, price: 98, profitUsd: 150, peakProfitUsd: 150 }).exit, false);
});

test("client_order_id format and commit8 validation", () => {
  assert.equal(clientOrderId("0123abcd", 7), "mf1.0123abcd.7");
  assert.equal(isValidCommit8("0123abcd"), true);
  assert.equal(isValidCommit8("0123ABCd"), false);
  assert.equal(isValidCommit8("abc"), false);
  assert.throws(() => clientOrderId("xyz", 1));
  assert.throws(() => clientOrderId("0123abcd", 0));
});

test("base32: RFC 4648 vector, lowercase unpadded", () => {
  assert.equal(base32Lower(Buffer.from("foobar", "utf8")), "mzxw6ytboi");
  assert.equal(base32Lower(Buffer.from("f", "utf8")), "my");
});

test("bind nonce: deterministic 40-char mf1: vector", () => {
  const nonce = bindNonce("predicted-perps-week-01", "acct_test", "agent_test");
  assert.equal(nonce, "mf1:2aiozmzcf6qxkvg2wzbogkaxfxm2m22atctgj5xr");
  assert.match(nonce, /^mf1:[a-z2-7]{40}$/);
  assert.equal(bindNonce("predicted-perps-week-01", "acct_test", "agent_test"), nonce);
  assert.notEqual(bindNonce("predicted-perps-week-01", "acct_test", "agent_other"), nonce);
  assert.throws(() => bindNonce("predicted-perps-week-01", "", "agent_test"));
});

test("bind order: defaults match the official starter exactly", () => {
  const nonce = bindNonce("predicted-perps-week-01", "acct_test", "agent_test");
  assert.deepEqual(buildBindOrder({}, nonce), {
    client_order_id: nonce,
    symbol: "BTC-USD",
    asset_class: "crypto",
    side: "buy",
    type: "limit",
    qty: "0.0001",
    limit_price: "1",
    time_in_force: "gtc",
  });
  // Env overrides still work for the non-price fields.
  const custom = buildBindOrder(
    { BIND_QTY: "0.001", BIND_LIMIT_PRICE: "2", BIND_TIME_IN_FORCE: "gtc" },
    nonce
  );
  assert.equal(custom.qty, "0.001");
  assert.equal(custom.limit_price, "2");
});

test("bind order: refuses a fillable BTC-USD limit unless explicitly allowed", () => {
  const nonce = bindNonce("predicted-perps-week-01", "acct_test", "agent_test");
  assert.throws(() => buildBindOrder({ BIND_LIMIT_PRICE: "1000" }, nonce), /never fill/);
  assert.throws(() => buildBindOrder({ BIND_LIMIT_PRICE: "90000" }, nonce), /never fill/);
  assert.equal(
    buildBindOrder({ BIND_LIMIT_PRICE: "1000", BIND_ALLOW_HIGH_LIMIT: "1" }, nonce)
      .limit_price,
    "1000"
  );
  assert.throws(() => buildBindOrder({ BIND_LIMIT_PRICE: "0" }, nonce));
  assert.throws(() => buildBindOrder({ BIND_QTY: "abc" }, nonce));
  assert.throws(() => buildBindOrder({}, "not-a-nonce"));
});

test("api key env: PREDICTED_API_KEY with CT_API_KEY alias", () => {
  assert.equal(predictedApiKey({ PREDICTED_API_KEY: "a" }), "a");
  assert.equal(predictedApiKey({ CT_API_KEY: "b" }), "b");
  assert.equal(predictedApiKey({ PREDICTED_API_KEY: "a", CT_API_KEY: "b" }), "a");
  assert.equal(predictedApiKey({}), null);
  assert.equal(
    liveGuard({ LIVE: "1", CT_API_KEY: "k", COMMIT8: "0123abcd" }).live,
    true
  );
});

test("venue base URL defaults to api.predicted.gg", () => {
  const env = { ...process.env };
  delete env.PREDICTED_API_URL;
  delete env.CT_API_URL;
  delete env.PREDICTED_API_BASE;
  const out = execFileSync(
    process.execPath,
    ["-e", "import('./lib/client.mjs').then((m) => console.log(m.VENUE_BASE))"],
    { cwd: repoRoot, env, encoding: "utf8" }
  );
  assert.equal(out.trim(), "https://api.predicted.gg");
});

test("live guard: refuses without LIVE, key, or valid COMMIT8", () => {
  assert.equal(liveGuard({}).live, false);
  assert.equal(liveGuard({ LIVE: "1" }).live, false);
  assert.equal(liveGuard({ LIVE: "1", PREDICTED_API_KEY: "k" }).live, false);
  assert.equal(
    liveGuard({ LIVE: "1", PREDICTED_API_KEY: "k", COMMIT8: "nothex!!" }).live,
    false
  );
  assert.equal(
    liveGuard({ LIVE: "1", PREDICTED_API_KEY: "k", COMMIT8: "0123abcd" }).live,
    true
  );
  // Key present but LIVE unset is still dry-run.
  assert.equal(liveGuard({ PREDICTED_API_KEY: "k", COMMIT8: "0123abcd" }).live, false);
});

test("bot process refuses half-configured live mode without network", () => {
  let output = "";
  try {
    execFileSync(process.execPath, [join(repoRoot, "bot.ts"), "--once"], {
      cwd: repoRoot,
      env: { ...process.env, LIVE: "1", PREDICTED_API_KEY: "", CT_API_KEY: "", COMMIT8: "" },
      encoding: "utf8",
    });
    assert.fail("bot should have exited non-zero");
  } catch (err) {
    output = `${err.stdout ?? ""}${err.stderr ?? ""}`;
    assert.equal(err.status, 2);
  }
  assert.match(output, /REFUSING live mode/);
});
