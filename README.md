# Backend — scraper + API

Node + Playwright. **One dependency** (`playwright`); the HTTP API is built on
the standard `node:http` module.

The pipeline collects **company names** (builders, developers, agencies) from
Indian property portals and business directories, then cleans and de-duplicates
them. Fetches are paced per source so bulk runs stay slow enough to avoid
hammering a site.

```bash
npm install          # also installs Chromium via postinstall
npm start            # API on http://localhost:5174
npm run dev          # same, with --watch
npm test             # throttle, retry, and local company-name scrape tests
npm run probe:live -- --keyword "real estate agents" --city Thane --max 5
npm run test:live -- --cities Thane,Pune --pages 1
npm run resume
```

A crash, restart, or sleep leaves the plan `running`, and the server resumes that same run id on startup. A user Stop leaves the plan `stopped`. Resume that only with `POST /api/resume` or `npm run resume`.

If a plan says `done` but some cities were never attempted, continue the remaining cities:

```bat
curl -X POST http://localhost:5174/api/scrape -H "Content-Type: application/json" -d "{\"onlyUnfinished\":true}"
```

`POST /api/resume` does the same when the saved plan is `done` but cursors show unfinished cities.
npm run db:clear -- --yes
```

`db:clear` refuses to run without `--yes`. It was not run as part of this change.

## Operating signs accepted per source

Active still requires city proof, a phone or a verified own website, and one operating sign. These are the signs accepted when the page actually shows them:

| Source | Contact collected | Operating sign accepted |
|---|---|---|
| ExportersIndia | Profile address, profile phone, own website. The site helpline is ignored. | Own website live and showing the name and city, or GST status Active, or Open/Operational text. Years in business and a Verified badge are stored only. |
| RealEstateIndia | Profile address, own website. The shared `+91-8929175327` line is not treated as the company phone. | Own website showing the name and city, or GST status Active, or Open text. RERA "Not Available" is not an operating sign. |
| IndiaMART | Listing/profile phone, including virtual PNS numbers (`+91-79` / `+91-80`), marked as such. Address and city from the card or profile. | GST status Active shown on the page, or own website showing name and city. TrustSEAL and a GST Verified badge alone are not enough. |
| NoBroker | Builder name and project locality. A nobroker.in project URL is not an own website. | Developer official website, if the project page shows one, and that site shows the name and city. |
| NAREDCO | Member company name. City is not assumed from a national roll. | Own website showing the name and city, if a member page or site provides one. Membership alone is not city proof. |
| MagicBricks, CommonFloor, Sulekha | Profile phone, address, own website when the profile page exposes them. | Open/Operational, GST Active, or own website showing name and city. |
| 99acres, Housing, SquareYards, Justdial, TradeIndia | Same rules when a profile is reachable. Blocked pages are not bypassed. | Same as above. No sample data. |

Probe runs do not write leads or review rows.

Environment: `PORT` (default `5174`), `OUT_DIR` (default `./output`).

## Files

| File | Role |
|---|---|
| `src/runner.js` | the scraper core — `ScrapeRun` + `rebuild()`. Drives both the CLI and the API. |
| `src/server.js` | HTTP API, including the SSE progress stream |
| `src/index.js` | CLI front-end |
| `src/settings.js` | per-run throttle defaults and clamping |
| `src/throttle.js` | per-source limiter, backoff, Retry-After, block detection |
| `src/sites.js` | **the one file to edit** — per-source URL candidates, selectors, ready selectors |
| `src/extract.js` | JSON-LD / microdata / selector / heuristic extraction |
| `src/netharvest.js` | XHR-JSON and inline-state harvesting |
| `src/filter.js` | cleaning, junk rejection, de-duplication |
| `src/classify.js` | company vs person vs project |
| `src/browser.js` | Chromium launch, asset blocking, scrolling, popup dismissal |
| `src/store.js` | CSV / JSON / TXT writers, append-only raw log |
| `src/db.js` | MongoDB persistence — connection, indexes, upserts, queries |
| `src/migrate.js` | one-off import of `output/` into the database |
| `src/env.js` | loads `.env`; imported first by the CLI and the server |
| `src/cities.js` | the 30 built-in cities |

## Output

Written to `output/`:

| File | Contents |
|---|---|
| `companies.csv` | `sr, company_name, entity_type, sources, cities, category, keyword_match, times_seen` — UTF-8 BOM, opens clean in Excel |
| `companies.json` | the same data, structured |
| `companies.txt` | bare company names, one per line |
| `raw.jsonl` | every raw hit, appended live — a crashed run still leaves usable data |
| `probe/` | HTML + screenshot + match report per source (`--probe` only) |

`companies.txt` and `GET /api/export.txt` are the names-only bulk downloads.

## Configuration

Copy `.env.example` to `.env` and fill it in. Node 22 reads `.env` natively, so
there is no `dotenv` dependency. **`.env` is gitignored — never commit it.**

| Key | Default | Meaning |
|---|---|---|
| `MONGODB_URI` | — | Atlas / MongoDB connection string. Omit it and the engine writes files only. |
| `MONGODB_DB` | from the URI | database name |
| `STORAGE` | `both` | `files`, `mongo`, or `both` |
| `PORT` | `5174` | HTTP API port |
| `OUT_DIR` | `output` | where the CSV/JSON/TXT go |
| `SCRAPE_PAGES`, `SCRAPE_CONCURRENCY`, `SCRAPE_GLOBAL_CONCURRENCY`, `SCRAPE_MIN_DELAY_MS`, `SCRAPE_MAX_DELAY_MS`, `SCRAPE_MAX_RETRIES`, `SCRAPE_MAX_PAGES_PER_SOURCE` | see `src/settings.js` | per-run defaults; the UI can still override each one |
| `HEADFUL` | unset | `1` shows the browser window |
| `PROXY_URL` | unset | outbound proxy |

## Database

`STORAGE=both` (the default) writes the `output/` files **and** MongoDB, so
nothing that worked before stops working. Three collections:

| Collection | One document per | Notes |
|---|---|---|
| `companies` | de-duplicated company | `_id` is the dedupe key from `filter.js`, so a re-scrape **merges**: `sources` and `cities` are unioned, `times_seen` accumulates, the longest spelling wins |
| `raw_names` | raw hit | insert-only, tagged with `run_id` — the database twin of `raw.jsonl` |
| `runs` | run | sites, cities, settings, counts, per-source status, start and finish times |

Indexes are created on first connect: `company`, `entity_type`, `sources`,
`cities`, `times_seen`, `last_seen` on companies; `run_id`, `name` and
`source+city` on raw names.

A database that is unreachable **never kills a run** — the failure is logged
once and the run carries on writing files.

The shared registry writes into the same `companies` collection. Existing
laptop documents stay readable and are never deleted. New saves add normalized
phone, domain, and name+city keys. Unique indexes are **partial**: they apply
only to documents marked `registry_normalized`, so old duplicates cannot make
index creation fail. `npm run migrate` backs up the collections and prints a
duplicate preview. It does not merge.

```bash
npm run migrate                 # dry-run: backup + duplicate preview
npm run probe:live -- --keyword "real estate agents" --city Thane --max 5
```

Status API: `GET /api/status`, `GET/PUT /api/source-settings`,
`GET /api/possible-duplicates`, `GET /api/review`, `GET /api/rejected`.

```bash
npm run db:import      # load output/raw.jsonl into the database (skips if done)
npm run db:import -- --force
npm run db:stats       # document counts
```

Reads: `GET /api/db/stats`, `GET /api/db/companies`, `GET /api/db/runs`. Unlike
`/api/companies`, which serves the last run's output files, `/api/db/companies`
queries the whole stored corpus with `search`, `source`, `city`, `entity_type`,
`keyword_only`, `page` and `size`.

## Polite fetching

Each source has its own limiter:

- **Concurrency** is per source (default **1** in-flight request).
- A **random delay** between `minDelayMs` and `maxDelayMs` spaces request starts
  to that source (default 2500–5500 ms).
- A global cap (default 4) limits pages in flight across every source.
- **429 / 403 / 5xx** and transient network errors retry with exponential
  backoff, honouring `Retry-After` when the site sends it.
- Captcha, “Access Denied”, and similar block pages are **not** retried and
  **not** solved. The source is marked paused, remaining pages for it are
  skipped, and the rest of the run continues.
- After `maxRetries` failed 429s, that source is paused the same way.

This tool does not attempt to get around bot protection.

## CLI

```
--sites <list>     all | portals | directories | comma list    (default: all)
--cities <list>    comma list                                  (default: 30 built-in)
--categories <l>   agents,builders,dealers,services            (default: all)
--pages <n>        pages per city per category                 (default: 2)
--concurrency <n>  in-flight requests per source               (default: 1)
--delay <ms>       legacy delay; used as minDelayMs when min/max are omitted
--min-delay <ms>   minimum delay between requests to one source (default: 2500)
--max-delay <ms>   maximum delay between requests to one source (default: 5500)
--max-pages-per-source <n>  cap on page loads from one source  (default: 500)
--max-retries <n>  retries on 429/403/5xx/network errors       (default: 3)
--limit <n>        stop after n unique companies
--include <list>   company,unknown,person,project              (default: company,unknown)
--strict           require a real-estate keyword in the name itself
--rebuild          re-filter raw.jsonl only — no scraping
--resume           merge a previous run's raw.jsonl into this one
--probe            one page per source + HTML/screenshot dump
--headful          show the browser
--proxy <url>      route through a proxy
--out <dir>        output directory                            (default: ./output)
--list             print the configured sources
```

```bash
node src/index.js --list
node src/index.js --probe --sites indiamart,sulekha
node src/index.js --sites directories --cities Delhi,Mumbai,Pune --pages 5
node src/index.js --sites sulekha,indiamart --cities Delhi,Mumbai --pages 8 --concurrency 1 --min-delay 3000 --max-delay 6000
node src/index.js --rebuild --include company
```

`Ctrl-C` stops cleanly: pages in flight finish, then the outputs are written.

## API

| Method & path | Does |
|---|---|
| `GET /api/health` | liveness + whether any data is saved + scrape defaults |
| `GET /api/defaults` | conservative scrape-setting defaults for the UI |
| `GET /api/sites` | sources with categories, measured status, and defaults |
| `GET /api/cities` | the built-in city list |
| `POST /api/scrape` | start a run (409 if one is already going) |
| `GET /api/stream` | **SSE** — snapshot, then live log + progress events |
| `GET /api/runs` | all runs held in memory, and which is active |
| `POST /api/stop` | stop the active run after pages in flight |
| `POST /api/rebuild` | re-filter `raw.jsonl` with new settings |
| `GET /api/companies` | paginated results — `search, source, city, entity_type, keyword_only, page, size` — plus facets |
| `GET /api/export.csv` | filtered CSV download (same query params) |
| `GET /api/export.txt` | filtered names-only download |
| `GET /api/raw-stats` | raw counts by strategy, by source, and what each entity type would yield |
| `GET /api/db/stats` | database document counts, or why the database is off |
| `GET /api/db/companies` | the whole stored corpus, paginated and faceted (same query params as `/api/companies`) |
| `GET /api/db/runs` | stored run history — `limit` up to 100 |

### `POST /api/scrape` contract

Existing fields still work. New throttle fields are optional; omitted values
get the defaults below.

```json
{
  "sites": ["magicbricks", "sulekha"],
  "cities": ["Delhi", "Mumbai"],
  "categories": ["agents", "builders"],
  "pages": 3,
  "concurrency": 1,
  "minDelayMs": 2500,
  "maxDelayMs": 5500,
  "maxPagesPerSource": 500,
  "maxRetries": 3,
  "delay": 1500,
  "limit": 500,
  "include": ["company", "unknown"],
  "strict": false,
  "probe": false,
  "resume": false
}
```

| Field | Meaning | Default | Clamp |
|---|---|---|---|
| `pages` | result pages per city per category | 2 | 1–50 |
| `concurrency` | in-flight requests **per source** | 1 | 1–4 |
| `minDelayMs` | minimum random delay between requests to one source | 2500 | 0–60000 |
| `maxDelayMs` | maximum random delay between requests to one source | 5500 | 0–60000 |
| `maxPagesPerSource` | hard cap on page loads from one source in this run | 500 | 1–5000 |
| `maxRetries` | retries after 429/403/5xx or a transient network error | 3 | 0–8 |
| `delay` | legacy single delay; used only when `minDelayMs` and `maxDelayMs` are both omitted. Sets `minDelayMs = delay` and `maxDelayMs = delay × 1.4` | — | 0–60000 |

If `minDelayMs` / `maxDelayMs` are sent, they win over `delay`. An inverted
range is swapped. `POST /api/scrape` responds `202` with `{ id, progress, jobs, settings }`
where `settings` is the clamped pace actually used. Progress events also carry
`progress.settings` and per-source `siteStatus[id].paused` / `pauseReason`.

`GET /api/defaults` returns:

```json
{
  "defaults": {
    "pages": 2,
    "concurrency": 1,
    "minDelayMs": 2500,
    "maxDelayMs": 5500,
    "maxPagesPerSource": 500,
    "maxRetries": 3,
    "globalConcurrency": 4
  }
}
```

## Tuning a source after a redesign

1. `node src/index.js --probe --sites <id> --cities Delhi`
2. Read `output/probe/<id>.txt` — HTTP status, raw count, and which strategies fired.
3. Open `output/probe/<id>.html` / `.png` to find the current markup.
4. Edit that source's `selectors`, `readySelector` or URL candidates in
   `src/sites.js`. Nothing else changes.

Adding a whole new source is one entry in `SITES` — the engine supplies
extraction, pagination, retries, cleaning and de-duplication.

Two optional keys exist for awkward sources:

| Key | Effect |
|---|---|
| `national: true` | the source ignores the city in its URL, so `buildJobs()` visits it once per run instead of once per city per page (used by `naredco`) |
| `cleanup: [[pattern, flags, replace], …]` | regex pairs `extractNames()` applies to every name before keeping it — for pages that glue a designation or a `<br>` into the company name (used by `naredco`) |
