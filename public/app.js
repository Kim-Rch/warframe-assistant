// WARFRAME assistant — single page, no framework.
// Views render into #view; everything below the view is event delegation.

const view = document.getElementById("view");
const statusEl = document.getElementById("status");
const progressEl = document.getElementById("progress");
const toastEl = document.getElementById("toast");

// ---------- tiny helpers ----------

const esc = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
const attr = (s) => esc(s).replace(/`/g, "&#96;");

let inflight = 0;
function busy(delta) {
  inflight = Math.max(0, inflight + delta);
  progressEl.hidden = inflight === 0;
}

async function api(path, opts) {
  busy(1);
  try {
    const res = await fetch(path, opts);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
    return body;
  } finally {
    busy(-1);
  }
}
const post = (path, body) =>
  api(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });

let toastTimer = null;
function toast(msg) {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toastEl.hidden = true), 2200);
}

const prefs = {
  get(key, fallback) {
    try {
      const v = localStorage.getItem("wfa:" + key);
      return v === null ? fallback : JSON.parse(v);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem("wfa:" + key, JSON.stringify(value));
    } catch {
      /* private mode */
    }
  },
};

const plat = (n, dash = "—") =>
  n === null || n === undefined ? `<span class="dim">${dash}</span>` : `<span class="plat">${n}</span>`;
const duc = (n) =>
  n === null || n === undefined ? `<span class="dim">—</span>` : `<span class="duc">${n}</span>`;
const pct = (n) => (n === null || n === undefined ? "—" : `${Math.round(n * 100) / 100}%`);
const rarityClass = (r) => (r ? r.toLowerCase() : "");

function ago(ts) {
  if (!ts) return "never";
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

const marketLink = (slug) => `https://warframe.market/items/${encodeURIComponent(slug)}`;
const relicHref = (name) => `#/relic/${encodeURIComponent(name)}`;
const dropsHref = (name) => `#/drops/${encodeURIComponent(name)}`;

function table(headers, rows, cls = "") {
  if (!rows.length) return "";
  return `<table class="${cls}"><thead><tr>${headers
    .map((h) => `<th class="${h.num ? "num" : ""}">${esc(h.label ?? h)}</th>`)
    .join("")}</tr></thead><tbody>${rows.join("")}</tbody></table>`;
}

// ---------- status ----------

let statusTimer = null;
async function refreshStatus() {
  let s;
  try {
    s = await api("/api/status");
  } catch {
    statusEl.textContent = "server offline";
    return null;
  }
  const bits = [];
  if (s.sync.running) bits.push(`sync: ${s.sync.step} ${s.sync.detail ?? ""}`);
  if (s.sweep.running) bits.push(`harga ${s.sweep.done}/${s.sweep.total}`);
  statusEl.classList.toggle("busy", s.sync.running || s.sweep.running);
  statusEl.textContent = bits.length
    ? bits.join(" · ")
    : `${s.relics} relic · ${s.availableRelics} farmable · ${s.prices} harga`;
  statusEl.title = s.syncedAt ? `catalog synced ${ago(s.syncedAt)} ago` : "catalog never synced";

  clearTimeout(statusTimer);
  if (s.sync.running || s.sweep.running) statusTimer = setTimeout(refreshStatus, 2000);
  return s;
}

document.getElementById("syncBtn").addEventListener("click", async () => {
  await post("/api/sync", {});
  toast("Sync jalan di background…");
  refreshStatus();
});

// ---------- search box ----------

function mountSearch(input, box, fetcher, renderItem, onPick) {
  let items = [];
  let cursor = -1;
  let timer = null;

  const close = () => {
    box.hidden = true;
    cursor = -1;
  };
  const draw = () => {
    box.innerHTML = items
      .map((it, i) => `<div data-i="${i}" class="${i === cursor ? "on" : ""}">${renderItem(it)}</div>`)
      .join("");
    box.hidden = !items.length;
  };

  const run = async () => {
    const q = input.value.trim();
    if (q.length < 2) return close();
    try {
      items = (await fetcher(q)).slice(0, 14);
    } catch {
      items = [];
    }
    cursor = -1;
    draw();
  };

  input.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(run, 160);
  });
  input.addEventListener("keydown", (e) => {
    if (box.hidden) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      cursor = (cursor + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length;
      draw();
    } else if (e.key === "Enter") {
      e.preventDefault();
      const pick = items[cursor === -1 ? 0 : cursor];
      if (pick) {
        close();
        onPick(pick);
      }
    } else if (e.key === "Escape") close();
  });
  box.addEventListener("mousedown", (e) => {
    const row = e.target.closest("[data-i]");
    if (!row) return;
    e.preventDefault();
    close();
    onPick(items[Number(row.dataset.i)]);
  });
  input.addEventListener("blur", () => setTimeout(close, 150));
}

function searchHtml(id, placeholder) {
  return `<div class="searchwrap">
    <input id="${id}" type="search" placeholder="${attr(placeholder)}" autocomplete="off" spellcheck="false">
    <div class="suggest" id="${id}-box" hidden></div>
  </div>`;
}

// ---------- market ----------

