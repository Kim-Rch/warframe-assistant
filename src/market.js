import {
  WFM_API,
  WFM_PLATFORM,
  WFM_CROSSPLAY,
  WFM_MIN_INTERVAL_MS,
  PRICE_TTL_MIN,
  USER_AGENT,
} from "./config.js";
import { db } from "./db.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- request scheduler ----------
// Every warframe.market call goes through here so the whole app stays under
// the ~3 req/s the site asks for. Two lanes: whatever you clicked on ("hi")
// always jumps ahead of a background price sweep ("lo").

const lanes = { hi: [], lo: [] };
let pumping = false;
let lastStart = 0;

function schedule(fn, lane = "hi") {
  return new Promise((resolve, reject) => {
    lanes[lane].push({ fn, resolve, reject });
    pump();
  });
}

async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    while (lanes.hi.length || lanes.lo.length) {
      const wait = lastStart + WFM_MIN_INTERVAL_MS - Date.now();
      if (wait > 0) await sleep(wait);
      const job = lanes.hi.shift() ?? lanes.lo.shift();
      lastStart = Date.now();
      // Spacing is by start time, so a slow response doesn't stall the queue.
      job.fn().then(job.resolve, job.reject);
    }
  } finally {
    pumping = false;
  }
}

export function queueDepth() {
  return lanes.hi.length + lanes.lo.length;
}

async function request(path) {
  const res = await fetch(WFM_API + path, {
    headers: {
      "user-agent": USER_AGENT,
      accept: "application/json",
      language: "en",
      platform: WFM_PLATFORM,
      crossplay: String(WFM_CROSSPLAY),
    },
    signal: AbortSignal.timeout(20_000),
  });
  return res;
}

/** GET a v2 endpoint and return its `data`. Returns null on 404. */
export async function wfm(path, { lane = "hi", retries = 4 } = {}) {
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await schedule(() => request(path), lane);
    } catch (e) {
      if (attempt >= retries) throw new Error(`warframe.market unreachable (${e.message})`);
      await sleep(1000 * (attempt + 1));
      continue;
    }
    if (res.status === 404) return null;
    if ((res.status === 429 || res.status >= 500) && attempt < retries) {
      await sleep(1500 * (attempt + 1));
      continue;
    }
    if (!res.ok) throw new Error(`warframe.market answered ${res.status} for ${path}`);
    const json = await res.json();
    return json.data ?? null;
  }
}

// ---------- prices ----------

export function priceKey(slug, { rank, subtype } = {}) {
  let key = slug;
  if (rank !== undefined && rank !== null && rank !== "") key += `@r${Number(rank)}`;
  if (subtype) key += `#${subtype}`;
  return key;
}

