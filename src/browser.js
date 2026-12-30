import { chromium } from 'playwright';

const UA_POOL = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
];

export const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const jitter = (ms, pct = 0.4) =>
  sleep(Math.round(ms * (1 - pct + Math.random() * pct * 2)));

export async function launchBrowser({ headful = false, proxy = null } = {}) {
  return chromium.launch({
    headless: !headful,
    proxy: proxy ? { server: proxy } : undefined,
    args: [
      '--disable-blink-features=AutomationControlled',
      '--disable-dev-shm-usage',
      '--no-sandbox',
      '--disable-gpu',
      '--lang=en-IN,en-US,en',
      // Justdial has been failing with ERR_HTTP2_PROTOCOL_ERROR. HTTP/1.1 is a
      // protocol fallback, not a bot-protection bypass.
      '--disable-http2'
    ]
  });
}

export async function newContext(browser, { blockAssets = true } = {}) {
  const ctx = await browser.newContext({
    userAgent: pick(UA_POOL),
    locale: 'en-IN',
    timezoneId: 'Asia/Kolkata',
    viewport: { width: 1366, height: 820 },
    deviceScaleFactor: 1,
    extraHTTPHeaders: {
      'Accept-Language': 'en-IN,en-US;q=0.9,en;q=0.8',
      'Upgrade-Insecure-Requests': '1'
    }
  });

  // Reduce the obvious automation fingerprints.
  await ctx.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    Object.defineProperty(navigator, 'languages', { get: () => ['en-IN', 'en-US', 'en'] });
    Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
    window.chrome = window.chrome || { runtime: {} };
    const origQuery = window.navigator.permissions?.query;
    if (origQuery) {
      window.navigator.permissions.query = (p) =>
        p.name === 'notifications'
          ? Promise.resolve({ state: Notification.permission })
          : origQuery(p);
    }
  });

  if (blockAssets) {
    // Images / fonts / media / trackers are useless for name extraction and
    // are the single biggest speed win on these listing pages.
    await ctx.route('**/*', (route) => {
      const t = route.request().resourceType();
      const url = route.request().url();
      if (t === 'image' || t === 'media' || t === 'font') return route.abort();
      if (/googletagmanager|google-analytics|doubleclick|facebook\.net|hotjar|clarity\.ms|moengage|clevertap|segment\.io|mixpanel/i.test(url))
        return route.abort();
      return route.continue();
    });
  }
  return ctx;
}

/** Scroll to the bottom to trigger lazy-loaded listing cards. */
export async function autoScroll(page, { rounds = 12, step = 1200, pause = 450 } = {}) {
  let lastHeight = 0;
  for (let i = 0; i < rounds; i++) {
    const h = await page.evaluate((s) => {
      window.scrollBy(0, s);
      return document.body.scrollHeight;
    }, step).catch(() => 0);
    await sleep(pause);
    if (h && h === lastHeight && i > 2) break;
    lastHeight = h;
  }
}

/** Close the cookie / login / app-install overlays these portals throw up. */
export async function dismissPopups(page) {
  const texts = ['Accept', 'I Accept', 'Allow', 'Got it', 'OK', 'Continue', 'Maybe later', 'Not now', 'Skip', 'Close'];
  for (const t of texts) {
    const btn = page.getByRole('button', { name: new RegExp(`^\\s*${t}\\s*$`, 'i') }).first();
    try {
      if (await btn.isVisible({ timeout: 300 })) await btn.click({ timeout: 800 });
    } catch { /* not present */ }
  }
  for (const sel of ['[class*="close" i]', '[aria-label*="close" i]', '.modal [class*="cross" i]']) {
    try {
      const el = page.locator(sel).first();
      if (await el.isVisible({ timeout: 200 })) await el.click({ timeout: 600 });
    } catch { /* ignore */ }
  }
  await page.keyboard.press('Escape').catch(() => {});
}