async function marketHome() {
  const wl = await api("/api/watchlist");
  const rows = wl.items.map(
    (i) => `<tr>
      <td><a href="#/market/${encodeURIComponent(i.slug)}">${esc(i.name)}</a></td>
      <td class="num">${plat(i.price?.sell)}</td>
      <td class="num">${plat(i.price?.buy)}</td>
      <td class="num">${duc(i.ducats)}</td>
      <td class="num dim">${ago(i.price?.at)}</td>
      <td class="num"><button class="tiny ghost" data-act="watch" data-slug="${attr(i.slug)}" data-on="0">×</button></td>
    </tr>`,
  );

  view.innerHTML = `<div class="wrap">
    <div class="head">
      <h1>Market</h1>
      <p class="hint">Harga warframe.market, cuma dari player yang lagi online / in-game.</p>
    </div>
    <div class="row">${searchHtml("q", "Cari item… (saryn prime set, primed continuity, axi a21)")}</div>
    <h2>Watchlist</h2>
    ${
      rows.length
        ? table(
            ["Item", { label: "Sell", num: 1 }, { label: "Buy", num: 1 }, { label: "Ducat", num: 1 }, { label: "Update", num: 1 }, ""],
            rows,
          )
        : `<div class="empty">Belum ada item yang di-watch. Buka item terus klik ☆.</div>`
    }
  </div>`;

  mountSearch(
    document.getElementById("q"),
    document.getElementById("q-box"),
    async (q) => (await api(`/api/search?q=${encodeURIComponent(q)}`)).results,
    (i) =>
      `<span>${esc(i.name)}</span><span class="kind">${esc(
        i.tags.includes("set") ? "set" : (i.tags[0] ?? ""),
      )}</span>`,
    (i) => (location.hash = `#/market/${encodeURIComponent(i.slug)}`),
  );
}

let marketOpts = { slug: null, rank: null, subtype: null };

function orderRows(orders, kind, itemName) {
  return orders.map((o) => {
    // the exact line warframe.market tells you to whisper
    const line = `/w ${o.user.ingameName} Hi! I want to ${kind}: "${itemName}" for ${o.platinum} platinum. (warframe.market)`;
    return `<tr>
      <td>${esc(o.user.ingameName)} <span class="dim">${o.user.status === "ingame" ? "●" : "○"}</span></td>
      <td class="num">${plat(o.platinum)}</td>
      <td class="num dim">${o.quantity}</td>
      <td class="num"><button class="tiny ghost" data-act="copy" data-text="${attr(line)}">copy</button></td>
    </tr>`;
  });
}

