/**
 * MongoDB persistence.
 *
 * The file outputs (companies.csv / .json / .txt and raw.jsonl) still work
 * exactly as before; this module adds a database alongside them. STORAGE picks
 * which of the two the engine writes to:
 *
 *   files  - output/ only (the original behaviour, and the fallback when no
 *            MONGODB_URI is configured)
 *   mongo  - database only
 *   both   - database and output/ (the default)
 *
 * Nothing here throws into the scrape: a database that is unreachable is
 * logged and skipped, so a long run never dies because Atlas hiccuped.
 */

import { MongoClient } from 'mongodb';
import { dedupeKey } from './filter.js';

export const COLLECTIONS = { companies: 'companies', raw: 'raw_names', runs: 'runs' };

let client = null;
let database = null;
let connecting = null;

export function storageMode() {
  const raw = String(process.env.STORAGE || 'both').toLowerCase().trim();
  return ['files', 'mongo', 'both'].includes(raw) ? raw : 'both';
}

/** True when the engine should write to Mongo at all. */
export function dbEnabled() {
  return storageMode() !== 'files' && !!process.env.MONGODB_URI;
}

/** True when the engine should still write output/ files. */
export function filesEnabled() {
  return storageMode() !== 'mongo' || !process.env.MONGODB_URI;
}

export async function getDb() {
  if (database) return database;
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is not set (check backend/.env)');
  if (!connecting) {
    connecting = (async () => {
      client = new MongoClient(process.env.MONGODB_URI, {
        serverSelectionTimeoutMS: 15000,
        retryWrites: true
      });
      await client.connect();
      database = client.db(process.env.MONGODB_DB || undefined);
      await ensureIndexes(database);
      return database;
    })().catch((err) => { connecting = null; client = null; database = null; throw err; });
  }
  return connecting;
}

export async function closeDb() {
  if (client) { await client.close().catch(() => {}); }
  client = null; database = null; connecting = null;
}

export async function ensureIndexes(db) {
  await Promise.all([
    db.collection(COLLECTIONS.companies).createIndexes([
      { key: { company: 1 } },
      { key: { entity_type: 1 } },
      { key: { sources: 1 } },
      { key: { cities: 1 } },
      { key: { times_seen: -1 } },
      { key: { last_seen: -1 } }
    ]),
    db.collection(COLLECTIONS.raw).createIndexes([
      { key: { run_id: 1 } },
      { key: { name: 1 } },
      { key: { source: 1, city: 1 } }
    ]),
    db.collection(COLLECTIONS.runs).createIndexes([
      { key: { started_at: -1 } },
      { key: { state: 1 } }
    ])
  ]);
}

/* ----------------------------- writes ----------------------------- */

export async function startRun(meta) {
  const db = await getDb();
  const doc = {
    _id: meta.id,
    state: 'running',
    started_at: new Date(),
    finished_at: null,
    sites: meta.sites || [],
    cities: meta.cities || [],
    categories: meta.categories || null,
    settings: meta.settings || {},
    jobs_total: meta.jobsTotal || 0,
    jobs_done: 0,
    raw_count: 0,
    company_count: 0
  };
  await db.collection(COLLECTIONS.runs).replaceOne({ _id: meta.id }, doc, { upsert: true });
  return doc;
}

export async function finishRun(runId, patch) {
  const db = await getDb();
  await db.collection(COLLECTIONS.runs).updateOne(
    { _id: runId },
    { $set: { finished_at: new Date(), ...patch } }
  );
}

/** Append raw scraped names. Insert-only, so a crashed run still leaves data. */
export async function appendRaw(runId, rows) {
  if (!rows.length) return 0;
  const db = await getDb();
  const docs = rows.map((r) => ({
    run_id: runId,
    name: r.name,
    source: r.source || '',
    city: r.city || '',
    category: r.category || '',
    strategy: r.strategy || '',
    page: r.page ?? null,
    at: new Date()
  }));
  const res = await db.collection(COLLECTIONS.raw).insertMany(docs, { ordered: false });
  return res.insertedCount;
}

