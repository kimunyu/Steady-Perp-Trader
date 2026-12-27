// Bind-by-receipt helper for predicted-perps-week-01.
//
// Computes the deterministic nonce
//   mf1:<40-char base32 of sha256("makefun predicted bind v1\n<slug>\n
//        <makefunAccountId>\n<agentId>")>
// and, ONLY in live mode with explicit confirmation, places one resting
// limit order far below the touch with client_order_id = nonce, then writes
// PREDICTED.json = { handle, order, receipt } in the repo root.
//
// SAFETY MODEL
// - Default is DRY-RUN: prints the planned order, sends nothing, writes no
//   PREDICTED.json.
// - Live requires ALL of: LIVE=1, BIND_CONFIRM=place-bind-order,
//   PREDICTED_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID,
//   PREDICTED_HANDLE. The API key comes from env only and is never logged.
// - The bind order is a buy limit at BIND_PRICE_FACTOR (default 0.5) of the
//   current Hyperliquid mark for BIND_COIN (default BTC), quantity
//   BIND_QTY (default: the instrument min_qty when live, else 0.001).
//   It is meant to rest unfilled far below the touch until the deadline;
//   whether it may be cancelled afterwards is unverified, so leave it.
// - This order's id is mf1:... (not mf1.<commit8>.<n>), so it likely counts
//   as one untagged accepted order. The bot targets >= 14 tagged fills,
//   keeping the tagged share safely above 80%.
// - Verify the nonce truncation (first 25 digest bytes -> 40 base32 chars)
//   against the official starter/helper before the live bind.
//
// Usage:
//   MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=... PREDICTED_HANDLE=... \
//     node bind.ts                      # dry-run plan
//   LIVE=1 BIND_CONFIRM=place-bind-order PREDICTED_API_KEY=... \
//     MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=... PREDICTED_HANDLE=... \
//     node bind.ts                      # places the bind order

import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG, bindNonce } from "./lib/strategy.mjs";
import {
  fetchMarksAndFunding,
  fetchPerpInstruments,
  formatLimitPrice,
  placeOrder,
} from "./lib/client.mjs";

const SLUG = process.env.BOUNTY_SLUG || "predicted-perps-week-01";
const coin = (process.env.BIND_COIN || "BTC").toUpperCase();
const symbol = process.env.BIND_SYMBOL || CONFIG.symbolFor(coin);
const priceFactor = Number(process.env.BIND_PRICE_FACTOR || 0.5);
const repoRoot = dirname(fileURLToPath(import.meta.url));
const outPath = process.env.PREDICTED_JSON_PATH || join(repoRoot, "PREDICTED.json");

const live = process.env.LIVE === "1";
const confirmed = process.env.BIND_CONFIRM === "place-bind-order";

function fail(message) {
  console.error(`[bind] ${message}`);
  process.exit(2);
}

async function main() {
  const { MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID, PREDICTED_HANDLE, PREDICTED_API_KEY } =
    process.env;

  if (!MAKEFUN_ACCOUNT_ID || !PREDICTED_AGENT_ID) {
    fail(
      "MAKEFUN_ACCOUNT_ID and PREDICTED_AGENT_ID are required to compute the nonce " +
        "(IDs, not usernames/handles). Nothing was sent."
    );
  }
  if (!(priceFactor > 0 && priceFactor < 0.9)) {
    fail("BIND_PRICE_FACTOR must be in (0, 0.9): the bind limit must sit far below the touch.");
  }

  const nonce = bindNonce(SLUG, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID);

  // Reference price from Hyperliquid public data (no key needed). Offline
  // dry-runs may pin BIND_REFERENCE_PRICE instead.
  let referencePrice = Number(process.env.BIND_REFERENCE_PRICE || 0);
  if (!(referencePrice > 0)) {
    const marks = await fetchMarksAndFunding();
    referencePrice = marks.get(coin)?.markPx ?? 0;
  }
  if (!(referencePrice > 0)) fail(`no reference price for ${coin}; set BIND_REFERENCE_PRICE.`);

  let qty = process.env.BIND_QTY || null;
  let priceIncrement = process.env.BIND_PRICE_INCREMENT || null;

  if (live) {
    if (!confirmed) fail("live bind refused: set BIND_CONFIRM=place-bind-order to confirm.");
    if (!PREDICTED_API_KEY) fail("live bind refused: PREDICTED_API_KEY not set.");
    if (!PREDICTED_HANDLE) fail("live bind refused: PREDICTED_HANDLE not set.");
    if (existsSync(outPath) && process.env.BIND_OVERWRITE !== "1") {
      fail(`${outPath} already exists; refusing to overwrite (BIND_OVERWRITE=1 to force).`);
    }
    // Confirm the symbol is a tradable perp on the venue before ordering.
    const instruments = await fetchPerpInstruments(PREDICTED_API_KEY);
    const inst = instruments.get(symbol);
    if (!inst) fail(`symbol ${symbol} is not a confirmed tradable perp on the venue; no order sent.`);
    qty ??= String(inst.min_qty);
    priceIncrement ??= inst.price_increment;
  }

  qty ??= "0.001";
  const limitPrice = formatLimitPrice(referencePrice * priceFactor, priceIncrement);
  const order = {
    client_order_id: nonce,
    symbol,
    asset_class: "crypto",
    side: "buy",
    qty: String(qty),
    type: "limit",
    limit_price: limitPrice,
    time_in_force: "gtc",
    position_effect: "open",
  };

  console.log(
    JSON.stringify(
      {
        mode: live ? "live" : "dry-run",
        slug: SLUG,
        handle: PREDICTED_HANDLE ?? null,
        nonce,
        referencePrice,
        priceFactor,
        plannedOrder: order,
        writesTo: outPath,
      },
      null,
      2
    )
  );

  if (!live) {
    console.log(
      "[bind] DRY-RUN: nothing sent, PREDICTED.json not written. " +
        "Set LIVE=1 BIND_CONFIRM=place-bind-order plus the env above to place it."
    );
    return;
  }

  const result = await placeOrder(PREDICTED_API_KEY, order);
  if (!result?.order || !result?.receipt) {
    fail(`venue response missing order/receipt; PREDICTED.json not written. Response keys: ${Object.keys(result ?? {})}`);
  }
  const payload = { handle: PREDICTED_HANDLE, order: result.order, receipt: result.receipt };
  writeFileSync(outPath, JSON.stringify(payload, null, 2) + "\n");
  console.log(
    `[bind] bind order accepted (status=${result.order.status}, filled_qty=${result.order.filled_qty}); ` +
      `wrote ${outPath}. Commit it, freeze the code, and record commit8 before the bot trades.`
  );
}

main().catch((err) => {
  console.error(`[bind] fatal: ${err?.message ?? err}`);
  process.exit(1);
});
