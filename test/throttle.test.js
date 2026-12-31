import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  SourceLimiter,
  Semaphore,
  parseRetryAfter,
  backoffMs,
  looksBlocked,
  withRetries,
  randomDelay
} from '../src/throttle.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

describe('parseRetryAfter', () => {
  it('reads delay-seconds', () => {
    assert.equal(parseRetryAfter('2'), 2000);
    assert.equal(parseRetryAfter('0'), 0);
  });

  it('reads an HTTP date', () => {
    const now = Date.parse('Wed, 21 Oct 2015 07:28:00 GMT');
    assert.equal(parseRetryAfter('Wed, 21 Oct 2015 07:28:05 GMT', now), 5000);
  });
});

describe('backoffMs', () => {
  it('grows exponentially and honors a longer Retry-After', () => {
    const random = () => 1; // no downward jitter
    const a0 = backoffMs(0, { baseMs: 1000, capMs: 60000, random });
    const a1 = backoffMs(1, { baseMs: 1000, capMs: 60000, random });
    const a2 = backoffMs(2, { baseMs: 1000, capMs: 60000, random });
    assert.equal(a0, 1000);
    assert.equal(a1, 2000);
    assert.equal(a2, 4000);
    assert.equal(backoffMs(0, { baseMs: 1000, retryAfterMs: 7500, random }), 7500);
  });
});

describe('looksBlocked', () => {
  it('detects captcha and access-denied pages', () => {
    assert.equal(looksBlocked('<html>please complete the captcha</html>', 'Just a moment'), true);
    assert.equal(looksBlocked('<h1>Access Denied</h1>', 'Access Denied'), true);
    assert.equal(looksBlocked('<div class="company-name">Acme Realty</div>', 'Agents in Delhi'), false);
  });
});

describe('SourceLimiter', () => {
  it('can drop to one in-flight request after a rate limit', async () => {
    const limiter = new SourceLimiter({ concurrency: 3, minDelayMs: 0, maxDelayMs: 0 });
    limiter.concurrency = 1;
    let active = 0;
    let peak = 0;
    await Promise.all([1, 2, 3].map(() => limiter.run(async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 20));
      active--;
    })));
    assert.equal(peak, 1);
  });

  it('never exceeds the configured concurrency', async () => {
    const limiter = new SourceLimiter({ concurrency: 1, minDelayMs: 20, maxDelayMs: 30 });
    let inFlight = 0;
    let maxInFlight = 0;
    const task = () => limiter.run(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await wait(25);
      inFlight--;
    });
    await Promise.all([task(), task(), task(), task()]);
    assert.equal(maxInFlight, 1);
  });

  it('allows up to N overlapping requests when concurrency is N', async () => {
    const limiter = new SourceLimiter({ concurrency: 2, minDelayMs: 0, maxDelayMs: 0 });
    let inFlight = 0;
    let maxInFlight = 0;
    const task = () => limiter.run(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await wait(40);
      inFlight--;
    });
    await Promise.all([task(), task(), task(), task()]);
    assert.equal(maxInFlight, 2);
  });

  it('spaces request starts by a delay inside the configured range', async () => {
    const minDelayMs = 40;
    const maxDelayMs = 70;
    const limiter = new SourceLimiter({ concurrency: 1, minDelayMs, maxDelayMs });
    const starts = [];
    for (let i = 0; i < 4; i++) {
      await limiter.run(async () => { starts.push(Date.now()); });
    }
    for (let i = 1; i < starts.length; i++) {
      const gap = starts[i] - starts[i - 1];
      assert.ok(gap >= minDelayMs - 5, `gap ${gap}ms was shorter than minDelayMs ${minDelayMs}`);
      assert.ok(gap <= maxDelayMs + 40, `gap ${gap}ms was much longer than maxDelayMs ${maxDelayMs}`);
    }
  });
});

describe('Semaphore', () => {
  it('caps global in-flight work', async () => {
    const sem = new Semaphore(2);
    let inFlight = 0;
    let maxInFlight = 0;
    const task = () => sem.run(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await wait(30);
      inFlight--;
    });
    await Promise.all([task(), task(), task(), task(), task()]);
    assert.equal(maxInFlight, 2);
  });
});

describe('withRetries', () => {
  it('backs off and retries after HTTP 429, honoring Retry-After', async () => {
    const sleeps = [];
    let calls = 0;
    const result = await withRetries(async () => {
      calls++;
      if (calls === 1) return { retry: true, status: 429, retryAfterMs: 25 };
      return { retry: false, status: 200, value: 'ok' };
    }, {
      maxRetries: 3,
      sleepFn: async (ms) => { sleeps.push(ms); },
      random: () => 1
    });
    assert.equal(calls, 2);
    assert.equal(result.value, 'ok');
    assert.equal(sleeps.length, 1);
    assert.ok(sleeps[0] >= 25, `backoff ${sleeps[0]} did not honor Retry-After`);
  });

  it('gives up after maxRetries', async () => {
    let calls = 0;
    const result = await withRetries(async () => {
      calls++;
      return { retry: true, status: 429, retryAfterMs: 1 };
    }, {
      maxRetries: 2,
      sleepFn: async () => {},
      random: () => 0
    });
    assert.equal(calls, 3);
    assert.equal(result.status, 429);
    assert.equal(result.attempts, 3);
  });
});

describe('randomDelay', () => {
  it('stays inside the inclusive range', () => {
    for (let i = 0; i < 40; i++) {
      const d = randomDelay(10, 20);
      assert.ok(d >= 10 && d <= 20);
    }
    assert.equal(randomDelay(15, 15), 15);
  });
});
