import { db, tx } from "./db.js";
import { getPrices, cachedPrices, topOrders } from "./market.js";

export const REFINEMENTS = ["Intact", "Exceptional", "Flawless", "Radiant"];
const RARITY_ORDER = { Common: 0, Uncommon: 1, Rare: 2 };

// ---------- helpers ----------

const escLike = (s) => s.replace(/[\\%_]/g, (m) => "\\" + m);
const words = (q) =>
  String(q ?? "")
    .toLowerCase()
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 6);

/** `col LIKE %w1% AND col LIKE %w2% ...` so "sar chas" finds "Saryn Prime Chassis". */
function likeAll(col, ws) {
  return {
    sql: ws.map(() => `${col} LIKE ? ESCAPE '\\'`).join(" AND "),
    params: ws.map((w) => `%${escLike(w)}%`),
  };
}

function itemOut(r) {
  if (!r) return null;
  return {
    slug: r.slug,
    name: r.name,
    tags: r.tags.trim().split(" ").filter(Boolean),
    ducats: r.ducats,
    maxRank: r.max_rank,
    subtypes: r.subtypes ? r.subtypes.split(",") : null,
    vaulted: r.vaulted === null ? null : Boolean(r.vaulted),
    thumb: r.thumb,
    gameRef: r.game_ref,
  };
}

function priceOut(p) {
  if (!p) return null;
  return { sell: p.sell, sellMed: p.sell_med, buy: p.buy, sells: p.sells, buys: p.buys, at: p.fetched_at };
}

const SET_CATEGORIES = [
  "warframe",
  "primary",
  "secondary",
  "melee",
  "archwing",
  "sentinel",
  "kubrow",
  "kavat",
];
function setCategory(tags) {
  const c = SET_CATEGORIES.find((t) => tags.includes(t));
  if (c === "kubrow" || c === "kavat") return "companion";
  return c ?? "other";
}

export function getItem(slug) {
  return itemOut(db().prepare(`SELECT * FROM main.items WHERE slug = ?`).get(slug));
}

// ---------- search ----------

export function searchItems(q, limit = 12) {
  const ws = words(q);
  if (!ws.length) return [];
  const w = likeAll("name", ws);
  return db()
    .prepare(
      `SELECT * FROM main.items WHERE ${w.sql}
       ORDER BY (name LIKE ? ESCAPE '\\') DESC, (tags LIKE '% set %') DESC, length(name), name
       LIMIT ?`,
    )
    .all(...w.params, `${escLike(ws[0])}%`, limit)
    .map(itemOut);
}

/** Relics tab search: relics, prime sets, relic rewards, then any other drop. */
export function searchDrops(q) {
  const ws = words(q);
  if (!ws.length) return [];
  const d = db();
  const out = [];

  const rl = likeAll("name", ws);
  for (const r of d
    .prepare(`SELECT name, available FROM main.relics WHERE ${rl.sql} ORDER BY name LIMIT 8`)
    .all(...rl.params)) {
    out.push({ kind: "relic", name: r.name, available: Boolean(r.available) });
  }

  for (const r of d
    .prepare(
      `SELECT slug, name FROM main.items
       WHERE tags LIKE '% set %' AND tags LIKE '% prime %' AND ${rl.sql}
       ORDER BY length(name) LIMIT 5`,
    )
    .all(...rl.params)) {
    out.push({ kind: "set", name: r.name, slug: r.slug });
  }

  const rw = likeAll("item_name", ws);
  const rewardNames = d
    .prepare(
      `SELECT DISTINCT item_name AS name FROM main.relic_rewards WHERE ${rw.sql}
       ORDER BY length(item_name) LIMIT 10`,
    )
    .all(...rw.params)
    .map((r) => r.name);
  for (const name of rewardNames) out.push({ kind: "item", name, inRelics: true });

  const dw = likeAll("item", ws);
  // relics already have their own rows above; keep the refined variants
  // ("Lith S18 Relic (Radiant)") since those are separate bounty rewards
  const seen = new Set([
    ...rewardNames.map((n) => n.toLowerCase()),
    ...out.filter((r) => r.kind === "relic").map((r) => r.name.toLowerCase()),
  ]);
  for (const r of d
    .prepare(
      `SELECT item AS name, COUNT(*) AS n FROM main.drops WHERE ${dw.sql}
       GROUP BY item ORDER BY length(item) LIMIT 12`,
    )
    .all(...dw.params)) {
    if (!seen.has(r.name.toLowerCase())) out.push({ kind: "item", name: r.name, sources: r.n });
  }
  return out;
}

