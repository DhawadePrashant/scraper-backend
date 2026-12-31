import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeScrapeOptions, publicDefaults, SCRAPE_DEFAULTS } from '../src/settings.js';

describe('normalizeScrapeOptions', () => {
  it('applies conservative defaults when fields are omitted', () => {
    const s = normalizeScrapeOptions({});
    assert.equal(s.concurrency, 2);
    assert.equal(s.minDelayMs, 2500);
    assert.equal(s.maxDelayMs, 5500);
    assert.equal(s.maxPagesPerSource, 20);
    assert.equal(s.maxRetries, 3);
    assert.equal(s.pages, 5);
    assert.equal(s.globalConcurrency, 4);
    assert.equal(s.citiesPerRound, 4);
  });

  it('keeps existing pages/concurrency/delay fields working', () => {
    const s = normalizeScrapeOptions({ pages: 5, concurrency: 3, delay: 1500 });
    assert.equal(s.pages, 5);
    assert.equal(s.concurrency, 3);
    assert.equal(s.minDelayMs, 1500);
    assert.equal(s.maxDelayMs, 2100);
  });

  it('prefers minDelayMs/maxDelayMs over legacy delay', () => {
    const s = normalizeScrapeOptions({ delay: 100, minDelayMs: 800, maxDelayMs: 1200 });
    assert.equal(s.minDelayMs, 800);
    assert.equal(s.maxDelayMs, 1200);
  });

  it('swaps an inverted delay range and clamps extremes', () => {
    const s = normalizeScrapeOptions({
      concurrency: 99,
      pages: 0,
      minDelayMs: 9000,
      maxDelayMs: 1000,
      maxPagesPerSource: 99999,
      maxRetries: -2
    });
    assert.equal(s.concurrency, 3);
    assert.equal(s.pages, 1);
    assert.equal(s.minDelayMs, 1000);
    assert.equal(s.maxDelayMs, 9000);
    assert.equal(s.maxPagesPerSource, 5000);
    assert.equal(s.maxRetries, 0);
  });

  it('exposes the same defaults the API advertises', () => {
    const d = publicDefaults();
    assert.equal(d.concurrency, SCRAPE_DEFAULTS.concurrency);
    assert.equal(d.minDelayMs, SCRAPE_DEFAULTS.minDelayMs);
    assert.equal(d.maxDelayMs, SCRAPE_DEFAULTS.maxDelayMs);
    assert.equal(d.maxPagesPerSource, SCRAPE_DEFAULTS.maxPagesPerSource);
    assert.equal(d.maxRetries, SCRAPE_DEFAULTS.maxRetries);
  });
});
