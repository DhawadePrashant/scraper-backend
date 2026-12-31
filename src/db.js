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
import {
  cleanCompanyName,
  normalizePhone,
  mainDomain,
  normalizeCity,
  namesSimilar,
  emptyToNull,
  collapseSpaces
} from './normalize.js';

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
  const wantDb = process.env.MONGODB_DB || undefined;
  if (database && (!wantDb || database.databaseName === wantDb)) return database;
  if (database) await closeDb();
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
    city: r.searched_city || r.city || '',
    searched_city: r.searched_city || r.city || '',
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

/* -------------------------------------------------------------------------- */
/* Shared registry on top of the existing companies / raw_names / runs store.  */
/* Old laptop documents stay readable. Unique indexes apply only to documents  */
/* marked registry_normalized, so existing duplicates cannot break connect.    */
/* -------------------------------------------------------------------------- */

function todayIst(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(now);
}

export function nextResetIst(now = new Date()) {
  const day = todayIst(now);
  const next = new Date(`${day}T00:00:00+05:30`);
  next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString();
}

function isDup(err) {
  return err?.code === 11000 || /E11000/.test(String(err?.message || ''));
}

function asArray(value) {
  if (Array.isArray(value)) return value.filter(Boolean);
  if (!value) return [];
  return [value];
}

export function docToLead(doc) {
  if (!doc) return null;
  const also = asArray(doc.also_found_in);
  const sources = [...new Set([...asArray(doc.sources), doc.source, ...also].filter(Boolean))];
  const cities = [...new Set([...asArray(doc.cities), doc.city].filter(Boolean))];
  const name = doc.company_name || doc.company || doc.name || '';
  return {
    id: String(doc._id),
    company: name,
    company_name: name,
    phone: doc.phone || doc.phone_norm || '',
    email: doc.email || '',
    website: doc.website || '',
    address: doc.address || '',
    city: doc.city || cities[0] || '',
    cities,
    category: doc.category || '',
    source: doc.source || sources[0] || '',
    sources,
    source_url: doc.source_url || '',
    collected_at: doc.collected_at || doc.last_seen || doc.first_seen || '',
    also_found_in: also,
    entity_type: doc.entity_type || 'unknown',
    keyword_match: doc.keyword_match === true || doc.keyword_match === 'yes',
    possible_duplicate: !!doc.possible_duplicate,
      hits: doc.hits || doc.times_seen || 1,
      cleaned_name: doc.cleaned_name || cleanCompanyName(name),
      raw_name: doc.raw_name || '',
      lead_status: doc.lead_status || '',
      proof_url: doc.proof_url || '',
      checked_at: doc.checked_at || ''
    };
  }

export function normalizeRecord(input = {}) {
  const company_name = collapseSpaces(input.company_name || input.company || input.name);
  const city = collapseSpaces(input.city || (Array.isArray(input.cities) ? input.cities[0] : '') || '');
  const website = collapseSpaces(input.website);
  const phone = normalizePhone(input.phone);
  return {
    company_name,
    cleaned_name: cleanCompanyName(company_name),
    phone: phone || null,
    phone_norm: phone || null,
    email: emptyToNull(input.email),
    website: website || null,
    website_domain: mainDomain(website) || null,
    address: emptyToNull(input.address),
    city: city || null,
    city_key: city ? normalizeCity(city) : null,
    category: emptyToNull(input.category),
    source: emptyToNull(input.source || (Array.isArray(input.sources) ? input.sources[0] : '')),
    source_id: input.source_id || input.sourceId || null,
    source_url: emptyToNull(input.source_url || input.url),
    collected_at: input.collected_at || new Date().toISOString(),
    entity_type: input.entity_type || 'company',
    keyword_match: !!input.keyword_match,
    raw_name: input.raw_name || null,
    lead_status: input.lead_status || null,
    proof_url: input.proof_url || null,
    checked_at: input.checked_at || null
  };
}