/**
 * Upsert the de-duplicated company list.
 *
 * The dedupe key is the _id, so re-running a city merges into the existing
 * document instead of creating a second row for the same firm: sources and
 * cities are unioned, times_seen accumulates, and the longest spelling wins.
 */
export async function upsertCompanies(runId, companies) {
  if (!companies.length) return { upserted: 0, modified: 0 };
  const db = await getDb();
  const ops = companies.map((c) => {
    const key = dedupeKey(c.company);
    return {
      updateOne: {
        filter: { _id: key },
        update: {
          $setOnInsert: { _id: key, first_seen: new Date() },
          $set: {
            entity_type: c.entity_type,
            keyword_match: c.keyword_match,
            category: c.category || '',
            last_seen: new Date(),
            last_run_id: runId
          },
          $max: { name_length: c.company.length },
          $addToSet: {
            sources: { $each: c.sources || [] },
            cities: { $each: c.cities || [] },
            run_ids: runId
          },
          $inc: { times_seen: c.hits || 1 }
        },
        upsert: true
      }
    };
  });

  const res = await db.collection(COLLECTIONS.companies).bulkWrite(ops, { ordered: false });

  // $max cannot pick the longer string for us, so set `company` in a second
  // pass only where this run brought a fuller spelling than the stored one.
  const nameOps = companies
    .map((c) => ({
      updateOne: {
        filter: { _id: dedupeKey(c.company), $expr: { $lt: [{ $strLenCP: { $ifNull: ['$company', ''] } }, c.company.length] } },
        update: { $set: { company: c.company } }
      }
    }));
  if (nameOps.length) await db.collection(COLLECTIONS.companies).bulkWrite(nameOps, { ordered: false });

  return { upserted: res.upsertedCount, modified: res.modifiedCount };
}

/* ----------------------------- reads ----------------------------- */

export async function queryCompanies({
  search = '', source = '', city = '', entity_type = '', keyword_only = false,
  page = 1, size = 50
} = {}) {
  const db = await getDb();
  const filter = {};
  if (search) filter.company = { $regex: escapeRegex(search), $options: 'i' };
  if (source) filter.sources = source;
  if (city) filter.cities = city;
  if (entity_type) filter.entity_type = entity_type;
  if (keyword_only) filter.keyword_match = 'yes';

  const col = db.collection(COLLECTIONS.companies);
  const skip = Math.max(0, (Number(page) - 1) * Number(size));
  const [rows, total] = await Promise.all([
    col.find(filter).sort({ company: 1 }).skip(skip).limit(Number(size)).toArray(),
    col.countDocuments(filter)
  ]);
  return { rows, total, page: Number(page), size: Number(size) };
}

export async function companyFacets() {
  const db = await getDb();
  const col = db.collection(COLLECTIONS.companies);
  const [sources, cities, types, total] = await Promise.all([
    col.aggregate([{ $unwind: '$sources' }, { $group: { _id: '$sources', n: { $sum: 1 } } }, { $sort: { n: -1 } }]).toArray(),
    col.aggregate([{ $unwind: '$cities' }, { $group: { _id: '$cities', n: { $sum: 1 } } }, { $sort: { n: -1 } }]).toArray(),
    col.aggregate([{ $group: { _id: '$entity_type', n: { $sum: 1 } } }, { $sort: { n: -1 } }]).toArray(),
    col.estimatedDocumentCount()
  ]);
  const fold = (arr) => Object.fromEntries(arr.map((x) => [x._id ?? '(none)', x.n]));
  return { total, sources: fold(sources), cities: fold(cities), entity_types: fold(types) };
}

export async function dbStats() {
  const db = await getDb();
  const [companies, raw, runs] = await Promise.all([
    db.collection(COLLECTIONS.companies).estimatedDocumentCount(),
    db.collection(COLLECTIONS.raw).estimatedDocumentCount(),
    db.collection(COLLECTIONS.runs).estimatedDocumentCount()
  ]);
  return { database: db.databaseName, companies, raw_names: raw, runs };
}

export async function listRuns(limit = 25) {
  const db = await getDb();
  return db.collection(COLLECTIONS.runs).find({}).sort({ started_at: -1 }).limit(limit).toArray();
}

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