// ---------- relics ----------

function groupRewards(rows) {
  const byItem = new Map();
  for (const r of rows) {
    let it = byItem.get(r.item_name);
    if (!it) {
      it = { name: r.item_name, slug: r.item_slug, rarity: null, chance: {} };
      byItem.set(r.item_name, it);
    }
    if (r.refinement === "Intact" || !it.rarity) it.rarity = r.rarity;
    it.chance[r.refinement] = r.chance;
  }
  return [...byItem.values()].sort(
    (a, b) =>
      (RARITY_ORDER[a.rarity] ?? 9) - (RARITY_ORDER[b.rarity] ?? 9) || a.name.localeCompare(b.name),
  );
}

function relicSources(name, limit = 300) {
  return db()
    .prepare(
      `SELECT place, rarity, chance FROM main.drops WHERE item = ? COLLATE NOCASE
       ORDER BY chance DESC, place LIMIT ?`,
    )
    .all(name, limit);
}

function expectedValue(rewards, prices) {
  const ev = {};
  for (const ref of REFINEMENTS) {
    let plat = 0;
    let ducats = 0;
    let missing = 0;
    for (const r of rewards) {
      const c = (r.chance[ref] ?? 0) / 100;
      const p = r.slug ? prices.get(r.slug) : null;
      if (r.slug && p?.sell == null) missing++;
      plat += c * (p?.sell ?? 0);
      ducats += c * (r.ducats ?? 0);
    }
    ev[ref] = { plat: Math.round(plat * 10) / 10, ducats: Math.round(ducats * 10) / 10, missing };
  }
  return ev;
}

export async function relicDetail(name) {
  const d = db();
  const relic = d.prepare(`SELECT * FROM main.relics WHERE name = ? COLLATE NOCASE`).get(name);
  if (!relic) return null;

  const rewards = groupRewards(
    d.prepare(`SELECT * FROM main.relic_rewards WHERE relic = ?`).all(relic.name),
  );
  const ducatStmt = d.prepare(`SELECT ducats FROM main.items WHERE slug = ?`);
  for (const r of rewards) r.ducats = r.slug ? (ducatStmt.get(r.slug)?.ducats ?? null) : null;

  const { prices, stale } = await getPrices(rewards.map((r) => r.slug), { fetchLimit: 8 });
  for (const r of rewards) r.price = priceOut(r.slug ? prices.get(r.slug) : null);

  return {
    relic: {
      name: relic.name,
      tier: relic.tier,
      code: relic.code,
      slug: relic.slug,
      available: Boolean(relic.available),
    },
    rewards,
    ev: expectedValue(rewards, prices),
    sources: relicSources(relic.name),
    stale,
  };
}

