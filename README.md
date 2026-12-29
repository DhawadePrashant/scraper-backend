# Backend — scraper + API

Node + Playwright. **One dependency** (`playwright`); the HTTP API is built on
the standard `node:http` module.

```bash
npm install          # also installs Chromium via postinstall
npm start            # API on http://localhost:5174
npm run dev          # same, with --watch
```

Environment: `PORT` (default `5174`), `OUT_DIR` (default `./output`).

## Files

| File | Role |
|---|---|
| `src/runner.js` | the scraper core — `ScrapeRun` + `rebuild()`. Drives both the CLI and the API. |
| `src/server.js` | HTTP API, including the SSE progress stream |
| `src/index.js` | CLI front-end |
| `src/sites.js` | **the one file to edit** — per-source URL candidates, selectors, ready selectors |
| `src/extract.js` | JSON-LD / microdata / selector / heuristic extraction |
| `src/netharvest.js` | XHR-JSON and inline-state harvesting |
| `src/filter.js` | cleaning, junk rejection, de-duplication |
| `src/classify.js` | company vs person vs project |
| `src/browser.js` | Chromium launch, asset blocking, scrolling, popup dismissal |
| `src/store.js` | CSV / JSON / TXT writers, append-only raw log |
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

## CLI

```
--sites <list>     all | portals | directories | comma list    (default: all)
--cities <list>    comma list                                  (default: 30 built-in)
--categories <l>   agents,builders,dealers,services            (default: all)
--pages <n>        pages per city per category                 (default: 2)
--concurrency <n>  parallel tabs                               (default: 3)
--delay <ms>       polite delay between pages                  (default: 1500)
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
node src/index.js --rebuild --include company
```

`Ctrl-C` stops cleanly: pages in flight finish, then the outputs are written.

## API

| Method & path | Does |
|---|---|
| `GET /api/health` | liveness + whether any data is saved |
| `GET /api/sites` | sources with categories and measured status |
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

`POST /api/scrape` body:

```json
{
  "sites": ["magicbricks", "sulekha"],
  "cities": ["Delhi", "Mumbai"],
  "categories": ["agents", "builders"],
  "pages": 3,
  "concurrency": 4,
  "delay": 1500,
  "limit": 500,
  "include": ["company", "unknown"],
  "strict": false,
  "probe": false,
  "resume": false
}
```

Values are clamped server-side (pages ≤ 50, concurrency ≤ 8, delay ≤ 20s).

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