async function marketItemView(slug) {
  // options belong to the item you're looking at, not to the session
  if (marketOpts.slug !== slug) marketOpts = { slug, rank: null, subtype: null };
  const qs = new URLSearchParams();
  if (marketOpts.rank !== null) qs.set("rank", marketOpts.rank);
  if (marketOpts.subtype) qs.set("subtype", marketOpts.subtype);
  const d = await api(`/api/market/${encodeURIComponent(slug)}${qs.size ? "?" + qs : ""}`);
  const i = d.item;

  const controls = [];
  if (i.maxRank !== null && i.maxRank !== undefined) {
    const ar = d.applied.rank;
    controls.push(`<select id="rank" title="Order book kecampur kalau rank-nya gak difilter">
      <option value="all" ${ar === null ? "selected" : ""}>semua rank</option>
      <option value="0" ${ar === 0 ? "selected" : ""}>rank 0 (unranked)</option>
      <option value="${i.maxRank}" ${ar === i.maxRank ? "selected" : ""}>rank ${i.maxRank} (max)</option>
    </select>`);
  }
  if (i.subtypes?.length) {
    controls.push(
      `<select id="subtype"><option value="">semua subtype</option>${i.subtypes
        .map((s) => `<option ${d.applied.subtype === s ? "selected" : ""}>${esc(s)}</option>`)
        .join("")}</select>`,
    );
  }

  const p = d.price;
  const priceChips = `<div class="row" style="margin:12px 0">
    <span class="chip big">sell termurah ${plat(p?.sell)}</span>
    <span class="chip big">median top-5 ${plat(p?.sellMed ? Math.round(p.sellMed) : null)}</span>
    <span class="chip big">buy tertinggi ${plat(p?.buy)}</span>
    ${i.ducats ? `<span class="chip big">${duc(i.ducats)} ducat</span>` : ""}
    <span class="chip dim">update ${ago(p?.at)}</span>
  </div>`;

  let setHtml = "";
  if (d.setBreakdown) {
    const b = d.setBreakdown;
    const rows = b.parts.map(
      (part) => `<tr>
        <td><a href="#/market/${encodeURIComponent(part.slug)}">${esc(part.name)}</a></td>
        <td class="num dim">×${part.qty}</td>
        <td class="num">${plat(part.price?.sell)}</td>
        <td class="num">${duc(part.ducats)}</td>
      </tr>`,
    );
    const diff = p?.sell != null && b.complete ? p.sell - b.sumSell : null;
    setHtml = `<h2>Set vs per-part</h2>
      <div class="card">
        ${table(["Part", { label: "Qty", num: 1 }, { label: "Sell", num: 1 }, { label: "Ducat", num: 1 }], rows)}
        <div class="row" style="margin-top:10px">
          <span class="chip big">beli per-part ${plat(b.sumSell)}</span>
          <span class="chip big">beli set ${plat(p?.sell)}</span>
          ${
            diff === null
              ? `<span class="chip dim">harga part belum lengkap</span>`
              : diff > 0
                ? `<span class="chip big good">per-part lebih murah ${diff}p</span>`
                : `<span class="chip big good">set lebih murah ${-diff}p</span>`
          }
        </div>
      </div>`;
  }

  const relicChips = d.relics.length
    ? `<h2>Dari relic</h2><div class="row">${d.relics
        .map(
          (r) =>
            `<a class="chip click ${r.available ? "good" : ""}" href="${relicHref(r.relic)}">${esc(
              r.relic.replace(/ Relic$/, ""),
            )} · ${esc(r.rarity ?? "")} ${pct(r.chance.Radiant)}${r.available ? "" : " · vaulted"}</a>`,
        )
        .join("")}</div>`
    : "";

  view.innerHTML = `<div class="wrap">
    <div class="row head">
      <div>
        <h1>${esc(i.name)}</h1>
        <div class="row">
          ${i.tags.map((t) => `<span class="chip">${esc(t)}</span>`).join("")}
          <a class="chip click" href="${attr(marketLink(i.slug))}" target="_blank" rel="noreferrer">warframe.market ↗</a>
          ${d.relic ? `<a class="chip click" href="${relicHref(d.relic.name)}">isi relic →</a>` : ""}
          ${d.partOf.map((s) => `<a class="chip click" href="#/market/${encodeURIComponent(s.slug)}">bagian dari ${esc(s.name)}</a>`).join("")}
        </div>
      </div>
      <div class="row" style="margin-left:auto">
        <button class="${d.watched ? "primary" : "ghost"}" data-act="watch" data-slug="${attr(i.slug)}" data-on="${d.watched ? 0 : 1}">
          ${d.watched ? "★ di-watch" : "☆ watch"}
        </button>
        <span class="chip">inventory <span class="stepper">
          <button class="tiny" data-act="own" data-slug="${attr(i.slug)}" data-delta="-1">−</button>
          <b class="${d.owned ? "has" : ""}" id="own-${attr(i.slug)}">${d.owned}</b>
          <button class="tiny" data-act="own" data-slug="${attr(i.slug)}" data-delta="1">+</button>
        </span></span>
      </div>
    </div>
    ${controls.length ? `<div class="row">${controls.join("")}</div>` : ""}
    ${priceChips}
    <div class="split">
      <div class="card">
        <h2 style="margin-top:0">Sell orders <span class="dim">— lo beli dari sini</span></h2>
        ${
          d.book.sell.length
            ? table(["Player", { label: "Plat", num: 1 }, { label: "Qty", num: 1 }, ""], orderRows(d.book.sell, "buy", i.name))
            : `<div class="empty">Gak ada seller online.</div>`
        }
      </div>
      <div class="card">
        <h2 style="margin-top:0">Buy orders <span class="dim">— lo jual ke sini</span></h2>
        ${
          d.book.buy.length
            ? table(["Player", { label: "Plat", num: 1 }, { label: "Qty", num: 1 }, ""], orderRows(d.book.buy, "sell", i.name))
            : `<div class="empty">Gak ada buyer online.</div>`
        }
      </div>
    </div>
    ${setHtml}
    ${relicChips}
    ${
      d.relics.length || d.setBreakdown
        ? `<div class="row" style="margin-top:14px"><a class="chip click" href="${dropsHref(i.name)}">cek semua sumber drop →</a></div>`
        : ""
    }
  </div>`;

  document.getElementById("rank")?.addEventListener("change", (e) => {
    marketOpts.rank = e.target.value || null;
    marketItemView(slug);
  });
  document.getElementById("subtype")?.addEventListener("change", (e) => {
    marketOpts.subtype = e.target.value || null;
    marketItemView(slug);
  });
}

// ---------- relics ----------

async function relicsHome() {
  const refinement = prefs.get("refinement", "Radiant");
  const availableOnly = prefs.get("availableOnly", true);
  const d = await api(
    `/api/relics/ranking?refinement=${refinement}&available=${availableOnly ? 1 : 0}`,
  );

  const rows = d.relics.map(
    (r, n) => `<tr>
      <td class="num dim">${n + 1}</td>
      <td><a href="${relicHref(r.name)}">${esc(r.name)}</a> ${r.available ? "" : `<span class="chip">vaulted</span>`}</td>
      <td class="num">${r.priced ? plat(r.plat) : `<span class="dim" title="harga isinya belum diambil">?</span>`}</td>
      <td class="num">${duc(Math.round(r.ducats))}</td>
      <td>${r.best ? `<a href="${dropsHref(r.best.name)}" class="${rarityClass(r.best.rarity)}">${esc(r.best.name)}</a> ${plat(r.best.sell)}` : `<span class="dim">—</span>`}</td>
      <td class="num dim">${r.priced}/${r.tradable}</td>
    </tr>`,
  );

  view.innerHTML = `<div class="wrap">
    <div class="head">
      <h1>Relic & drop</h1>
      <p class="hint">Cari relic, prime part, mod, apa aja yang ada di drop table. Ranking di bawah pakai harga yang udah ke-cache.</p>
    </div>
    <div class="row">${searchHtml("q", "Cari relic / item… (lith s18, saryn prime chassis, serration)")}</div>

    <h2>Relic paling cuan</h2>
    <div class="filters">
      <select id="ref">${["Intact", "Exceptional", "Flawless", "Radiant"]
        .map((r) => `<option ${r === d.refinement ? "selected" : ""}>${r}</option>`)
        .join("")}</select>
      <label class="chip click"><input type="checkbox" id="avail" ${availableOnly ? "checked" : ""}> cuma yang lagi farmable</label>
      <button id="sweepBtn" class="ghost" title="Ambil harga semua prime part dari warframe.market (~4 menit)">Refresh harga prime</button>
      ${d.unpriced ? `<span class="chip warn">${d.unpriced} relic isinya belum ada harga</span>` : ""}
      <span class="chip dim">harga tertua: ${ago(d.oldestPrice)}</span>
    </div>
    ${
      rows.length
        ? table(
            ["#", "Relic", { label: `EV plat`, num: 1 }, { label: "EV ducat", num: 1 }, "Item termahal", { label: "Harga ada", num: 1 }],
            rows,
          )
        : `<div class="empty">Belum ada harga sama sekali — klik "Refresh harga prime" dulu.</div>`
    }
    <p class="hint">EV = rata-rata hasil sekali buka relic (chance × harga terendah). Belum dikurangin biaya farming, ya.</p>
  </div>`;

  mountSearch(
    document.getElementById("q"),
    document.getElementById("q-box"),
    async (q) => (await api(`/api/drops/search?q=${encodeURIComponent(q)}`)).results,
    (r) =>
      `<span>${esc(r.name)}</span><span class="kind">${
        r.kind === "relic" ? (r.available ? "relic ·farmable" : "relic ·vaulted") : r.kind
      }</span>`,
    (r) => {
      location.hash =
        r.kind === "relic" ? relicHref(r.name) : r.kind === "set" ? `#/set/${encodeURIComponent(r.slug)}` : dropsHref(r.name);
    },
  );

  document.getElementById("ref").addEventListener("change", (e) => {
    prefs.set("refinement", e.target.value);
    relicsHome();
  });
  document.getElementById("avail").addEventListener("change", (e) => {
    prefs.set("availableOnly", e.target.checked);
    relicsHome();
  });
  document.getElementById("sweepBtn").addEventListener("click", async () => {
    await post("/api/sweep", {});
    toast("Ambil harga semua prime part… bisa 4 menitan, liat status di kanan atas.");
    refreshStatus();
  });
}