/** Best relics to crack by expected plat, using whatever prices are cached. */
export function relicRanking({ refinement = "Radiant", availableOnly = true, limit = 80 } = {}) {
  if (!REFINEMENTS.includes(refinement)) refinement = "Radiant";
  const rows = db()
    .prepare(
      `SELECT rr.relic, rr.item_name, rr.item_slug, rr.rarity, rr.chance, r.available, i.ducats
       FROM main.relic_rewards rr
       JOIN main.relics r ON r.name = rr.relic
       LEFT JOIN main.items i ON i.slug = rr.item_slug
       WHERE rr.refinement = ? ${availableOnly ? "AND r.available = 1" : ""}`,
    )
    .all(refinement);

  const prices = cachedPrices(rows.map((r) => r.item_slug).filter(Boolean));
  const relics = new Map();
  for (const r of rows) {
    let x = relics.get(r.relic);
    if (!x) {
      x = { name: r.relic, available: Boolean(r.available), plat: 0, ducats: 0, priced: 0, tradable: 0, best: null };
      relics.set(r.relic, x);
    }
    const c = (r.chance ?? 0) / 100;
    x.ducats += c * (r.ducats ?? 0);
    if (!r.item_slug) continue;
    x.tradable++;
    const p = prices.get(r.item_slug);
    if (p?.sell == null) continue;
    x.priced++;
    x.plat += c * p.sell;
    if (!x.best || p.sell > x.best.sell) x.best = { name: r.item_name, sell: p.sell, rarity: r.rarity };
  }

  const list = [...relics.values()]
    .map((x) => ({ ...x, plat: Math.round(x.plat * 10) / 10, ducats: Math.round(x.ducats * 10) / 10 }))
    .sort((a, b) => b.plat - a.plat);
  const oldest = Math.min(...[...prices.values()].map((p) => p.fetched_at));
  return {
    refinement,
    relics: list.slice(0, limit),
    total: list.length,
    unpriced: list.filter((x) => x.priced < x.tradable).length,
    oldestPrice: Number.isFinite(oldest) ? oldest : null,
  };
}

// ---------- drop finder ----------

function relicsForItem(where, param) {
  const rows = db()
    .prepare(
      `SELECT rr.relic, rr.item_name, rr.item_slug, rr.refinement, rr.rarity, rr.chance, r.available
       FROM main.relic_rewards rr JOIN main.relics r ON r.name = rr.relic
       WHERE ${where}`,
    )
    .all(param);
  const byRelic = new Map();
  for (const r of rows) {
    let x = byRelic.get(r.relic);
    if (!x) {
      x = { relic: r.relic, available: Boolean(r.available), rarity: null, chance: {} };
      byRelic.set(r.relic, x);
    }
    if (r.refinement === "Intact" || !x.rarity) x.rarity = r.rarity;
    x.chance[r.refinement] = r.chance;
  }
  return [...byRelic.values()].sort(
    (a, b) =>
      b.available - a.available ||
      (b.chance.Intact ?? 0) - (a.chance.Intact ?? 0) ||
      a.relic.localeCompare(b.relic),
  );
}

export async function itemDrops(name) {
  const d = db();
  const reward = d
    .prepare(`SELECT item_name, item_slug FROM main.relic_rewards WHERE item_name = ? COLLATE NOCASE LIMIT 1`)
    .get(name);
  const dropName =
    reward?.item_name ??
    d.prepare(`SELECT item FROM main.drops WHERE item = ? COLLATE NOCASE LIMIT 1`).get(name)?.item ??
    name;

  const item = itemOut(
    d.prepare(`SELECT * FROM main.items WHERE name = ? COLLATE NOCASE`).get(dropName),
  );
  const relics = relicsForItem(`rr.item_name = ? COLLATE NOCASE`, dropName);
  const sources = d
    .prepare(
      `SELECT place, rarity, chance FROM main.drops WHERE item = ? COLLATE NOCASE
       ORDER BY chance DESC, place LIMIT 500`,
    )
    .all(dropName);

  let set = null;
  let price = null;
  if (item) {
    const s = d
      .prepare(
        `SELECT i.slug, i.name FROM main.set_parts sp JOIN main.items i ON i.slug = sp.set_slug
         WHERE sp.part_slug = ? LIMIT 1`,
      )
      .get(item.slug);
    if (s) set = { slug: s.slug, name: s.name };
    const { prices } = await getPrices([item.slug], { fetchLimit: 1 });
    price = priceOut(prices.get(item.slug));
  }
  if (!item && !relics.length && !sources.length) return null;
  return { name: dropName, item, price, set, relics, sources };
}