export class Registry {
  constructor({ uri, dbName } = {}) {
    this.uri = uri || process.env.MONGODB_URI || '';
    this.dbName = dbName || process.env.MONGODB_DB || '';
    this.db = null;
    this.connected = false;
  }

  async connect() {
    if (this.uri) process.env.MONGODB_URI = this.uri;
    if (this.dbName) process.env.MONGODB_DB = this.dbName;
    this.db = await getDb();
    await this.ensureRegistryIndexes();
    this.connected = true;
    return this;
  }

  leads() {
    return this.db.collection(COLLECTIONS.companies);
  }

  async close() {
    await closeDb();
    this.db = null;
    this.connected = false;
  }

  async ensureRegistryIndexes() {
    const leads = this.leads();
    const safe = async (keys, opts) => {
      try { await leads.createIndex(keys, opts); }
      catch (err) {
        console.warn(`Index ${opts.name} not created: ${err.message}`);
      }
    };
    // Partial indexes: only normalized registry docs participate, so the
    // ~3,200 existing laptop leads cannot make unique-index creation fail.
    await safe(
      { phone_norm: 1 },
      {
        name: 'registry_phone_uq',
        unique: true,
        partialFilterExpression: { registry_normalized: true, phone_norm: { $type: 'string' } }
      }
    );
    await safe(
      { website_domain: 1 },
      {
        name: 'registry_domain_uq',
        unique: true,
        partialFilterExpression: { registry_normalized: true, website_domain: { $type: 'string' } }
      }
    );
    await safe(
      { cleaned_name: 1, city_key: 1 },
      {
        name: 'registry_name_city_uq',
        unique: true,
        partialFilterExpression: {
          registry_normalized: true,
          cleaned_name: { $type: 'string' },
          city_key: { $type: 'string' }
        }
      }
    );
    await this.db.collection('source_settings').createIndex({ source_id: 1 }, { unique: true }).catch(() => {});
    await this.db.collection('source_usage').createIndex({ source_id: 1, day: 1 }, { unique: true }).catch(() => {});
    await this.db.collection('source_cursors').createIndex({ source_id: 1, search_key: 1 }, { unique: true }).catch(() => {});
    await this.db.collection('review_names').createIndex({ cleaned_name: 1, city_key: 1 }, { unique: true, name: 'review_name_city_uq' }).catch(() => {});
    await this.db.collection('rejected_names').createIndex({ cleaned_name: 1, city_key: 1 }, { unique: true, name: 'rejected_name_city_uq' }).catch(() => {});
  }

  async ensureSource(sourceId, defaults = {}) {
    const col = this.db.collection('source_settings');
    const row = await col.findOne({ source_id: sourceId });
    if (row) return this._settingsRow(row);
    const doc = {
      source_id: sourceId,
      enabled: defaults.enabled !== false,
      daily_limit: Number(defaults.dailyLimit) || 500,
      per_run_limit: Number(defaults.perRunLimit) || 200,
      delay_ms: Number(defaults.delayMs) || 2500
    };
    await col.updateOne({ source_id: sourceId }, { $setOnInsert: doc }, { upsert: true });
    return this._settingsRow(await col.findOne({ source_id: sourceId }));
  }

  async getSettings(sourceId) { return this.ensureSource(sourceId); }

  async listSettings(sourceIds) {
    const out = [];
    for (const id of sourceIds) out.push(await this.ensureSource(id));
    return out;
  }

  async updateSettings(sourceId, patch = {}) {
    const cur = await this.ensureSource(sourceId);
    const next = {
      enabled: patch.enabled == null ? cur.enabled : !!patch.enabled,
      daily_limit: clampInt(patch.dailyLimit ?? patch.daily_limit, cur.dailyLimit, 1, 100000),
      per_run_limit: clampInt(patch.perRunLimit ?? patch.per_run_limit, cur.perRunLimit, 1, 100000),
      delay_ms: clampInt(patch.delayMs ?? patch.delay_ms, cur.delayMs, 0, 60000)
    };
    await this.db.collection('source_settings').updateOne({ source_id: sourceId }, { $set: next });
    return { sourceId, enabled: next.enabled, dailyLimit: next.daily_limit, perRunLimit: next.per_run_limit, delayMs: next.delay_ms };
  }