async function relicView(name) {
  const d = await api(`/api/relic?name=${encodeURIComponent(name)}`);
  const refs = ["Intact", "Exceptional", "Flawless", "Radiant"];

  const rows = d.rewards.map(
    (r) => `<tr>
      <td class="${rarityClass(r.rarity)}">
        ${r.slug ? `<a href="#/market/${encodeURIComponent(r.slug)}">${esc(r.name)}</a>` : esc(r.name)}
      </td>
      <td class="${rarityClass(r.rarity)}">${esc(r.rarity ?? "")}</td>
      ${refs.map((ref) => `<td class="num dim">${pct(r.chance[ref])}</td>`).join("")}
      <td class="num">${plat(r.price?.sell)}</td>
      <td class="num">${duc(r.ducats)}</td>
      <td class="num">${r.slug ? `<a class="chip click" href="${dropsHref(r.name)}">drop</a>` : ""}</td>
    </tr>`,
  );

  const sources = d.sources.map(
    (s) => `<tr>
      <td>${esc(s.place)}</td>
      <td class="${rarityClass(s.rarity)}">${esc(s.rarity ?? "")}</td>
      <td class="num">${pct(s.chance)}</td>
    </tr>`,
  );

  view.innerHTML = `<div class="wrap">
    <div class="head">
      <h1>${esc(d.relic.name)}</h1>
      <div class="row">
        <span class="chip">${esc(d.relic.tier)}</span>
        <span class="chip ${d.relic.available ? "good" : "bad"}">${d.relic.available ? "lagi farmable" : "vaulted"}</span>
        ${d.relic.slug ? `<a class="chip click" href="#/market/${encodeURIComponent(d.relic.slug)}">harga relic →</a>` : ""}
        ${d.relic.slug ? `<a class="chip click" href="${attr(marketLink(d.relic.slug))}" target="_blank" rel="noreferrer">warframe.market ↗</a>` : ""}
      </div>
    </div>

    <div class="row" style="margin-bottom:16px">
      ${refs
        .map(
          (ref) =>
            `<span class="chip big"><b>${ref}</b> ${plat(d.ev[ref].plat)}p · ${duc(Math.round(d.ev[ref].ducats))}d</span>`,
        )
        .join("")}
      ${d.stale ? `<span class="chip warn">${d.stale} harga masih basi</span>` : ""}
    </div>

    <h2>Isi relic</h2>
    ${table(
      ["Item", "Rarity", ...refs.map((r) => ({ label: r.slice(0, 4), num: 1 })), { label: "Plat", num: 1 }, { label: "Ducat", num: 1 }, ""],
      rows,
    )}

    <h2>Didapat dari ${d.sources.length ? `(${d.sources.length} tempat)` : ""}</h2>
    ${
      sources.length
        ? table(["Tempat", "Rarity", { label: "Chance", num: 1 }], sources)
        : `<div class="empty">Lagi gak drop di mana-mana — vaulted. Cuma bisa beli di market atau nunggu Prime Resurgence.</div>`
    }
  </div>`;
}

