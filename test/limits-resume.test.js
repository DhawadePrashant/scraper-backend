/**
 * Local sources only. Checks per-source limits, resume, crash isolation,
 * and that existing export/search files are still written.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ScrapeRun, toRows, CSV_COLUMNS } from '../src/runner.js';
import { getRegistry, closeRegistry } from '../src/db.js';
import { writeJSON } from '../src/store.js';
import { startTestMongo, stopTestMongo } from './setup-mongo.js';

function listingPage(names, city = 'thane') {
  const phoneFor = (n) => {
    let h = 0;
    for (const ch of n) h = (h * 33 + ch.charCodeAt(0)) >>> 0;
    return '8' + String(h % 1000000000).padStart(9, '0');
  };
  const items = names.map((n) => `<div class="company-name"><span class="nm">${n}</span><a href="tel:${phoneFor(n)}">call</a><span class="address">12 MG Road, ${city}</span><span class="open">Open</span></div>`).join('\n');
  return `<!doctype html><html><head><title>Agents</title></head><body>${items}</body></html>`;
}

describe('per-source limits, resume and isolation', () => {
  let server;
  let port;
  let hits;

  before(async () => {
    await startTestMongo();
    hits = [];
    server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      hits.push(url.pathname + url.search);
      if (url.pathname.startsWith('/crash')) {
        res.writeHead(500);
        res.end('fail');
        return;
      }
      const page = Number(url.searchParams.get('page') || 1);
      const city = url.searchParams.get('city') || 'thane';
      const src = url.pathname.includes('beta') ? 'Beta' : 'Alpha';
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(listingPage([
        `${src} ${city} Page${page} Realty Pvt Ltd`,
        `${src} ${city} Page${page} Associates`
      ], city));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
  });

  after(async () => {
    await closeRegistry();
    await stopTestMongo();
    await new Promise((resolve) => server.close(resolve));
  });

  function siteMap(kind = 'ok') {
    return {
      alpha: {
        label: 'AlphaDir',
        kind: 'directory',
        waitFor: 'domcontentloaded',
        scroll: false,
        noHeuristic: true,
        selectors: ['.company-name .nm'],
        categories: {
          agents: [(c, p) => `http://127.0.0.1:${port}/alpha?city=${c.slug}&page=${p}`]
        }
      },
      beta: {
        label: 'BetaDir',
        kind: 'directory',
        waitFor: 'domcontentloaded',
        scroll: false,
        noHeuristic: true,
        selectors: ['.company-name .nm'],
        categories: {
          agents: [(c, p) => kind === 'crash'
            ? `http://127.0.0.1:${port}/crash?city=${c.slug}&page=${p}`
            : `http://127.0.0.1:${port}/beta?city=${c.slug}&page=${p}`]
        }
      }
    };
  }

  function tmpOut() {
    process.env.MONGODB_DB = `limits_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    return fs.mkdtempSync(path.join(os.tmpdir(), 'limits-'));
  }

  it('stops source A at its limit, keeps A data, and lets B continue', async () => {
    await closeRegistry();
    hits = [];
    const out = tmpOut();
    const registry = await getRegistry(out);
    await registry.updateSettings('alpha', { perRunLimit: 2, dailyLimit: 50, delayMs: 20 });
    await registry.updateSettings('beta', { perRunLimit: 50, dailyLimit: 50, delayMs: 20 });

    const run = new ScrapeRun({
      siteMap: siteMap(),
      sites: 'alpha,beta',
      cities: ['Thane'],
      pages: 3,
      concurrency: 1,
      minDelayMs: 15,
      maxDelayMs: 25,
      maxRetries: 0,
      include: ['company'],
      out
    });
    const companies = await run.run();
    assert.ok((run.sourceRunNew.alpha || 0) <= 2, `alpha saved ${run.sourceRunNew.alpha}`);
    assert.ok((run.sourceRunNew.beta || 0) >= 2, `beta saved ${run.sourceRunNew.beta}`);
    assert.ok(companies.some((c) => /Alpha/i.test(c.company)));
    assert.ok(companies.some((c) => /Beta/i.test(c.company)));
    assert.equal(run.sourceReasons.alpha?.status, 'Limit reached');
    await closeRegistry();
  });

  it('resumes source A from the saved city and page', async () => {
    await closeRegistry();
    const out = tmpOut();
    const registry = await getRegistry(out);
    await registry.updateSettings('alpha', { perRunLimit: 2, dailyLimit: 50, delayMs: 10 });
    const first = new ScrapeRun({
      siteMap: { alpha: siteMap().alpha },
      sites: 'alpha',
      cities: ['Thane'],
      pages: 3,
      minDelayMs: 10,
      maxDelayMs: 15,
      include: ['company'],
      out
    });
    await first.run();
    const cursor = await registry.getCursor('alpha', first.searchKey);
    assert.ok(cursor, 'expected a saved cursor');
    assert.equal(cursor.city, 'Thane');
    assert.ok(cursor.page >= 1);

    await registry.updateSettings('alpha', { perRunLimit: 50, dailyLimit: 50 });
    hits = [];
    const second = new ScrapeRun({
      siteMap: { alpha: siteMap().alpha },
      sites: 'alpha',
      cities: ['Thane'],
      pages: 3,
      minDelayMs: 10,
      maxDelayMs: 15,
      include: ['company'],
      resume: true,
      out
    });
    await second.run();
    assert.ok(hits.every((h) => !h.includes('page=1')), `resume started over: ${hits.join(', ')}`);
    await closeRegistry();
  });

  it('lets the other source finish when one source crashes', async () => {
    await closeRegistry();
    const out = tmpOut();
    const run = new ScrapeRun({
      siteMap: siteMap('crash'),
      sites: 'alpha,beta',
      cities: ['Thane'],
      pages: 1,
      minDelayMs: 10,
      maxDelayMs: 15,
      maxRetries: 0,
      include: ['company'],
      out
    });
    const companies = await run.run();
    assert.ok(companies.some((c) => /Alpha/i.test(c.company)));
    assert.equal(run.state, 'done');
    await closeRegistry();
  });

  it('still writes export files and keeps saved leads searchable by name', async () => {
    await closeRegistry();
    const out = tmpOut();
    const run = new ScrapeRun({
      siteMap: { alpha: siteMap().alpha },
      sites: 'alpha',
      cities: ['Thane'],
      pages: 1,
      minDelayMs: 10,
      maxDelayMs: 15,
      include: ['company'],
      out
    });
    const companies = await run.run();
    assert.ok(fs.existsSync(path.join(out, 'companies.csv')));
    assert.ok(fs.existsSync(path.join(out, 'companies.txt')));
    assert.ok(fs.existsSync(path.join(out, 'companies.json')));
    const txt = fs.readFileSync(path.join(out, 'companies.txt'), 'utf8');
    assert.match(txt, /Realty|Associates/);
    const rows = toRows(companies);
    assert.ok(CSV_COLUMNS.includes('company_name'));
    assert.ok(rows[0].company_name);
    const saved = JSON.parse(fs.readFileSync(path.join(out, 'companies.json'), 'utf8'));
    assert.ok(saved.some((c) => (c.company || '').toLowerCase().includes('realty') || (c.company_name || '').toLowerCase().includes('realty')));
    writeJSON(path.join(out, 'companies_only.json'), saved);
    await closeRegistry();
  });
});