/** A set with each part's relics — the "how do I get Saryn Prime" view. */
export async function setDrops(slug) {
  const d = db();
  const set = getItem(slug);
  if (!set) return null;
  const parts = d
    .prepare(
      `SELECT sp.part_slug AS slug, sp.qty, i.name, i.ducats, COALESCE(o.qty, 0) AS owned
       FROM main.set_parts sp
       JOIN main.items i ON i.slug = sp.part_slug
       LEFT JOIN u.owned o ON o.slug = sp.part_slug
       WHERE sp.set_slug = ? ORDER BY i.name`,
    )
    .all(slug);
  for (const p of parts) p.relics = relicsForItem(`rr.item_slug = ?`, p.slug);

  const { prices } = await getPrices([slug, ...parts.map((p) => p.slug)], { fetchLimit: 8 });
  for (const p of parts) p.price = priceOut(prices.get(p.slug));
  return { set, price: priceOut(prices.get(slug)), parts };
}

// ---------- market ----------

export async function marketItem(slug, { rank, subtype } = {}) {
  const d = db();
  const item = getItem(slug);
  if (!item) return null;

  // Without a rank filter the order book mixes ranks, so an unranked seller
  // sits next to a max-rank buyer and the spread looks absurd. Default to
  // rank 0 for anything rankable; `rank=all` opts back out.
  const rankable = item.maxRank !== null && item.maxRank !== undefined;
  const applied = {
    rank: !rankable || rank === "all" ? null : rank ? Number(rank) : 0,
    subtype: subtype && item.subtypes?.includes(subtype) ? subtype : null,
  };
  const raw = await topOrders(slug, applied);
  // topOrders hands back the cached row as stored; the API speaks camelCase
  const book = { sell: raw.sell, buy: raw.buy };
  const price = priceOut(raw.price);

  let setBreakdown = null;
  if (item.tags.includes("set")) {
    const parts = d
      .prepare(
        `SELECT sp.part_slug AS slug, sp.qty, i.name, i.ducats
         FROM main.set_parts sp JOIN main.items i ON i.slug = sp.part_slug
         WHERE sp.set_slug = ? ORDER BY i.name`,
      )
      .all(slug);
    if (parts.length) {
      const { prices, stale } = await getPrices(parts.map((p) => p.slug), { fetchLimit: 8 });
      let sumSell = 0;
      let sumBuy = 0;
      let complete = true;
      for (const p of parts) {
        p.price = priceOut(prices.get(p.slug));
        if (p.price?.sell == null) complete = false;
        sumSell += p.qty * (p.price?.sell ?? 0);
        sumBuy += p.qty * (p.price?.buy ?? 0);
      }
      setBreakdown = { parts, sumSell, sumBuy, complete, stale };
    }
  }

  const partOf = d
    .prepare(
      `SELECT i.slug, i.name, sp.qty FROM main.set_parts sp JOIN main.items i ON i.slug = sp.set_slug
       WHERE sp.part_slug = ?`,
    )
    .all(slug);
  const relics = relicsForItem(`rr.item_slug = ?`, slug);
  const relic = item.tags.includes("relic")
    ? d.prepare(`SELECT name, available FROM main.relics WHERE slug = ?`).get(slug)
    : null;

  return {
    item,
    applied,
    book,
    price,
    setBreakdown,
    partOf,
    relics,
    relic: relic ? { name: relic.name, available: Boolean(relic.available) } : null,
    watched: Boolean(d.prepare(`SELECT 1 AS x FROM u.watch WHERE slug = ?`).get(slug)),
    owned: d.prepare(`SELECT qty FROM u.owned WHERE slug = ?`).get(slug)?.qty ?? 0,
  };
}

export async function watchlist() {
  const rows = db()
    .prepare(
      `SELECT i.* FROM u.watch w JOIN main.items i ON i.slug = w.slug ORDER BY w.added_at DESC`,
    )
    .all()
    .map(itemOut);
  const { prices, stale } = await getPrices(rows.map((r) => r.slug), { fetchLimit: 10 });
  return { items: rows.map((r) => ({ ...r, price: priceOut(prices.get(r.slug)) })), stale };
}

