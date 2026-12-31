#!/usr/bin/env node
/**
 * Clear scraped data after a verified backup. Does nothing without --yes.
 *
 *   npm run db:clear -- --yes
 *
 * Keeps collections, indexes, source settings and does not touch users/auth.
 */
import './env.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDb, closeDb, COLLECTIONS } from './db.js';
import { backupMongo } from './backup.js';
import { getRegistry } from './db.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.resolve(ROOT, process.env.OUT_DIR || 'output');

const CLEAR = [
  COLLECTIONS.companies,
  'leads',
  'possible_duplicates',
  'review_names',
  'rejected_names',
  COLLECTIONS.raw,
  COLLECTIONS.runs,
  'source_cursors',
  'source_usage',
  'source_runtime',
  'db_queue'
];

function hostOf(uri) {
  try { return new URL(uri.replace('mongodb+srv://', 'https://').replace('mongodb://', 'http://')).host; }
  catch { return '(unknown host)'; }
}

if (!process.argv.includes('--yes')) {
  console.error('Refusing to clear. Re-run with --yes after you have confirmed.');
  process.exit(1);
}

const uri = process.env.MONGODB_URI || '';
console.log(`About to clear database host: ${hostOf(uri)} db=${process.env.MONGODB_DB || '(from URI)'}`);

const db = await getDb();
const registry = await getRegistry();
const backupDir = await backupMongo(registry, OUT);
console.log(`Backup written to ${backupDir}`);

const names = (await db.listCollections().toArray()).map((c) => c.name);
for (const name of names) {
  const live = await db.collection(name).countDocuments();
  const file = path.join(backupDir, `${name}.json`);
  if (!fs.existsSync(file)) {
    console.error(`Backup missing ${name}. Aborting. Nothing was deleted.`);
    await closeDb();
    process.exit(1);
  }
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(saved) || saved.length !== live) {
    console.error(`Backup count mismatch for ${name}: live ${live}, backup ${saved.length}. Aborting.`);
    await closeDb();
    process.exit(1);
  }
}

const before = {};
for (const name of names) before[name] = await db.collection(name).countDocuments();
console.log('Counts before:', before);

for (const name of CLEAR) {
  if (names.includes(name)) await db.collection(name).deleteMany({});
}

const outBackup = path.join(backupDir, 'output-files');
fs.mkdirSync(outBackup, { recursive: true });
for (const file of ['companies.json', 'companies.csv', 'companies.txt', 'companies_only.json', 'raw.jsonl', 'db-queue.jsonl', 'run-plan.json']) {
  const src = path.join(OUT, file);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(outBackup, file));
    fs.unlinkSync(src);
  }
}

const after = {};
for (const name of names) after[name] = await db.collection(name).countDocuments();
console.log('Counts after:', after);
const companies = after[COLLECTIONS.companies] || 0;
if (companies !== 0) {
  console.error(`companies is ${companies}, expected 0.`);
  await closeDb();
  process.exit(1);
}
console.log('companies = 0');
await closeDb();
