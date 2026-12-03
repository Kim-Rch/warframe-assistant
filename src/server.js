import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { PORT, PUBLIC_DIR, WFM_PLATFORM, WFM_CROSSPLAY, PRICE_TTL_MIN } from "./config.js";
import { stats } from "./db.js";
import { runSync, syncState } from "./sync.js";
import { sweep, startSweep, queueDepth } from "./market.js";
import {
  searchItems,
  searchDrops,
  marketItem,
  relicDetail,
  relicRanking,
  itemDrops,
  setDrops,
  watchlist,
  setWatch,
  primeSets,
  setOwned,
  setWanted,
  setMastered,
  farmPlan,
  sellList,
  masteryList,
  exportUser,
  importUser,
} from "./catalog.js";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
};

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  res.end(payload);
}

function serveStatic(req, res, urlPath) {
  const rel = urlPath === "/" ? "index.html" : decodeURIComponent(urlPath.slice(1));
  const file = path.resolve(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR)) return sendJson(res, 403, { error: "forbidden" });

  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return sendJson(res, 404, { error: "not found" });
    res.writeHead(200, {
      "content-type": MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream",
      "content-length": st.size,
      "cache-control": "no-cache",
    });
    fs.createReadStream(file).pipe(res);
  });
}

async function readJson(req, limit = 4_000_000) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error("request body too large");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function status() {
  const s = stats();
  return {
    ...s,
    ready: s.items > 0 && s.relics > 0,
    platform: WFM_PLATFORM,
    crossplay: WFM_CROSSPLAY,
    priceTtlMin: PRICE_TTL_MIN,
    sync: {
      running: syncState.running,
      step: syncState.step,
      detail: syncState.detail,
      error: syncState.error,
    },
    sweep: {
      running: sweep.running,
      done: sweep.done,
      total: sweep.total,
      failed: sweep.failed,
      finishedAt: sweep.finishedAt,
    },
    queue: queueDepth(),
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const p = url.pathname;
  const q = url.searchParams;

  try {
    if (req.method === "POST") {
      const body = await readJson(req);

      if (p === "/api/sync") {
        if (!syncState.running) runSync({ force: Boolean(body.force) }).catch(() => {});
        return sendJson(res, 202, status());
      }
      if (p === "/api/sweep") {
        startSweep({ maxAgeMin: Number(body.maxAgeMin) || PRICE_TTL_MIN });
        return sendJson(res, 202, status());
      }
      if (p === "/api/watchlist") {
        setWatch(String(body.slug), Boolean(body.on));
        return sendJson(res, 200, { ok: true });
      }
      if (p === "/api/tracker/owned") {
        const qty = setOwned(String(body.slug), body.qty);
        return sendJson(res, 200, { slug: body.slug, qty });
      }
      if (p === "/api/tracker/wanted") {
        setWanted(String(body.slug), Boolean(body.on));
        return sendJson(res, 200, { ok: true });
      }
      if (p === "/api/tracker/mastered") {
        setMastered(String(body.id), Boolean(body.on));
        return sendJson(res, 200, { ok: true });
      }
      if (p === "/api/import") {
        return sendJson(res, 200, importUser(body));
      }
      return sendJson(res, 404, { error: "unknown endpoint" });
    }

    if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });

    if (p === "/api/status") return sendJson(res, 200, status());

    if (p === "/api/search") return sendJson(res, 200, { results: searchItems(q.get("q")) });

    if (p === "/api/drops/search")
      return sendJson(res, 200, { results: searchDrops(q.get("q")) });

    if (p.startsWith("/api/market/")) {
      const slug = decodeURIComponent(p.slice("/api/market/".length));
      const data = await marketItem(slug, {
        rank: q.get("rank"),
        subtype: q.get("subtype"),
      });
      if (!data) return sendJson(res, 404, { error: "item not found" });
      return sendJson(res, 200, data);
    }

    if (p === "/api/relic") {
      const data = await relicDetail(q.get("name") ?? "");
      if (!data) return sendJson(res, 404, { error: "relic not found" });
      return sendJson(res, 200, data);
    }

    if (p === "/api/relics/ranking")
      return sendJson(
        res,
        200,
        relicRanking({
          refinement: q.get("refinement") ?? "Radiant",
          availableOnly: q.get("available") !== "0",
        }),
      );

    if (p === "/api/item") {
      const data = await itemDrops(q.get("name") ?? "");
      if (!data) return sendJson(res, 404, { error: "item not found" });
      return sendJson(res, 200, data);
    }

    if (p.startsWith("/api/set/")) {
      const data = await setDrops(decodeURIComponent(p.slice("/api/set/".length)));
      if (!data) return sendJson(res, 404, { error: "set not found" });
      return sendJson(res, 200, data);
    }

    if (p === "/api/watchlist") return sendJson(res, 200, await watchlist());
    if (p === "/api/tracker/primes") return sendJson(res, 200, { sets: primeSets() });
    if (p === "/api/tracker/farm") return sendJson(res, 200, await farmPlan());
    if (p === "/api/tracker/sell") return sendJson(res, 200, await sellList());
    if (p === "/api/mastery") return sendJson(res, 200, { items: masteryList() });

    if (p === "/api/export") {
      const body = JSON.stringify(exportUser(), null, 2);
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "content-disposition": `attachment; filename="warframe-assistant-backup.json"`,
      });
      return res.end(body);
    }

    if (p.startsWith("/api/")) return sendJson(res, 404, { error: "unknown endpoint" });
    return serveStatic(req, res, p);
  } catch (e) {
    if (!res.headersSent) sendJson(res, 500, { error: e.message });
    else res.end();
  }
});

server.listen(PORT, "127.0.0.1", () => {
  const s = stats();
  console.log(`\n  WARFRAME assistant  ->  http://localhost:${PORT}\n`);
  console.log(`  items    : ${s.items.toLocaleString()} (${s.sets} sets)`);
  console.log(`  relics   : ${s.relics} (${s.availableRelics} farmable right now)`);
  console.log(`  drops    : ${s.drops.toLocaleString()} rows`);
  console.log(`  mastery  : ${s.masterables} items`);
  console.log(`  market   : ${WFM_PLATFORM}${WFM_CROSSPLAY ? " + crossplay" : ""}`);
  if (!s.items || !s.relics) {
    console.log(`\n  ! catalog is empty — syncing now, this takes a couple of minutes`);
    runSync({ onLog: (step, detail) => console.log(`    [${step}] ${detail}`) }).catch((e) =>
      console.error(`    sync failed: ${e.message}`),
    );
  }
  console.log("");
});
