/**
 * Durable local queue for database writes. A Mongo/network failure never
 * pauses a source: the row is kept on disk and flushed when the DB returns.
 */
import fs from 'node:fs';
import path from 'node:path';

export function isDatabaseError(err) {
  const msg = String(err?.message || err || '');
  return /mongo|secureConnect|ssl|tls|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|server selection|socket|network|Atlas/i.test(msg);
}

export class DurableQueue {
  constructor(file) {
    this.file = file;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (!fs.existsSync(file)) fs.writeFileSync(file, '');
  }

  append(item) {
    fs.appendFileSync(this.file, JSON.stringify({ ...item, queued_at: new Date().toISOString() }) + '\n');
  }

  readAll() {
    if (!fs.existsSync(this.file)) return [];
    return fs.readFileSync(this.file, 'utf8').split('\n').filter(Boolean).map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  }

  replaceAll(items) {
    fs.writeFileSync(this.file, items.map((item) => JSON.stringify(item)).join('\n') + (items.length ? '\n' : ''));
  }
}

export async function withDbRetry(fn, { retries = 4, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let last;
  for (let i = 0; i <= retries; i++) {
    try {
      return await fn();
    } catch (err) {
      last = err;
      if (!isDatabaseError(err) || i === retries) throw err;
      await sleep(Math.min(8000, 400 * (2 ** i)));
    }
  }
  throw last;
}
