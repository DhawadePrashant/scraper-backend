/**
 * Scraper core, usable from both the CLI and the HTTP API.
 *
 * Everything that used to live in index.js as module-level state now lives in a
 * ScrapeRun instance, so several runs can exist in one process and a caller can
 * subscribe to progress or stop a run mid-flight.
 */
import path from 'node:path';
import { launchBrowser, newContext, autoScroll, dismissPopups, jitter, sleep } from './browser.js';
import { extractNames, readResultCount } from './extract.js';
import { refine } from './filter.js';
import { ENTITY_TYPES } from './classify.js';
import { attachNetworkHarvester, harvestInlineState, harvestJson } from './netharvest.js';
import { SITES, resolveSites } from './sites.js';
import { citiesByName } from './cities.js';
import { writeCSV, writeJSON, writeTXT, RawLog, readRawLog } from './store.js';
import fs from 'node:fs';

export const CSV_COLUMNS = ['sr', 'company_name', 'entity_type', 'sources', 'cities', 'category', 'keyword_match', 'times_seen'];

export const DEFAULTS = {
  sites: 'all',
  cities: null,
  categories: null,
  pages: 2,
  concurrency: 3,
  delay: 1500,
  limit: Infinity,
  strict: false,
  include: ['company', 'unknown'],
  probe: false,
  headful: false,
  proxy: null,
  resume: false,
  out: null
};

function looksBlocked(html, title) {
  return /access denied|are you a human|captcha|unusual traffic|request blocked|cf-browser-verification|enable javascript and cookies|security alert/i.test(
    (title || '') + ' ' + html.slice(0, 4000)
  );
}

export function toRows(companies) {
  return companies.map((c, i) => ({
    sr: i + 1,
    company_name: c.company,
    entity_type: c.entity_type,
    sources: c.sources.join(' | '),
    cities: c.cities.join(' | '),
    category: c.category,
    keyword_match: c.keyword_match ? 'yes' : 'no',
    times_seen: c.hits
  }));
}

export class ScrapeRun {
  constructor(options = {}) {
    const o = { ...DEFAULTS, ...options };
    this.opts = o;
    this.outDir = path.resolve(o.out || path.resolve(process.cwd(), 'output'));
    this.siteIds = resolveSites(o.sites);
    this.cities = citiesByName(Array.isArray(o.cities) ? o.cities : o.cities ? String(o.cities).split(',') : null);
    this.wantedCats = Array.isArray(o.categories) ? o.categories
      : o.categories ? String(o.categories).split(',').map((s) => s.trim()) : null;
    this.include = (o.include || DEFAULTS.include).filter((t) => ENTITY_TYPES.includes(t));
    this.limit = Number.isFinite(o.limit) ? o.limit : Infinity;

    this.rawRows = [];
    this.byType = {};                   // live entity breakdown, from the same refine pass
    this.stats = { visited: 0, ok: 0, empty: 0, failed: 0, raw: 0, blocked: 0 };
    this.siteStatus = {};               // per-site outcome, for the UI
    this.jobs = this.buildJobs();
    this.done = 0;
    this.unique = 0;
    this.state = 'idle';                // idle | running | stopping | done | error
    this.stopRequested = false;
    this.listeners = new Set();
    this.startedAt = null;
    this.finishedAt = null;
    this.rawLog = null;
  }

  /* ----------------------------- events ----------------------------- */
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(event) {
    for (const fn of this.listeners) { try { fn(event); } catch { /* listener's problem */ } }
  }
  log(level, message) { this.emit({ type: 'log', level, message, at: Date.now() }); }

  progress() {
    return {
      state: this.state,
      done: this.done,
      total: this.jobs.length,
      unique: this.unique,
      byType: this.byType,
      stats: this.stats,
      siteStatus: this.siteStatus,
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
      elapsedMs: this.startedAt ? (this.finishedAt || Date.now()) - this.startedAt : 0
    };
  }

  stop() { this.stopRequested = true; if (this.state === 'running') this.state = 'stopping'; }

  /* ---------------------------- planning ---------------------------- */
  buildJobs() {
    const jobs = [];
    for (const id of this.siteIds) {
      const site = SITES[id];
      for (const [cat, builders] of Object.entries(site.categories)) {
        if (this.wantedCats && !this.wantedCats.includes(cat)) continue;
        // A national source ignores the city in its URL, so fetching it once
        // per city would just re-download the same page N times.
        const cities = site.national ? this.cities.slice(0, 1) : this.cities;
        const pages = site.national ? 1 : (this.opts.probe ? 1 : this.opts.pages);
        for (const city of cities) {
          for (let p = 1; p <= pages; p++) {
            jobs.push({ siteId: id, site, category: cat, builders, city, page: p });
          }
        }
      }
    }
    if (this.opts.probe) {
      const seen = new Set();
      return jobs.filter((j) => (seen.has(j.siteId) ? false : seen.add(j.siteId)));
    }
    return jobs;
  }