async function dropsView(name) {
  const d = await api(`/api/item?name=${encodeURIComponent(name)}`);
  const relics = d.relics.map(
    (r) => `<tr>
      <td><a href="${relicHref(r.relic)}">${esc(r.relic)}</a></td>
      <td>${r.available ? `<span class="chip good">farmable</span>` : `<span class="chip">vaulted</span>`}</td>
      <td class="${rarityClass(r.rarity)}">${esc(r.rarity ?? "")}</td>
      <td class="num dim">${pct(r.chance.Intact)}</td>
      <td class="num">${pct(r.chance.Radiant)}</td>
    </tr>`,
  );
  const sources = d.sources.map(
    (s) => `<tr>
      <td>${esc(s.place)}</td>
      <td class="${rarityClass(s.rarity)}">${esc(s.rarity ?? "")}</td>
      <td class="num">${pct(s.chance)}</td>
    </tr>`,
  );

  view.innerHTML = `<div class="wrap">
    <div class="head">
      <h1>${esc(d.name)}</h1>
      <div class="row">
        ${d.price?.sell != null ? `<span class="chip big">sell ${plat(d.price.sell)}</span>` : ""}
        ${d.item?.ducats ? `<span class="chip big">${duc(d.item.ducats)} ducat</span>` : ""}
        ${d.item ? `<a class="chip click" href="#/market/${encodeURIComponent(d.item.slug)}">market →</a>` : ""}
        ${d.set ? `<a class="chip click" href="#/set/${encodeURIComponent(d.set.slug)}">${esc(d.set.name)} →</a>` : ""}
      </div>
    </div>
    ${
      relics.length
        ? `<h2>Relic yang ngedrop ini</h2>${table(
            ["Relic", "Status", "Rarity", { label: "Intact", num: 1 }, { label: "Radiant", num: 1 }],
            relics,
          )}`
        : ""
    }
    ${
      sources.length
        ? `<h2>Sumber lain (${d.sources.length})</h2>${table(["Tempat", "Rarity", { label: "Chance", num: 1 }], sources)}`
        : ""
    }
    ${!relics.length && !sources.length ? `<div class="empty">Gak ketemu di drop table mana pun.</div>` : ""}
  </div>`;
}

async function setView(slug) {
  const d = await api(`/api/set/${encodeURIComponent(slug)}`);
  const cards = d.parts.map(
    (p) => `<div class="card">
      <div class="row spread">
        <div><a href="#/market/${encodeURIComponent(p.slug)}"><b>${esc(p.name)}</b></a>
          <span class="dim">×${p.qty}</span></div>
        <span class="stepper">
          <button class="tiny" data-act="own" data-slug="${attr(p.slug)}" data-delta="-1">−</button>
          <b class="${p.owned ? "has" : ""}" id="own-${attr(p.slug)}">${p.owned}</b>
          <button class="tiny" data-act="own" data-slug="${attr(p.slug)}" data-delta="1">+</button>
        </span>
      </div>
      <div class="row" style="margin:6px 0">
        <span class="chip">sell ${plat(p.price?.sell)}</span>
        <span class="chip">${duc(p.ducats)} ducat</span>
      </div>
      <div class="row">
        ${
          p.relics.length
            ? p.relics
                .map(
                  (r) =>
                    `<a class="chip click ${r.available ? "good" : ""}" href="${relicHref(r.relic)}">${esc(
                      r.relic.replace(/ Relic$/, ""),
                    )} ${pct(r.chance.Radiant)}</a>`,
                )
                .join("")
            : `<span class="chip">bukan dari relic</span>`
        }
      </div>
    </div>`,
  );

  view.innerHTML = `<div class="wrap">
    <div class="row head">
      <div>
        <h1>${esc(d.set.name)}</h1>
        <div class="row">
          <span class="chip big">set ${plat(d.price?.sell)}</span>
          <a class="chip click" href="#/market/${encodeURIComponent(d.set.slug)}">market →</a>
        </div>
      </div>
    </div>
    <div class="cards three">${cards.join("")}</div>
  </div>`;
}

// ---------- tracker ----------

const CATEGORIES = ["semua", "warframe", "primary", "secondary", "melee", "companion", "archwing", "other"];
let primeCache = null;

