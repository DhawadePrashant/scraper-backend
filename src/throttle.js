/**
 * Polite fetching: per-source concurrency, randomized delays, exponential
 * backoff, Retry-After, and block/captcha detection.
 *
 * This module never tries to solve a captcha or hide the client from a WAF.
 * A source that starts returning block pages is reported and paused.
 */

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function randomDelay(minDelayMs, maxDelayMs, random = Math.random) {
  const lo = Math.max(0, Number(minDelayMs) || 0);
  const hi = Math.max(lo, Number(maxDelayMs) || lo);
  if (hi === lo) return lo;
  return Math.round(lo + random() * (hi - lo));
}

/** Parse a Retry-After header: delay-seconds or an HTTP date. */
export function parseRetryAfter(header, now = Date.now()) {
  if (header == null || header === '') return null;
  const raw = String(header).trim();
  if (/^\d+(\.\d+)?$/.test(raw)) return Math.max(0, Math.round(Number(raw) * 1000));
  const when = Date.parse(raw);
  if (Number.isFinite(when)) return Math.max(0, when - now);
  return null;
}

/**
 * Exponential backoff with jitter. Honors Retry-After when it is longer
 * than the computed wait. `attempt` is 0-based.
 */
export function backoffMs(attempt, {
  baseMs = 2000,
  capMs = 60000,
  retryAfterMs = null,
  random = Math.random
} = {}) {
  const exp = Math.min(capMs, baseMs * (2 ** Math.max(0, attempt)));
  const jittered = Math.round(exp * (0.5 + random() * 0.5));
  const retry = Number.isFinite(retryAfterMs) ? Math.max(0, retryAfterMs) : 0;
  return Math.min(capMs, Math.max(jittered, retry));
}

const BLOCK_RE = /access denied|are you a human|captcha|unusual traffic|request blocked|cf-browser-verification|enable javascript and cookies|security alert|please verify you are (?:a )?human|bot detection|pardon our interruption|attention required/i;

export function looksBlocked(html, title) {
  const sample = `${title || ''} ${String(html || '').slice(0, 4000)}`;
  return BLOCK_RE.test(sample);
}

export function isRetryableStatus(status) {
  return status === 429 || status === 403 || status === 408 || status >= 500;
}

export function isTransientError(err) {
  const msg = String(err?.message || err || '');
  return /ERR_HTTP2|ERR_CONNECTION|ERR_NETWORK|ERR_TIMED_OUT|timeout|ERR_EMPTY_RESPONSE|ERR_SOCKET|net::ERR_/i.test(msg);
}

/**
 * Caps in-flight work and spaces request starts by a random delay.
 * One limiter belongs to one source.
 */
export class SourceLimiter {
  constructor({
    concurrency = 1,
    minDelayMs = 2500,
    maxDelayMs = 5500,
    now = Date.now,
    sleepFn = sleep,
    random = Math.random
  } = {}) {
    this.concurrency = Math.max(1, concurrency);
    this.minDelayMs = minDelayMs;
    this.maxDelayMs = Math.max(minDelayMs, maxDelayMs);
    this.now = now;
    this.sleepFn = sleepFn;
    this.random = random;
    this.active = 0;
    this.waiters = [];
    this.nextStartAt = 0;
    this.startChain = Promise.resolve();
    this.lastDelayMs = 0;
    this.starts = [];
  }

  async acquire() {
    await this._takeSlot();
    await this._waitForStartWindow();
  }

  release() {
    this.active = Math.max(0, this.active - 1);
    const next = this.waiters.shift();
    if (next) next();
  }

  async run(fn) {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  _takeSlot() {
    if (this.active < this.concurrency) {
      this.active++;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.waiters.push(() => {
        this.active++;
        resolve();
      });
    });
  }

  _waitForStartWindow() {
    const turn = this.startChain.then(async () => {
      const wait = Math.max(0, this.nextStartAt - this.now());
      if (wait) await this.sleepFn(wait);
      const delay = randomDelay(this.minDelayMs, this.maxDelayMs, this.random);
      this.lastDelayMs = delay;
      this.nextStartAt = this.now() + delay;
      this.starts.push(this.now());
    });
    this.startChain = turn.catch(() => {});
    return turn;
  }
}

/** Simple counting semaphore for the global in-flight cap. */
export class Semaphore {
  constructor(limit = 1) {
    this.limit = Math.max(1, limit);
    this.active = 0;
    this.waiters = [];
  }

  acquire() {
    if (this.active < this.limit) {
      this.active++;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.waiters.push(() => {
        this.active++;
        resolve();
      });
    });
  }

  release() {
    this.active = Math.max(0, this.active - 1);
    const next = this.waiters.shift();
    if (next) next();
  }

  async run(fn) {
    await this.acquire();
    try { return await fn(); }
    finally { this.release(); }
  }
}

/**
 * Run `attemptFn` until it returns `{ retry: false }` or retries are exhausted.
 * `attemptFn(attempt)` should return `{ retry, retryAfterMs, value, error, status }`.
 */
export async function withRetries(attemptFn, {
  maxRetries = 3,
  sleepFn = sleep,
  onRetry = null,
  random = Math.random
} = {}) {
  let last = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    last = await attemptFn(attempt);
    if (!last?.retry || attempt === maxRetries) return { ...last, attempts: attempt + 1 };
    const wait = backoffMs(attempt, { retryAfterMs: last.retryAfterMs, random });
    if (onRetry) onRetry({ attempt: attempt + 1, maxRetries, wait, status: last.status, error: last.error });
    await sleepFn(wait);
  }
  return { ...last, attempts: maxRetries + 1 };
}