  async usageToday(sourceId) {
    const row = await this.db.collection('source_usage').findOne({ source_id: sourceId, day: todayIst() });
    return row?.used || 0;
  }

  async incrementUsage(sourceId, n = 1) {
    await this.db.collection('source_usage').updateOne(
      { source_id: sourceId, day: todayIst() },
      { $inc: { used: n } },
      { upsert: true }
    );
  }

  async saveCursor(sourceId, searchKey, cursor) {
    const next = {
      category: cursor.category || '',
      city: cursor.city || '',
      page: cursor.page || 1,
      job_index: cursor.jobIndex || 0,
      round: cursor.round || null,
      updated_at: new Date().toISOString()
    };
    const col = this.db.collection('source_cursors');
    const prev = await col.findOne({ source_id: sourceId, search_key: searchKey });
    if (prev && cursorIsAhead(prev, next)) return;
    await col.updateOne(
      { source_id: sourceId, search_key: searchKey },
      { $set: next },
      { upsert: true }
    );
  }

  async recordJobAttempt(runId, job) {
    await this.db.collection('job_attempts').updateOne(
      { run_id: runId, source_id: job.siteId, city: job.city, category: job.category, page: job.page },
      { $set: { skipped: !!job.skipped, at: new Date().toISOString() } },
      { upsert: true }
    );
  }

  async getCursor(sourceId, searchKey) {
    return this.db.collection('source_cursors').findOne({ source_id: sourceId, search_key: searchKey });
  }

  async clearCursor(sourceId, searchKey) {
    await this.db.collection('source_cursors').deleteOne({ source_id: sourceId, search_key: searchKey });
  }

  async setRuntime(sourceId, patch) {
    const cur = await this.db.collection('source_runtime').findOne({ source_id: sourceId }) || {};
    await this.db.collection('source_runtime').updateOne(
      { source_id: sourceId },
      { $set: {
        status: patch.status ?? cur.status ?? 'Completed',
        message: patch.message ?? cur.message ?? '',
        new_companies: patch.newCompanies ?? cur.new_companies ?? 0,
        active_companies: patch.activeCompanies ?? cur.active_companies ?? 0,
        needs_review: patch.needsReview ?? cur.needs_review ?? 0,
        rejected: patch.rejected ?? cur.rejected ?? 0,
        duplicates_skipped: patch.duplicatesSkipped ?? cur.duplicates_skipped ?? 0,
        current_city: patch.currentCity ?? cur.current_city ?? '',
        page: patch.page ?? cur.page ?? 0,
        pages_used_round: patch.pagesUsedRound ?? cur.pages_used_round ?? 0,
        pages_round: patch.pagesRound ?? cur.pages_round ?? null,
        cities_done: patch.citiesDone ?? cur.cities_done ?? 0,
        cities_total: patch.citiesTotal ?? cur.cities_total ?? 0,
        limit_used: patch.limitUsed ?? cur.limit_used ?? 0,
        limit_total: patch.limitTotal ?? cur.limit_total ?? null,
        next_reset_at: patch.nextResetAt ?? cur.next_reset_at ?? null,
        updated_at: new Date().toISOString()
      } },
      { upsert: true }
    );
  }

