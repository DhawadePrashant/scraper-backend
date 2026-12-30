/**
 * Strategy 0: harvest company names straight out of the XHR/JSON the page
 * fetches. Client-rendered portals (IndiaMART, NoBroker, TradeIndia,
 * MagicBricks) hand their listing data to the browser as JSON, so reading that
 * is far more stable than chasing React class names that change every release.
 */

const NAME_KEYS = /^(company_?name|compname|cmp_?name|c_?name|co_?name|seller_?name|supplier_?name|builder_?name|developer_?name|agent_?name|dealer_?name|firm_?name|org(anisation|anization)?_?name|brand_?name|business_?name|vendor_?name|advertiser_?name|owner_?name|society_?builder|projectBuilder|initial_co_name)$/i;

const PHONE_KEYS = /^(phone|phone_no|mobile|default_mobile|display_original_mobile|telephone|contact|contact_number|mobile_number)$/i;
const EMAIL_KEYS = /^(email|default_email|e_mail|mail)$/i;
const WEB_KEYS = /^(website|web_site|company_website|homepage|site_url)$/i;
const ADDR_KEYS = /^(address|addr|full_address|street|location)$/i;
const CITY_KEYS = /^(city|city_name|addressLocality)$/i;
const URL_KEYS = /^(profile_url|listing_url|prod_url|company_url|url)$/i;

// A bare `name` only counts when the object looks like a business record.
const BUSINESS_SIBLINGS = /^(glusrid|glusr_id|mcatname|mcat_?id|city|address|locality|phone|mobile|contact|rating|reviews?|memberSince|year_?established|gst|profile_?url|listing_?url|agent_?id|builder_?id|dealer_?id|total_?projects|experience)$/i;

function pickKey(node, keys, re) {
  for (const k of keys) {
    const v = node[k];
    if (typeof v === 'string' && v.trim() && re.test(k)) return v.trim();
  }
  return '';
}

function phoneRank(key) {
  if (/display_original_mobile/i.test(key)) return 0;
  if (/default_mobile|mobile/i.test(key)) return 1;
  return 2;
}

export function harvestRecords(root) {
  const found = [];
  const seen = new WeakSet();

  const walk = (node, depth) => {
    if (!node || depth > 12 || typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);

    if (Array.isArray(node)) { node.forEach((n) => walk(n, depth + 1)); return; }

    const keys = Object.keys(node);
    let name = '';
    for (const k of keys) {
      const v = node[k];
      if (typeof v === 'string' && NAME_KEYS.test(k)) { name = v; break; }
    }
    if (!name && typeof node.name === 'string' && keys.some((k) => BUSINESS_SIBLINGS.test(k))) {
      name = node.name;
    }
    if (name) {
      const phones = keys
        .filter((k) => PHONE_KEYS.test(k) && typeof node[k] === 'string')
        .sort((a, b) => phoneRank(a) - phoneRank(b))
        .map((k) => node[k].trim())
        .filter(Boolean);
      found.push({
        name,
        phone: phones[0] || '',
        email: pickKey(node, keys, EMAIL_KEYS),
        website: pickKey(node, keys, WEB_KEYS),
        address: pickKey(node, keys, ADDR_KEYS),
        city: pickKey(node, keys, CITY_KEYS),
        source_url: pickKey(node, keys, URL_KEYS),
        entity_hint: pickKey(node, keys, /^(user_?type|seller_?type|profile_?type|entity_?type|account_?type|business_?type|listing_?type)$/i),
        gst: pickKey(node, keys, /^(gst|gstin|gst_?no|gst_?number)$/i)
      });
    }
    for (const k of keys) walk(node[k], depth + 1);
  };

  walk(root, 0);
  return found;
}

export function harvestJson(root) {
  return harvestRecords(root).map((r) => r.name);
}

/**
 * Attach to a page before navigation. Returns a collector whose .names() gives
 * every company name seen in JSON responses so far.
 */
export function attachNetworkHarvester(page, { maxBodyBytes = 4_000_000 } = {}) {
  const names = [];
  const records = [];
  const pending = [];

  page.on('response', (resp) => {
    const ct = resp.headers()['content-type'] || '';
    if (!/json/i.test(ct)) return;
    const len = Number(resp.headers()['content-length'] || 0);
    if (len && len > maxBodyBytes) return;
    const p = resp.json()
      .then((body) => {
        for (const rec of harvestRecords(body)) {
          names.push(rec.name);
          records.push(rec);
        }
      })
      .catch(() => { /* streamed away, aborted, or not really JSON */ });
    pending.push(p);
  });

  return {
    async names() {
      await Promise.allSettled(pending);
      return [...new Set(names)];
    },
    async records() {
      await Promise.allSettled(pending);
      return records;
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