async function trackerView(force = false) {
  if (!primeCache || force) primeCache = (await api("/api/tracker/primes")).sets;
  const f = prefs.get("trackerFilters", { cat: "semua", status: "semua", q: "", hideDone: false });

  const sets = primeCache.filter((s) => {
    if (f.cat !== "semua" && s.category !== f.cat) return false;
    if (f.q && !s.name.toLowerCase().includes(f.q.toLowerCase())) return false;
    if (f.hideDone && s.complete) return false;
    if (f.status === "diincer" && !s.wanted) return false;
    if (f.status === "farmable" && s.status !== "farmable") return false;
    if (f.status === "vaulted" && s.status !== "vaulted") return false;
    if (f.status === "belum mastered" && s.mastered) return false;
    return true;
  });

  const badge = { farmable: "good", partial: "gold", vaulted: "bad", other: "" };
  const cards = sets.map((s) => {
    const done = s.parts.filter((p) => p.owned >= p.qty).length;
    return `<div class="card setcard">
      <div class="title">
        <span class="name">${esc(s.name)}</span>
        <span class="chip ${badge[s.status]}">${s.status}</span>
        <span class="row" style="margin-left:auto">
          <button class="tiny ${s.wanted ? "primary" : "ghost"}" data-act="want" data-slug="${attr(s.slug)}" data-on="${s.wanted ? 0 : 1}" title="Masukin ke farm list">${s.wanted ? "★" : "☆"}</button>
          ${
            s.masterable
              ? `<label class="chip click" title="Udah di-master"><input type="checkbox" data-act="master" data-id="${attr(s.gameRef)}" ${s.mastered ? "checked" : ""}> MR</label>`
              : ""
          }
        </span>
      </div>
      <div class="parts">
        ${s.parts
          .map(
            (p) => `<div class="part ${p.owned >= p.qty ? "done" : ""}">
              <span class="pname">${esc(p.short)}${p.qty > 1 ? ` ×${p.qty}` : ""}</span>
              ${s.status === "partial" && p.inRelics && !p.farmable ? `<span class="vault">vaulted</span>` : ""}
              <span class="stepper">
                <button class="tiny" data-act="own" data-slug="${attr(p.slug)}" data-delta="-1">−</button>
                <b class="${p.owned ? "has" : ""}" id="own-${attr(p.slug)}">${p.owned}</b>
                <button class="tiny" data-act="own" data-slug="${attr(p.slug)}" data-delta="1">+</button>
              </span>
            </div>`,
          )
          .join("")}
      </div>
      <div class="row">
        <div class="bar" style="flex:1"><i style="width:${s.parts.length ? (done / s.parts.length) * 100 : 0}%"></i></div>
        <span class="dim mono">${done}/${s.parts.length}</span>
        <a class="chip click" href="#/set/${encodeURIComponent(s.slug)}">detail</a>
      </div>
    </div>`;
  });

  const total = primeCache.length;
  const complete = primeCache.filter((s) => s.complete).length;
  const wanted = primeCache.filter((s) => s.wanted).length;
  const mastered = primeCache.filter((s) => s.mastered).length;

  view.innerHTML = `<div class="wrap">
    <div class="head row spread">
      <div>
        <h1>Prime tracker</h1>
        <p class="hint">Catat part yang udah lo punya. Bintangin set buat masuk farm list.</p>
      </div>
      <div class="row">
        <a class="chip click" href="#/farm">farm list (${wanted}) →</a>
        <a class="chip click" href="#/sell">jual / ducat →</a>
      </div>
    </div>
    <div class="row" style="margin-bottom:12px">
      <span class="chip big">${complete}/${total} set lengkap</span>
      <span class="chip big">${mastered} mastered</span>
      <span class="chip big">${wanted} diincer</span>
    </div>
    <div class="filters">
      ${CATEGORIES.map((c) => `<span class="chip click ${f.cat === c ? "on" : ""}" data-act="cat" data-v="${c}">${c}</span>`).join("")}
      <select id="status">${["semua", "diincer", "farmable", "vaulted", "belum mastered"]
        .map((s) => `<option ${f.status === s ? "selected" : ""}>${s}</option>`)
        .join("")}</select>
      <label class="chip click"><input type="checkbox" id="hideDone" ${f.hideDone ? "checked" : ""}> sembunyiin yang lengkap</label>
      <input id="tq" type="search" placeholder="filter nama…" value="${attr(f.q)}" style="width:180px">
      <span class="dim">${sets.length} set</span>
    </div>
    ${cards.length ? `<div class="cards three">${cards.join("")}</div>` : `<div class="empty">Gak ada yang cocok sama filter.</div>`}
  </div>`;

  const save = (patch) => {
    prefs.set("trackerFilters", { ...f, ...patch });
    trackerView();
  };
  document.getElementById("status").addEventListener("change", (e) => save({ status: e.target.value }));
  document.getElementById("hideDone").addEventListener("change", (e) => save({ hideDone: e.target.checked }));
  let t = null;
  document.getElementById("tq").addEventListener("input", (e) => {
    clearTimeout(t);
    const v = e.target.value;
    t = setTimeout(() => save({ q: v }), 250);
  });
}

async function farmView() {
  const d = await api("/api/tracker/farm");
  if (!d.sets.length) {
    view.innerHTML = `<div class="wrap"><div class="head"><h1>Farm list</h1></div>
      <div class="empty">Belum ada set yang lo incer. Buka <a href="#/tracker">Tracker</a>, klik ☆ di set yang mau lo farm.</div></div>`;
    return;
  }

  const relicCards = d.relics.map(
    (r) => `<div class="card">
      <div class="row spread">
        <a href="${relicHref(r.relic)}"><b>${esc(r.relic)}</b></a>
        <span class="chip good">${r.parts.length} part kepake</span>
      </div>
      <div class="row" style="margin:6px 0">
        ${r.parts
          .map(
            (p) =>
              `<span class="chip ${rarityClass(p.rarity)}">${esc(p.name)} · ${pct(p.chance.Radiant)} rad</span>`,
          )
          .join("")}
      </div>
      ${table(
        ["Farm di", { label: "Chance", num: 1 }],
        r.sources.map((s) => `<tr><td>${esc(s.place)}</td><td class="num">${pct(s.chance)}</td></tr>`),
      )}
    </div>`,
  );

  const missing = d.missing.map(
    (p) => `<tr>
      <td><a href="${dropsHref(p.name)}">${esc(p.name)}</a></td>
      <td class="num">${p.missing}</td>
      <td class="dim">${esc(p.sets.join(", "))}</td>
      <td class="num">${p.farmableRelics ? `<span class="chip good">${p.farmableRelics} relic</span>` : `<span class="chip bad">vaulted</span>`}</td>
    </tr>`,
  );

  const vaulted = d.vaulted.map(
    (p) => `<tr>
      <td><a href="#/market/${encodeURIComponent(p.slug)}">${esc(p.name)}</a></td>
      <td class="num">${p.missing}</td>
      <td class="num">${plat(p.price?.sell)}</td>
      <td class="num">${plat(p.price?.sell != null ? p.price.sell * p.missing : null)}</td>
    </tr>`,
  );

  view.innerHTML = `<div class="wrap">
    <div class="head row spread">
      <div><h1>Farm list</h1><p class="hint">Relic diurutin dari yang paling banyak ngasih part yang lo butuhin.</p></div>
      <a class="chip click" href="#/tracker">← tracker</a>
    </div>
    <div class="row" style="margin-bottom:14px">
      ${d.sets
        .map((s) => `<span class="chip big">${esc(s.name)} <span class="dim">${s.done}/${s.total}</span></span>`)
        .join("")}
    </div>

    <h2>Part yang masih kurang</h2>
    ${
      missing.length
        ? table(["Part", { label: "Kurang", num: 1 }, "Buat set", { label: "Relic", num: 1 }], missing)
        : `<div class="empty">Semua part udah lengkap 🎉</div>`
    }

    ${relicCards.length ? `<h2>Relic yang worth difarm (${relicCards.length})</h2><div class="cards two">${relicCards.join("")}</div>` : ""}

    ${
      vaulted.length
        ? `<h2>Vaulted — beli aja di market</h2>${table(
            ["Part", { label: "Kurang", num: 1 }, { label: "Harga", num: 1 }, { label: "Total", num: 1 }],
            vaulted,
          )}`
        : ""
    }
  </div>`;
}

