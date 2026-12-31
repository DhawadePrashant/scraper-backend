/**
 * HTTP API over the scraper. Zero dependencies beyond Playwright - the node
 * http module is plenty for a local control panel, and it keeps the backend's
 * install footprint to exactly one package.
 */
import './env.js';
import {
  dbEnabled, storageMode, dbStats, queryCompanies, companyFacets, listRuns, closeDb
} from './db.js';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SITES, SITE_IDS, PORTALS, DIRECTORIES } from './sites.js';
import { CITIES } from './cities.js';
import { ENTITY_TYPES } from './classify.js';
import { ScrapeRun, rebuild, toRows, CSV_COLUMNS } from './runner.js';
import { readRawLog } from './store.js';
import { refine } from './filter.js';
import { normalizeScrapeOptions, publicDefaults } from './settings.js';
import { getRegistry } from './db.js';
import { unfinishedFromEvidence } from './unfinished.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.resolve(ROOT, process.env.OUT_DIR || 'output');
const PORT = Number(process.env.PORT || 5174);
let registryPromise = null;
const registry = () => {
  if (!registryPromise) registryPromise = getRegistry(OUT);
  return registryPromise;
};

/** What the last live probe found, so the UI can warn before a pointless run. */
const SITE_HEALTH = {
  magicbricks: { status: 'working', yield: 'high',     detail: 'Laptop probe in Thane returned 134 names.' },
  nobroker:    { status: 'working', yield: 'moderate', detail: 'Thane listings use /new-projects-in-thane-mumbai. Re-probe on the laptop.' },
  sulekha:     { status: 'working', yield: 'good',     detail: 'Laptop probe in Thane returned 23 names.' },
  indiamart:   { status: 'working', yield: 'good',     detail: 'Laptop probe in Thane returned 14 names.' },
  commonfloor: { status: 'working', yield: 'moderate', detail: 'Laptop probe in Thane returned 60 names.' },
  tradeindia:  { status: 'working', yield: 'low',      detail: 'Search page is client-rendered. Re-probe on the laptop after the listing wait.' },
  realestateindia: { status: 'working', yield: 'good', detail: 'Laptop probe in Thane returned 33 names.' },
  exportersindia:  { status: 'working', yield: 'good', detail: 'Laptop probe in Thane returned 36 names.' },
  naredco:     { status: 'working', yield: 'high',     detail: 'Laptop probe returned 203 member names.' },
  '99acres':   { status: 'blocked', yield: 'none',     detail: 'Laptop probe: blocked by site (captcha or block page).' },
  squareyards: { status: 'blocked', yield: 'none',     detail: 'Laptop probe: blocked by site.' },
  housing:     { status: 'blocked', yield: 'none',     detail: 'Laptop probe: blocked by site.' },
  justdial:    { status: 'blocked', yield: 'none',     detail: 'Laptop probe: page.goto net::ERR_HTTP2_PROTOCOL_ERROR. HTTP/1.1 fallback is enabled; re-probe on the laptop.' }
};

/* ------------------------------ run registry ------------------------------ */
let nextId = 1;
const runs = new Map();      // id -> { run, logs }

function register(run) {
  const id = String(nextId++);
  const entry = { id, run, logs: [], options: run.opts };
  run.on((e) => {
    if (e.type === 'log') {
      entry.logs.push(e);
      if (entry.logs.length > 2000) entry.logs.splice(0, entry.logs.length - 2000);
    }
  });
  runs.set(id, entry);
  // Keep at most 10 runs in memory.
  if (runs.size > 10) {
    for (const [k, v] of runs) {
      if (v.run.state !== 'running' && v.run.state !== 'stopping') { runs.delete(k); break; }
    }
  }
  return entry;
}

const activeRun = () => [...runs.values()].find((r) => r.run.state === 'running' || r.run.state === 'stopping');

