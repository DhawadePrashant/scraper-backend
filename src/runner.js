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
import { extractNames, extractCompanies, readResultCount } from './extract.js';
import { refine, cleanName, isJunk, isRealEstateName } from './filter.js';
import { cleanCompanyDisplayName } from './clean-name.js';
import { assessActivity, checkWebsite, isStoredWebsite } from './activity.js';
import { DurableQueue, isDatabaseError, withDbRetry } from './db-queue.js';
import { planRounds } from './rounds.js';
import { canonicalCity } from './locality.js';
import { parseProfileHtml, mergeProfile, profileUrlOf, DIRECTORY_PHONES } from './profile.js';
import { normalizePhone } from './normalize.js';
import { ENTITY_TYPES, classifyLead } from './classify.js';
import { attachNetworkHarvester, harvestInlineState, harvestJson, harvestRecords } from './netharvest.js';
import { SITES, resolveSites } from './sites.js';
import { citiesByName } from './cities.js';
import { writeCSV, writeJSON, writeTXT, RawLog, readRawLog } from './store.js';
import { normalizeScrapeOptions, SCRAPE_DEFAULTS } from './settings.js';
import { randomUUID } from 'node:crypto';
import {
  getRegistry, nextResetIst, dbEnabled, filesEnabled, startRun, finishRun, appendRaw
} from './db.js';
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