  async statusSnapshot(sourceIds, labels = {}, plan = null) {
    const sources = [];
    const planCities = Array.isArray(plan?.cities) ? plan.cities : [];
    for (const id of sourceIds) {
      const settings = await this.ensureSource(id);
      const runtime = await this.db.collection('source_runtime').findOne({ source_id: id }) || {};
      const label = labels[id] || id;
      const cursor = await this.db.collection('source_cursors').find({ source_id: id }).sort({ updated_at: -1 }).limit(1).next();
      const runtimeCity = runtime.current_city || '';
      const cursorCity = cursor?.city || '';
      const runtimeIdx = planCities.findIndex((c) => String(c).toLowerCase() === String(runtimeCity).toLowerCase());
      const cursorIdx = planCities.findIndex((c) => String(c).toLowerCase() === String(cursorCity).toLowerCase());
      const cursorAhead = cursorIdx > runtimeIdx || (cursorIdx === runtimeIdx && Number(cursor?.page || 0) > Number(runtime.page || 0));
      const currentCity = cursorAhead ? cursorCity : (runtimeCity || cursorCity);
      const page = cursorAhead ? (cursor?.page || 0) : (runtime.page || cursor?.page || 0);
      const cityIndex = currentCity ? planCities.findIndex((c) => String(c).toLowerCase() === String(currentCity).toLowerCase()) : -1;
      const citiesDone = runtime.cities_done || (cityIndex >= 0 ? cityIndex : 0);
      const citiesTotal = runtime.cities_total || planCities.length || 0;
      const needsReview = await this.db.collection('review_names').countDocuments({ status: 'open', source: label });
      const rejected = await this.db.collection('rejected_names').countDocuments({ source: label });
      const activeCompanies = await this.leads().countDocuments({
        $or: [{ source_id: id }, { source: label }, { sources: label }]
      });
      sources.push({
        id,
        label,
        status: runtime.status || 'Completed',
        message: runtime.message || (settings.enabled ? 'Idle.' : 'This source is turned off.'),
        newCompanies: runtime.new_companies || activeCompanies,
        activeCompanies: runtime.active_companies || activeCompanies,
        needsReview,
        duplicatesSkipped: runtime.duplicates_skipped || 0,
        rejected,
        currentCity,
        page,
        citiesDone,
        citiesTotal,
        limitUsed: await this.usageToday(id),
        limitTotal: settings.dailyLimit,
        nextResetAt: runtime.next_reset_at || nextResetIst(),
        enabled: settings.enabled,
        settings
      });
    }
    return {
      totalUniqueCompanies: await this.countLeads(),
      needsReview: (await this.listReview(10000)).length,
      rejected: (await this.listRejected(10000)).length,
      possibleDuplicates: (await this.listPossibleDuplicates()).length,
      sources
    };
  }

  async countLeads() { return this.leads().countDocuments(); }

  async listLeads() {
    const docs = await this.leads().find({}).sort({ company: 1 }).toArray();
    return docs.map(docToLead);
  }

  reviewKey(row) {
    return {
      cleaned_name: cleanCompanyName(row.name || row.company_name || ''),
      city_key: normalizeCity(row.city || '')
    };
  }

  async saveRejected(row) {
    const key = this.reviewKey(row);
    if (!key.cleaned_name) return;
    await this.db.collection('rejected_names').updateOne(
      key,
      { $setOnInsert: { ...row, ...key, created_at: new Date().toISOString() }, $set: { updated_at: new Date().toISOString() } },
      { upsert: true }
    );
  }

  async saveReview(row) {
    const key = this.reviewKey(row);
    if (!key.cleaned_name) return;
    const col = this.db.collection('review_names');
    const phone = normalizePhone(row.phone);
    const existing = (phone && await col.findOne({ status: 'open', $or: [{ phone }, { phone_norm: phone }] }))
      || await col.findOne(key);
    if (!existing) {
      await col.updateOne(key, { $setOnInsert: { ...row, ...key, phone_norm: phone || null, status: 'open', created_at: new Date().toISOString() } }, { upsert: true });
      return;
    }
    const fill = {};
    for (const field of ['phone', 'website', 'address', 'locality', 'proof_url', 'reason']) {
      if (!existing[field] && row[field]) fill[field] = row[field];
    }
    if (Object.keys(fill).length) await col.updateOne({ _id: existing._id }, { $set: { ...fill, updated_at: new Date().toISOString() } });
  }

