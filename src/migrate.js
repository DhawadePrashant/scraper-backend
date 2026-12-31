#!/usr/bin/env node
/**
 * One-off import of everything already in output/ into MongoDB.
 *
 * Reads output/raw.jsonl (the append-only log every past run wrote), stores
 * the raw names, then re-filters them and upserts the de-duplicated company
 * list - the same path a live run takes, so the database ends up identical to
 * what a re-scrape would have produced, without touching the network.
 *
 *   node src/migrate.js                 # import, skip if already imported
 *   node src/migrate.js --force         # import again (raw names will repeat)
 *   node src/migrate.js --include company,unknown
 *   node src/migrate.js --stats         # just print what is in the database
 *   node src/migrate.js --dry-run       # back up, then report duplicates; no writes
 *   node src/migrate.js --apply-indexes # create partial unique indexes after review
 */

import './env.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRawLog } from './store.js';
import { refine } from './filter.js';
import { ENTITY_TYPES } from './classify.js';
import {
  getDb, closeDb, dbEnabled, storageMode, startRun, finishRun,
  appendRaw, upsertCompanies, dbStats, COLLECTIONS, getRegistry
} from './db.js';
import { backupMongo } from './backup.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.resolve(ROOT, process.env.OUT_DIR || 'output');
const IMPORT_RUN_ID = 'import:output/raw.jsonl';
const BATCH = 2000;

const argv = process.argv.slice(2);
const has = (flag) => argv.includes(flag);
const valueOf = (flag, fallback) => {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

if (!dbEnabled()) {
  console.error(`Database is off: STORAGE=${storageMode()}${process.env.MONGODB_URI ? '' : ', MONGODB_URI is not set'}`);
  console.error('Set MONGODB_URI and STORAGE=mongo or both in backend/.env, then run this again.');
  process.exit(1);
}

if (has('--stats')) {
  console.log(await dbStats());
  await closeDb();
  process.exit(0);
}

if (has('--dry-run') || has('--apply-indexes') || process.argv[1]?.endsWith('migrate.js') && !has('--force') && !has('--include') && process.env.MIGRATE_REPORT === '1') {
  // handled below after the existing import flags
}

if (has('--dry-run') || (!has('--force') && !has('--stats') && process.env.npm_lifecycle_event === 'migrate')) {
  const registry = await getRegistry();
  const backupDir = await backupMongo(registry, OUT);
  console.log(`Backup written to ${backupDir}`);
  console.log('You can also run: mongodump --uri="%MONGODB_URI%" --db=%MONGODB_DB% --out=.\\mongo-backup');
  const report = await registry.findExistingDuplicates();
  console.log(`Leads in the registry: ${report.totalLeads}`);
  console.log(`Duplicate groups found: ${report.duplicateGroups}`);
  for (const g of report.groups.slice(0, 20)) {
    console.log(`  [${g.match}] ${g.key} — ${g.count} leads`);
    for (const p of g.preview) console.log(`    - ${p.name} | ${p.city} | ${p.phone} | ${p.source}`);
  }
  if (has('--apply-indexes') && !report.duplicateGroups) {
    await registry.ensureRegistryIndexes();
    console.log('Partial unique indexes are in place. No leads were merged or deleted.');
  } else {
    console.log('Dry run only. Nothing was merged or deleted.');
    console.log('Unique indexes are partial: they cover only registry_normalized documents, so existing duplicates cannot make index creation fail.');
  }
  await closeDb();
  process.exit(0);
}

const include = String(valueOf('--include', 'company,unknown'))
  .split(',').map((s) => s.trim().toLowerCase()).filter((s) => ENTITY_TYPES.includes(s));

const db = await getDb();

const already = await db.collection(COLLECTIONS.runs).findOne({ _id: IMPORT_RUN_ID });
if (already && !has('--force')) {
  console.log(`output/raw.jsonl was already imported on ${already.finished_at?.toISOString?.() || 'an earlier run'}.`);
  console.log('Nothing to do. Pass --force to import it again.');
  console.log(await dbStats());
  await closeDb();
  process.exit(0);
}

const rawFile = path.join(OUT, 'raw.jsonl');
console.log(`Reading ${rawFile} ...`);
const raw = readRawLog(rawFile);
if (!raw.length) {
  console.error(`No rows in ${rawFile} - nothing to import.`);
  await closeDb();
  process.exit(1);
}
console.log(`${raw.length} raw rows.`);

await startRun({
  id: IMPORT_RUN_ID,
  sites: [...new Set(raw.map((r) => r.source).filter(Boolean))],
  cities: [...new Set(raw.map((r) => r.city).filter(Boolean))],
  settings: { imported: true, include },
  jobsTotal: 0
});

let written = 0;
for (let i = 0; i < raw.length; i += BATCH) {
  written += await appendRaw(IMPORT_RUN_ID, raw.slice(i, i + BATCH));
  process.stdout.write(`\r  raw names stored: ${written}/${raw.length}`);
}
console.log('');

const companies = refine(raw, { include });
console.log(`Refined to ${companies.length} companies (entity types: ${include.join(', ')}). Upserting ...`);
const result = await upsertCompanies(IMPORT_RUN_ID, companies);

await finishRun(IMPORT_RUN_ID, {
  state: 'done',
  raw_count: raw.length,
  raw_written: written,
  company_count: companies.length
});

console.log(`Done: ${result.upserted} new companies, ${result.modified} updated.`);
console.log(await dbStats());
await closeDb();