export const CSV_COLUMNS = [
  'sr', 'company_name', 'entity_type', 'sources', 'cities', 'category', 'keyword_match', 'times_seen',
  'phone', 'email', 'website', 'address', 'source_url', 'collected_at', 'also_found_in'
];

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
  include: ['company'],
  probe: false,
  headful: false,
  proxy: null,
  resume: false,
  workingOnly: false,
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
    times_seen: c.hits,
    phone: c.phone || '',
    email: c.email || '',
    website: c.website || '',
    address: c.address || '',
    source_url: c.source_url || '',
    collected_at: c.collected_at || '',
    also_found_in: Array.isArray(c.also_found_in) ? c.also_found_in.join(' | ') : (c.also_found_in || '')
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

    this.cursorMismatch = false;
    this.rawRows = [];
    this.runId = options.runId || randomUUID();
    this.resumePlan = null;
    if (options.resume) {
      try {
        const planFile = path.join(this.outDir, 'run-plan.json');
        this.resumePlan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
        if (!options.runId && this.resumePlan.runId) this.runId = this.resumePlan.runId;
      } catch { /* no saved plan */ }
    }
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
    if (options.resume && this.resumePlan?.pagesUsedBySite) {
      this.pagesBySite = { ...this.resumePlan.pagesUsedBySite };
    }
    this.markChains = {};
    this.disabledReasons = {};
    if (options.workingOnly) {
      const probeFile = path.join(this.outDir, 'probe-live', 'working.json');
      let working = new Set();
      try {
        const rows = JSON.parse(fs.readFileSync(probeFile, 'utf8'));
        working = new Set(rows.filter((r) => r.status === 'Working').map((r) => r.source));
      } catch { /* no probe yet */ }
      for (const id of [...this.siteIds]) {
        const label = this.siteMap[id].label;
        if (!working.has(label)) {
          this.disabledReasons[id] = working.size
            ? 'Live probe did not return real companies for this source.'
            : 'No live probe result yet. Run npm run probe:live first.';
        }
      }
      this.siteIds = this.siteIds.filter((id) => !this.disabledReasons[id]);
    }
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
    this.opts.delaysExplicit = options.delaysExplicit ?? (
      options.minDelayMs != null || options.maxDelayMs != null || options.delay != null
      || options['min-delay'] != null
    );
    this.registry = o.registry || null;
    this.searchKey = searchKeyFor(this);
    this.sourceRunNew = {};
    this.sourceDupes = {};
    this.sourceReasons = {};
    this.remainingTarget = this.limit;
    this.dbLost = false;
    this.round = 1;
    this.sourceProgress = {};
    this.queue = new DurableQueue(path.join(this.outDir, 'db-queue.jsonl'));
    this.needsReview = 0;
    this.rejected = 0;
    this.activeCount = 0;
  }

  async connectRegistry() {
    if (this.opts.probe) { this.useDb = false; return; }
    if (!this.registry) this.registry = await getRegistry();
    else if (!await this.registry.connected) await this.registry.connect();
    for (const id of this.siteIds) await this.registry.ensureSource(id);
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

  planPath() { return path.join(this.outDir, 'run-plan.json'); }

  savePlan(state) {
    const rounds = planRounds(this.cities.map((c) => c.name), this.opts.citiesPerRound || 4);
    fs.mkdirSync(this.outDir, { recursive: true });
    fs.writeFileSync(this.planPath(), JSON.stringify({
      state,
      runId: this.runId,
      round: this.round,
      rounds,
      sites: this.siteIds,
      cities: this.cities.map((c) => c.name),
      pages: this.opts.pages,
      categories: this.wantedCats,
      sourceProgress: this.sourceProgress,
      pagesUsedBySite: this.pagesBySite,
      pagesRound: this.round,
      updatedAt: new Date().toISOString()
    }, null, 2));
  }

  /* ---------------------------- planning ---------------------------- */
  buildJobs() {
    const jobs = [];
    for (const id of this.siteIds) {
      const site = this.siteMap[id];
      for (const [cat, builders] of Object.entries(site.categories)) {
        if (this.wantedCats && !this.wantedCats.includes(cat)) continue;
        const cities = site.national ? [{ name: '', slug: 'national' }] : this.cities;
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

  async skipReason(siteId) {
    if (this.pausedSites.has(siteId)) return this.pausedSites.get(siteId);
    if (!this.registry) {
      const used = this.pagesBySite[siteId] || 0;
      if (used >= this.opts.maxPagesPerSource) return `reached maxPagesPerSource (${this.opts.maxPagesPerSource})`;
      return null;
    }
    const settings = await this.registry.getSettings(siteId);
    if (!settings.enabled) return 'this source is turned off';
    const usedToday = await this.registry.usageToday(siteId);
    if (usedToday >= settings.dailyLimit) {
      return `daily limit reached (${usedToday}/${settings.dailyLimit})`;
    }
    const runNew = this.sourceRunNew[siteId] || 0;
    if (runNew >= settings.perRunLimit) {
      return `per-run limit reached (${runNew}/${settings.perRunLimit})`;
    }
    const used = this.pagesBySite[siteId] || 0;
    if (used >= this.opts.maxPagesPerSource) {
      return `reached maxPagesPerSource (${this.opts.maxPagesPerSource})`;
    }
    if (Number.isFinite(this.limit) && this.newThisRun() >= this.limit) {
      return 'the overall target is already filled';
    }
    return null;
  }

  async limiterFor(siteId) {
    if (!this.limiters[siteId]) {
      const settings = this.registry ? await this.registry.getSettings(siteId) : { delayMs: null };
      const delay = settings.delayMs;
      const useSourceDelay = !this.opts.delaysExplicit && delay != null;
      this.limiters[siteId] = new SourceLimiter({
        concurrency: this.opts.concurrency,
        minDelayMs: useSourceDelay ? delay : this.opts.minDelayMs,
        maxDelayMs: useSourceDelay ? Math.max(delay, Math.round(delay * 1.4)) : this.opts.maxDelayMs
      });
    }
    return this.limiters[siteId];
  }

  async markSource(siteId, status, message) {
    const run = () => this.writeSourceStatus(siteId, status, message);
    const next = (this.markChains[siteId] || Promise.resolve()).then(run, run);
    this.markChains[siteId] = next.catch(() => {});
    return next;
  }

  async writeSourceStatus(siteId, status, message) {
    this.sourceReasons[siteId] = { status, message };
    if (!this.registry) return;
    const settings = await this.registry.getSettings(siteId);
    const progress = this.sourceProgress[siteId] || {};
    const label = this.siteMap[siteId]?.label || siteId;
    let needsReview = 0;
    let rejected = 0;
    let activeCompanies = this.sourceRunNew[siteId] || 0;
    try {
      needsReview = await this.registry.db.collection('review_names').countDocuments({ status: 'open', source: label });
      rejected = await this.registry.db.collection('rejected_names').countDocuments({ source: label });
      activeCompanies = await this.registry.leads().countDocuments({ $or: [{ source_id: siteId }, { source: label }, { sources: label }] });
    } catch { /* status still updates with in-memory counts */ }
    await this.registry.setRuntime(siteId, {
      status,
      message,
      newCompanies: this.sourceRunNew[siteId] || 0,
      activeCompanies,
      needsReview,
      rejected,
      duplicatesSkipped: this.sourceDupes[siteId] || 0,
      currentCity: progress.city || '',
      page: progress.page || 0,
      citiesDone: progress.citiesDone || 0,
      citiesTotal: this.cities.length,
      pagesUsedRound: this.pagesBySite[siteId] || 0,
      pagesRound: this.round,
      limitUsed: await this.registry.usageToday(siteId),
      limitTotal: settings.dailyLimit,
      nextResetAt: nextResetIst()
    });
  }

  noteProgress(siteId, job) {
    const city = job?.city?.name || '';
    const idx = this.cities.findIndex((c) => c.name === city);
    const prev = this.sourceProgress[siteId];
    const prevIdx = prev ? this.cities.findIndex((c) => c.name === prev.city) : -1;
    if (prev && (idx < prevIdx || (idx === prevIdx && (job?.page || 0) < (prev.page || 0)))) return;
    this.sourceProgress[siteId] = {
      city,
      page: job?.page || 0,
      citiesDone: idx >= 0 ? idx : 0,
      citiesTotal: this.cities.length
    };
  }

  async saveCursorForward(siteId, cursor) {
    if (!this.registry) return;
    const prev = await this.registry.getCursor(siteId, this.searchKey);
    if (prev && ((prev.round || 0) > (cursor.round || 0) || ((prev.round || 0) === (cursor.round || 0) && (prev.job_index || 0) > (cursor.jobIndex || 0)))) {
      return;
    }
    await this.registry.saveCursor(siteId, this.searchKey, cursor);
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
    const limiter = await this.limiterFor(siteId);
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
            found: [], usedUrl, status: lastStatus, blocked: false, rateLimited: true,
            error: 'rate limited'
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
        if (site.waitAfter) await sleep(site.waitAfter);
        else await sleep(800);

        const html = fetched.html || await page.content().catch(() => '');
        const title = fetched.title || await page.title().catch(() => '');
        if (looksBlocked(html, title)) {
          this.stats.blocked++;
          if (this.opts.probe) await this.dumpProbe(page, siteId, url, html, 'BLOCKED (site refused automated access)');
          return { found: [], usedUrl, status: lastStatus, blocked: true, pauseReason: 'captcha or block page' };
        }

        const dom = await extractCompanies(page, site);
        const inline = (await harvestInlineState(page)).flatMap((b) => harvestRecords(b)).map((n) => ({ ...n, strategy: 'inline-state' }));
        const xhr = (await net.records()).map((n) => ({ ...n, strategy: 'network' }));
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
        city: f.city || '', searched_city: city.name, category, page: pageNo, url: usedUrl,
        phone: f.phone || '', email: f.email || '', website: f.website || '',
        address: f.address || '', locality: f.locality || f.city || '',
        source_url: f.source_url || usedUrl, profile_url: f.profile_url || '',
        open: !!f.open, open_status: f.open_status || '', status: f.status || '',
        gst: f.gst || '', gst_status: f.gst_status || ''
      }));
      for (const r of rows) {
        this.rawRows.push(r);
        this.rawLog?.write(r);
        if (this.useDb) this.dbQueue.push(r);
      }
      if (this.dbQueue.length >= 250) await this.flushRawToDb();
      this.stats.raw += rows.length;
      const enriched = this.opts.probe ? rows : await this.enrichRows(page, siteId, site, rows);
      const saved = await this.persistRows(siteId, site, enriched);
      if (rows.length) this.stats.ok++; else this.stats.empty++;
      return { found: rows, usedUrl, status: lastStatus, saved };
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
  async dbCall(fn, queued) {
    try {
      return await withDbRetry(fn);
    } catch (err) {
      if (!isDatabaseError(err)) throw err;
      this.dbLost = true;
      this.dbError = err.message;
      if (queued) this.queue.append(queued);
      this.log('warn', 'Database connection lost, retrying');
      return null;
    }
  }

  async flushQueue() {
    if (!this.registry) return;
    const pending = this.queue.readAll();
    if (!pending.length) {
      this.dbLost = false;
      return;
    }
    const left = [];
    for (const item of pending) {
      try {
        if (item.kind === 'lead') await this.registry.saveLead(item.record, item.opts || {});
        else if (item.kind === 'review') await this.registry.saveReview(item.record);
        else if (item.kind === 'reject') await this.registry.saveRejected(item.record);
      } catch (err) {
        if (isDatabaseError(err)) left.push(item);
      }
    }
    this.queue.replaceAll(left);
    if (!left.length) this.dbLost = false;
  }

  async enrichRows(page, siteId, site, rows) {
    const out = [];
    const seen = this.profileSeen || (this.profileSeen = new Set());
    for (const row of rows) {
      let next = { ...row };
      const phoneNorm = normalizePhone(next.phone);
      if (phoneNorm && DIRECTORY_PHONES.has(phoneNorm)) {
        next.phone = '';
        next.phone_is_directory = true;
      }
      const profile = profileUrlOf(next);
      const needs = profile && (!next.phone || !next.address || !next.website);
      const budget = this.opts.maxPagesPerSource || 20;
      if (needs && !seen.has(profile) && (this.pagesBySite[siteId] || 0) < budget) {
        seen.add(profile);
        try {
          const limiter = await this.limiterFor(siteId);
          const html = await limiter.run(async () => {
            const detail = await page.context().newPage();
            try {
              await detail.goto(profile, { waitUntil: 'domcontentloaded', timeout: 25000 });
              return await detail.content();
            } finally {
              await detail.close().catch(() => {});
            }
          });
          this.pagesBySite[siteId] = (this.pagesBySite[siteId] || 0) + 1;
          next = mergeProfile(next, parseProfileHtml(html, profile));
        } catch (err) {
          this.log('warn', `${siteId}: profile page skipped (${err.message.split('\n')[0]})`);
        }
      } else if (profile) {
        next.proof_url = profile;
        next.source_url = profile;
      }
      out.push(next);
    }
    return out;
  }

  async persistRows(siteId, site, rows) {
    if (this.opts.probe) return { created: 0, duplicates: 0 };
    if (!this.registry && !this.queue) return { created: 0, duplicates: 0 };
    let created = 0;
    let duplicates = 0;
    for (const row of rows) {
      const cleaned = cleanCompanyDisplayName(row.name);
      const name = cleaned.rejected ? '' : cleaned.name;
      if (/\/login|\/agent\/login|sign-?up/i.test(`${row.proof_url || ''} ${row.source_url || ''} ${row.profile_url || ''}`)) {
        const rec = { name: name || row.name, raw_name: cleaned.raw_name, city: row.city, source: site.label, reason: 'The proof link is a login or sign-up page.', decision: 'reject' };
        this.rejected++;
        if (this.registry) await this.dbCall(() => this.registry.saveRejected(rec), { kind: 'reject', record: rec });
        continue;
      }
      if (!name || isJunk(name)) {
        const rec = {
          name: name || row.name, raw_name: cleaned.raw_name, city: row.city, source: site.label,
          reason: cleaned.reason || 'The name looks like page furniture or junk.', decision: 'reject'
        };
        this.rejected++;
        if (this.registry) await this.dbCall(() => this.registry.saveRejected(rec), { kind: 'reject', record: rec });
        continue;
      }
      const re = isRealEstateName(name);
      if (this.opts.strict && !re) continue;
      if (site.national) {
        const nationalPlace = canonicalCity(`${row.address || ''} ${row.locality || ''} ${row.city || ''} ${row.profile_url || ''}`, '');
        if (nationalPlace.unknown || !nationalPlace.city) {
          const rec = { name, raw_name: cleaned.raw_name, city: '', source: site.label, reason: 'no city on source', decision: 'reject' };
          this.rejected++;
          if (this.registry) await this.dbCall(() => this.registry.saveRejected(rec), { kind: 'reject', record: rec });
          continue;
        }
        row.city = nationalPlace.city;
      }
      const classified = classifyLead(name, row);
      if (classified.decision !== 'company') {
        if (classified.decision === 'review') {
          const rec = { name, raw_name: cleaned.raw_name, city: row.city, source: site.label, phone: row.phone, website: row.website, reason: classified.reason };
          this.needsReview++;
          if (this.registry) await this.dbCall(() => this.registry.saveReview(rec), { kind: 'review', record: rec });
        } else {
          const rec = { name, raw_name: cleaned.raw_name, city: row.city, source: site.label, reason: classified.reason, decision: classified.decision };
          this.rejected++;
          if (this.registry) await this.dbCall(() => this.registry.saveRejected(rec), { kind: 'reject', record: rec });
        }
        continue;
      }
      const entity = 'company';
      const profileUrl = String(row.profile_url || row.source_url || '');
      const profilePlace = canonicalCity(`${profileUrl} ${row.address || ''} ${row.locality || ''}`, '');
      const listingPlace = canonicalCity(`${row.address || ''} ${row.locality || ''} ${row.city || ''}`, row.searched_city || '');
      const searched = String(row.searched_city || '').toLowerCase();
      const urlCity = canonicalCity(profileUrl, '');
      const foreignProfile = /nashik|sangli|pune|mumbai|delhi|bengaluru|bangalore/i.test(profileUrl)
        && !new RegExp(searched.replace(/\s+/g, '[- ]'), 'i').test(profileUrl)
        && !/thane|kalyan|bhiwandi|ambernath|dombiv/i.test(profileUrl);
      let place = listingPlace;
      if (!urlCity.unknown && urlCity.city && urlCity.city.toLowerCase() !== searched) {
        place = { ...urlCity, inSelectedCity: false };
      } else if (foreignProfile) {
        place = { city: '', locality: listingPlace.locality, inSelectedCity: false, unknown: true };
      } else if (!profilePlace.unknown && profilePlace.city) {
        place = { ...profilePlace, inSelectedCity: profilePlace.city.toLowerCase() === searched };
      }
      row.locality = place.locality || row.locality || '';
      row.city = place.city || '';
      row.city_unknown = place.unknown || !row.city;
      row.in_selected_city = place.inSelectedCity;
      if (row.website && !isStoredWebsite(row.website)) row.website = '';
      if (row.city_unknown) {
        const rec = { name, raw_name: cleaned.raw_name, city: '', source: site.label, reason: 'no city on source', decision: 'reject' };
        this.rejected++;
        if (this.registry) await this.dbCall(() => this.registry.saveRejected(rec), { kind: 'reject', record: rec });
        continue;
      }
      if (normalizePhone(row.phone) && DIRECTORY_PHONES.has(normalizePhone(row.phone))) {
        row.phone = '';
        row.phone_is_directory = true;
      }

      let websiteCheck = null;
      if (row.website && this.opts.checkWebsites !== false && !this.opts.probe) {
        websiteCheck = await checkWebsite(row.website, { name, city: row.city || row.searched_city });
      } else if (row.website && this.opts.websiteChecker) {
        websiteCheck = await this.opts.websiteChecker(row.website, { name, city: row.city });
      }
      const activity = assessActivity({ ...row, name }, row.searched_city || row.city, { websiteCheck });
      if (activity.lead_status === 'Rejected') {
        const rec = { name, raw_name: cleaned.raw_name, city: row.city, source: site.label, reason: activity.reason, decision: 'reject' };
        this.rejected++;
        if (this.registry) await this.dbCall(() => this.registry.saveRejected(rec), { kind: 'reject', record: rec });
        continue;
      }
      if (activity.lead_status !== 'Active') {
        if (this.registry) {
          const known = await this.dbCall(() => this.registry.findExisting({ company_name: name, phone: row.phone, website: row.website, city: row.city || row.searched_city }));
          if (known?.lead) continue;
        }
        const rec = {
          name, raw_name: cleaned.raw_name, city: row.city, source: site.label,
          phone: row.phone, website: row.website, address: row.address,
          locality: row.locality, searched_city: row.searched_city,
          reason: activity.reason, proof_url: activity.proof_url, checked_at: activity.checked_at
        };
        this.needsReview++;
        if (this.registry) await this.dbCall(() => this.registry.saveReview(rec), { kind: 'review', record: rec });
        continue;
      }

      const lead = {
        company_name: name,
        raw_name: cleaned.raw_name,
        phone: row.phone,
        email: row.email,
        website: row.website,
        address: row.address,
        city: row.city,
        category: row.category,
        source: site.label,
        source_id: siteId,
        source_url: row.source_url || row.url,
        collected_at: new Date().toISOString(),
        entity_type: entity,
        keyword_match: re,
        lead_status: 'Active',
        proof_url: activity.proof_url,
        checked_at: activity.checked_at,
        locality: row.locality || ''
      };

      if (!this.registry) {
        this.queue.append({ kind: 'lead', record: lead });
        continue;
      }

      if (this.registry) {
        const settings = await this.dbCall(() => this.registry.getSettings(siteId));
        if (settings && (this.sourceRunNew[siteId] || 0) >= settings.perRunLimit) break;
      }

      const existing = await this.dbCall(() => this.registry.findExisting(lead));
      if (existing?.lead) {
        await this.dbCall(() => this.registry.saveLead(lead, { countUsage: false }), { kind: 'lead', record: lead, opts: { countUsage: false } });
        duplicates++;
        this.sourceDupes[siteId] = (this.sourceDupes[siteId] || 0) + 1;
        continue;
      }

      const result = await this.dbCall(() => this.registry.saveLead(lead), { kind: 'lead', record: lead });
      if (!result) {
        created++;
        this.sourceRunNew[siteId] = (this.sourceRunNew[siteId] || 0) + 1;
        this.activeCount++;
        continue;
      }
      if (result.duplicate) {
        duplicates++;
        this.sourceDupes[siteId] = (this.sourceDupes[siteId] || 0) + 1;
      } else if (result.created) {
        created++;
        this.activeCount++;
        this.sourceRunNew[siteId] = (this.sourceRunNew[siteId] || 0) + 1;
      }
      if (this.registry) await this.dbCall(() => this.registry.closeReview(name, row.city));
    }
    if (this.registry) {
      const n = await this.dbCall(() => this.registry.countLeads());
      if (n != null) this.unique = n;
    }
    this.remainingTarget = Number.isFinite(this.limit) ? Math.max(0, this.limit - this.newThisRun()) : Infinity;
    return { created, duplicates };
  }

  newThisRun() {
    return Object.values(this.sourceRunNew).reduce((a, n) => a + n, 0);
  }

  async companies() {
    if (!this.registry) {
      const list = refine(this.rawRows, { strict: this.opts.strict, include: this.include });
      return Number.isFinite(this.limit) ? list.slice(0, this.limit) : list;
    }
    return (await this.registry.listLeads()).filter((c) => !c.lead_status || c.lead_status === 'Active');
  }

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

  async saveToDb(companies, state) {
    if (!this.useDb) return;
    await this.flushRawToDb();
    try {
      await finishRun(this.runId, {
        state,
        jobs_done: this.done,
        raw_count: this.stats.raw,
        company_count: companies.length,
        raw_written: this.dbRawWritten,
        site_status: this.siteStatus
      });
    } catch (err) {
      this.dbError = err.message;
      this.log('warn', `Database save failed: ${err.message.split('\n')[0]}`);
    }
  }

  async emitFiles() {
    const companies = await this.companies();
    if (!filesEnabled()) return companies;
    writeCSV(path.join(this.outDir, 'companies.csv'), toRows(companies), CSV_COLUMNS);
    writeJSON(path.join(this.outDir, 'companies.json'), companies);
    writeTXT(path.join(this.outDir, 'companies.txt'), companies.map((c) => c.company));
    writeJSON(path.join(this.outDir, 'companies_only.json'), companies.filter((c) => c.entity_type === 'company'));
    return companies;
  }

  async recordJob(job, res, outcome) {
    const current = this.registry ? await this.registry.listLeads() : refine(this.rawRows, { strict: this.opts.strict, include: this.include });
    this.unique = current.length;
    this.byType = current.reduce((a, c) => { a[c.entity_type] = (a[c.entity_type] || 0) + 1; return a; }, {});
    this.done++;
    this.noteSite(job.siteId, { blocked: res.blocked, error: res.error, skipped: res.skipped, count: res.found.length });
    if (this.registry && !job.site?.national) {
      await this.dbCall(() => this.registry.recordJobAttempt(this.runId, {
        siteId: job.siteId,
        city: job.city.name,
        category: job.category,
        page: job.page,
        skipped: !!res.skipped
      }));
    }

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
    try {
      await this.connectRegistry();
    } catch (err) {
      this.useDb = false;
      this.dbError = err.message;
      this.log('warn', `Database unavailable, writing files only: ${err.message.split('\n')[0]}`);
    }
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
    if (this.opts.resume && this.resumePlan?.round) this.round = Math.max(1, this.resumePlan.round);
    this.savePlan('running');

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

      const allRounds = planRounds(this.cities.map((c) => c.name), this.opts.citiesPerRound || 4);
      this.totalRounds = allRounds.length || 1;
      const startRound = this.opts.resume ? Math.max(1, this.resumePlan?.round || this.round || 1) : 1;
      this.round = startRound;
      if (startRound > 1) {
        const earlier = new Set(allRounds.slice(0, startRound - 1).flat());
        this.done += this.jobs.filter((job) => earlier.has(job.city.name) || job.site.national).length;
      }

      const runSite = async (siteId, jobs, roundNumber) => {
        const settings = this.registry ? await this.registry.getSettings(siteId) : { enabled: true };
        await this.markSource(siteId, settings.enabled ? 'Running' : 'Completed',
          settings.enabled ? 'Collecting companies.' : 'This source is turned off.');
        if (!settings.enabled) {
          this.pauseSite(siteId, 'this source is turned off');
          return;
        }

        let startAt = 0;
        if (this.opts.resume && roundNumber === startRound) {
          const saved = this.registry ? await this.registry.getCursor(siteId, this.searchKey) : null;
          if (saved && (!saved.round || saved.round === roundNumber)) {
            const match = jobs.findIndex((job) => job.city.name === saved.city && job.category === saved.category && job.page === saved.page);
            if (match >= 0) {
              startAt = saved.job_index > match && saved.job_index <= jobs.length ? saved.job_index : match;
              this.done += startAt;
              this.log('info', `${siteId}: resuming round ${roundNumber} from ${saved.city} ${saved.category} page ${saved.page}.`);
            } else {
              this.log('warn', `${siteId}: saved cursor did not match this round. Starting the round from the first job.`);
            }
          }
        }

        const workers = Math.max(1, this.opts.concurrency);
        const contexts = [];
        for (let i = 0; i < workers; i++) contexts.push(await newContext(browser));

        let cursor = startAt;
        const worker = async (ctx) => {
          while (!this.stopRequested) {
            const i = cursor++;
            if (i >= jobs.length) break;
            const job = jobs[i];

            this.noteProgress(siteId, job);
            const skip = await this.skipReason(siteId);
            if (skip) {
              this.stats.skipped++;
            await this.saveCursorForward(siteId, {
              category: job.category, city: job.city.name, page: job.page, jobIndex: i, round: this.round
            });
              const roundLimit = /maxPagesPerSource/i.test(skip);
              const limitHit = /limit reached|maxPagesPerSource/i.test(skip);
              await this.markSource(
                siteId,
                roundLimit ? 'Round limit reached' : (limitHit ? 'Limit reached' : (this.pausedSites.has(siteId) ? statusFromPause(this.pausedSites.get(siteId)) : 'Completed')),
                roundLimit ? 'Round limit reached, waiting for next round' : plainReason(skip)
              );
              await this.recordJob(job, { found: [], skipped: true }, `skipped (${skip})`);
              continue;
            }

            const cityKey = `${siteId}|${job.city.name}|${job.category}`;
            if (this.exhaustedCities?.has(cityKey) && job.page > 1) {
              this.stats.skipped++;
              await this.saveCursorForward(siteId, {
                category: job.category, city: job.city.name, page: job.page, jobIndex: i + 1, round: this.round
              });
              this.savePlan('running');
              await this.recordJob(job, { found: [], skipped: true }, 'skipped (city had fewer pages)');
              continue;
            }

            this.pagesBySite[siteId] = (this.pagesBySite[siteId] || 0) + 1;
            const res = await globalSem.run(() => this.scrapeJob(ctx, job));
            if (!res.error && !res.blocked && !res.rateLimited && (!res.found || res.found.length === 0)) {
              (this.exhaustedCities ||= new Set()).add(cityKey);
            }

            this.noteProgress(siteId, job);
            await this.saveCursorForward(siteId, {
              category: job.category, city: job.city.name, page: job.page, jobIndex: i + 1, round: this.round
            });
            this.savePlan('running');
            await this.markSource(siteId, this.sourceReasons[siteId]?.status || 'Running', this.sourceReasons[siteId]?.message || 'Collecting companies.');

            if (res.rateLimited) {
              const limiter = await this.limiterFor(siteId);
              limiter.concurrency = 1;
              await this.markSource(siteId, 'Running', 'This source asked us to slow down. It is now using one request at a time.');
            } else if (res.blocked) {
              this.pauseSite(siteId, res.pauseReason || 'captcha or block page');
              await this.markSource(siteId, 'Blocked', plainReason(res.pauseReason || 'captcha or block page'));
            } else if (res.error && !/database|mongo|ssl|tls|ECONNRESET|secureConnect/i.test(res.error)) {
              await this.markSource(siteId, 'Error', `This source hit a problem: ${res.error}`);
            } else if (this.dbLost) {
              await this.markSource(siteId, 'Running', 'Database connection lost, retrying');
            }

            const after = await this.skipReason(siteId);
            if (after && /limit reached/i.test(after)) {
              this.pauseSite(siteId, after);
              await this.markSource(siteId, 'Limit reached', plainReason(after));
            }

            const outcome = res.error ? `error: ${res.error}`
              : res.blocked ? `blocked by site (${res.pauseReason || 'captcha or block page'})`
              : `${res.found.length} names`;
            await this.recordJob(job, res, outcome);

            if (Number.isFinite(this.limit) && this.newThisRun() >= this.limit) {
              this.stopRequested = true;
              this.log('info', `Reached the limit of ${this.limit} companies — stopping.`);
              break;
            }
          }
        };

        await Promise.all(contexts.map((c) => worker(c)));
        await Promise.all(contexts.map((c) => c.close().catch(() => {})));

        if (!this.pausedSites.has(siteId) && this.sourceReasons[siteId]?.status === 'Running') {
          await this.markSource(siteId, 'Completed', 'This source finished its pages.');
        }
      };

      for (let r = startRound; r <= this.totalRounds && !this.stopRequested; r++) {
        this.round = r;
        const resumeSameRound = this.opts.resume && r === startRound && this.resumePlan?.pagesRound === r;
        this.pagesBySite = resumeSameRound ? { ...(this.resumePlan.pagesUsedBySite || {}) } : {};
        for (const id of this.siteIds) {
          const reason = this.pausedSites.get(id) || '';
          if (/maxPagesPerSource/i.test(reason)) {
            this.pausedSites.delete(id);
            if (this.siteStatus[id]) {
              this.siteStatus[id].paused = false;
              this.siteStatus[id].pauseReason = null;
            }
          }
        }
        const roundNames = new Set(allRounds[r - 1] || this.cities.map((c) => c.name));
        const jobsBySite = new Map(this.siteIds.map((id) => [id, []]));
        for (const job of this.jobs) {
          if (job.site.national ? r === 1 : roundNames.has(job.city.name)) jobsBySite.get(job.siteId)?.push(job);
        }
        this.log('info', `Round ${r} of ${this.totalRounds}: ${[...roundNames].join(', ')}`);
        this.savePlan('running');
        await Promise.all(this.siteIds.map((id) => runSite(id, jobsBySite.get(id) || [], r).catch(async (err) => {
          if (isDatabaseError(err)) {
            this.dbLost = true;
            await this.markSource(id, 'Running', 'Database connection lost, retrying');
            this.log('warn', 'Database connection lost, retrying');
            return;
          }
          this.pauseSite(id, err.message.split('\n')[0]);
          await this.markSource(id, 'Error', `This source stopped after an error. The other sources kept going.`);
          this.log('error', `${id} crashed: ${err.message.split('\n')[0]}`);
        })));
        this.savePlan(r < this.totalRounds ? 'running' : 'done');
        if (r < this.totalRounds) this.log('info', `Round ${r} saved. Starting round ${r + 1}.`);
      }
      await browser.close().catch(() => {});
      await this.rawLog.close();

      const companies = await this.emitFiles();
      const attempted = this.stats.visited + (this.stats.skipped || 0);
      const unfinished = this.done < this.jobs.length || this.cursorMismatch;
      this.state = this.stopRequested || unfinished ? 'stopped' : 'done';
      if (unfinished && !this.stopRequested) this.log('warn', `Run is incomplete (${this.done}/${this.jobs.length} jobs). Resume to continue.`);
      void attempted;
      await this.saveToDb(companies, this.state);
      await this.flushQueue();
      this.savePlan(this.state);
      this.finishedAt = Date.now();
      const stillGoing = this.siteIds.filter((id) => !this.pausedSites.has(id));
      if (!stillGoing.length) {
        this.log('info', 'Every source has stopped. Reasons:');
        for (const id of this.siteIds) {
          const reason = this.sourceReasons[id]?.message || this.pausedSites.get(id) || 'stopped';
          this.log('info', `  ${id}: ${reason}`);
        }
      }
      this.log('info', `Finished: ${companies.length} unique companies from ${this.stats.raw} raw names.`);
      this.emit({ type: 'done', progress: this.progress(), count: companies.length, sources: this.registry ? await this.registry.statusSnapshot(this.siteIds) : null });
      return companies;
    } catch (err) {
      this.state = 'error';
      this.finishedAt = Date.now();
      await browser?.close().catch(() => {});
      await this.rawLog?.close();
      await this.saveToDb(await this.companies().catch(() => []), 'error').catch(() => {});
      this.log('error', err.message);
      this.emit({ type: 'error', progress: this.progress(), message: err.message });
      throw err;
    }
  }
}

