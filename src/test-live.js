#!/usr/bin/env node
/**
 * Small live run, then print up to 20 saved companies.
 *
 *   npm run test:live -- --cities Thane,Pune --pages 1
 */
import './env.js';
import { ScrapeRun } from './runner.js';
import { closeDb } from './db.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SITES } from './sites.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1];
  return fallback;
}

function workingSites() {
  const file = path.join(ROOT, process.env.OUT_DIR || 'output', 'probe-live', 'working.json');
  const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
  const labels = new Set(rows.filter((r) => r.status === 'Working').map((r) => r.source));
  const ids = Object.keys(SITES).filter((id) => labels.has(SITES[id].label));
  if (!ids.length) throw new Error('No Working sources in ' + file + '. Run npm run probe:live first.');
  console.log(`Working sources from probe: ${ids.join(', ')}`);
  return ids.join(',');
}

const cities = String(arg('--cities', 'Thane')).split(',').map((s) => s.trim()).filter(Boolean);
const pages = Math.max(1, Number(arg('--pages', '1')) || 1);

const run = new ScrapeRun({
  // Only sources marked Working in the last live probe (output/probe-live/working.json).
  sites: workingSites(),
  cities,
  pages,
  include: ['company'],
  checkWebsites: true
});
const companies = await run.run();
const rows = companies.slice(0, 20);
console.log('name | city | phone | website | source | proof');
for (const c of rows) {
  console.log([
    c.company_name || c.company,
    c.city || (c.cities && c.cities[0]) || '',
    c.phone || '',
    c.website || '',
    c.source || (c.sources && c.sources[0]) || '',
    c.proof_url || c.source_url || ''
  ].join(' | '));
}
console.log(`Printed ${rows.length} of ${companies.length} saved companies.`);
await closeDb().catch(() => {});
process.exit(0);
