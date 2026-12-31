/**
 * End-to-end scrape against a local HTTP server. No live portals are contacted.
 * Verifies company-name extraction, per-source delay, 429 backoff, and that a
 * captcha page pauses the source instead of fetching the remaining pages.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ScrapeRun } from '../src/runner.js';
import { startTestMongo, stopTestMongo } from './setup-mongo.js';
import { closeRegistry } from '../src/db.js';

function listingPage(names, city = 'delhi') {
  const phoneFor = (n) => {
    let h = 0;
    for (const ch of n) h = (h * 33 + ch.charCodeAt(0)) >>> 0;
    return '9' + String(h % 1000000000).padStart(9, '0');
  };
  const items = names.map((n) => `<div class="company-name"><span class="nm">${n}</span><a href="tel:${phoneFor(n)}">call</a><span class="address">12 MG Road, ${city}</span><span class="open">Open</span></div>`).join('\n');
  return `<!doctype html><html><head><title>Agents</title></head><body>${items}</body></html>`;
}

function captchaPage() {
  return `<!doctype html><html><head><title>Security Alert</title></head>
    <body><h1>Are you a human?</h1><p>Please complete the captcha.</p></body></html>`;
}

describe('ScrapeRun against a local source', () => {
  let server;
  let port;
  let hits;
  let mode;

  before(async () => {
    await startTestMongo();
    hits = [];
    mode = { kind: 'ok', remaining429: 0 };
    server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      hits.push({ path: url.pathname + url.search, at: Date.now(), status: null });
      const rec = hits[hits.length - 1];

      if (mode.kind === 'captcha') {
        rec.status = 200;
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(captchaPage());
        return;
      }

      if (mode.kind === '429-then-ok' && mode.remaining429 > 0) {
        mode.remaining429--;
        rec.status = 429;
        res.writeHead(429, { 'Content-Type': 'text/plain', 'Retry-After': '0' });
        res.end('Too Many Requests');
        return;
      }

      const page = Number(url.searchParams.get('page') || 1);
      const city = url.searchParams.get('city') || 'delhi';
      rec.status = 200;
      const names = [
        `${city} Page${page} Realty Pvt Ltd`,
        `${city} Page${page} Builders`,
        'Home',
        'Login'
      ];
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(listingPage(names, city));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
  });

  after(async () => {
    await closeRegistry();
    await stopTestMongo();
    await new Promise((resolve) => server.close(resolve));
  });

  function siteMap() {
    return {
      localdir: {
        label: 'LocalDir',
        kind: 'directory',
        waitFor: 'domcontentloaded',
        scroll: false,
        noHeuristic: true,
        selectors: ['.company-name .nm'],
        categories: {
          agents: [
            (c, p) => `http://127.0.0.1:${port}/list?city=${c.slug}&page=${p}`
          ]
        }
      }
    };
  }

  function tmpOut() {
    process.env.MONGODB_DB = `local_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    return fs.mkdtempSync(path.join(os.tmpdir(), 'scrape-'));
  }

  it('collects company names in bulk across cities and pages', async () => {
    await closeRegistry();
    hits = [];
    mode = { kind: 'ok', remaining429: 0 };
    const out = tmpOut();
    const run = new ScrapeRun({
      siteMap: siteMap(),
      sites: 'localdir',
      cities: ['Delhi', 'Pune'],
      categories: ['agents'],
      pages: 3,
      concurrency: 1,
      minDelayMs: 40,
      maxDelayMs: 60,
      maxPagesPerSource: 50,
      maxRetries: 1,
      include: ['company'],
      out
    });

    const companies = await run.run();
    const names = companies.map((c) => c.company);
    assert.ok(names.some((n) => /Delhi Page1 Realty/i.test(n)), `missing Delhi names: ${names.join(', ')}`);
    assert.ok(names.some((n) => /Pune Page3 Builders/i.test(n)), `missing Pune page 3: ${names.join(', ')}`);
    assert.equal(hits.length, 6);
    assert.ok(fs.existsSync(path.join(out, 'companies.txt')));
    const txt = fs.readFileSync(path.join(out, 'companies.txt'), 'utf8').trim().split('\n');
    assert.ok(txt.length >= 6);
    assert.ok(!txt.includes('Home'));
    assert.ok(!txt.includes('Login'));

    for (let i = 1; i < hits.length; i++) {
      const gap = hits[i].at - hits[i - 1].at;
      assert.ok(gap >= 30, `request gap ${gap}ms ignored minDelayMs`);
    }
  });

  it('retries HTTP 429 with backoff and then keeps the names', async () => {
    await closeRegistry();
    hits = [];
    mode = { kind: '429-then-ok', remaining429: 1 };
    const logs = [];
    const run = new ScrapeRun({
      siteMap: siteMap(),
      sites: 'localdir',
      cities: ['Delhi'],
      pages: 1,
      concurrency: 1,
      minDelayMs: 20,
      maxDelayMs: 30,
      maxRetries: 2,
      out: tmpOut()
    });
    run.on((e) => { if (e.type === 'log') logs.push(e.message); });
    const companies = await run.run();
    assert.ok(hits.some((h) => h.status === 429), 'expected a 429 response');
    assert.ok(hits.some((h) => h.status === 200), 'expected a successful retry');
    assert.ok(run.stats.retries >= 1);
    assert.ok(logs.some((m) => /HTTP 429/.test(m) && /retry/.test(m)), logs.join('\n'));
    assert.ok(companies.some((c) => /Delhi Page1 Realty/i.test(c.company)));
  });

  it('pauses a source that returns a captcha page and skips the rest', async () => {
    await closeRegistry();
    hits = [];
    mode = { kind: 'captcha', remaining429: 0 };
    const run = new ScrapeRun({
      siteMap: siteMap(),
      sites: 'localdir',
      cities: ['Delhi', 'Mumbai'],
      pages: 3,
      concurrency: 1,
      minDelayMs: 20,
      maxDelayMs: 30,
      maxRetries: 1,
      out: tmpOut()
    });
    await run.run();
    assert.equal(hits.length, 1, `captcha source was hit ${hits.length} times`);
    assert.equal(run.siteStatus.localdir.paused, true);
    assert.match(run.siteStatus.localdir.pauseReason, /captcha|block/i);
    assert.ok(run.stats.skipped >= 5);
    assert.equal((await run.companies()).length, 0);
  });
});