function searchKeyFor(run) {
  return JSON.stringify({
    sites: run.siteIds,
    cities: run.cities.map((c) => c.name),
    categories: run.wantedCats || [],
    keyword: run.opts.keyword || ''
  });
}

function statusFromPause(reason) {
  if (/maxPagesPerSource/i.test(reason || '')) return 'Round limit reached';
  if (/limit/i.test(reason || '')) return 'Limit reached';
  if (/captcha|block|403|429|rate/i.test(reason || '')) return 'Blocked';
  return 'Error';
}

function plainReason(reason) {
  const r = String(reason || '');
  if (/turned off/i.test(r)) return 'This source is turned off.';
  if (/daily limit/i.test(r)) return 'This source reached its daily limit. Other sources keep going.';
  if (/per-run limit/i.test(r)) return 'This source reached its limit for this run. Other sources keep going.';
  if (/maxPagesPerSource/i.test(r)) return 'Round limit reached, waiting for next round';
  if (/429|rate limited/i.test(r)) return 'This source asked us to slow down. It is paused after retries.';
  if (/403|captcha|block/i.test(r)) return 'This source blocked automated access. It was paused and not bypassed.';
  if (/overall target/i.test(r)) return 'The target number of companies is already filled.';
  return r || 'This source stopped.';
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
export async function rebuild({ out, strict = false, include = DEFAULTS.include } = {}) {
  const outDir = path.resolve(out || path.resolve(process.cwd(), 'output'));
  const raw = readRawLog(path.join(outDir, 'raw.jsonl'));
  const refined = refine(raw, { strict, include: include.filter((t) => ENTITY_TYPES.includes(t) || t === 'company') });
  const registry = await getRegistry(outDir);
  for (const row of raw) {
    const name = cleanName(row.name);
    const classified = classifyLead(name, row);
    if (classified.decision !== 'company') {
      if (classified.decision === 'review') await registry.saveReview({ name, city: row.city, source: row.source, reason: classified.reason });
      else await registry.saveRejected({ name, city: row.city, source: row.source, reason: classified.reason, decision: classified.decision });
      continue;
    }
    await registry.saveLead({
      company_name: name,
      phone: row.phone,
      email: row.email,
      website: row.website,
      address: row.address,
      city: row.city,
      category: row.category,
      source: row.source,
      source_url: row.source_url || row.url
    }, { countUsage: false });
  }
  const companies = await registry.listLeads();
  writeCSV(path.join(outDir, 'companies.csv'), toRows(companies.length ? companies : refined), CSV_COLUMNS);
  writeJSON(path.join(outDir, 'companies.json'), companies.length ? companies : refined);
  writeTXT(path.join(outDir, 'companies.txt'), (companies.length ? companies : refined).map((c) => c.company));
  return { rawCount: raw.length, companies: companies.length ? companies : refined };
}
