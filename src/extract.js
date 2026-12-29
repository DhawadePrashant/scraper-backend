/**
 * Generic company-name extraction.
 *
 * Four strategies are run in order and their results merged, so a selector
 * change on one portal does not take the whole run down:
 *   1. JSON-LD structured data   (most stable - survives CSS redesigns)
 *   2. Microdata itemprop=name
 *   3. Site-specific CSS selectors (fastest / cleanest when they match)
 *   4. Card heuristic            (last-resort fallback)
 */

export async function extractNames(page, adapter) {
  const selectors = adapter.selectors || [];
  // Some directories glue a designation onto the company name ("CMD, DLF Ltd.").
  // An adapter can hand over regex source strings to scrub before the name is kept.
  const cleanup = (adapter.cleanup || []).map(([pattern, flags, replace]) => ({ pattern, flags, replace }));
  return page.evaluate(({ selectors, noHeuristic, cleanup }) => {
    const out = [];
    const push = (value, strategy) => {
      if (typeof value !== 'string') return;
      let v = value.replace(/\s+/g, ' ').trim();
      for (const c of cleanup) {
        try { v = v.replace(new RegExp(c.pattern, c.flags), c.replace).trim(); } catch { /* bad regex */ }
      }
      if (v.length >= 2 && v.length <= 120) out.push({ name: v, strategy });
    };

    /* ---------- 1. JSON-LD ---------- */
    const WANTED = /RealEstateAgent|LocalBusiness|Organization|Corporation|HomeAndConstructionBusiness|GeneralContractor|ProfessionalService|Store/i;
    const walk = (node, depth = 0) => {
      if (!node || depth > 8) return;
      if (Array.isArray(node)) return node.forEach((n) => walk(n, depth + 1));
      if (typeof node !== 'object') return;
      const type = Array.isArray(node['@type']) ? node['@type'].join(' ') : node['@type'];
      if (type && WANTED.test(type) && node.name) push(node.name, 'jsonld');
      if (node.seller?.name) push(node.seller.name, 'jsonld');
      if (node.brand?.name) push(node.brand.name, 'jsonld');
      if (node.provider?.name) push(node.provider.name, 'jsonld');
      for (const k of Object.keys(node)) {
        if (k === '@type') continue;
        walk(node[k], depth + 1);
      }
    };
    for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
      try { walk(JSON.parse(s.textContent)); } catch { /* malformed ld+json */ }
    }

    /* ---------- 2. Microdata ---------- */
    for (const el of document.querySelectorAll('[itemtype*="LocalBusiness"] [itemprop="name"], [itemtype*="Organization"] [itemprop="name"], [itemtype*="RealEstateAgent"] [itemprop="name"]')) {
      push(el.getAttribute('content') || el.textContent, 'microdata');
    }

    /* ---------- 3. Site selectors ---------- */
    for (const sel of selectors) {
      let nodes = [];
      try { nodes = Array.from(document.querySelectorAll(sel)); } catch { continue; }
      for (const el of nodes) {
        push(el.getAttribute('title') || el.getAttribute('aria-label') || el.textContent, 'selector');
      }
    }

    /* ---------- 4. Card heuristic ---------- */
    if (out.length < 5 && !noHeuristic) {
      const CARD = /card|listing|result|tile|srp|company|agent|dealer|builder|seller|vendor|profile|store|comp[-_]?name/i;
      const cards = Array.from(document.querySelectorAll('li,div,article,section'))
        .filter((el) => CARD.test(el.className || '') && el.children.length)
        .slice(0, 400);
      for (const card of cards) {
        const t = card.querySelector('h1,h2,h3,h4,a[title],span[title],a');
        if (t) push(t.getAttribute('title') || t.textContent, 'heuristic');
      }
    }

    return out;
  }, { selectors, noHeuristic: !!adapter.noHeuristic, cleanup });
}

/** Grab total-results text so we know how deep pagination can go. */
export async function readResultCount(page) {
  return page.evaluate(() => {
    const m = document.body.innerText.match(/([\d,]{2,})\s*(?:\+\s*)?(?:results?|listings?|companies|dealers?|agents?|suppliers?|builders?)/i);
    return m ? Number(m[1].replace(/,/g, '')) : null;
  }).catch(() => null);
}
