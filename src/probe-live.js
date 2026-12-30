#!/usr/bin/env node
/**
 * One small live test per source. Same keyword and city, max 5 companies.
 *
 *   npm run probe:live -- --keyword "real estate agents" --city Thane --max 5
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SITES, SITE_IDS } from './sites.js';
import { ScrapeRun } from './runner.js';
import { classifyLead } from './classify.js';
import { cleanName } from './filter.js';
import { loadEnv } from './env.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
loadEnv(ROOT);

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
console.log('A source is Working only when this run returned real companies.\n');

const rows = [];

for (const id of SITE_IDS) {
  const site = SITES[id];
  const category = categoryFor(keyword, site);
  const run = new ScrapeRun({
    sites: id,
    siteMap: undefined,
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

  const companies = (await run.companies())
    .filter((c) => classifyLead(cleanName(c.company_name || c.company), c).decision === 'company')
    .slice(0, max);
  const status = run.siteStatus[id] || {};
  const pause = status.pauseReason || run.pausedSites.get(id) || '';
  const sample = companies.map((c) => c.company_name || c.company).slice(0, 3).join('; ');

  let label = 'Broken';
  let cause = '';
  let fix = '';
  if (companies.length) {
    label = 'Working';
    cause = `Returned ${companies.length} real compan${companies.length === 1 ? 'y' : 'ies'}.`;
    fix = 'None.';
  } else if (/403|429|captcha|block|access denied|rate limited/i.test(`${pause} ${error}`)) {
    label = 'Blocked from cloud test machine, needs laptop test';
    cause = pause || error || 'The site refused automated access from this machine.';
    fix = 'Re-run this probe on the laptop in India. Do not bypass the block.';
  } else if (error) {
    label = 'Broken';
    cause = error;
    fix = 'Check the URL, selectors and network error, then re-probe.';
  } else if (status.empty || status.ok === 0) {
    label = 'Broken';
    cause = pause || 'The page loaded but no company names were extracted.';
    fix = 'Update that source URL or selectors in src/sites.js after a laptop probe.';
  } else {
    label = 'Broken';
    cause = 'No real companies were kept after classification.';
    fix = 'Inspect the probe dump and tighten selectors so firm names are captured.';
  }

  rows.push({
    source: site.label,
    status: label,
    error: error || pause || (companies.length ? '' : 'no companies'),
    cause,
    fix,
    sample
  });
}

console.log(
  pad('Source', 22) + pad('Status', 52) + pad('Exact error', 42) + pad('Cause', 48) + 'Fix'
);
console.log('-'.repeat(180));
for (const r of rows) {
  console.log(pad(r.source, 22) + pad(r.status, 52) + pad(r.error, 42) + pad(r.cause, 48) + r.fix);
  if (r.sample) console.log(`${''.padEnd(22)}sample: ${r.sample}`);
}

const working = rows.filter((r) => r.status === 'Working').length;
console.log(`\n${working} of ${rows.length} sources returned real companies in this live test.`);
console.log('Do not treat this as "all working" unless every source is Working.');