async function sellView() {
  const d = await api("/api/tracker/sell");
  const adviceChip = { sell: `<span class="chip good">jual plat</span>`, ducats: `<span class="chip gold">ducat</span>`, hold: `<span class="chip">simpen</span>` };
  const rows = d.items.map(
    (r) => `<tr>
      <td><a href="#/market/${encodeURIComponent(r.slug)}">${esc(r.name)}</a></td>
      <td class="num">${r.spare}</td>
      <td class="num">${plat(r.price?.sell)}</td>
      <td class="num">${duc(r.ducats)}</td>
      <td class="num dim">${r.ratio ?? "—"}</td>
      <td>${adviceChip[r.advice]}</td>
    </tr>`,
  );

  view.innerHTML = `<div class="wrap">
    <div class="head row spread">
      <div><h1>Jual / ducat</h1><p class="hint">Part nganggur: yang gak kepake buat set yang lo incer. Rasio ≥ 10 ducat/plat atau harga ≤ 4p = mending ducat-in aja.</p></div>
      <a class="chip click" href="#/tracker">← tracker</a>
    </div>
    ${
      rows.length
        ? `<div class="row" style="margin-bottom:12px">
             <span class="chip big">potensi ${plat(Math.round(d.totals.plat))} plat</span>
             <span class="chip big">${duc(Math.round(d.totals.ducats))} ducat</span>
           </div>
           ${table(["Item", { label: "Nganggur", num: 1 }, { label: "Plat", num: 1 }, { label: "Ducat", num: 1 }, { label: "duc/plat", num: 1 }, "Saran"], rows)}`
        : `<div class="empty">Inventory lo kosong. Tambahin part di tab Tracker (tombol + di tiap part).</div>`
    }
  </div>`;
}

// ---------- mastery ----------

let masteryCache = null;

async function masteryView(force = false) {
  if (!masteryCache || force) masteryCache = (await api("/api/mastery")).items;
  const f = prefs.get("masteryFilters", { cat: "semua", q: "", hideDone: false, primeOnly: false });

  const cats = ["semua", ...new Set(masteryCache.map((i) => i.category))];
  const items = masteryCache.filter((i) => {
    if (f.cat !== "semua" && i.category !== f.cat) return false;
    if (f.hideDone && i.mastered) return false;
    if (f.primeOnly && !i.prime) return false;
    if (f.q && !i.name.toLowerCase().includes(f.q.toLowerCase())) return false;
    return true;
  });

  const doneAll = masteryCache.filter((i) => i.mastered);
  const xpDone = doneAll.reduce((a, i) => a + i.xp, 0);
  const xpAll = masteryCache.reduce((a, i) => a + i.xp, 0);

  const byCat = new Map();
  for (const i of masteryCache) {
    const c = byCat.get(i.category) ?? { n: 0, done: 0 };
    c.n++;
    if (i.mastered) c.done++;
    byCat.set(i.category, c);
  }

  const rows = items.map(
    (i) => `<tr>
      <td><input type="checkbox" data-act="master" data-id="${attr(i.id)}" ${i.mastered ? "checked" : ""}></td>
      <td class="${i.mastered ? "dim" : ""}">${esc(i.name)}</td>
      <td class="dim">${esc(i.category)}</td>
      <td class="num dim">${i.mr ?? 0}</td>
      <td class="num dim">${i.xp.toLocaleString()}</td>
      <td>${i.prime ? `<span class="chip gold">prime</span>` : ""}${i.vaulted ? `<span class="chip">vaulted</span>` : ""}</td>
    </tr>`,
  );

  view.innerHTML = `<div class="wrap">
    <div class="head">
      <h1>Mastery</h1>
      <p class="hint">Centang yang udah lo rank 30/40-in. XP di sini cuma dari item — MR lo juga dapet dari node, junction, intrinsics.</p>
    </div>
    <div class="row" style="margin-bottom:12px">
      <span class="chip big">${doneAll.length}/${masteryCache.length} item</span>
      <span class="chip big">${xpDone.toLocaleString()} / ${xpAll.toLocaleString()} XP</span>
    </div>
    <div class="card" style="margin-bottom:16px">
      ${[...byCat.entries()]
        .map(
          ([c, v]) => `<div class="row" style="margin:4px 0">
            <span style="width:140px" class="dim">${esc(c)}</span>
            <div class="bar" style="flex:1"><i style="width:${(v.done / v.n) * 100}%"></i></div>
            <span class="mono dim" style="width:64px;text-align:right">${v.done}/${v.n}</span>
          </div>`,
        )
        .join("")}
    </div>
    <div class="filters">
      ${cats
        .map((c) => `<span class="chip click ${f.cat === c ? "on" : ""}" data-act="mcat" data-v="${attr(c)}">${esc(c)}</span>`)
        .join("")}
      <label class="chip click"><input type="checkbox" id="mHide" ${f.hideDone ? "checked" : ""}> sembunyiin yang udah</label>
      <label class="chip click"><input type="checkbox" id="mPrime" ${f.primeOnly ? "checked" : ""}> prime doang</label>
      <input id="mq" type="search" placeholder="cari item…" value="${attr(f.q)}" style="width:180px">
      <span class="dim">${items.length} item</span>
    </div>
    ${rows.length ? table(["", "Item", "Kategori", { label: "MR", num: 1 }, { label: "XP", num: 1 }, ""], rows) : `<div class="empty">Gak ada yang cocok.</div>`}
  </div>`;

  const save = (patch) => {
    prefs.set("masteryFilters", { ...f, ...patch });
    masteryView();
  };
  document.getElementById("mHide").addEventListener("change", (e) => save({ hideDone: e.target.checked }));
  document.getElementById("mPrime").addEventListener("change", (e) => save({ primeOnly: e.target.checked }));
  let t = null;
  document.getElementById("mq").addEventListener("input", (e) => {
    clearTimeout(t);
    const v = e.target.value;
    t = setTimeout(() => save({ q: v }), 250);
  });
}

