import { DatabaseSync } from "node:sqlite";
import { CATALOG_DB, USER_DB } from "./config.js";

let _db = null;

// One connection: the catalog is `main`, your own data is attached as `u`.
// Keeping them in separate files means a catalog rebuild can never touch
// what you tracked, and backing up is copying one small file.
export function db() {
  if (_db) return _db;
  _db = new DatabaseSync(CATALOG_DB);
  _db.prepare(`ATTACH DATABASE ? AS u`).run(USER_DB);
  _db.exec(`
    PRAGMA main.journal_mode = WAL;
    PRAGMA u.journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;
  `);
  migrate(_db);
  return _db;
}

function migrate(d) {
  d.exec(`
    -- every tradable item on warframe.market
    CREATE TABLE IF NOT EXISTS main.items (
      slug      TEXT PRIMARY KEY,
      id        TEXT NOT NULL,
      name      TEXT NOT NULL,
      game_ref  TEXT,                  -- DE uniqueName; links sets to the mastery list
      tags      TEXT NOT NULL,         -- ' prime set warframe ' (padded for LIKE)
      ducats    INTEGER,
      max_rank  INTEGER,
      subtypes  TEXT,                  -- comma separated
      vaulted   INTEGER,
      thumb     TEXT
    );
    CREATE INDEX IF NOT EXISTS main.items_name ON items(name COLLATE NOCASE);
    CREATE INDEX IF NOT EXISTS main.items_ref ON items(game_ref);

    CREATE TABLE IF NOT EXISTS main.set_parts (
      set_slug  TEXT NOT NULL,
      part_slug TEXT NOT NULL,
      qty       INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (set_slug, part_slug)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS main.set_parts_part ON set_parts(part_slug);

    CREATE TABLE IF NOT EXISTS main.relics (
      name      TEXT PRIMARY KEY,      -- 'Lith S17 Relic'
      tier      TEXT NOT NULL,
      code      TEXT NOT NULL,
      slug      TEXT,                  -- warframe.market slug
      available INTEGER NOT NULL       -- 1 if any current drop table has it
    );

    CREATE TABLE IF NOT EXISTS main.relic_rewards (
      relic      TEXT NOT NULL,
      refinement TEXT NOT NULL,        -- Intact | Exceptional | Flawless | Radiant
      item_name  TEXT NOT NULL,
      item_slug  TEXT,                 -- null for untradables (Forma, Kuva...)
      rarity     TEXT,
      chance     REAL
    );
    CREATE INDEX IF NOT EXISTS main.relic_rewards_relic ON relic_rewards(relic);
    CREATE INDEX IF NOT EXISTS main.relic_rewards_slug ON relic_rewards(item_slug);
    CREATE INDEX IF NOT EXISTS main.relic_rewards_name ON relic_rewards(item_name COLLATE NOCASE);

    -- everything else in DE's drop tables (missions, bounties, enemies...)
    CREATE TABLE IF NOT EXISTS main.drops (
      place  TEXT NOT NULL,
      item   TEXT NOT NULL,
      rarity TEXT,
      chance REAL
    );
    CREATE INDEX IF NOT EXISTS main.drops_item ON drops(item COLLATE NOCASE);

    CREATE TABLE IF NOT EXISTS main.masterables (
      unique_name TEXT PRIMARY KEY,
      name        TEXT NOT NULL,
      category    TEXT NOT NULL,
      type        TEXT,
      xp          INTEGER NOT NULL,
      mastery_req INTEGER,
      is_prime    INTEGER NOT NULL,
      vaulted     INTEGER
    );

    -- price cache. key is the slug, plus '@r<rank>' / '#<subtype>' when filtered
    CREATE TABLE IF NOT EXISTS main.prices (
      key        TEXT PRIMARY KEY,
      sell       INTEGER,              -- lowest online sell order
      sell_med   REAL,                 -- median of the top online sells
      buy        INTEGER,              -- highest online buy order
      sells      INTEGER NOT NULL,
      buys       INTEGER NOT NULL,
      fetched_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS main.meta (
      k TEXT PRIMARY KEY,
      v TEXT
    );

    -- ---- your data ----
    CREATE TABLE IF NOT EXISTS u.owned (
      slug TEXT PRIMARY KEY,           -- unbuilt part or set sitting in your inventory
      qty  INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS u.wanted (
      set_slug TEXT PRIMARY KEY,
      added_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS u.mastered (
      unique_name TEXT PRIMARY KEY,
      at          INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS u.watch (
      slug     TEXT PRIMARY KEY,
      added_at INTEGER NOT NULL
    );
  `);
}

export function getMeta(key, fallback = null) {
  const row = db().prepare(`SELECT v FROM main.meta WHERE k = ?`).get(key);
  return row ? row.v : fallback;
}

export function setMeta(key, value) {
  db()
    .prepare(
      `INSERT INTO main.meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`,
    )
    .run(key, String(value));
}

export function tx(fn) {
  const d = db();
  d.exec("BEGIN");
  try {
    const out = fn(d);
    d.exec("COMMIT");
    return out;
  } catch (e) {
    d.exec("ROLLBACK");
    throw e;
  }
}

export function stats() {
  const d = db();
  const n = (sql) => d.prepare(sql).get()?.n ?? 0;
  return {
    items: n(`SELECT COUNT(*) AS n FROM main.items`),
    sets: n(`SELECT COUNT(DISTINCT set_slug) AS n FROM main.set_parts`),
    relics: n(`SELECT COUNT(*) AS n FROM main.relics`),
    availableRelics: n(`SELECT COUNT(*) AS n FROM main.relics WHERE available = 1`),
    drops: n(`SELECT COUNT(*) AS n FROM main.drops`),
    masterables: n(`SELECT COUNT(*) AS n FROM main.masterables`),
    prices: n(`SELECT COUNT(*) AS n FROM main.prices`),
    syncedAt: Number(getMeta("synced_at", 0)) || null,
    dropsUpdatedAt: Number(getMeta("drops_modified", 0)) || null,
  };
}
