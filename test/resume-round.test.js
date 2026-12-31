import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ScrapeRun } from '../src/runner.js';
import { startTestMongo, stopTestMongo } from './setup-mongo.js';
import { closeRegistry } from '../src/db.js';

function pageHtml(city, page) {
  return `<div class="company-name"><span class="nm">${city} Page${page} Realty Pvt Ltd</span><a href="tel:98220${page}${city.length}001">call</a><span class="address">12 MG Road, ${city}</span><span class="open">Open</span></div>`;
}

describe('resume keeps round and run id', () => {
  let server;
  let port;
  let hits;
  let stopOn = null;

  before(async () => {
    await startTestMongo();
    process.env.MONGODB_DB = `resume_${Date.now()}`;
    hits = [];
    server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      hits.push({ city: url.searchParams.get('city'), page: Number(url.searchParams.get('page') || 1) });
      if (stopOn && url.searchParams.get('city') === stopOn.city && Number(url.searchParams.get('page') || 1) === stopOn.page) stopOn.run.stop();
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(pageHtml(url.searchParams.get('city') || 'delhi', url.searchParams.get('page') || 1));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
  });

  after(async () => {
    server.close();
    await closeRegistry();
    await stopTestMongo();
  });

  function makeRun(out, extra = {}) {
    return new ScrapeRun({
      siteMap: {
        localdir: {
          label: 'LocalDir', kind: 'directory', waitFor: 'domcontentloaded', scroll: false, noHeuristic: true,
          selectors: ['.company-name .nm'],
          categories: { agents: [(c, p) => `http://127.0.0.1:${port}/list?city=${c.slug}&page=${p}`] }
        }
      },
      sites: 'localdir',
      cities: ['Delhi', 'Pune', 'Mumbai'],
      categories: ['agents'],
      pages: 3,
      citiesPerRound: 1,
      concurrency: 1,
      minDelayMs: 5,
      maxDelayMs: 8,
      maxPagesPerSource: 20,
      maxRetries: 0,
      include: ['company'],
      out,
      ...extra
    });
  }

  it('resumes round 2 from the saved page and starts round 3 at page 1', async () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-'));
    const first = makeRun(out);
    const runId = first.runId;
    stopOn = { city: 'mumbai', page: 2, run: first };
    await first.run();
    stopOn = null;
    const plan = JSON.parse(fs.readFileSync(path.join(out, 'run-plan.json'), 'utf8'));
    assert.equal(plan.runId, runId);
    assert.equal(plan.round, 2);
    assert.notEqual(first.state, 'done');

    hits = [];
    const second = makeRun(out, { resume: true, runId });
    assert.equal(second.runId, runId);
    await second.run();
    assert.ok(hits.some((h) => h.city === 'mumbai' && h.page >= 2), `did not resume Mumbai: ${JSON.stringify(hits)}`);
    assert.ok(!hits.some((h) => h.city === 'delhi'), `repeated Delhi: ${JSON.stringify(hits)}`);
    const pune = hits.filter((h) => h.city === 'pune').map((h) => h.page);
    assert.deepEqual(pune, [1, 2, 3]);
    assert.equal(second.state, 'done');
  });

  it('does not mark a run done when a later round skipped every job', async () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-done-'));
    const run = makeRun(out);
    await run.run();
    assert.equal(run.state, 'done');
    assert.equal(run.done, run.jobs.length);
    assert.ok(hits.some((h) => h.city === 'pune' && h.page === 3));
  });
});
