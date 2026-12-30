/**
 * Scraper core, usable from both the CLI and the HTTP API.
 *
 * Everything that used to live in index.js as module-level state now lives in a
 * ScrapeRun instance, so several runs can exist in one process and a caller can
 * subscribe to progress or stop a run mid-flight.
 *
 * Fetching is paced per source: low concurrency, a random delay between
 * requests, exponential backoff on 429/403/5xx, and an automatic pause when a
 * source starts returning captcha or block pages.
 */
import path from 'node:path';
import { launchBrowser, newContext, autoScroll, dismissPopups, sleep } from './browser.js';
import { extractNames, readResultCount } from './extract.js';
import { refine } from './filter.js';
import { ENTITY_TYPES } from './classify.js';
import { attachNetworkHarvester, harvestInlineState, harvestJson } from './netharvest.js';
import { SITES, resolveSites } from './sites.js';
import { citiesByName } from './cities.js';
import { writeCSV, writeJSON, writeTXT, RawLog, readRawLog } from './store.js';
import { randomUUID } from 'node:crypto';
import {
  dbEnabled, filesEnabled, startRun, finishRun, appendRaw, upsertCompanies
} from './db.js';
import { normalizeScrapeOptions, SCRAPE_DEFAULTS } from './settings.js';
import {
  SourceLimiter,
  Semaphore,
  looksBlocked,
  isRetryableStatus,
  isTransientError,
  parseRetryAfter,
  withRetries
} from './throttle.js';
import fs from 'node:fs';

export const CSV_COLUMNS = ['sr', 'company_name', 'entity_type', 'sources', 'cities', 'category', 'keyword_match', 'times_seen'];

export const DEFAULTS = {
  sites: 'all',
  cities: null,
  categories: null,
  pages: SCRAPE_DEFAULTS.pages,
  concurrency: SCRAPE_DEFAULTS.concurrency,
  delay: SCRAPE_DEFAULTS.minDelayMs,
  minDelayMs: SCRAPE_DEFAULTS.minDelayMs,
  maxDelayMs: SCRAPE_DEFAULTS.maxDelayMs,
  maxPagesPerSource: SCRAPE_DEFAULTS.maxPagesPerSource,
  maxRetries: SCRAPE_DEFAULTS.maxRetries,
  globalConcurrency: SCRAPE_DEFAULTS.globalConcurrency,
  limit: Infinity,
  strict: false,
  include: ['company', 'unknown'],
  probe: false,
  headful: false,
  proxy: null,
  resume: false,
  out: null
};

