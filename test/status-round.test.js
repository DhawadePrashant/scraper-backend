import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getRegistry, closeRegistry } from '../src/db.js';
import { ScrapeRun } from '../src/runner.js';
import { startTestMongo, stopTestMongo } from './setup-mongo.js';

describe('status and round page reset', () => {
  before(async () => {
    await startTestMongo();
    process.env.MONGODB_DB = `status_${Date.now()}`;
  });
  after(async () => {
    await closeRegistry();
    await stopTestMongo();
  });

  it('fills city, page, review and rejected counts from the database', async () => {
    const db = await getRegistry();
    await db.saveCursor('magicbricks', 'run', { category: 'builders', city: 'Noida', page: 5, jobIndex: 4 });
    await db.saveReview({ name: 'Sai Properties', city: 'Noida', source: 'MagicBricks', reason: 'missing proof' });
    await db.saveRejected({ name: 'Kunal', city: 'Noida', source: 'MagicBricks', reason: 'person' });
    const snap = await db.statusSnapshot(['magicbricks'], { magicbricks: 'MagicBricks' }, {
      round: 2,
      rounds: [['Delhi'], ['Noida', 'Gurgaon']],
      cities: ['Delhi', 'Noida', 'Gurgaon']
    });
    const row = snap.sources[0];
    assert.equal(row.currentCity, 'Noida');
    assert.equal(row.page, 5);
    assert.equal(row.citiesTotal, 3);
    assert.equal(row.needsReview, 1);
    assert.equal(row.rejected, 1);
  });

  it('resets the per-round page count so the next round can run', async () => {
    const hits = [];
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      hits.push(url.searchParams.get('city'));
      const city = url.searchParams.get('city') || 'delhi';
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<div class="company-name"><span class="nm">${city} Realty Pvt Ltd</span><a href="tel:9811100${city.length}01">call</a><span class="address">12 MG Road, ${city}</span><span class="open">Open</span></div>`);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'round-'));
    const run = new ScrapeRun({
      siteMap: {
        localdir: {
          label: 'LocalDir',
          kind: 'directory',
          waitFor: 'domcontentloaded',
          scroll: false,
          noHeuristic: true,
          selectors: ['.company-name .nm'],
          categories: { agents: [(c, p) => `http://127.0.0.1:${port}/list?city=${c.slug}&page=${p}`] }
        }
      },
      sites: 'localdir',
      cities: ['Delhi', 'Pune'],
      categories: ['agents'],
      pages: 2,
      citiesPerRound: 1,
      concurrency: 1,
      minDelayMs: 10,
      maxDelayMs: 15,
      maxPagesPerSource: 2,
      maxRetries: 0,
      include: ['company'],
      out
    });
    await run.run();
    server.close();
    assert.ok(hits.includes('delhi'), `round 1 missing: ${hits.join(',')}`);
    assert.ok(hits.includes('pune'), `round 2 did not run after the page count reset: ${hits.join(',')}`);
    assert.equal(run.round, 2);
  });
});