async function unfinishedCities() {
  const planFile = path.join(OUT, 'run-plan.json');
  if (!fs.existsSync(planFile)) return [];
  const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
  const cities = plan.cities || [];
  const pages = plan.pages || 1;
  const db = await registry();
  const sites = (plan.sites || []).map((id) => ({
    id,
    label: SITES[id]?.label || id,
    national: !!SITES[id]?.national,
    categories: plan.categories?.length ? plan.categories.filter((c) => SITES[id]?.categories?.[c]) : Object.keys(SITES[id]?.categories || {})
  }));
  const cursors = await db.db.collection('source_cursors').find({ source_id: { $in: plan.sites || [] } }).toArray();
  const raw = await db.db.collection('raw_names').find({}).project({ source: 1, city: 1, searched_city: 1, category: 1, page: 1 }).toArray();
  const attempts = plan.runId
    ? await db.db.collection('job_attempts').find({ run_id: plan.runId }).toArray()
    : [];
  const rawLog = readRawLog(path.join(OUT, 'raw.jsonl'));
  return unfinishedFromEvidence({
    cities,
    pages,
    sites,
    rounds: plan.rounds || null,
    cursors,
    raw: [...raw, ...rawLog],
    attempts
  });
}

/* -------------------------------- helpers -------------------------------- */
const json = (res, code, body) => {
  const payload = JSON.stringify(body);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store'
  });
  res.end(payload);
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 1e6) { reject(new Error('Request body too large')); req.destroy(); }
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch { reject(new Error('Body is not valid JSON')); }
    });
    req.on('error', reject);
  });
}

const csvCell = (v) => {
  const s = v == null ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** Prefer the shared registry; fall back to the last companies.json. */
async function loadCompanies() {
  try {
    const leads = await (await registry()).listLeads();
    if (leads.length) return leads;
  } catch { /* registry unavailable */ }
  const f = path.join(OUT, 'companies.json');
  if (!fs.existsSync(f)) return [];
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return []; }
}

function filterCompanies(list, q) {
  const search = (q.search || '').trim().toLowerCase();
  const source = q.source && q.source !== 'all' ? q.source : null;
  const city = q.city && q.city !== 'all' ? q.city : null;
  const type = q.entity_type && q.entity_type !== 'all' ? q.entity_type : null;
  const kw = q.keyword_only === 'true';

  return list.filter((c) => {
    const name = (c.company || c.company_name || '').toLowerCase();
    if (search && !name.includes(search)) return false;
    const sources = c.sources || (c.source ? [c.source] : []);
    const cities = c.cities || (c.city ? [c.city] : []);
    if (source && !sources.includes(source)) return false;
    if (city && !cities.includes(city)) return false;
    if (type && c.entity_type !== type) return false;
    if (kw && !c.keyword_match) return false;
    return true;
  });
}

