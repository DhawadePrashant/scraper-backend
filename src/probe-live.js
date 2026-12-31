#!/usr/bin/env node
/**
 * One small live test per source. Same keyword and city, max 5 companies.
 *
 *   npm run probe:live -- --keyword "real estate agents" --city Thane --max 5
 */
import './env.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SITES, SITE_IDS } from './sites.js';
import { ScrapeRun } from './runner.js';
import { classifyLead } from './classify.js';
import { cleanName, refine } from './filter.js';
import { closeDb } from './db.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (!t.startsWith('--')) continue;
    const [k, inline] = t.slice(2).split('=');
    const next = argv[i + 1];
    if (inline !== undefined) a[k] = inline;
    else if (next && !next.startsWith('--')) { a[k] = next; i++; }
    else a[k] = true;
  }
  return a;
}

function categoryFor(keyword, site) {
  const k = String(keyword || '').toLowerCase();
  const cats = Object.keys(site.categories);
  if (/build|develop/.test(k) && cats.includes('builders')) return 'builders';
  if (/dealer/.test(k) && cats.includes('dealers')) return 'dealers';
  if (/service/.test(k) && cats.includes('services')) return 'services';
  if (cats.includes('agents')) return 'agents';
  return cats[0];
}

function pad(value, n) {
  const s = String(value ?? '');
  return s.length >= n ? s.slice(0, n) : s + ' '.repeat(n - s.length);
}

const args = parseArgs(process.argv.slice(2));
const keyword = args.keyword || 'real estate agents';
const city = args.city || 'Thane';
const max = Math.max(1, Math.min(5, Number(args.max) || 5));
const out = path.resolve(ROOT, args.out || path.join('output', 'probe-live'));

console.log(`Live probe: keyword="${keyword}" city="${city}" max=${max}`);
console.log('A source is Working only when this run extracted real companies from that source.\n');

const rows = [];

for (const id of SITE_IDS) {
  const site = SITES[id];
  const category = categoryFor(keyword, site);
  const run = new ScrapeRun({
    sites: id,
    cities: [city],
    categories: [category],
    pages: 1,
    concurrency: 1,
    minDelayMs: 800,
    maxDelayMs: 1200,
    maxRetries: 3,
    probe: true,
    include: ['company'],
    out: path.join(out, id)
  });

  let error = '';
  try {
    await run.run();
  } catch (e) {
    error = e.message.split('\n')[0];
  }

  const extracted = refine(
    (run.rawRows || []).filter((r) => r.source === site.label),
    { include: ['company'] }
  ).filter((c) => classifyLead(cleanName(c.company), c).decision === 'company').slice(0, max);

  const status = run.siteStatus[id] || {};
  const pause = status.pauseReason || run.pausedSites.get(id) || '';
  const sample = extracted.map((c) => c.company).slice(0, 3).join('; ');

  let label = 'Broken';
  let cause = '';
  let fix = '';
  if (extracted.length) {
    label = 'Working';
    cause = `This run extracted ${extracted.length} real compan${extracted.length === 1 ? 'y' : 'ies'} from this source.`;
    fix = 'None.';
  } else if (/403|429|captcha|block|access denied|rate limited/i.test(`${pause} ${error}`)) {
    label = 'Blocked';
    cause = pause || error || 'The site refused automated access.';
    fix = 'Do not bypass the block. Re-check later.';
  } else if (error) {
    label = 'Broken';
    cause = error;
    fix = 'Check the URL, selectors and network error, then re-probe.';
  } else {
    label = 'Broken';
    cause = pause || 'The page loaded but this source returned no company names.';
    fix = 'Update that source URL or selectors in src/sites.js after a probe.';
  }

  rows.push({
    source: site.label,
    status: label,
    error: error || pause || (extracted.length ? '' : 'no companies'),
    cause,
    fix,
    sample
  });
}

console.log(
  pad('Source', 22) + pad('Status', 16) + pad('Exact error', 42) + pad('Cause', 56) + 'Fix'
);
console.log('-'.repeat(160));
for (const r of rows) {
  console.log(pad(r.source, 22) + pad(r.status, 16) + pad(r.error, 42) + pad(r.cause, 56) + r.fix);
  if (r.sample) console.log(`${''.padEnd(22)}sample: ${r.sample}`);
}

const working = rows.filter((r) => r.status === 'Working').length;
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, 'working.json'), JSON.stringify(rows, null, 2));
console.log(`\n${working} of ${rows.length} sources returned real companies in this live test.`);
console.log('Do not treat this as "all working" unless every source is Working.');

await closeDb().catch(() => {});
process.exit(0);
