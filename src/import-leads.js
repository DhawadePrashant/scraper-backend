#!/usr/bin/env node
/**
 * Import old saved leads from a folder into the MongoDB registry.
 *
 *   npm run import:leads -- --from ./backup --dry-run
 *   npm run import:leads -- --from ./backup
 *   npm run import:leads -- --from ./backup --merge
 *
 * Dry-run prints the count and a preview of duplicates. Nothing is merged
 * unless --merge is passed. Existing leads are never deleted.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnv } from './env.js';
import { getRegistry, closeRegistry } from './db.js';
import { backupMongo } from './backup.js';
import { readRawLog } from './store.js';
import { cleanName, isJunk } from './filter.js';
import { classifyLead } from './classify.js';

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

function loadFolder(dir) {
  const records = [];
  for (const name of ['companies.json', 'companies_only.json']) {
    const file = path.join(dir, name);
    if (!fs.existsSync(file)) continue;
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(data)) records.push(...data);
    } catch { /* skip broken file */ }
  }
  for (const row of readRawLog(path.join(dir, 'raw.jsonl'))) {
    records.push({
      company_name: row.name,
      company: row.name,
      city: row.city,
      source: row.source,
      category: row.category,
      phone: row.phone,
      email: row.email,
      website: row.website,
      address: row.address,
      source_url: row.url || row.source_url
    });
  }
  return records;
}

const args = parseArgs(process.argv.slice(2));
if (!args.from) {
  console.error('Usage: npm run import:leads -- --from <folder> [--dry-run] [--merge] [--out <dir>]');
  process.exit(1);
}

const from = path.resolve(args.from);
const out = path.resolve(ROOT, args.out || process.env.OUT_DIR || 'output');
if (!fs.existsSync(from)) {
  console.error(`Folder not found: ${from}`);
  process.exit(1);
}

const rawRecords = loadFolder(from);
const accepted = [];
const rejected = [];
for (const item of rawRecords) {
  const name = cleanName(item.company_name || item.company || item.name);
  if (isJunk(name)) {
    rejected.push({ name, reason: 'junk' });
    continue;
  }
  const classified = classifyLead(name, item);
  if (classified.decision !== 'company') {
    rejected.push({ name, reason: classified.reason, decision: classified.decision });
    continue;
  }
  accepted.push({ ...item, company_name: name, city: item.city || (item.cities && item.cities[0]) || '' });
}

const registry = await getRegistry(out);
const preview = await registry.previewImport(accepted);

console.log(`Read ${rawRecords.length} rows from ${from}`);
console.log(`Proper companies ready to import: ${accepted.length}`);
console.log(`Rejected (person / junk / ambiguous not imported as leads): ${rejected.length}`);
console.log(`Already in the registry (duplicates): ${preview.duplicates}`);
console.log(`Possible duplicates for review: ${preview.possibleDuplicates}`);
if (preview.preview.length) {
  console.log('\nDuplicate preview:');
  for (const d of preview.preview) {
    console.log(`  ${d.incoming}  ==  ${d.existing}  (${d.match}${d.city ? ', ' + d.city : ''})`);
  }
}
if (rejected.length) {
  console.log('\nRejected preview:');
  for (const r of rejected.slice(0, 15)) console.log(`  ${r.name} — ${r.reason}`);
}

if (args['dry-run'] || args.dryRun) {
  console.log('\nDry run only. No leads were written or merged.');
  await closeRegistry();
  process.exit(0);
}

const backup = await backupMongo(registry, out);
console.log(`\nBackup written to ${backup}`);

const result = await registry.importRecords(accepted, { merge: !!args.merge });
console.log(`Imported ${result.created} new leads.`);
if (args.merge) console.log(`Merged empty fields on ${result.merged} existing leads.`);
else console.log(`Skipped ${result.skipped} duplicates without merging. Pass --merge to fill empty fields only.`);
console.log(`Registry now holds ${await registry.countLeads()} unique companies.`);
await closeRegistry();
