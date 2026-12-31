#!/usr/bin/env node
/**
 * CLI front-end for the scraper. All the work happens in runner.js, which the
 * HTTP API in server.js drives too.
 */
import './env.js';               // must come first: later modules read process.env
import { closeDb, dbEnabled, storageMode } from './db.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SITES, SITE_IDS } from './sites.js';
import { ENTITY_TYPES } from './classify.js';
import { ScrapeRun, rebuild } from './runner.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const a = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t.startsWith('--')) {
      const [k, inline] = t.slice(2).split('=');
      const next = argv[i + 1];
      if (inline !== undefined) a[k] = inline;
      else if (next && !next.startsWith('--')) { a[k] = next; i++; }
      else a[k] = true;
    } else a._.push(t);
  }
  return a;
}
const args = parseArgs(process.argv.slice(2));

if (args.help || args.h) {
  console.log(`
Real-estate company-name scraper (headless Chromium)

  --sites <list>     all | portals | directories | comma list   (default: all)
                     ${SITE_IDS.join(', ')}
  --cities <list>    comma list of cities        (default: all 30 built-in)
  --categories <l>   agents,builders,dealers,services  (default: every category a site has)
  --pages <n>        pages per city per category  (default: 2)
  --concurrency <n>  in-flight requests per source (default: 1)
  --delay <ms>       legacy polite delay; sets minDelayMs (default: unused)
  --min-delay <ms>   minimum delay between requests to one source (default: 2500)
  --max-delay <ms>   maximum delay between requests to one source (default: 5500)
  --max-pages-per-source <n>  cap on page loads from one source (default: 500)
  --max-retries <n>  retries on 429/403/5xx/network errors     (default: 3)
  --limit <n>        stop after n unique companies
  --include <list>   entity types to keep: ${ENTITY_TYPES.join(',')}
                     (default: company,unknown - drops individual agents and
                      project/building names, which is what you usually want)
  --rebuild          re-filter output/raw.jsonl into the CSV/JSON without
                     scraping anything again (instant; use after changing
                     filters or --include)
  --strict           keep only names containing a real-estate keyword
  --headful          show the browser window (debugging)
  --probe            visit ONE page per site, dump HTML+screenshot, report what matched
  --resume           merge previously scraped output/raw.jsonl into this run
  --proxy <url>      route traffic through a proxy
  --out <dir>        output directory             (default: ./output)
  --list             print available sites and exit

Examples
  node src/index.js --list
  node src/index.js --probe --sites justdial,indiamart
  node src/index.js --sites directories --cities Delhi,Mumbai,Pune --pages 5
  node src/index.js --rebuild --include company
`);
  process.exit(0);
}

if (args.list) {
  for (const id of SITE_IDS) {
    const s = SITES[id];
    console.log(`${id.padEnd(14)} ${s.kind.padEnd(11)} categories: ${Object.keys(s.categories).join(', ')}${s.note ? `\n${''.padEnd(14)} note: ${s.note}` : ''}`);
  }
  process.exit(0);
}

const OUT = path.resolve(ROOT, args.out || 'output');
const INCLUDE = args.include
  ? String(args.include).split(',').map((x) => x.trim().toLowerCase()).filter((x) => ENTITY_TYPES.includes(x))
  : ['company', 'unknown'];

if (args.rebuild) {
  const { rawCount, companies } = rebuild({ out: OUT, strict: !!args.strict, include: INCLUDE });
  if (!rawCount) {
    console.error(`No raw data at ${path.join(OUT, 'raw.jsonl')} - run a scrape first.`);
    process.exit(1);
  }
  const counts = companies.reduce((a, c) => { a[c.entity_type] = (a[c.entity_type] || 0) + 1; return a; }, {});
  console.log(`Rebuilt from ${rawCount} raw rows -> ${companies.length} unique`, counts);
  console.log(`Output: ${path.join(OUT, 'companies.csv')}`);
  process.exit(0);
}

const run = new ScrapeRun({
  sites: args.sites,
  cities: args.cities,
  categories: args.categories,
  pages: args.pages,
  concurrency: args.concurrency,
  delay: args.delay,
  minDelayMs: args['min-delay'] ?? args.minDelayMs,
  maxDelayMs: args['max-delay'] ?? args.maxDelayMs,
  maxPagesPerSource: args['max-pages-per-source'] ?? args.maxPagesPerSource,
  maxRetries: args['max-retries'] ?? args.maxRetries,
  limit: args.limit ? Number(args.limit) : Infinity,
  strict: !!args.strict,
  include: INCLUDE,
  probe: !!args.probe,
  headful: !!args.headful,
  proxy: args.proxy || null,
  resume: !!args.resume,
  workingOnly: !!args['working-only'] || !!args.workingOnly,
  out: OUT
});

console.log(`Sites: ${run.siteIds.join(', ')}`);
console.log(`Cities: ${run.cities.length} | Pages/city: ${args.probe ? 1 : run.opts.pages} | Jobs: ${run.jobs.length} | Concurrency/source: ${run.opts.concurrency} | Delay: ${run.opts.minDelayMs}-${run.opts.maxDelayMs}ms | Retries: ${run.opts.maxRetries}${args.strict ? ' | STRICT' : ''}`);
console.log('');

run.on((e) => {
  if (e.type === 'progress') {
    const p = e.progress;
    console.log(`[${String(p.done).padStart(4)}/${p.total}] ${`${e.job.siteId}/${e.job.category}/${e.job.city}/p${e.job.page}`.padEnd(42)} ${String(e.outcome).padEnd(24)} total unique: ${p.unique}`);
  }
});

process.on('SIGINT', () => { console.log('\nStopping after the pages in flight...'); run.stop(); });

const companies = await run.run();
const p = run.progress();
const byType = companies.reduce((a, c) => { a[c.entity_type] = (a[c.entity_type] || 0) + 1; return a; }, {});
console.log('\n--------------------------------------------------');
console.log(`Pages visited : ${p.stats.visited}  (ok ${p.stats.ok}, empty ${p.stats.empty}, blocked ${p.stats.blocked}, failed ${p.stats.failed}, skipped ${p.stats.skipped || 0}, retries ${p.stats.retries || 0})`);
console.log(`Raw names     : ${p.stats.raw}`);
console.log(`Unique companies: ${companies.length}  ${JSON.stringify(byType)}`);
console.log(`Kept entity types: ${INCLUDE.join(', ')}  (re-filter anytime with --rebuild --include ...)`);
console.log(`Time          : ${(p.elapsedMs / 1000).toFixed(1)}s`);
console.log(`Output        : ${path.join(OUT, 'companies.csv')}`);
console.log(`                ${path.join(OUT, 'companies.json')}`);
console.log(`                ${path.join(OUT, 'companies.txt')}`);
if (args.probe) console.log(`Probe dumps   : ${path.join(OUT, 'probe')}`);
if (dbEnabled()) {
  console.log(`Database      : ${process.env.MONGODB_DB || '(from URI)'}  run ${run.runId}`);
  console.log(`                raw names stored ${run.dbRawWritten}${run.dbCompanyWrites ? `, companies +${run.dbCompanyWrites.upserted} new / ${run.dbCompanyWrites.modified} updated` : ''}`);
  if (run.dbError) console.log(`                WARNING: ${run.dbError}`);
} else {
  console.log(`Database      : off (STORAGE=${storageMode()}${process.env.MONGODB_URI ? '' : ', no MONGODB_URI'})`);
}

// The driver keeps a socket pool open, which would hold the CLI process alive.
await closeDb();