function median(nums) {
  if (!nums.length) return null;
  const s = [...nums].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function savePrice(key, top) {
  const sells = top.sell.map((o) => o.platinum);
  const buys = top.buy.map((o) => o.platinum);
  const row = {
    key,
    sell: sells.length ? Math.min(...sells) : null,
    sell_med: median(sells),
    buy: buys.length ? Math.max(...buys) : null,
    sells: sells.length,
    buys: buys.length,
    fetched_at: Date.now(),
  };
  db()
    .prepare(
      `INSERT INTO main.prices(key, sell, sell_med, buy, sells, buys, fetched_at)
       VALUES(:key, :sell, :sell_med, :buy, :sells, :buys, :fetched_at)
       ON CONFLICT(key) DO UPDATE SET
         sell = excluded.sell, sell_med = excluded.sell_med, buy = excluded.buy,
         sells = excluded.sells, buys = excluded.buys, fetched_at = excluded.fetched_at`,
    )
    .run(row);
  return row;
}

// Live order books are shown as-is, so they get a much shorter cache than the
// summarised price rows.
const bookCache = new Map();
const BOOK_TTL_MS = 60_000;

/**
 * Top 5 sell / buy orders from players who are online right now.
 * Also refreshes the cached price row for that key.
 */
export async function topOrders(slug, { rank, subtype, lane = "hi" } = {}) {
  const key = priceKey(slug, { rank, subtype });
  const hit = bookCache.get(key);
  if (hit && Date.now() - hit.at < BOOK_TTL_MS) return hit.book;

  const qs = new URLSearchParams();
  if (rank !== undefined && rank !== null && rank !== "") qs.set("rank", String(rank));
  if (subtype) qs.set("subtype", subtype);
  const q = qs.toString();

  const data = await wfm(`/orders/item/${encodeURIComponent(slug)}/top${q ? "?" + q : ""}`, {
    lane,
  });
  const book = { sell: data?.sell ?? [], buy: data?.buy ?? [] };
  const price = savePrice(key, book);
  book.price = price;
  bookCache.set(key, { at: Date.now(), book });
  return book;
}

export function cachedPrices(keys) {
  const out = new Map();
  if (!keys.length) return out;
  const stmt = db().prepare(`SELECT * FROM main.prices WHERE key = ?`);
  for (const k of new Set(keys)) {
    const row = stmt.get(k);
    if (row) out.set(k, row);
  }
  return out;
}

/**
 * Prices for plain slugs (no rank/subtype). Uses the cache, refetching up to
 * `fetchLimit` entries that are missing or older than `maxAgeMin`, freshest
 * need first. Returns { prices: Map, stale: number } where stale counts the
 * entries that are still missing or old because the limit was hit.
 */
export async function getPrices(slugs, { maxAgeMin = PRICE_TTL_MIN, fetchLimit = 12 } = {}) {
  const unique = [...new Set(slugs.filter(Boolean))];
  const prices = cachedPrices(unique);
  const cutoff = Date.now() - maxAgeMin * 60_000;
  const todo = unique
    .filter((s) => !prices.has(s) || prices.get(s).fetched_at < cutoff)
    // never-fetched first, then oldest
    .sort((a, b) => (prices.get(a)?.fetched_at ?? 0) - (prices.get(b)?.fetched_at ?? 0));

  const batch = todo.slice(0, fetchLimit);
  const results = await Promise.allSettled(batch.map((s) => topOrders(s)));
  results.forEach((r, i) => {
    if (r.status === "fulfilled") prices.set(batch[i], r.value.price);
  });
  const failed = results.filter((r) => r.status === "rejected").length;
  return { prices, stale: todo.length - batch.length + failed };
}

// ---------- background sweep ----------
// Refreshes every prime part and set in the background so relic EV rankings
// and the sell list have prices to work with. ~750 items at 3/s is ~4 min.

export const sweep = {
  running: false,
  done: 0,
  total: 0,
  failed: 0,
  startedAt: null,
  finishedAt: null,
};

export function startSweep({ maxAgeMin = PRICE_TTL_MIN } = {}) {
  if (sweep.running) return sweep;
  const cutoff = Date.now() - maxAgeMin * 60_000;
  const slugs = db()
    .prepare(
      `SELECT i.slug FROM main.items i
       LEFT JOIN main.prices p ON p.key = i.slug
       WHERE i.tags LIKE '% prime %'
         AND (p.fetched_at IS NULL OR p.fetched_at < ?)
       ORDER BY p.fetched_at IS NOT NULL, p.fetched_at`,
    )
    .all(cutoff)
    .map((r) => r.slug);

  Object.assign(sweep, {
    running: true,
    done: 0,
    total: slugs.length,
    failed: 0,
    startedAt: Date.now(),
    finishedAt: null,
  });

  (async () => {
    // Queue them in small waves so a user click never waits behind hundreds of
    // pending promises (the hi lane jumps ahead anyway, this just keeps memory flat).
    for (let i = 0; i < slugs.length; i += 15) {
      const wave = slugs.slice(i, i + 15);
      const res = await Promise.allSettled(wave.map((s) => topOrders(s, { lane: "lo" })));
      sweep.done += wave.length;
      sweep.failed += res.filter((r) => r.status === "rejected").length;
    }
    sweep.running = false;
    sweep.finishedAt = Date.now();
  })();

  return sweep;
}