export function setWatch(slug, on) {
  const d = db();
  if (on) d.prepare(`INSERT OR IGNORE INTO u.watch(slug, added_at) VALUES(?, ?)`).run(slug, Date.now());
  else d.prepare(`DELETE FROM u.watch WHERE slug = ?`).run(slug);
}

// ---------- tracker ----------

export function primeSets() {
  const d = db();
  const sets = d
    .prepare(
      `SELECT i.*,
         EXISTS(SELECT 1 FROM u.wanted w WHERE w.set_slug = i.slug) AS wanted,
         EXISTS(SELECT 1 FROM u.mastered m WHERE m.unique_name = i.game_ref) AS mastered,
         EXISTS(SELECT 1 FROM main.masterables ma WHERE ma.unique_name = i.game_ref) AS masterable,
         COALESCE((SELECT qty FROM u.owned o WHERE o.slug = i.slug), 0) AS owned
       FROM main.items i
       WHERE i.tags LIKE '% set %' AND i.tags LIKE '% prime %'
       ORDER BY i.name`,
    )
    .all();

  const parts = d
    .prepare(
      `SELECT sp.set_slug, sp.part_slug AS slug, sp.qty, i.name, i.ducats,
         COALESCE(o.qty, 0) AS owned,
         EXISTS(SELECT 1 FROM main.relic_rewards rr JOIN main.relics r ON r.name = rr.relic
                WHERE rr.item_slug = sp.part_slug AND r.available = 1) AS farmable,
         EXISTS(SELECT 1 FROM main.relic_rewards rr WHERE rr.item_slug = sp.part_slug) AS inRelics
       FROM main.set_parts sp
       JOIN main.items i ON i.slug = sp.part_slug
       LEFT JOIN u.owned o ON o.slug = sp.part_slug`,
    )
    .all();
  const bySet = new Map();
  for (const p of parts) {
    if (!bySet.has(p.set_slug)) bySet.set(p.set_slug, []);
    bySet.get(p.set_slug).push({
      slug: p.slug,
      name: p.name,
      short: null,
      qty: p.qty,
      ducats: p.ducats,
      owned: p.owned,
      farmable: Boolean(p.farmable),
      inRelics: Boolean(p.inRelics),
    });
  }

  return sets.map((s) => {
    const item = itemOut(s);
    const base = s.name.replace(/ Set$/, "");
    const ps = (bySet.get(s.slug) ?? []).sort((a, b) => a.name.localeCompare(b.name));
    for (const p of ps) p.short = p.name.startsWith(base + " ") ? p.name.slice(base.length + 1) : p.name;
    const relicParts = ps.filter((p) => p.inRelics);
    const farmable = relicParts.filter((p) => p.farmable).length;
    return {
      slug: s.slug,
      name: base,
      thumb: s.thumb,
      gameRef: s.game_ref,
      category: setCategory(item.tags),
      ducats: s.ducats,
      wanted: Boolean(s.wanted),
      mastered: Boolean(s.mastered),
      masterable: Boolean(s.masterable),
      ownedSets: s.owned,
      parts: ps,
      complete: s.owned > 0 || (ps.length > 0 && ps.every((p) => p.owned >= p.qty)),
      // relic availability of the parts that come from relics at all
      status: !relicParts.length
        ? "other"
        : farmable === relicParts.length
          ? "farmable"
          : farmable === 0
            ? "vaulted"
            : "partial",
    };
  });
}

export function setOwned(slug, qty) {
  const d = db();
  qty = Math.max(0, Math.min(999, Math.floor(Number(qty) || 0)));
  if (qty === 0) d.prepare(`DELETE FROM u.owned WHERE slug = ?`).run(slug);
  else
    d.prepare(
      `INSERT INTO u.owned(slug, qty) VALUES(?, ?) ON CONFLICT(slug) DO UPDATE SET qty = excluded.qty`,
    ).run(slug, qty);
  return qty;
}

