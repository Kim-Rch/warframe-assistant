# WARFRAME — assistant

Local helper that sits next to the game: **warframe.market prices**, a **relic &
drop finder**, and a **prime / mastery tracker**. Runs on `localhost`, no account,
no dependencies, nothing leaves your machine except the price lookups.

Companion to the local wiki project — different port (7778), same idea: one Node
process, `node:sqlite`, plain HTML/CSS/JS, no build step.

---

## Setup

Requires **Node.js 22.5+** (uses the built-in `node:sqlite`).

```powershell
npm run sync     # build the catalog: ~2 min the first time
npm start        # http://localhost:7778
```

`npm start` will sync by itself if the catalog is empty, so you can skip straight
to it. Everything is configurable through `.env` (copy `.env.example`), but the
defaults are fine.

---

## What's in it

### Market

Search any tradable item and see the live order book — only players who are
online or in-game right now, which is the only price that matters when you're
about to trade.

- lowest sell, median of the top 5, highest buy, ducat value
- **copy button** per order: puts `/w Player Hi! I want to buy: "Saryn Prime Set"
  for 78 platinum. (warframe.market)` on your clipboard, ready to paste in game
- **set vs per-part**: every part priced next to the full set, so you know whether
  to buy the set or hunt the pieces (and which way to sell)
- mods and arcanes default to **rank 0** — without a rank filter the order book
  mixes an unranked seller with a max-rank buyer and the spread is nonsense
- ☆ to keep an item on the watchlist

### Relic & drop

- **Relic view** — the full reward table with the chance at all four refinements,
  the plat and ducat value of each reward, expected value per run, and every
  place the relic currently drops (mission, rotation, chance)
- **Relic ranking** — relics sorted by expected platinum, so you can see what's
  actually worth cracking. Needs prices: hit *Refresh harga prime* once (it walks
  every prime part at 3 requests/second, ~4 minutes, in the background)
- **Drop finder** — type anything from the drop tables (a prime part, Serration,
  an Ayatan sculpture) and get every source with its rotation and drop chance
- Relics are marked **farmable** or **vaulted** based on whether DE's current drop
  tables hand them out at all. Prime Resurgence (Varzia/Aya) is not in the drop
  tables, so a "vaulted" relic may still be buyable from Varzia that week.

### Tracker

- every prime set, with each part's owned count (the `+` / `−` steppers)
- ☆ a set to put it on the **farm list**: it works out which parts you're missing,
  then ranks the farmable relics by how many of those parts they contain, with
  the best places to farm each relic. Parts nothing drops any more get listed
  separately with their market price, because buying is the only way in.
- **Jual / ducat** — parts you hold that no wanted set needs, with plat price
  next to ducat value and a call on which is worth more (≥ 10 ducats per plat,
  or under 5 plat, means ducat it)

### Mastery

Every masterable item with a checkbox, progress per category and the XP those
items are worth. Item XP only — your actual MR also counts nodes, junctions and
intrinsics. Modular oddities (amps, the Plexus) aren't in the source data.

---

## Where the data comes from

| Source | Used for | Notes |
| --- | --- | --- |
| `api.warframe.market/v2` | prices, item list, set composition | v1 is retired; capped at 3 req/s as the site asks |
| `drops.warframestat.us` | relic contents, every drop table | a parse of DE's official drop tables, follows their updates |
| `@wfcd/items` (jsDelivr) | the masterable item list | `api.warframestat.us` serves the same thing but is often down |

Prices are cached in SQLite (`PRICE_TTL_MIN`, 30 min by default). Opening an item
always refetches it; lists reuse whatever is cached and tell you how old it is.

---

## Files

```
src/config.js    paths, .env loader, upstream URLs
src/db.js        schema. catalog.db is rebuildable, user.db is yours
src/market.js    warframe.market client: rate limit, price cache, sweep job
src/sync.js      npm run sync — rebuilds the catalog
src/catalog.js   every query the UI needs
src/server.js    static files + JSON API
public/          the whole UI: index.html, app.js, style.css
```

`data/user.db` holds what you tracked — owned parts, wanted sets, mastery ticks,
watchlist. Nothing else writes to it. `GET /api/export` downloads it as JSON and
`POST /api/import` restores it; a catalog rebuild never touches it.

```powershell
npm run sync           # refresh items, drop tables, mastery list
npm run sync:full      # also re-check every set's composition
```

Run `npm run sync` after a Warframe update — new primes and relic changes land in
the drop tables within a day or so.

---

## Not in scope

No automation, no macros, no reading game memory. It's a second-monitor reference
tool: everything it knows comes from public APIs, and every trade is still you
typing in chat.
