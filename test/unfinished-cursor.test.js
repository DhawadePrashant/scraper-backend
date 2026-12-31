import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { unfinishedFromEvidence } from '../src/unfinished.js';
import { ScrapeRun } from '../src/runner.js';
import { getRegistry, closeRegistry } from '../src/db.js';
import { startTestMongo, stopTestMongo } from './setup-mongo.js';

describe('unfinished cities, cursors and national rows', () => {
  before(async () => {
    await startTestMongo();
    process.env.MONGODB_DB = `unfinished_${Date.now()}`;
  });
  after(async () => {
    await closeRegistry();
    await stopTestMongo();
  });

  it('ignores a national cursor and keeps partly finished cities', () => {
    const cities = ['Delhi', 'Ghaziabad', 'Faridabad', 'Mumbai', 'Navi Mumbai', 'Thane'];
    const left = unfinishedFromEvidence({
      cities,
      pages: 2,
      rounds: [cities],
      sites: [
        { id: 'naredco', label: 'NAREDCO (members)', national: true, categories: ['builders'] },
        { id: 'sulekha', label: 'Sulekha', national: false, categories: ['agents'] }
      ],
      cursors: [
        { source_id: 'naredco', city: 'Delhi', category: 'builders', page: 1, job_index: 1, updated_at: '2026-01-02' },
        { source_id: 'sulekha', city: 'Ghaziabad', category: 'agents', page: 1, job_index: 3, updated_at: '2026-01-02' }
      ],
      raw: [
        { source: 'Sulekha', searched_city: 'Delhi', category: 'agents', page: 1 },
        { source: 'Sulekha', searched_city: 'Delhi', category: 'agents', page: 2 },
        { source: 'Sulekha', searched_city: 'Ghaziabad', category: 'agents', page: 1 }
      ]
    });
    assert.deepEqual(left, ['Ghaziabad', 'Faridabad', 'Mumbai', 'Navi Mumbai', 'Thane']);
  });

  it('saves the cursor after each page and restores the round page count', async () => {
    const hits = [];
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      hits.push(`${url.searchParams.get('city')}:${url.searchParams.get('page')}`);
      const city = url.searchParams.get('city') || 'delhi';
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<div class="company-name"><span class="nm">${city} Page Realty Pvt Ltd</span><a href="tel:98111002201">call</a><span class="address">12 MG Road, ${city}</span><span class="open">Open</span></div>`);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-'));
    const siteMap = {
      localdir: {
        label: 'LocalDir', kind: 'directory', waitFor: 'domcontentloaded', scroll: false, noHeuristic: true,
        selectors: ['.company-name .nm'],
        categories: { agents: [(c, p) => `http://127.0.0.1:${port}/list?city=${c.slug}&page=${p}`] }
      }
    };
    const opts = {
      siteMap, sites: 'localdir', cities: ['Delhi'], categories: ['agents'], pages: 3,
      citiesPerRound: 1, concurrency: 1, minDelayMs: 5, maxDelayMs: 8, maxPagesPerSource: 2,
      maxRetries: 0, include: ['company'], out
    };
    const first = new ScrapeRun(opts);
    const orig = first.scrapeJob.bind(first);
    first.scrapeJob = async (ctx, job) => {
      const res = await orig(ctx, job);
      if (job.page === 1) first.stop();
      return res;
    };
    await first.run();
    const db = await getRegistry();
    const cursor = await db.getCursor('localdir', first.searchKey);
    assert.equal(cursor.city, 'Delhi');
    assert.equal(cursor.page, 1);
    const plan = JSON.parse(fs.readFileSync(path.join(out, 'run-plan.json'), 'utf8'));
    assert.equal(plan.pagesUsedBySite.localdir, 1);

    hits.length = 0;
    const second = new ScrapeRun({ ...opts, resume: true, runId: first.runId });
    assert.equal(second.pagesBySite.localdir, 1);
    await second.run();
    server.close();
    assert.deepEqual(hits, ['delhi:2']);
    assert.equal(second.pagesBySite.localdir, 2);
  });

  it('runs a national source once and rejects rows with no city', async () => {
    let hits = 0;
    const server = http.createServer((req, res) => {
      hits++;
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<div class="title-desc">Zenith 9</div><div class="title-desc">Sai Properties</div>');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'national-'));
    const run = new ScrapeRun({
      siteMap: {
        naredco: {
          label: 'NAREDCO (members)', kind: 'directory', national: true, waitFor: 'domcontentloaded',
          scroll: false, noHeuristic: true, selectors: ['.title-desc'],
          categories: { builders: [() => `http://127.0.0.1:${port}/members`] }
        }
      },
      sites: 'naredco',
      cities: ['Delhi', 'Pune', 'Mumbai'],
      categories: ['builders'],
      pages: 2,
      citiesPerRound: 1,
      concurrency: 1,
      minDelayMs: 5,
      maxDelayMs: 8,
      maxPagesPerSource: 20,
      maxRetries: 0,
      include: ['company'],
      out
    });
    await run.run();
    server.close();
    assert.equal(hits, 1);
    const db = await getRegistry();
    const review = await db.listReview(50);
    const rejected = await db.listRejected(50);
    assert.equal(review.filter((row) => row.source === 'NAREDCO (members)').length, 0);
    assert.ok(rejected.some((row) => row.reason === 'no city on source'));
    assert.ok(rejected.every((row) => row.source !== 'NAREDCO (members)' || !row.city));
  });
});