  async closeReview(name, city) {
    const key = this.reviewKey({ name, city });
    await this.db.collection('review_names').updateOne(key, { $set: { status: 'moved_to_active', updated_at: new Date().toISOString() } });
  }

  async listRejected(limit = 200) {
    return this.db.collection('rejected_names').find({}).sort({ _id: -1 }).limit(limit).toArray();
  }

  async listReview(limit = 200) {
    return this.db.collection('review_names').find({ status: 'open' }).sort({ _id: -1 }).limit(limit).toArray();
  }

  async listPossibleDuplicates() {
    return this.db.collection('possible_duplicates').find({ status: 'open' }).sort({ _id: -1 }).toArray();
  }

  async findExisting(record) {
    const phone = normalizePhone(record.phone || record.phone_norm);
    const domain = record.website_domain || mainDomain(record.website);
    const cleaned = record.cleaned_name || cleanCompanyName(record.company_name || record.company || record.name);
    const cityKey = record.city_key || normalizeCity(record.city);
    const leads = this.leads();

    if (phone) {
      const hit = await leads.findOne({ $or: [{ phone_norm: phone }, { phone }] });
      if (hit) return { lead: hit, match: 'phone' };
    }
    if (domain) {
      const hit = await leads.findOne({ website_domain: domain });
      if (hit) return { lead: hit, match: 'website' };
    }
    if (cleaned && cityKey) {
      const hit = await leads.findOne({ cleaned_name: cleaned, city_key: cityKey });
      if (hit) return { lead: hit, match: 'name_city' };
    }

    // Existing laptop documents use the filter.js dedupe key as _id and store
    // cities as an array. Match those without rewriting or deleting them.
    const legacyKey = dedupeKey(record.company_name || record.company || '');
    if (legacyKey) {
      const legacy = await leads.findOne({ _id: legacyKey });
      if (legacy) {
        const cities = asArray(legacy.cities).map((c) => normalizeCity(c));
        if (!cityKey || !cities.length || cities.includes(cityKey)) {
          return { lead: legacy, match: 'legacy_name' };
        }
      }
    }
    return { lead: null, match: null };
  }