export function setWanted(slug, on) {
  const d = db();
  if (on) d.prepare(`INSERT OR IGNORE INTO u.wanted(set_slug, added_at) VALUES(?, ?)`).run(slug, Date.now());
  else d.prepare(`DELETE FROM u.wanted WHERE set_slug = ?`).run(slug);
}

export function setMastered(uniqueName, on) {
  const d = db();
  if (on)
    d.prepare(`INSERT OR IGNORE INTO u.mastered(unique_name, at) VALUES(?, ?)`).run(uniqueName, Date.now());
  else d.prepare(`DELETE FROM u.mastered WHERE unique_name = ?`).run(uniqueName);
}

/** What's still missing for your wanted sets, and which relics to run for it. */
export async function farmPlan() {
  const d = db();
  const sets = primeSets().filter((s) => s.wanted && s.ownedSets === 0);

  // Total need per part across wanted sets, minus what you already hold.
  const need = new Map();
  for (const s of sets) {
    for (const p of s.parts) {
      const n = need.get(p.slug) ?? { ...p, need: 0, sets: [] };
      n.need += p.qty;
      n.sets.push(s.name);
      need.set(p.slug, n);
    }
  }
  const missing = [...need.values()]
    .map((p) => ({ ...p, missing: Math.max(0, p.need - p.owned) }))
    .filter((p) => p.missing > 0);

  const bestSources = d.prepare(
    `SELECT place, rarity, chance FROM main.drops WHERE item = ? COLLATE NOCASE
     ORDER BY chance DESC LIMIT 3`,
  );
  const relicMap = new Map();
  for (const p of missing) {
    p.relics = relicsForItem(`rr.item_slug = ?`, p.slug);
    p.farmableRelics = p.relics.filter((r) => r.available).length;
    for (const r of p.relics) {
      if (!r.available) continue;
      let x = relicMap.get(r.relic);
      if (!x) {
        x = { relic: r.relic, parts: [], score: 0 };
        relicMap.set(r.relic, x);
      }
      x.parts.push({ slug: p.slug, name: p.name, rarity: r.rarity, chance: r.chance });
      x.score += r.chance.Radiant ?? 0;
    }
  }
  const relics = [...relicMap.values()]
    .sort((a, b) => b.parts.length - a.parts.length || b.score - a.score)
    .map((x) => ({ ...x, sources: bestSources.all(x.relic) }));

  // Parts you can't farm right now: the market is the only way in.
  const vaulted = missing.filter((p) => p.farmableRelics === 0);
  const { prices, stale } = await getPrices(vaulted.map((p) => p.slug), { fetchLimit: 10 });
  for (const p of vaulted) p.price = priceOut(prices.get(p.slug));

  return {
    sets: sets.map((s) => ({
      slug: s.slug,
      name: s.name,
      done: s.parts.filter((p) => p.owned >= p.qty).length,
      total: s.parts.length,
    })),
    missing: missing.map(({ relics, ...p }) => ({ ...p, relicCount: relics.length })),
    relics,
    vaulted,
    stale,
  };
}