// ---------- actions ----------

view.addEventListener("click", async (e) => {
  const el = e.target.closest("[data-act]");
  if (!el) return;
  const act = el.dataset.act;

  if (act === "own") {
    const slug = el.dataset.slug;
    const box = document.getElementById(`own-${slug}`);
    const next = Math.max(0, Number(box.textContent) + Number(el.dataset.delta));
    const r = await post("/api/tracker/owned", { slug, qty: next });
    box.textContent = r.qty;
    box.classList.toggle("has", r.qty > 0);
    if (primeCache) {
      for (const s of primeCache) {
        if (s.slug === slug) s.ownedSets = r.qty;
        for (const p of s.parts) if (p.slug === slug) p.owned = r.qty;
      }
    }
    const part = el.closest(".part");
    if (part) {
      const qty = Number(part.querySelector(".pname").textContent.match(/×(\d+)/)?.[1] ?? 1);
      part.classList.toggle("done", r.qty >= qty);
    }
    return;
  }

  if (act === "want") {
    await post("/api/tracker/wanted", { slug: el.dataset.slug, on: el.dataset.on === "1" });
    primeCache = null;
    trackerView(true);
    return;
  }

  if (act === "watch") {
    await post("/api/watchlist", { slug: el.dataset.slug, on: el.dataset.on === "1" });
    route();
    return;
  }

  if (act === "copy") {
    try {
      await navigator.clipboard.writeText(el.dataset.text);
      toast("Whisper udah di-copy, tinggal paste di chat game.");
    } catch {
      toast("Gagal copy — browser-nya nolak clipboard.");
    }
    return;
  }

  if (act === "cat") {
    prefs.set("trackerFilters", { ...prefs.get("trackerFilters", {}), cat: el.dataset.v });
    trackerView();
    return;
  }
  if (act === "mcat") {
    prefs.set("masteryFilters", { ...prefs.get("masteryFilters", {}), cat: el.dataset.v });
    masteryView();
    return;
  }
});

view.addEventListener("change", async (e) => {
  const el = e.target.closest("[data-act='master']");
  if (!el) return;
  await post("/api/tracker/mastered", { id: el.dataset.id, on: el.checked });
  if (masteryCache) {
    const hit = masteryCache.find((i) => i.id === el.dataset.id);
    if (hit) hit.mastered = el.checked;
  }
  if (primeCache) {
    for (const s of primeCache) if (s.gameRef === el.dataset.id) s.mastered = el.checked;
  }
});

// ---------- router ----------

const ROUTES = [
  [/^\/?$|^\/market$/, () => marketHome(), "market"],
  [/^\/market\/(.+)$/, (m) => marketItemView(decodeURIComponent(m[1])), "market"],
  [/^\/relics$/, () => relicsHome(), "relics"],
  [/^\/relic\/(.+)$/, (m) => relicView(decodeURIComponent(m[1])), "relics"],
  [/^\/drops\/(.+)$/, (m) => dropsView(decodeURIComponent(m[1])), "relics"],
  [/^\/set\/(.+)$/, (m) => setView(decodeURIComponent(m[1])), "relics"],
  [/^\/tracker$/, () => trackerView(), "tracker"],
  [/^\/farm$/, () => farmView(), "tracker"],
  [/^\/sell$/, () => sellView(), "tracker"],
  [/^\/mastery$/, () => masteryView(), "mastery"],
];

async function route() {
  const path = location.hash.replace(/^#/, "") || "/market";
  for (const [re, handler, tab] of ROUTES) {
    const m = re.exec(path);
    if (!m) continue;
    document
      .querySelectorAll("#tabs a")
      .forEach((a) => a.classList.toggle("on", a.dataset.tab === tab));
    try {
      await handler(m);
    } catch (err) {
      view.innerHTML = `<div class="wrap"><div class="empty">Error: ${esc(err.message)}</div></div>`;
    }
    view.scrollTop = 0;
    return;
  }
  location.hash = "#/market";
}

addEventListener("hashchange", route);
route();
refreshStatus();