  async saveLead(input, { countUsage = true } = {}) {
    const record = normalizeRecord(input);
    if (!record.cleaned_name) return { created: false, duplicate: false, skipped: true, reason: 'empty name' };

    const found = await this.findExisting(record);
    if (found.lead) {
      const updated = await this._fillEmpty(found.lead, record);
      return { created: false, duplicate: true, possibleDuplicate: false, skippedDetail: true, lead: docToLead(updated), match: found.match };
    }

    const similar = await this._findPossible(record);
    const now = record.collected_at;
    const insertDoc = {
      company: record.company_name,
      company_name: record.company_name,
      cleaned_name: record.cleaned_name,
      phone: record.phone,
      phone_norm: record.phone_norm,
      email: record.email,
      website: record.website,
      website_domain: record.website_domain,
      address: record.address,
      city: record.city,
      city_key: record.city_key,
      cities: record.city ? [record.city] : [],
      category: record.category,
      source: record.source,
      sources: record.source ? [record.source] : [],
      source_url: record.source_url,
      collected_at: now,
      first_seen: new Date(),
      last_seen: new Date(),
      also_found_in: [],
      entity_type: record.entity_type,
      keyword_match: record.keyword_match,
      possible_duplicate: !!similar,
      hits: 1,
      times_seen: 1,
      registry_normalized: true,
      raw_name: record.raw_name,
      lead_status: record.lead_status,
      proof_url: record.proof_url,
      checked_at: record.checked_at
    };
    if (!insertDoc.phone_norm) { delete insertDoc.phone_norm; delete insertDoc.phone; }
    if (!insertDoc.website_domain) delete insertDoc.website_domain;
    if (!insertDoc.city_key) delete insertDoc.city_key;

    try {
      const match = record.phone_norm
        ? { phone_norm: record.phone_norm, registry_normalized: true }
        : record.website_domain
          ? { website_domain: record.website_domain, registry_normalized: true }
          : { cleaned_name: record.cleaned_name, city_key: record.city_key || null, registry_normalized: true };
      const result = await this.leads().findOneAndUpdate(
        match,
        { $setOnInsert: insertDoc },
        { upsert: true, returnDocument: 'after', includeResultMetadata: true }
      );
      const doc = result?.value || result;
      const created = !result?.lastErrorObject?.updatedExisting;
      if (!created && doc) {
        const updated = await this._fillEmpty(doc, record);
        return { created: false, duplicate: true, skippedDetail: true, lead: docToLead(updated), match: 'upsert' };
      }
      if (similar && doc?._id) {
        await this.db.collection('possible_duplicates').insertOne({
          lead_id: similar._id, other_lead_id: doc._id, reason: similar.reason,
          preview_name: record.company_name, preview_city: record.city, preview_source: record.source,
          created_at: now, status: 'open'
        });
      }
      if (countUsage && record.source_id) await this.incrementUsage(record.source_id, 1);
      return { created: true, duplicate: false, possibleDuplicate: !!similar, skippedDetail: false, lead: docToLead(doc) };
    } catch (err) {
      if (!isDup(err)) throw err;
      const again = await this.findExisting(record);
      if (again.lead) {
        const updated = await this._fillEmpty(again.lead, record);
        return { created: false, duplicate: true, skippedDetail: true, lead: docToLead(updated), match: again.match || 'unique' };
      }
      throw err;
    }
  }

  async previewImport(records) {
    const duplicates = [];
    let fresh = 0;
    for (const raw of records) {
      const record = normalizeRecord(raw);
      if (!record.cleaned_name) continue;
      const found = await this.findExisting(record);
      if (found.lead) {
        duplicates.push({
          incoming: record.company_name,
          existing: found.lead.company_name || found.lead.company,
          city: record.city || found.lead.city,
          match: found.match,
          source: record.source
        });
      } else fresh++;
    }
    return { total: records.length, newLeads: fresh, duplicates: duplicates.length, possibleDuplicates: 0, preview: duplicates.slice(0, 20), possiblePreview: [] };
  }

  async importRecords(records, { merge = false } = {}) {
    const preview = await this.previewImport(records);
    let created = 0, merged = 0, skipped = 0;
    for (const raw of records) {
      const found = await this.findExisting(normalizeRecord(raw));
      if (found.lead) {
        if (merge) { await this.saveLead(raw, { countUsage: false }); merged++; }
        else skipped++;
        continue;
      }
      const result = await this.saveLead(raw, { countUsage: false });
      if (result.created) created++;
    }
    return { ...preview, created, merged, skipped, merge };
  }

  async findExistingDuplicates() {
    const docs = await this.leads().find({}).toArray();
    const maps = { phone: new Map(), website: new Map(), name_city: new Map(), legacy_name: new Map() };
    const add = (map, key, doc) => {
      if (!key) return;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(doc);
    };
    for (const doc of docs) {
      const name = doc.company_name || doc.company || doc.name;
      const cities = asArray(doc.cities);
      const city = doc.city || cities[0] || '';
      add(maps.phone, normalizePhone(doc.phone_norm || doc.phone), doc);
      add(maps.website, doc.website_domain || mainDomain(doc.website), doc);
      const cleaned = doc.cleaned_name || cleanCompanyName(name);
      const cityKey = doc.city_key || normalizeCity(city);
      if (cleaned && cityKey) add(maps.name_city, `${cleaned}||${cityKey}`, doc);
      add(maps.legacy_name, dedupeKey(name || ''), doc);
    }
    const groups = [];
    for (const [match, map] of Object.entries(maps)) {
      for (const [key, list] of map) {
        if (list.length < 2) continue;
        groups.push({
          match, key, count: list.length,
          preview: list.slice(0, 5).map((d) => ({
            id: String(d._id),
            name: d.company_name || d.company || d.name,
            city: d.city || (d.cities && d.cities[0]) || '',
            phone: d.phone || '',
            source: d.source || (d.sources && d.sources[0]) || ''
          }))
        });
      }
    }
    return { totalLeads: docs.length, duplicateGroups: groups.length, groups };
  }

