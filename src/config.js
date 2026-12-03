import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DATA_DIR = path.join(ROOT, "data");
// catalog.db is rebuildable from upstream at any time; user.db is yours.
export const CATALOG_DB = path.join(DATA_DIR, "catalog.db");
export const USER_DB = path.join(DATA_DIR, "user.db");
export const PUBLIC_DIR = path.join(ROOT, "public");

// Minimal .env loader so the project stays dependency-free.
// Real environment variables always win over the file.
function loadDotEnv() {
  const file = path.join(ROOT, ".env");
  if (!fs.existsSync(file)) return;
  for (const raw of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}
loadDotEnv();

export const PORT = Number(process.env.PORT || 7778);
export const USER_AGENT = "WarframeAssistant/1.0 (personal local tool)";

// warframe.market v2. v1 was retired (it now answers 404).
export const WFM_API = "https://api.warframe.market/v2";
export const WFM_SITE = "https://warframe.market";
export const WFM_PLATFORM = (process.env.WFM_PLATFORM || "pc").toLowerCase();
export const WFM_CROSSPLAY = (process.env.WFM_CROSSPLAY ?? "true").toLowerCase() !== "false";
export const WFM_MIN_INTERVAL_MS = Number(process.env.WFM_MIN_INTERVAL_MS || 350);
export const PRICE_TTL_MIN = Number(process.env.PRICE_TTL_MIN || 30);

// Parsed copy of DE's official drop tables, refreshed whenever DE republishes them.
export const DROPS_BASE = "https://drops.warframestat.us/data";
// WFCD item database, used only for the mastery list. api.warframestat.us
// serves the same data but is often down; the npm package on jsDelivr is not.
export const WFCD_ITEMS_BASE =
  process.env.WFCD_ITEMS_BASE || "https://cdn.jsdelivr.net/npm/@wfcd/items@latest/data/json";

fs.mkdirSync(DATA_DIR, { recursive: true });