  noteSite(siteId, outcome) {
    const s = (this.siteStatus[siteId] ||= { ok: 0, empty: 0, blocked: 0, failed: 0, names: 0 });
    if (outcome.blocked) s.blocked++;
    else if (outcome.error) s.failed++;
    else if (outcome.count > 0) { s.ok++; s.names += outcome.count; }
    else s.empty++;
  }

  /* ---------------------------- scraping ---------------------------- */
  async scrapeJob(ctx, job) {
    const { site, builders, city, page: pageNo, category, siteId } = job;
    const page = await ctx.newPage();
    page.setDefaultTimeout(35000);
    const net = attachNetworkHarvester(page);
    let found = [];
    let usedUrl = null;
    let lastStatus = 0;

    const goto = async (url) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          return await page.goto(url, { waitUntil: site.waitFor || 'domcontentloaded', timeout: 35000 });
        } catch (e) {
          if (attempt === 1 || !/ERR_HTTP2|ERR_CONNECTION|ERR_NETWORK|timeout|ERR_EMPTY_RESPONSE/i.test(e.message)) throw e;
          await sleep(2500);
        }
      }
    };

    try {
      for (let ci = 0; ci < builders.length; ci++) {
        const url = builders[ci](city, pageNo);
        usedUrl = url;
        const isLast = ci === builders.length - 1;

        let resp;
        try { resp = await goto(url); }
        catch (e) { if (isLast) throw e; else continue; }

        this.stats.visited++;
        lastStatus = resp?.status() ?? 0;
        if (lastStatus >= 400 && !isLast) continue;

        await dismissPopups(page);
        if (site.readySelector) {
          await page.waitForSelector(site.readySelector, { timeout: site.readyTimeout || 12000 }).catch(() => {});
        } else {
          await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
        }
        if (site.scroll) await autoScroll(page, { rounds: site.scrollRounds || 12 });
        await sleep(800);

        const html = await page.content().catch(() => '');
        const title = await page.title().catch(() => '');
        if (looksBlocked(html, title)) {
          this.stats.blocked++;
          if (this.opts.probe) await this.dumpProbe(page, siteId, url, html, 'BLOCKED (site refused automated access)');
          if (!isLast) continue;
          return { found: [], usedUrl, status: lastStatus, blocked: true };
        }

        const dom = await extractNames(page, site);
        const inline = (await harvestInlineState(page)).flatMap((b) => harvestJson(b)).map((n) => ({ name: n, strategy: 'inline-state' }));
        const xhr = (await net.names()).map((n) => ({ name: n, strategy: 'network' }));
        found = [...dom, ...inline, ...xhr];

        if (this.opts.probe) {
          const total = await readResultCount(page);
          const byStrategy = found.reduce((a, f) => { a[f.strategy] = (a[f.strategy] || 0) + 1; return a; }, {});
          await this.dumpProbe(page, siteId, url, html,
            `status=${lastStatus} raw=${found.length} resultCount=${total ?? 'n/a'}\nstrategies=${JSON.stringify(byStrategy)}`);
        }
        if (found.length) break;
      }

      const rows = found.map((f) => ({
        name: f.name, strategy: f.strategy, source: site.label,
        city: city.name, category, url: usedUrl
      }));
      for (const r of rows) { this.rawRows.push(r); this.rawLog?.write(r); }
      this.stats.raw += rows.length;
      if (rows.length) this.stats.ok++; else this.stats.empty++;
      return { found: rows, usedUrl, status: lastStatus };
    } catch (err) {
      this.stats.failed++;
      return { found: [], usedUrl, error: err.message.split('\n')[0] };
    } finally {
      await page.close().catch(() => {});
    }
  }

  async dumpProbe(page, siteId, url, html, label) {
    const dir = path.join(this.outDir, 'probe');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${siteId}.html`), html, 'utf8');
    fs.writeFileSync(path.join(dir, `${siteId}.txt`), `${label}\n${url}\n`, 'utf8');
    await page.screenshot({ path: path.join(dir, `${siteId}.png`), fullPage: false }).catch(() => {});
  }

  /* ------------------------------ output ------------------------------ */
  companies() {
    const list = refine(this.rawRows, { strict: this.opts.strict, include: this.include });
    return Number.isFinite(this.limit) ? list.slice(0, this.limit) : list;
  }

  emitFiles() {
    const companies = this.companies();
    writeCSV(path.join(this.outDir, 'companies.csv'), toRows(companies), CSV_COLUMNS);
    writeJSON(path.join(this.outDir, 'companies.json'), companies);
    writeTXT(path.join(this.outDir, 'companies.txt'), companies.map((c) => c.company));
    return companies;
  }

  /* -------------------------------- run -------------------------------- */
  async run() {
    this.state = 'running';
    this.startedAt = Date.now();
    this.emit({ type: 'start', progress: this.progress(), sites: this.siteIds, cities: this.cities.map((c) => c.name) });
    this.log('info', `${this.jobs.length} jobs | ${this.siteIds.length} sites | ${this.cities.length} cities | ${this.opts.probe ? 1 : this.opts.pages} page(s) each`);

    if (this.opts.resume) {
      const prior = readRawLog(path.join(this.outDir, 'raw.jsonl'));
      this.rawRows.push(...prior);
      this.log('info', `Resumed ${prior.length} raw rows from a previous run.`);
    }
    this.rawLog = new RawLog(path.join(this.outDir, 'raw.jsonl'));

    let browser;
    try {
      browser = await launchBrowser({ headful: this.opts.headful, proxy: this.opts.proxy });
      const contexts = [];
      for (let i = 0; i < Math.max(1, this.opts.concurrency); i++) contexts.push(await newContext(browser));

      let cursor = 0;
      const worker = async (ctx) => {
        while (!this.stopRequested) {
          const i = cursor++;
          if (i >= this.jobs.length) break;
          const job = this.jobs[i];
          const res = await this.scrapeJob(ctx, job);
          const current = refine(this.rawRows, { strict: this.opts.strict, include: this.include });
          this.unique = current.length;
          this.byType = current.reduce((a, c) => { a[c.entity_type] = (a[c.entity_type] || 0) + 1; return a; }, {});
          this.done++;
          this.noteSite(job.siteId, { blocked: res.blocked, error: res.error, count: res.found.length });

          const label = `${job.siteId}/${job.category}/${job.city.name}/p${job.page}`;
          const outcome = res.error ? `error: ${res.error}`
            : res.blocked ? 'blocked by site'
            : `${res.found.length} names`;
          this.log(res.error ? 'error' : res.blocked ? 'warn' : 'info', `${label} — ${outcome}`);
          this.emit({
            type: 'progress',
            progress: this.progress(),
            job: { siteId: job.siteId, category: job.category, city: job.city.name, page: job.page },
            outcome
          });

          if (this.unique >= this.limit) {
            this.stopRequested = true;
            this.log('info', `Reached the limit of ${this.limit} companies — stopping.`);
            break;
          }
          await jitter(this.opts.delay);
        }
      };

      await Promise.all(contexts.map((c) => worker(c)));
      await browser.close().catch(() => {});
      await this.rawLog.close();

      const companies = this.emitFiles();
      this.state = this.stopRequested && this.done < this.jobs.length ? 'stopped' : 'done';
      this.finishedAt = Date.now();
      this.log('info', `Finished: ${companies.length} unique companies from ${this.stats.raw} raw names.`);
      this.emit({ type: 'done', progress: this.progress(), count: companies.length });
      return companies;
    } catch (err) {
      this.state = 'error';
      this.finishedAt = Date.now();
      await browser?.close().catch(() => {});
      await this.rawLog?.close();
      this.log('error', err.message);
      this.emit({ type: 'error', progress: this.progress(), message: err.message });
      throw err;
    }
  }
}

/** Re-filter a previous run's raw.jsonl without touching the network. */
export function rebuild({ out, strict = false, include = DEFAULTS.include } = {}) {
  const outDir = path.resolve(out || path.resolve(process.cwd(), 'output'));
  const raw = readRawLog(path.join(outDir, 'raw.jsonl'));
  const companies = refine(raw, { strict, include: include.filter((t) => ENTITY_TYPES.includes(t)) });
  writeCSV(path.join(outDir, 'companies.csv'), toRows(companies), CSV_COLUMNS);
  writeJSON(path.join(outDir, 'companies.json'), companies);
  writeTXT(path.join(outDir, 'companies.txt'), companies.map((c) => c.company));
  return { rawCount: raw.length, companies };
}