  async _fillEmpty(existing, record) {
    const set = {};
    const addToSet = {};
    if (!existing.phone && record.phone) { set.phone = record.phone; set.phone_norm = record.phone_norm; }
    if (!existing.email && record.email) set.email = record.email;
    if (!existing.website && record.website) {
      set.website = record.website;
      if (record.website_domain) set.website_domain = record.website_domain;
    }
    if (!existing.address && record.address) set.address = record.address;
    if (!existing.city && record.city) { set.city = record.city; set.city_key = record.city_key; }
    if (!existing.source_url && record.source_url) set.source_url = record.source_url;
    if (!existing.category && record.category) set.category = record.category;
    if (!existing.cleaned_name && record.cleaned_name) set.cleaned_name = record.cleaned_name;
    if (record.source && record.source !== existing.source && !(existing.sources || []).includes(record.source)) {
      addToSet.also_found_in = record.source;
    }
    if (record.source) addToSet.sources = record.source;
    if (record.city) addToSet.cities = record.city;
    const update = { $inc: { times_seen: 1, hits: 1 }, $set: { last_seen: new Date(), ...set } };
    if (Object.keys(addToSet).length) update.$addToSet = addToSet;
    try {
      await this.leads().updateOne({ _id: existing._id }, update);
    } catch (err) {
      if (!isDup(err)) throw err;
      delete update.$set.phone;
      delete update.$set.phone_norm;
      delete update.$set.website_domain;
      await this.leads().updateOne({ _id: existing._id }, update);
    }
    return this.leads().findOne({ _id: existing._id });
  }

  async _findPossible(record) {
    if (!record.cleaned_name) return null;
    const rows = await this.leads().find({}).project({ company: 1, company_name: 1, cleaned_name: 1, city_key: 1, city: 1, cities: 1 }).toArray();
    for (const row of rows) {
      const cleaned = row.cleaned_name || cleanCompanyName(row.company_name || row.company);
      const cityKey = row.city_key || normalizeCity(row.city || (row.cities && row.cities[0]) || '');
      if (cleaned === record.cleaned_name && (!record.city_key || !cityKey)) {
        return { ...row, reason: 'Same name, and at least one city is missing.' };
      }
      if (namesSimilar(row.company_name || row.company, record.company_name)) {
        const sameCity = cityKey && record.city_key && cityKey === record.city_key;
        if (sameCity || !cityKey || !record.city_key) {
          return { ...row, reason: 'The names look similar. Please review before treating them as one company.' };
        }
      }
    }
    return null;
  }

  _settingsRow(row) {
    return { sourceId: row.source_id, enabled: !!row.enabled, dailyLimit: row.daily_limit, perRunLimit: row.per_run_limit, delayMs: row.delay_ms };
  }
}

function cursorIsAhead(prev, next) {
  const prevRound = Number(prev.round || 0);
  const nextRound = Number(next.round || 0);
  if (prevRound !== nextRound) return prevRound > nextRound;
  return Number(prev.job_index || 0) > Number(next.job_index || 0);
}

function clampInt(value, fallback, lo, hi) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(hi, Math.max(lo, Math.round(n)));
}

let singleton = null;

export async function getRegistry() {
  if (singleton?.connected) return singleton;
  singleton = new Registry();
  await singleton.connect();
  return singleton;
}

export async function closeRegistry() {
  if (singleton) {
    await singleton.close();
    singleton = null;
  } else {
    await closeDb();
  }
}
