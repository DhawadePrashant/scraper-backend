/**
 * Strategy 0: harvest company names straight out of the XHR/JSON the page
 * fetches. Client-rendered portals (IndiaMART, NoBroker, TradeIndia,
 * MagicBricks) hand their listing data to the browser as JSON, so reading that
 * is far more stable than chasing React class names that change every release.
 */

const NAME_KEYS = /^(company_?name|compname|cmp_?name|c_?name|seller_?name|supplier_?name|builder_?name|developer_?name|agent_?name|dealer_?name|firm_?name|org(anisation|anization)?_?name|brand_?name|business_?name|vendor_?name|advertiser_?name|owner_?name|society_?builder|projectBuilder)$/i;

// A bare `name` only counts when the object looks like a business record.
const BUSINESS_SIBLINGS = /^(glusrid|glusr_id|mcatname|mcat_?id|city|address|locality|phone|mobile|contact|rating|reviews?|memberSince|year_?established|gst|profile_?url|listing_?url|agent_?id|builder_?id|dealer_?id|total_?projects|experience)$/i;

export function harvestJson(root) {
  const found = [];
  const seen = new WeakSet();

  const walk = (node, depth) => {
    if (!node || depth > 12 || typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);

    if (Array.isArray(node)) { node.forEach((n) => walk(n, depth + 1)); return; }

    const keys = Object.keys(node);
    for (const k of keys) {
      const v = node[k];
      if (typeof v === 'string' && NAME_KEYS.test(k)) found.push(v);
    }
    if (typeof node.name === 'string' && keys.some((k) => BUSINESS_SIBLINGS.test(k))) {
      found.push(node.name);
    }
    for (const k of keys) walk(node[k], depth + 1);
  };

  walk(root, 0);
  return found;
}

/**
 * Attach to a page before navigation. Returns a collector whose .names() gives
 * every company name seen in JSON responses so far.
 */
export function attachNetworkHarvester(page, { maxBodyBytes = 4_000_000 } = {}) {
  const names = [];
  const pending = [];

  page.on('response', (resp) => {
    const ct = resp.headers()['content-type'] || '';
    if (!/json/i.test(ct)) return;
    const len = Number(resp.headers()['content-length'] || 0);
    if (len && len > maxBodyBytes) return;
    const p = resp.json()
      .then((body) => { for (const n of harvestJson(body)) names.push(n); })
      .catch(() => { /* streamed away, aborted, or not really JSON */ });
    pending.push(p);
  });

  return {
    async names() {
      await Promise.allSettled(pending);
      return [...new Set(names)];
    }
  };
}

/** Also mine any inline state blob the server embedded in the HTML. */
export async function harvestInlineState(page) {
  return page.evaluate(() => {
    const out = [];
    const blobs = [];
    for (const key of ['__NEXT_DATA__', '__NUXT__', '__INITIAL_STATE__', '__APOLLO_STATE__', '__PRELOADED_STATE__']) {
      if (window[key]) blobs.push(window[key]);
    }
    for (const s of document.querySelectorAll('script:not([src])')) {
      const t = s.textContent || '';
      if (t.length < 80 || t.length > 2_000_000) continue;
      const m = t.match(/(?:__NEXT_DATA__|__INITIAL_STATE__|__PRELOADED_STATE__|window\.__NUXT__)\s*=\s*(\{[\s\S]*?\})\s*[;<]/);
      if (m) { try { blobs.push(JSON.parse(m[1])); } catch { /* not plain JSON */ } }
      if (s.type === 'application/json' && t.trim().startsWith('{')) {
        try { blobs.push(JSON.parse(t)); } catch { /* ignore */ }
      }
    }
    return blobs;
  }).catch(() => []);
}