/** Parts and sets you hold beyond what your wanted sets need: plat vs ducats. */
export async function sellList() {
  const d = db();
  const owned = d
    .prepare(
      `SELECT o.slug, o.qty, i.name, i.ducats, i.tags FROM u.owned o
       JOIN main.items i ON i.slug = o.slug ORDER BY i.name`,
    )
    .all();

  const reserved = new Map();
  for (const s of primeSets()) {
    if (!s.wanted || s.ownedSets > 0) continue;
    for (const p of s.parts) reserved.set(p.slug, (reserved.get(p.slug) ?? 0) + p.qty);
  }

  const rows = owned
    .map((o) => ({ ...o, spare: o.qty - Math.min(o.qty, reserved.get(o.slug) ?? 0) }))
    .filter((o) => o.spare > 0);
  const { prices, stale } = await getPrices(rows.map((r) => r.slug), { fetchLimit: 15 });

  const out = rows.map((r) => {
    const price = priceOut(prices.get(r.slug));
    const ratio = r.ducats && price?.sell ? r.ducats / price.sell : null;
    // Rule of thumb: 10+ ducats per plat means the plat side is junk, and a
    // 4p part isn't worth the trade chat either.
    let advice = "sell";
    if (!price?.sell) advice = r.ducats ? "ducats" : "hold";
    else if (r.ducats && (ratio >= 10 || price.sell <= 4)) advice = "ducats";
    return {
      slug: r.slug,
      name: r.name,
      spare: r.spare,
      ducats: r.ducats,
      price,
      ratio: ratio === null ? null : Math.round(ratio * 10) / 10,
      advice,
    };
  });
  const sum = (f) => out.reduce((a, r) => a + f(r), 0);
  return {
    items: out.sort((a, b) => (b.price?.sell ?? 0) * b.spare - (a.price?.sell ?? 0) * a.spare),
    totals: {
      plat: sum((r) => (r.advice === "sell" ? (r.price?.sell ?? 0) * r.spare : 0)),
      ducats: sum((r) => (r.advice === "ducats" ? (r.ducats ?? 0) * r.spare : 0)),
    },
    stale,
  };
}

// ---------- mastery ----------

export function masteryList() {
  return db()
    .prepare(
      `SELECT m.unique_name AS id, m.name, m.category, m.xp, m.mastery_req AS mr,
         m.is_prime AS prime, m.vaulted, (mm.unique_name IS NOT NULL) AS mastered
       FROM main.masterables m LEFT JOIN u.mastered mm ON mm.unique_name = m.unique_name
       ORDER BY m.category, m.name`,
    )
    .all()
    .map((r) => ({ ...r, prime: Boolean(r.prime), mastered: Boolean(r.mastered), vaulted: r.vaulted === null ? null : Boolean(r.vaulted) }));
}

// ---------- backup ----------

export function exportUser() {
  const d = db();
  return {
    app: "warframe-assistant",
    version: 1,
    exportedAt: new Date().toISOString(),
    owned: d.prepare(`SELECT slug, qty FROM u.owned`).all(),
    wanted: d.prepare(`SELECT set_slug, added_at FROM u.wanted`).all(),
    mastered: d.prepare(`SELECT unique_name, at FROM u.mastered`).all(),
    watch: d.prepare(`SELECT slug, added_at FROM u.watch`).all(),
  };
}

export function importUser(data) {
  if (data?.app !== "warframe-assistant") throw new Error("not a warframe-assistant backup");
  const list = (k) => (Array.isArray(data[k]) ? data[k] : []);
  tx((d) => {
    d.exec(`DELETE FROM u.owned; DELETE FROM u.wanted; DELETE FROM u.mastered; DELETE FROM u.watch;`);
    const o = d.prepare(`INSERT OR REPLACE INTO u.owned(slug, qty) VALUES(?, ?)`);
    for (const r of list("owned")) if (r.slug && r.qty > 0) o.run(String(r.slug), Math.floor(r.qty));
    const w = d.prepare(`INSERT OR REPLACE INTO u.wanted(set_slug, added_at) VALUES(?, ?)`);
    for (const r of list("wanted")) if (r.set_slug) w.run(String(r.set_slug), Number(r.added_at) || Date.now());
    const m = d.prepare(`INSERT OR REPLACE INTO u.mastered(unique_name, at) VALUES(?, ?)`);
    for (const r of list("mastered")) if (r.unique_name) m.run(String(r.unique_name), Number(r.at) || Date.now());
    const wa = d.prepare(`INSERT OR REPLACE INTO u.watch(slug, added_at) VALUES(?, ?)`);
    for (const r of list("watch")) if (r.slug) wa.run(String(r.slug), Number(r.added_at) || Date.now());
  });
  return {
    owned: list("owned").length,
    wanted: list("wanted").length,
    mastered: list("mastered").length,
    watch: list("watch").length,
  };
}