export { looksBlocked };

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
    const pace = normalizeScrapeOptions(options);
    const o = { ...DEFAULTS, ...options, ...pace };
    this.opts = o;
    this.outDir = path.resolve(o.out || path.resolve(process.cwd(), 'output'));
    this.siteMap = o.siteMap || SITES;
    this.siteIds = o.siteMap
      ? resolveSitesFromMap(o.sites, o.siteMap)
      : resolveSites(o.sites);
    this.cities = citiesByName(Array.isArray(o.cities) ? o.cities : o.cities ? String(o.cities).split(',') : null);
    this.wantedCats = Array.isArray(o.categories) ? o.categories
      : o.categories ? String(o.categories).split(',').map((s) => s.trim()) : null;
    this.include = (o.include || DEFAULTS.include).filter((t) => ENTITY_TYPES.includes(t));
    this.limit = Number.isFinite(o.limit) ? o.limit : Infinity;

    this.rawRows = [];
    // Database bookkeeping. A run carries its own id so raw names and company
    // documents in Mongo can be traced back to the run that found them.
    this.runId = options.runId || randomUUID();
    this.useDb = dbEnabled();
    this.dbQueue = [];
    this.dbRawWritten = 0;
    this.dbCompanyWrites = null;
    this.dbError = null;
    this.byType = {};
    this.stats = { visited: 0, ok: 0, empty: 0, failed: 0, raw: 0, blocked: 0, skipped: 0, retries: 0 };
    this.siteStatus = {};
    this.pausedSites = new Map();     // siteId -> reason
    this.pagesBySite = {};            // siteId -> page loads attempted
    this.jobs = this.buildJobs();
    this.done = 0;
    this.unique = 0;
    this.state = 'idle';
    this.stopRequested = false;
    this.listeners = new Set();
    this.startedAt = null;
    this.finishedAt = null;
    this.rawLog = null;
    this.limiters = {};
  }

  /* ----------------------------- events ----------------------------- */
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(event) {
    for (const fn of this.listeners) { try { fn(event); } catch { /* listener's problem */ } }
  }
  log(level, message) { this.emit({ type: 'log', level, message, at: Date.now() }); }

  settings() {
    return {
      pages: this.opts.pages,
      concurrency: this.opts.concurrency,
      minDelayMs: this.opts.minDelayMs,
      maxDelayMs: this.opts.maxDelayMs,
      maxPagesPerSource: this.opts.maxPagesPerSource,
      maxRetries: this.opts.maxRetries,
      globalConcurrency: this.opts.globalConcurrency
    };
  }

  progress() {
    return {
      state: this.state,
      done: this.done,
      total: this.jobs.length,
      unique: this.unique,
      byType: this.byType,
      stats: this.stats,
      siteStatus: this.siteStatus,
      settings: this.settings(),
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
      const site = this.siteMap[id];
      for (const [cat, builders] of Object.entries(site.categories)) {
        if (this.wantedCats && !this.wantedCats.includes(cat)) continue;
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
    const s = (this.siteStatus[siteId] ||= {
      ok: 0, empty: 0, blocked: 0, failed: 0, skipped: 0, names: 0, paused: false, pauseReason: null
    });
    if (outcome.skipped) s.skipped++;
    else if (outcome.blocked) s.blocked++;
    else if (outcome.error) s.failed++;
    else if (outcome.count > 0) { s.ok++; s.names += outcome.count; }
    else s.empty++;
    if (this.pausedSites.has(siteId)) {
      s.paused = true;
      s.pauseReason = this.pausedSites.get(siteId);
    }
  }

  pauseSite(siteId, reason) {
    if (this.pausedSites.has(siteId)) return;
    this.pausedSites.set(siteId, reason);
    const s = (this.siteStatus[siteId] ||= {
      ok: 0, empty: 0, blocked: 0, failed: 0, skipped: 0, names: 0, paused: false, pauseReason: null
    });
    s.paused = true;
    s.pauseReason = reason;
    this.log('warn', `${siteId} paused: ${reason}. Remaining pages for this source will be skipped.`);
  }

  skipReason(siteId) {
    if (this.pausedSites.has(siteId)) return this.pausedSites.get(siteId);
    const used = this.pagesBySite[siteId] || 0;
    if (used >= this.opts.maxPagesPerSource) {
      return `reached maxPagesPerSource (${this.opts.maxPagesPerSource})`;
    }
    return null;
  }

  limiterFor(siteId) {
    if (!this.limiters[siteId]) {
      this.limiters[siteId] = new SourceLimiter({
        concurrency: this.opts.concurrency,
        minDelayMs: this.opts.minDelayMs,
        maxDelayMs: this.opts.maxDelayMs
      });
    }
    return this.limiters[siteId];
  }

  /* ---------------------------- scraping ---------------------------- */
  async fetchWithRetry(page, url, site, siteId) {
    const result = await withRetries(async () => {
      try {
        const resp = await page.goto(url, { waitUntil: site.waitFor || 'domcontentloaded', timeout: 35000 });
        const status = resp?.status() ?? 0;
        const headers = resp?.headers() || {};
        const html = await page.content().catch(() => '');
        const title = await page.title().catch(() => '');
        const blocked = looksBlocked(html, title);
        const retryAfterMs = parseRetryAfter(headers['retry-after']);

        // 429 is a rate-limit, not a captcha. Back off and retry; pause only
        // after maxRetries is exhausted (handled by the caller).
        if (status === 429) {
          return { retry: true, resp, status, blocked: false, html, title, retryAfterMs };
        }

        // Captcha / WAF pages are not retried — retrying would hammer the source.
        if (blocked) return { retry: false, resp, status, blocked: true, html, title };

        if (isRetryableStatus(status)) {
          return {
            retry: true,
            resp,
            status,
            blocked: false,
            html,
            title,
            retryAfterMs
          };
        }
        return { retry: false, resp, status, blocked: false, html, title };
      } catch (err) {
        if (isTransientError(err)) return { retry: true, error: err, status: 0 };
        throw err;
      }
    }, {
      maxRetries: this.opts.maxRetries,
      onRetry: ({ attempt, maxRetries, wait, status, error }) => {
        this.stats.retries++;
        const why = error ? error.message.split('\n')[0] : `HTTP ${status}`;
        this.log('warn', `${siteId}: ${why} on ${url} — retry ${attempt}/${maxRetries} after ${wait}ms`);
      }
    });

    if (result.error) throw result.error;
    return result;
  }

  async scrapeJob(ctx, job) {
    const { site, builders, city, page: pageNo, category, siteId } = job;
    const limiter = this.limiterFor(siteId);
    const page = await ctx.newPage();
    page.setDefaultTimeout(35000);
    const net = attachNetworkHarvester(page);
    let found = [];
    let usedUrl = null;
    let lastStatus = 0;

    try {
      for (let ci = 0; ci < builders.length; ci++) {
        const url = builders[ci](city, pageNo);
        usedUrl = url;
        const isLast = ci === builders.length - 1;

        let fetched;
        try {
          fetched = await limiter.run(() => this.fetchWithRetry(page, url, site, siteId));
        } catch (e) {
          if (isLast) throw e;
          continue;
        }

        this.stats.visited++;
        lastStatus = fetched.status ?? 0;

        if (fetched.blocked) {
          this.stats.blocked++;
          if (this.opts.probe) await this.dumpProbe(page, siteId, url, fetched.html || '', 'BLOCKED (site refused automated access)');
          // A captcha or block page is a source-level signal. Trying the next
          // URL candidate would just hit the same wall.
          return { found: [], usedUrl, status: lastStatus, blocked: true, pauseReason: 'captcha or block page' };
        }

        if (lastStatus === 429) {
          this.stats.blocked++;
          return {
            found: [], usedUrl, status: lastStatus, blocked: true,
            pauseReason: 'rate limited (HTTP 429) after retries'
          };
        }

        if (lastStatus === 403) {
          this.stats.blocked++;
          return {
            found: [], usedUrl, status: lastStatus, blocked: true,
            pauseReason: 'HTTP 403 after retries'
          };
        }

        if (lastStatus >= 400 && !isLast) continue;

        await dismissPopups(page);
        if (site.readySelector) {
          await page.waitForSelector(site.readySelector, { timeout: site.readyTimeout || 12000 }).catch(() => {});
        } else {
          await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
        }
        if (site.scroll) await autoScroll(page, { rounds: site.scrollRounds || 12 });
        await sleep(800);

        const html = fetched.html || await page.content().catch(() => '');
        const title = fetched.title || await page.title().catch(() => '');
        if (looksBlocked(html, title)) {
          this.stats.blocked++;
          if (this.opts.probe) await this.dumpProbe(page, siteId, url, html, 'BLOCKED (site refused automated access)');
          return { found: [], usedUrl, status: lastStatus, blocked: true, pauseReason: 'captcha or block page' };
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
      for (const r of rows) {
        this.rawRows.push(r);
        this.rawLog?.write(r);
        if (this.useDb) this.dbQueue.push(r);
      }
      if (this.dbQueue.length >= 250) await this.flushRawToDb();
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

  /** Hand buffered raw names to Mongo. A database error never stops a run. */
  async flushRawToDb() {
    if (!this.useDb || !this.dbQueue.length) return;
    const batch = this.dbQueue.splice(0, this.dbQueue.length);
    try {
      this.dbRawWritten += await appendRaw(this.runId, batch);
    } catch (err) {
      if (!this.dbError) this.log('warn', `Database write failed, continuing with files: ${err.message.split('\n')[0]}`);
      this.dbError = err.message;
    }
  }

  /** Upsert the de-duplicated list and close out the run document. */
  async saveToDb(companies, state) {
    if (!this.useDb) return;
    await this.flushRawToDb();
    try {
      this.dbCompanyWrites = await upsertCompanies(this.runId, companies);
      await finishRun(this.runId, {
        state,
        jobs_done: this.done,
        raw_count: this.stats.raw,
        company_count: companies.length,
        raw_written: this.dbRawWritten,
        site_status: this.siteStatus
      });
      this.log('info', `Database: ${this.dbRawWritten} raw names, ${this.dbCompanyWrites.upserted} new companies, ${this.dbCompanyWrites.modified} updated.`);
    } catch (err) {
      this.dbError = err.message;
      this.log('warn', `Database save failed: ${err.message.split('\n')[0]}`);
    }
  }

  emitFiles() {
    const companies = this.companies();
    if (!filesEnabled()) return companies;
    writeCSV(path.join(this.outDir, 'companies.csv'), toRows(companies), CSV_COLUMNS);
    writeJSON(path.join(this.outDir, 'companies.json'), companies);
    writeTXT(path.join(this.outDir, 'companies.txt'), companies.map((c) => c.company));
    return companies;
  }

  recordJob(job, res, outcome) {
    const current = refine(this.rawRows, { strict: this.opts.strict, include: this.include });
    this.unique = current.length;
    this.byType = current.reduce((a, c) => { a[c.entity_type] = (a[c.entity_type] || 0) + 1; return a; }, {});
    this.done++;
    this.noteSite(job.siteId, { blocked: res.blocked, error: res.error, skipped: res.skipped, count: res.found.length });

    const label = `${job.siteId}/${job.category}/${job.city.name}/p${job.page}`;
    this.log(res.error ? 'error' : (res.blocked || res.skipped) ? 'warn' : 'info', `${label} — ${outcome}`);
    this.emit({
      type: 'progress',
      progress: this.progress(),
      job: { siteId: job.siteId, category: job.category, city: job.city.name, page: job.page },
      outcome
    });
  }

  /* -------------------------------- run -------------------------------- */
  async run() {
    this.state = 'running';
    this.startedAt = Date.now();
    this.emit({ type: 'start', progress: this.progress(), sites: this.siteIds, cities: this.cities.map((c) => c.name) });
    const pace = this.settings();
    this.log('info', `${this.jobs.length} jobs | ${this.siteIds.length} sites | ${this.cities.length} cities | ${this.opts.probe ? 1 : this.opts.pages} page(s) each`);
    this.log('info', `Pace: concurrency ${pace.concurrency}/source, delay ${pace.minDelayMs}-${pace.maxDelayMs}ms, maxPagesPerSource ${pace.maxPagesPerSource}, maxRetries ${pace.maxRetries}, global ${pace.globalConcurrency}`);

    if (this.opts.resume) {
      const prior = readRawLog(path.join(this.outDir, 'raw.jsonl'));
      this.rawRows.push(...prior);
      this.log('info', `Resumed ${prior.length} raw rows from a previous run.`);
    }
    this.rawLog = new RawLog(path.join(this.outDir, 'raw.jsonl'));

    if (this.useDb) {
      try {
        await startRun({
          id: this.runId,
          sites: this.siteIds,
          cities: this.cities.map((c) => c.name),
          categories: this.wantedCats,
          settings: pace,
          jobsTotal: this.jobs.length
        });
        this.log('info', `Database: this run is stored as ${this.runId}`);
      } catch (err) {
        this.useDb = false;
        this.dbError = err.message;
        this.log('warn', `Database unavailable, writing files only: ${err.message.split('\n')[0]}`);
      }
    }

    let browser;
    try {
      browser = await launchBrowser({ headful: this.opts.headful, proxy: this.opts.proxy });
      const globalSem = new Semaphore(this.opts.globalConcurrency);

      const jobsBySite = new Map(this.siteIds.map((id) => [id, []]));
      for (const job of this.jobs) jobsBySite.get(job.siteId)?.push(job);

      const runSite = async (siteId) => {
        const jobs = jobsBySite.get(siteId) || [];
        const workers = Math.max(1, this.opts.concurrency);
        const contexts = [];
        for (let i = 0; i < workers; i++) contexts.push(await newContext(browser));

        let cursor = 0;
        const worker = async (ctx) => {
          while (!this.stopRequested) {
            const i = cursor++;
            if (i >= jobs.length) break;
            const job = jobs[i];

            const skip = this.skipReason(siteId);
            if (skip) {
              this.stats.skipped++;
              this.recordJob(job, { found: [], skipped: true }, `skipped (${skip})`);
              continue;
            }

            this.pagesBySite[siteId] = (this.pagesBySite[siteId] || 0) + 1;
            const res = await globalSem.run(() => this.scrapeJob(ctx, job));

            if (res.blocked) {
              this.pauseSite(siteId, res.pauseReason || 'captcha or block page');
            }

            const outcome = res.error ? `error: ${res.error}`
              : res.blocked ? `blocked by site (${res.pauseReason || 'captcha or block page'})`
              : `${res.found.length} names`;
            this.recordJob(job, res, outcome);

            if (this.unique >= this.limit) {
              this.stopRequested = true;
              this.log('info', `Reached the limit of ${this.limit} companies — stopping.`);
              break;
            }
          }
        };

        await Promise.all(contexts.map((c) => worker(c)));
        await Promise.all(contexts.map((c) => c.close().catch(() => {})));
      };

      await Promise.all(this.siteIds.map((id) => runSite(id)));
      await browser.close().catch(() => {});
      await this.rawLog.close();

      const companies = this.emitFiles();
      this.state = this.stopRequested && this.done < this.jobs.length ? 'stopped' : 'done';
      await this.saveToDb(companies, this.state);
      this.finishedAt = Date.now();
      this.log('info', `Finished: ${companies.length} unique companies from ${this.stats.raw} raw names.`);
      this.emit({ type: 'done', progress: this.progress(), count: companies.length });
      return companies;
    } catch (err) {
      this.state = 'error';
      this.finishedAt = Date.now();
      await browser?.close().catch(() => {});
      await this.rawLog?.close();
      // Keep whatever the run managed to collect before it fell over.
      await this.saveToDb(this.companies(), 'error').catch(() => {});
      this.log('error', err.message);
      this.emit({ type: 'error', progress: this.progress(), message: err.message });
      throw err;
    }
  }
}

function resolveSitesFromMap(arg, siteMap) {
  const ids = Object.keys(siteMap);
  if (!arg || arg === 'all') return ids;
  const want = String(arg).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const unknown = want.filter((w) => !ids.includes(w));
  if (unknown.length) throw new Error(`Unknown site(s): ${unknown.join(', ')}. Valid: ${ids.join(', ')}`);
  return want;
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
