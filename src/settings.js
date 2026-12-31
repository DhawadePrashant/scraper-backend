/**
 * Per-run scrape settings.
 *
 * The HTTP API, the CLI and ScrapeRun all go through normalizeScrapeOptions()
 * so omitted fields get the same conservative defaults and out-of-range values
 * are clamped the same way.
 *
 * Existing fields (`pages`, `concurrency`, `delay`) still work. New optional
 * fields: minDelayMs, maxDelayMs, maxPagesPerSource, maxRetries.
 */

function envInt(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) ? n : fallback;
}

export const SCRAPE_DEFAULTS = {
  pages: envInt('SCRAPE_PAGES', 5),
  concurrency: envInt('SCRAPE_CONCURRENCY', 2),
  minDelayMs: envInt('SCRAPE_MIN_DELAY_MS', 2500),
  maxDelayMs: envInt('SCRAPE_MAX_DELAY_MS', 5500),
  maxPagesPerSource: envInt('SCRAPE_MAX_PAGES_PER_SOURCE', 20),
  citiesPerRound: envInt('SCRAPE_CITIES_PER_ROUND', 4),
  maxRetries: envInt('SCRAPE_MAX_RETRIES', 3),
  globalConcurrency: envInt('SCRAPE_GLOBAL_CONCURRENCY', 4),
  delay: null
};

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

function toInt(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : fallback;
}

function toNum(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function present(value) {
  return value !== undefined && value !== null && value !== '';
}

/**
 * Turn a raw API/CLI options object into the throttle + depth settings a run uses.
 * Unknown keys are left to the caller; this only owns pace and page-limit fields.
 */
export function normalizeScrapeOptions(input = {}) {
  const pages = clamp(toInt(input.pages, SCRAPE_DEFAULTS.pages), 1, 50);

  const concurrency = clamp(
    toInt(input.concurrency, SCRAPE_DEFAULTS.concurrency),
    1,
    3
  );

  const hasMin = present(input.minDelayMs);
  const hasMax = present(input.maxDelayMs);
  const hasDelay = present(input.delay);

  let minDelayMs;
  let maxDelayMs;
  if (hasMin || hasMax) {
    minDelayMs = clamp(toNum(input.minDelayMs, SCRAPE_DEFAULTS.minDelayMs), 0, 60000);
    maxDelayMs = clamp(toNum(input.maxDelayMs, Math.max(minDelayMs, SCRAPE_DEFAULTS.maxDelayMs)), 0, 60000);
  } else if (hasDelay) {
    // Legacy `delay`: treat it as the floor and add a small random spread.
    const delay = clamp(toNum(input.delay, 1500), 0, 60000);
    minDelayMs = delay;
    maxDelayMs = clamp(Math.round(delay * 1.4) || delay, delay, 60000);
  } else {
    minDelayMs = SCRAPE_DEFAULTS.minDelayMs;
    maxDelayMs = SCRAPE_DEFAULTS.maxDelayMs;
  }
  if (maxDelayMs < minDelayMs) {
    const swap = minDelayMs;
    minDelayMs = maxDelayMs;
    maxDelayMs = swap;
  }

  const maxPagesPerSource = clamp(
    toInt(input.maxPagesPerSource, SCRAPE_DEFAULTS.maxPagesPerSource),
    1,
    5000
  );

  const maxRetries = clamp(toInt(input.maxRetries, SCRAPE_DEFAULTS.maxRetries), 0, 8);

  const globalConcurrency = clamp(
    toInt(input.globalConcurrency, Math.max(concurrency, SCRAPE_DEFAULTS.globalConcurrency)),
    1,
    8
  );

  return {
    pages,
    concurrency,
    minDelayMs,
    maxDelayMs,
    maxPagesPerSource,
    maxRetries,
    globalConcurrency,
    delay: minDelayMs,
    citiesPerRound: clamp(toInt(input.citiesPerRound, SCRAPE_DEFAULTS.citiesPerRound), 1, 10),
    pagesPerCity: pages
  };
}

/** Defaults the frontend can show before a run starts. */
export function publicDefaults() {
  return {
    pages: SCRAPE_DEFAULTS.pages,
    concurrency: SCRAPE_DEFAULTS.concurrency,
    minDelayMs: SCRAPE_DEFAULTS.minDelayMs,
    maxDelayMs: SCRAPE_DEFAULTS.maxDelayMs,
    maxPagesPerSource: SCRAPE_DEFAULTS.maxPagesPerSource,
    maxRetries: SCRAPE_DEFAULTS.maxRetries,
    globalConcurrency: SCRAPE_DEFAULTS.globalConcurrency,
    citiesPerRound: SCRAPE_DEFAULTS.citiesPerRound,
    pagesPerCity: SCRAPE_DEFAULTS.pages
  };
}