/* --------------------------------- routes --------------------------------- */
const routes = {
  'GET /api/health': async (req, res) => json(res, 200, {
    ok: true,
    outDir: OUT,
    hasData: fs.existsSync(path.join(OUT, 'companies.json')) || (await (await registry()).countLeads()) > 0,
    defaults: publicDefaults()
  }),

  'GET /api/defaults': (req, res) => json(res, 200, { defaults: publicDefaults() }),

  'GET /api/sites': (req, res) => json(res, 200, {
    sites: SITE_IDS.map((id) => ({
      id,
      label: SITES[id].label,
      kind: SITES[id].kind,
      categories: Object.keys(SITES[id].categories),
      note: SITES[id].note || null,
      ...(SITE_HEALTH[id] || { status: 'unknown', yield: 'unknown', detail: '' })
    })),
    groups: { portals: PORTALS, directories: DIRECTORIES },
    entityTypes: ENTITY_TYPES,
    defaults: publicDefaults()
  }),

  'GET /api/cities': (req, res) => json(res, 200, { cities: CITIES }),

  'POST /api/scrape': async (req, res) => {
    if (activeRun()) return json(res, 409, { error: 'A scrape is already running. Stop it first.' });
    const body = await readBody(req);

    const pace = normalizeScrapeOptions(body);
    let cities = Array.isArray(body.cities) && body.cities.length ? body.cities : null;
    if (body.onlyUnfinished) cities = await unfinishedCities();
    const opts = {
      sites: Array.isArray(body.sites) && body.sites.length ? body.sites.join(',') : 'all',
      cities,
      categories: Array.isArray(body.categories) && body.categories.length ? body.categories : null,
      ...pace,
      limit: body.limit ? Math.max(1, Number(body.limit)) : Infinity,
      strict: !!body.strict,
      include: Array.isArray(body.include) && body.include.length ? body.include : ['company'],
      probe: !!body.probe,
      resume: !!body.resume,
      onlyUnfinished: !!body.onlyUnfinished,
      workingOnly: !!body.workingOnly,
      keyword: body.keyword || '',
      delaysExplicit: body.minDelayMs != null || body.maxDelayMs != null || body.delay != null,
      out: OUT
    };

    let entry;
    try {
      entry = register(new ScrapeRun(opts));
    } catch (e) {
      return json(res, 400, { error: e.message });
    }
    entry.run.run().catch(() => { /* state already records the failure */ });
    json(res, 202, {
      id: entry.id,
      progress: entry.run.progress(),
      jobs: entry.run.jobs.length,
      settings: entry.run.settings()
    });
  },

  'GET /api/runs': (req, res) => json(res, 200, {
    runs: [...runs.values()].map((r) => ({ id: r.id, ...r.run.progress() })),
    activeId: activeRun()?.id || null
  }),

  'POST /api/resume': async (req, res) => {
    if (activeRun()) return json(res, 409, { error: 'A scrape is already running. Stop it first.' });
    const planFile = path.join(OUT, 'run-plan.json');
    if (!fs.existsSync(planFile)) return json(res, 404, { error: 'No saved run to resume.' });
    const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
    const unfinished = plan.state === 'done' ? await unfinishedCities() : [];
    const entry = register(new ScrapeRun({
      sites: (plan.sites || []).join(',') || 'all',
      cities: unfinished.length ? unfinished : (plan.cities || null),
      categories: plan.categories || null,
      pages: plan.pages,
      resume: !unfinished.length,
      runId: unfinished.length ? undefined : plan.runId,
      out: OUT
    }));
    entry.run.run().catch(() => {});
    json(res, 202, { id: entry.run.runId, resumed: true, unfinishedCities: unfinished, progress: entry.run.progress() });
  },

  'POST /api/stop': (req, res) => {
    const a = activeRun();
    if (!a) return json(res, 404, { error: 'Nothing is running.' });
    a.run.stop();
    json(res, 200, { id: a.id, progress: a.run.progress() });
  },

  'POST /api/rebuild': async (req, res) => {
    const body = await readBody(req);
    const include = Array.isArray(body.include) && body.include.length ? body.include : ['company'];
    const { rawCount, companies } = await rebuild({ out: OUT, strict: !!body.strict, include });
    json(res, 200, { rawCount, count: companies.length });
  },

  'GET /api/companies': async (req, res, url) => {
    const q = Object.fromEntries(url.searchParams);
    const all = await loadCompanies();
    const filtered = filterCompanies(all, q);
    const page = Math.max(1, Number(q.page) || 1);
    const size = Math.min(500, Math.max(10, Number(q.size) || 50));
    const start = (page - 1) * size;

    const sources = [...new Set(all.flatMap((c) => c.sources))].sort();
    const cities = [...new Set(all.flatMap((c) => c.cities))].sort();
    const byType = all.reduce((a, c) => { a[c.entity_type] = (a[c.entity_type] || 0) + 1; return a; }, {});
    const bySource = sources.map((s) => ({ source: s, count: all.filter((c) => c.sources.includes(s)).length }));

    json(res, 200, {
      total: all.length,
      matched: filtered.length,
      page,
      size,
      rows: toRows(filtered.slice(start, start + size)),
      facets: { sources, cities, byType, bySource, keywordMatched: all.filter((c) => c.keyword_match).length }
    });
  },

  'GET /api/db/stats': async (req, res) => {
    if (!dbEnabled()) {
      return json(res, 200, { enabled: false, storage: storageMode(), reason: process.env.MONGODB_URI ? 'STORAGE excludes mongo' : 'MONGODB_URI is not set' });
    }
    try {
      json(res, 200, { enabled: true, storage: storageMode(), ...(await dbStats()) });
    } catch (err) {
      json(res, 503, { enabled: true, error: err.message.split('\n')[0] });
    }
  },

  'GET /api/db/companies': async (req, res, url) => {
    if (!dbEnabled()) return json(res, 409, { error: 'Database is off. Set MONGODB_URI and STORAGE=mongo|both in backend/.env.' });
    const q = Object.fromEntries(url.searchParams);
    try {
      const page = Math.max(1, Number(q.page) || 1);
      const size = Math.min(500, Math.max(10, Number(q.size) || 50));
      const [result, facets] = await Promise.all([
        queryCompanies({
          search: q.search || '', source: q.source || '', city: q.city || '',
          entity_type: q.entity_type || '', keyword_only: q.keyword_only === 'true',
          page, size
        }),
        companyFacets()
      ]);
      json(res, 200, { ...result, facets });
    } catch (err) {
      json(res, 503, { error: err.message.split('\n')[0] });
    }
  },

  'GET /api/db/runs': async (req, res, url) => {
    if (!dbEnabled()) return json(res, 409, { error: 'Database is off.' });
    try {
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 25));
      json(res, 200, { runs: await listRuns(limit) });
    } catch (err) {
      json(res, 503, { error: err.message.split('\n')[0] });
    }
  },

  'GET /api/export.csv': async (req, res, url) => {
    const q = Object.fromEntries(url.searchParams);
    const rows = toRows(filterCompanies(await loadCompanies(), q));
    const csv = '\ufeff' + CSV_COLUMNS.join(',') + '\n'
      + rows.map((r) => CSV_COLUMNS.map((c) => csvCell(r[c])).join(',')).join('\n') + '\n';
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="real-estate-companies-${new Date().toISOString().slice(0, 10)}.csv"`
    });
    res.end(csv);
  },

  'GET /api/export.txt': async (req, res, url) => {
    const q = Object.fromEntries(url.searchParams);
    const names = filterCompanies(await loadCompanies(), q).map((c) => c.company);
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': `attachment; filename="company-names-${new Date().toISOString().slice(0, 10)}.txt"`
    });
    res.end(names.join('\n') + '\n');
  },

  'GET /api/status': async (req, res) => {
    const labels = Object.fromEntries(SITE_IDS.map((id) => [id, SITES[id].label]));
    try {
      let plan = null;
      try { plan = JSON.parse(fs.readFileSync(path.join(OUT, 'run-plan.json'), 'utf8')); } catch { /* no plan yet */ }
      const snap = await (await registry()).statusSnapshot(SITE_IDS, labels, plan);
      snap.currentRound = plan?.round || null;
      snap.totalRounds = Array.isArray(plan?.rounds) ? plan.rounds.length : null;
      snap.roundCities = Array.isArray(plan?.rounds) && plan.round ? (plan.rounds[plan.round - 1] || []) : [];
      json(res, 200, snap);
    } catch (err) {
      json(res, 200, {
        degraded: true,
        message: 'Database connection lost, retrying',
        totalUniqueCompanies: 0,
        currentRound: null,
        sources: SITE_IDS.map((id) => ({
          id, label: SITES[id].label, status: 'Running',
          message: 'Database connection lost, retrying',
          currentCity: '', page: 0, citiesDone: 0, citiesTotal: 0,
          activeCompanies: 0, needsReview: 0, duplicatesSkipped: 0, rejected: 0
        }))
      });
    }
  },

  'GET /api/source-settings': async (req, res) => {
    const list = await (await registry()).listSettings(SITE_IDS);
    json(res, 200, {
      sources: list.map((s) => ({
        ...s,
        label: SITES[s.sourceId].label
      }))
    });
  },

  'PUT /api/source-settings': async (req, res) => {
    const body = await readBody(req);
    const patch = body.sources || body;
    const db = await registry();
    const updated = [];
    for (const id of SITE_IDS) {
      if (patch[id]) updated.push(await db.updateSettings(id, patch[id]));
    }
    if (body.sourceId && SITE_IDS.includes(body.sourceId)) {
      updated.push(await db.updateSettings(body.sourceId, body));
    }
    json(res, 200, { sources: await db.listSettings(SITE_IDS), updated });
  },

  'POST /api/source-settings': async (req, res) => {
    const body = await readBody(req);
    const patch = body.sources || body;
    const db = await registry();
    for (const id of SITE_IDS) {
      if (patch[id]) await db.updateSettings(id, patch[id]);
    }
    if (body.sourceId && SITE_IDS.includes(body.sourceId)) {
      await db.updateSettings(body.sourceId, body);
    }
    json(res, 200, { sources: await db.listSettings(SITE_IDS) });
  },

  'GET /api/possible-duplicates': async (req, res) => {
    const rows = await (await registry()).listPossibleDuplicates();
    json(res, 200, { total: rows.length, rows });
  },

  'GET /api/review': async (req, res) => {
    const rows = await (await registry()).listReview();
    json(res, 200, { total: rows.length, rows });
  },

  'GET /api/rejected': async (req, res) => {
    const rows = await (await registry()).listRejected();
    json(res, 200, { total: rows.length, rows });
  },

  'GET /api/raw-stats': (req, res) => {
    const raw = readRawLog(path.join(OUT, 'raw.jsonl'));
    const byStrategy = raw.reduce((a, r) => { a[r.strategy] = (a[r.strategy] || 0) + 1; return a; }, {});
    const bySource = raw.reduce((a, r) => { a[r.source] = (a[r.source] || 0) + 1; return a; }, {});
    const all = ENTITY_TYPES.reduce((a, t) => {
      a[t] = refine(raw, { include: [t] }).length;
      return a;
    }, {});
    json(res, 200, { rawCount: raw.length, byStrategy, bySource, availableByType: all });
  }
};

/* ------------------------------ SSE progress ------------------------------ */
function stream(req, res, url) {
  const id = url.searchParams.get('id');
  const entry = id ? runs.get(id) : activeRun();
  if (!entry) return json(res, 404, { error: 'No such run.' });

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  const send = (e) => res.write(`data: ${JSON.stringify(e)}\n\n`);

  send({ type: 'snapshot', progress: entry.run.progress(), logs: entry.logs.slice(-200), id: entry.id });
  const off = entry.run.on(send);
  const keepAlive = setInterval(() => res.write(': ping\n\n'), 15000);

  req.on('close', () => { off(); clearInterval(keepAlive); res.end(); });
}

/* -------------------------------- server -------------------------------- */
const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin;
  if (origin) res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  const url = new URL(req.url, `http://${req.headers.host}`);
  const key = `${req.method} ${url.pathname}`;

  try {
    if (url.pathname === '/api/stream') return stream(req, res, url);
    const handler = routes[key];
    if (!handler) return json(res, 404, { error: `No route for ${key}` });
    await handler(req, res, url);
  } catch (err) {
    if (!res.headersSent) json(res, 500, { error: err.message });
  }
});

server.listen(PORT, () => {
  console.log(`Scraper API listening on http://localhost:${PORT}`);
  console.log(`Output directory: ${OUT}`);
  console.log(`Storage: ${storageMode()}${dbEnabled() ? ` (database ${process.env.MONGODB_DB || 'from URI'})` : ' (files only)'}`);
  const planFile = path.join(OUT, 'run-plan.json');
  if (fs.existsSync(planFile)) {
    try {
      const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
      if (plan.state === 'running') {
        console.log('A saved run was interrupted. Resuming from the saved position.');
        const entry = register(new ScrapeRun({
          sites: (plan.sites || []).join(',') || 'all',
          cities: plan.cities || null,
          categories: plan.categories || null,
          pages: plan.pages,
          resume: true,
          runId: plan.runId,
          out: OUT
        }));
        entry.run.run().catch(() => {});
      } else if (plan.state === 'stopped') {
        console.log('A saved run was stopped. Resume it with POST /api/resume or npm run resume.');
      }
    } catch { /* ignore a broken plan file */ }
  }
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => closeDb().finally(() => process.exit(0)));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
