// HTTP helpers for predicted.gg (venue) and Hyperliquid (public market data).
// No external dependencies: Node 22+ global fetch only.
// The API key is read by callers from the environment and passed in here;
// it is never logged by this module.

// Venue base URL, matching the official starter: api.predicted.gg by
// default, overridable via PREDICTED_API_URL / CT_API_URL (starter names)
// or PREDICTED_API_BASE (earlier alias kept for compatibility).
export const VENUE_BASE = (
  process.env.PREDICTED_API_URL ||
  process.env.CT_API_URL ||
  process.env.PREDICTED_API_BASE ||
  "https://api.predicted.gg"
).replace(/\/+$/, "");
export const HYPERLIQUID_INFO = "https://api.hyperliquid.xyz/info";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchJson(url, options = {}, { retries = 2 } = {}) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const res = await fetch(url, options);
    const text = await res.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = { raw: text.slice(0, 500) };
    }
    if (res.ok) return body;
    // Honour Retry-After on 429/503 exactly as the venue docs require.
    if ((res.status === 429 || res.status === 503) && attempt < retries) {
      const retryAfter = Number(res.headers.get("retry-after"));
      const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 2000;
      await sleep(Math.min(waitMs, 60_000));
      continue;
    }
    const message = body?.message || body?.error || res.statusText;
    lastError = new Error(`HTTP ${res.status} ${url}: ${message}`);
    lastError.status = res.status;
    lastError.body = body;
    throw lastError;
  }
  throw lastError;
}

function venueHeaders(apiKey) {
  return {
    "content-type": "application/json",
    accept: "application/json",
    ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
  };
}

export async function venueGet(path, apiKey) {
  return fetchJson(`${VENUE_BASE}${path}`, { headers: venueHeaders(apiKey) });
}

export async function venuePost(path, apiKey, payload) {
  return fetchJson(`${VENUE_BASE}${path}`, {
    method: "POST",
    headers: venueHeaders(apiKey),
    body: JSON.stringify(payload),
  });
}

/**
 * Fetch the venue instrument list and return a Map of confirmed tradable
 * perpetual symbols. Only symbols the venue itself lists as perp + tradable
 * may ever be ordered; anything else is refused by the caller.
 */
export async function fetchPerpInstruments(apiKey) {
  const page = await venueGet("/v1/instruments?instrument_type=perp&limit=500", apiKey);
  const items = page?.items ?? page?.instruments ?? (Array.isArray(page) ? page : []);
  const confirmed = new Map();
  for (const inst of items) {
    if (!inst?.symbol) continue;
    const isPerp = inst.instrument_type === "perp" || inst.symbol.includes("-PERP.");
    if (isPerp && inst.tradable !== false) confirmed.set(inst.symbol, inst);
  }
  return confirmed;
}

export async function fetchAccount(apiKey) {
  return venueGet("/v1/account", apiKey);
}

export async function fetchPositions(apiKey) {
  const page = await venueGet("/v1/positions", apiKey);
  return page?.items ?? (Array.isArray(page) ? page : []);
}

export async function placeOrder(apiKey, order) {
  // OrderRequest per predicted.gg OpenAPI: decimal strings for qty/prices,
  // client_order_id is the idempotency key (safe to retry with the same id).
  return venuePost("/v1/orders", apiKey, order);
}

// ---------- Hyperliquid public market data (no key) ----------

async function hyperliquidInfo(payload) {
  return fetchJson(HYPERLIQUID_INFO, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
}

/** Hourly candles for the last `hours`, oldest first: [{t,o,h,l,c,v}]. */
export async function fetchCandles(coin, hours = 96) {
  const endTime = Date.now();
  const startTime = endTime - hours * 60 * 60 * 1000;
  const rows = await hyperliquidInfo({
    type: "candleSnapshot",
    req: { coin, interval: "1h", startTime, endTime },
  });
  if (!Array.isArray(rows)) throw new Error(`unexpected candle response for ${coin}`);
  return rows.map((r) => ({
    t: r.t,
    o: Number(r.o),
    h: Number(r.h),
    l: Number(r.l),
    c: Number(r.c),
    v: Number(r.v),
  }));
}

/**
 * Mark price + hourly funding per coin from metaAndAssetCtxs.
 * Returns Map coin -> { markPx, midPx, fundingPerHour }.
 */
export async function fetchMarksAndFunding() {
  const [meta, ctxs] = await hyperliquidInfo({ type: "metaAndAssetCtxs" });
  const universe = meta?.universe ?? [];
  const out = new Map();
  universe.forEach((asset, i) => {
    const ctx = ctxs?.[i];
    if (!asset?.name || !ctx) return;
    out.set(asset.name, {
      markPx: Number(ctx.markPx),
      midPx: Number(ctx.midPx),
      fundingPerHour: Number(ctx.funding),
    });
  });
  return out;
}

/** Round a quantity down to the instrument's qty_increment (decimal string). */
export function roundQtyDown(qty, increment) {
  const inc = Number(increment);
  if (!(inc > 0)) return qty;
  const steps = Math.floor(qty / inc + 1e-9);
  const rounded = steps * inc;
  // Trim float noise while keeping enough precision for small increments.
  return Number(rounded.toFixed(10));
}

/**
 * Format a limit price for a Hyperliquid perp: multiple of price_increment
 * and at most five significant figures (or a whole number), per venue docs.
 */
export function formatLimitPrice(price, increment) {
  const inc = Number(increment);
  let p = price;
  if (p >= 100000) p = Math.floor(p);
  else {
    // Truncate (never round up) to five significant figures.
    const digits = Math.floor(Math.log10(p)) + 1;
    const scale = 10 ** (digits - 5);
    p = Math.floor(p / scale) * scale;
  }
  if (inc > 0) p = Math.floor(p / inc) * inc;
  return String(Number(p.toFixed(10)));
}
