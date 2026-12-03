import { pathToFileURL } from "node:url";
import { db, tx, setMeta, stats } from "./db.js";
import { DROPS_BASE, WFCD_ITEMS_BASE, USER_AGENT } from "./config.js";
import { wfm } from "./market.js";

// Rebuilds the catalog: warframe.market items + set composition, DE's drop
// tables (relics and everything else), and the masterable item list.
// Your own data in user.db is never touched.

export const syncState = {
  running: false,
  step: null,
  detail: null,
  error: null,
  startedAt: null,
  finishedAt: null,
};

async function getJson(url) {
  const res = await fetch(url, {
    headers: { "user-agent": USER_AGENT, accept: "application/json" },
    signal: AbortSignal.timeout(180_000),
  });
  if (!res.ok) throw new Error(`${res.status} fetching ${url}`);
  return res.json();
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", apos: "'" };
const cleanText = (s) =>
  String(s)
    .replace(/<[^>]+>/g, "")
    .replace(/&(amp|lt|gt|quot|#39|apos);/g, (_, e) => ENTITIES[e])
    .replace(/\s+/g, " ")
    .trim();

// The drop tables are hand-maintained upstream: chances arrive as numbers,
// as strings like "2.00", and occasionally as null.
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

// ---------- warframe.market ----------

async function syncItems(log) {
  log("items", "downloading warframe.market item list");
  const items = await wfm("/items");
  if (!Array.isArray(items) || !items.length) throw new Error("warframe.market returned no items");

  tx((d) => {
    d.exec(`DELETE FROM main.items`);
    const ins = d.prepare(
      `INSERT INTO main.items(slug, id, name, game_ref, tags, ducats, max_rank, subtypes, vaulted, thumb)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const it of items) {
      const en = it.i18n?.en ?? {};
      ins.run(
        it.slug,
        it.id,
        en.name ?? it.slug,
        it.gameRef ?? null,
        ` ${(it.tags ?? []).join(" ")} `,
        it.ducats ?? null,
        it.maxRank ?? null,
        it.subtypes?.length ? it.subtypes.join(",") : null,
        it.vaulted === undefined ? null : it.vaulted ? 1 : 0,
        en.thumb ?? null,
      );
    }
  });
  log("items", `${items.length} items`);
}

// The item list doesn't say which parts make a set (or how many of each),
// so ask per set. Only new sets are fetched unless `force`.
async function syncSets(log, force) {
  const d = db();
  const sets = d
    .prepare(`SELECT slug FROM main.items WHERE tags LIKE '% set %'`)
    .all()
    .map((r) => r.slug);
  const known = new Set(
    d.prepare(`SELECT DISTINCT set_slug FROM main.set_parts`).all().map((r) => r.set_slug),
  );
  const todo = force ? sets : sets.filter((s) => !known.has(s));
  if (!todo.length) return log("sets", `${sets.length} sets, all known`);

  const del = d.prepare(`DELETE FROM main.set_parts WHERE set_slug = ?`);
  const ins = d.prepare(`INSERT INTO main.set_parts(set_slug, part_slug, qty) VALUES(?, ?, ?)`);
  let done = 0;
  let failed = 0;
  await Promise.all(
    todo.map(async (slug) => {
      try {
        const data = await wfm(`/item/${encodeURIComponent(slug)}/set`);
        const parts = (data?.items ?? []).filter((p) => !p.setRoot);
        tx(() => {
          del.run(slug);
          for (const p of parts) ins.run(slug, p.slug, p.quantityInSet ?? 1);
        });
      } catch {
        failed++;
      }
      done++;
      if (done % 10 === 0 || done === todo.length)
        log("sets", `set composition ${done}/${todo.length}`);
    }),
  );
  if (failed) log("sets", `${failed} sets failed, they'll be retried next sync`);
}

// ---------- drop tables ----------

async function syncDrops(log) {
  log("drops", "downloading DE drop tables");
  const [info, relicJson, all] = await Promise.all([
    getJson(`${DROPS_BASE}/info.json`),
    getJson(`${DROPS_BASE}/relics.json`),
    getJson(`${DROPS_BASE}/all.slim.json`),
  ]);

  const d = db();
  const byName = new Map(
    d
      .prepare(`SELECT slug, name FROM main.items`)
      .all()
      .map((r) => [r.name.toLowerCase(), r]),
  );

  // One upstream row has no relicName (a stray duplicate of Requiem Eterna).
  const relics = (relicJson.relics ?? []).filter((r) => r.tier && r.relicName);
  // warframe.market's spelling wins where it has the relic, because the drop
  // tables shout some names ("Requiem ETERNA") and the rest of the app joins
  // relic names against drop places.
  const relicName = (r) => {
    const raw = `${r.tier} ${r.relicName} Relic`;
    return byName.get(raw.toLowerCase())?.name ?? raw;
  };
  const relicNames = new Set([...relics.map((r) => relicName(r).toLowerCase())]);

  // all.slim repeats every relic's contents as places named "Lith S17 Relic
  // (Radiant)". relics.json already has those, so keep only the real sources.
  const relicContents = /^(.+ Relic)(?: \((?:Intact|Exceptional|Flawless|Radiant)\))?$/;
  const sources = all.filter((r) => {
    const m = relicContents.exec(r.place);
    return !(m && relicNames.has(m[1].toLowerCase()));
  });
  // A relic is farmable right now iff some current drop table hands it out.
  const available = new Set(
    sources.map((r) => r.item.toLowerCase()).filter((n) => relicNames.has(n)),
  );

  tx((d) => {
    d.exec(`DELETE FROM main.relics; DELETE FROM main.relic_rewards; DELETE FROM main.drops;`);
    const insRelic = d.prepare(
      `INSERT OR IGNORE INTO main.relics(name, tier, code, slug, available) VALUES(?, ?, ?, ?, ?)`,
    );
    const insReward = d.prepare(
      `INSERT INTO main.relic_rewards(relic, refinement, item_name, item_slug, rarity, chance)
       VALUES(?, ?, ?, ?, ?, ?)`,
    );
    for (const r of relics) {
      const name = relicName(r);
      insRelic.run(
        name,
        r.tier,
        r.relicName,
        byName.get(name.toLowerCase())?.slug ?? null,
        available.has(name.toLowerCase()) ? 1 : 0,
      );
      for (const w of r.rewards ?? []) {
        const item = cleanText(w.itemName);
        insReward.run(
          name,
          r.state,
          item,
          byName.get(item.toLowerCase())?.slug ?? null,
          w.rarity ?? null,
          num(w.chance),
        );
      }
    }

    const insDrop = d.prepare(`INSERT INTO main.drops(place, item, rarity, chance) VALUES(?, ?, ?, ?)`);
    for (const r of sources) {
      insDrop.run(cleanText(r.place), cleanText(r.item), r.rarity ?? null, num(r.chance));
    }
  });

  setMeta("drops_modified", info.modified ?? info.timestamp ?? "");
  log("drops", `${relicNames.size} relics (${available.size} farmable), ${sources.length} drop rows`);
}

// ---------- masterables ----------

const MASTERY_FILES = {
  Warframes: "Warframe",
  Primary: "Primary",
  Secondary: "Secondary",
  Melee: "Melee",
  "Arch-Gun": "Arch-Gun",
  "Arch-Melee": "Arch-Melee",
  Archwing: "Archwing",
  Pets: "Companion",
  Sentinels: "Companion",
  SentinelWeapons: "Companion Weapon",
  Misc: "Misc",
};
// WFCD's `type` is unreliable for weapons (Paracesis is a "Rifle"), so the
// file decides the category and `type` only splits out these few.
const TYPE_CATEGORY = {
  Necramech: "Necramech",
  "Zaw Component": "Zaw",
  "Kitgun Component": "Kitgun",
  "K-Drive Component": "K-Drive",
};
// Frames, companions and vehicles give 200 mastery per rank, weapons 100.
const FRAME_LIKE = new Set(["Warframe", "Necramech", "Archwing", "Companion", "K-Drive"]);

async function syncMastery(log) {
  log("mastery", "downloading WFCD item data");
  const files = Object.keys(MASTERY_FILES);
  const lists = await Promise.all(
    files.map((f) => getJson(`${WFCD_ITEMS_BASE}/${encodeURIComponent(f)}.json`)),
  );

  let count = 0;
  tx((d) => {
    d.exec(`DELETE FROM main.masterables`);
    const ins = d.prepare(
      `INSERT OR IGNORE INTO main.masterables(unique_name, name, category, type, xp, mastery_req, is_prime, vaulted)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    lists.forEach((list, i) => {
      for (const it of list) {
        if (!it.masterable || !it.uniqueName) continue;
        const category = TYPE_CATEGORY[it.type] ?? MASTERY_FILES[files[i]];
        const maxRank = it.maxLevelCap ?? (category === "Necramech" ? 40 : 30);
        const xp = (FRAME_LIKE.has(category) ? 200 : 100) * maxRank;
        ins.run(
          it.uniqueName,
          it.name,
          category,
          it.type ?? null,
          xp,
          it.masteryReq ?? null,
          it.isPrime ? 1 : 0,
          it.vaulted === undefined ? null : it.vaulted ? 1 : 0,
        );
        count++;
      }
    });
  });
  log("mastery", `${count} masterable items`);
}

// ---------- entry ----------

export async function runSync({ force = false, onLog } = {}) {
  if (syncState.running) return syncState;
  Object.assign(syncState, {
    running: true,
    step: "start",
    detail: null,
    error: null,
    startedAt: Date.now(),
    finishedAt: null,
  });
  const log = (step, detail) => {
    syncState.step = step;
    syncState.detail = detail;
    onLog?.(step, detail);
  };

  try {
    await syncItems(log);
    // Drops and mastery don't depend on the set calls, so let those download
    // while the rate-limited set requests trickle through.
    await Promise.all([syncSets(log, force), syncDrops(log), syncMastery(log)]);
    setMeta("synced_at", Date.now());
    log("done", "catalog up to date");
  } catch (e) {
    syncState.error = e.message;
    log("error", e.message);
    throw e;
  } finally {
    syncState.running = false;
    syncState.finishedAt = Date.now();
  }
  return syncState;
}

// `npm run sync` / `npm run sync:full`
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const force = process.argv.includes("--force");
  const t0 = Date.now();
  runSync({ force, onLog: (step, detail) => console.log(`  [${step}] ${detail}`) })
    .then(() => {
      const s = stats();
      console.log(`\n  done in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      console.log(`  items ${s.items} · sets ${s.sets} · relics ${s.relics} (${s.availableRelics} farmable)`);
      console.log(`  drop rows ${s.drops} · masterables ${s.masterables}\n`);
    })
    .catch((e) => {
      console.error(`\n  sync failed: ${e.message}\n`);
      process.exitCode = 1;
    });
}
