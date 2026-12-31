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
  const records = await extractCompanies(page, adapter);
  return records.map((r) => ({ name: r.name, strategy: r.strategy }));
}

/** Company records from the listing page. Missing contact fields stay empty. */
export async function extractCompanies(page, adapter) {
  const selectors = adapter.selectors || [];
  // Some directories glue a designation onto the company name ("CMD, DLF Ltd.").
  // An adapter can hand over regex source strings to scrub before the name is kept.
  const cleanup = (adapter.cleanup || []).map(([pattern, flags, replace]) => ({ pattern, flags, replace }));
  return page.evaluate(({ selectors, noHeuristic, cleanup }) => {
    const out = [];
    const push = (value, strategy, extra = {}) => {
      if (typeof value !== 'string') return;
      let v = value.replace(/\s+/g, ' ').trim();
      for (const c of cleanup) {
        try { v = v.replace(new RegExp(c.pattern, c.flags), c.replace).trim(); } catch { /* bad regex */ }
      }
      if (v.length >= 2 && v.length <= 120) {
        out.push({
          name: v,
          strategy,
          phone: extra.phone || '',
          email: extra.email || '',
          website: extra.website || '',
          address: extra.address || '',
          city: extra.city || '',
          source_url: extra.source_url || '',
          open: !!extra.open,
          open_status: extra.open_status || '',
          locality: extra.locality || '',
          profile_url: extra.profile_url || '',
          gst: extra.gst || '',
          gst_status: extra.gst_status || ''
        });
      }
    };

    const textOf = (node) => {
      if (!node) return '';
      if (typeof node === 'string') return node;
      if (Array.isArray(node)) return node.map(textOf).filter(Boolean).join(', ');
      if (typeof node === 'object') {
        return [node.streetAddress, node.addressLocality, node.addressRegion, node.postalCode]
          .filter(Boolean).join(', ');
      }
      return '';
    };

    const fromCard = (el) => {
      const card = el.closest('article, li, .agent_item, .com_address, [class*="card"], [class*="Card"], [class*="result"], [class*="listing"]') || el.parentElement || el;
      const tel = card.querySelector('a[href^="tel:"]');
      const mail = card.querySelector('a[href^="mailto:"]');
      const web = Array.from(card.querySelectorAll('a[href^="http"]')).map((a) => a.href)
        .find((href) => !/facebook|instagram|justdial|indiamart|sulekha|tradeindia|google|youtube/i.test(href));
      const addr = card.querySelector('[class*="address"], [class*="Address"], ._address, ._fAdre, .ag_location, .location-dc, [itemprop="address"]');
      const tip = card.querySelector('[data-tooltip]');
      const links = Array.from(card.querySelectorAll('a[href]')).map((a) => a.href);
      const profile = links.find((href) => /\/profile\/|exportersindia\.com\/[a-z0-9-]+\/?$|sulekha\.com\/|indiamart\.com\/|nobroker\.in\/.+prjt-/i.test(href)) || '';
      const own = links.find((href) => /^https?:/i.test(href) && !/facebook|instagram|justdial|indiamart|sulekha|tradeindia|google|youtube|exportersindia|realestateindia|nobroker|magicbricks|commonfloor|99acres|housing\.com|squareyards|naredco/i.test(href)) || '';
      const cardText = Array.from(card.childNodes).map((n) => (n.innerText || n.textContent || '').trim()).filter(Boolean).join(' ');
      const open = /(open now|open today|operational|\bopen\b)/i.test(cardText) && !/(permanently closed|struck off|dissolved)/i.test(cardText);
      const gstStatus = /gst\s*(status)?\s*[:\-]?\s*active/i.test(cardText) ? 'Active' : '';
      const address = (tip && tip.getAttribute('data-tooltip')) || (addr ? (addr.getAttribute('data-tooltip') || addr.textContent || '') : '');
      return {
        phone: tel ? (tel.getAttribute('href') || '').replace(/^tel:/i, '') : '',
        email: mail ? (mail.getAttribute('href') || '').replace(/^mailto:/i, '').split('?')[0] : '',
        website: own || (web && !/exportersindia|realestateindia|nobroker|magicbricks|commonfloor|sulekha|indiamart/i.test(web) ? web : ''),
        address: String(address || '').replace(/\s+/g, ' ').trim(),
        locality: address ? String(address).replace(/\s+/g, ' ').trim() : '',
        source_url: profile || (el.closest('a')?.href) || '',
        profile_url: profile,
        open,
        open_status: open ? 'Open' : '',
        gst_status: gstStatus
      };
    };

    /* ---------- 1. JSON-LD ---------- */
    const WANTED = /RealEstateAgent|LocalBusiness|Organization|Corporation|HomeAndConstructionBusiness|GeneralContractor|ProfessionalService|Store/i;
    const walk = (node, depth = 0) => {
      if (!node || depth > 8) return;
      if (Array.isArray(node)) return node.forEach((n) => walk(n, depth + 1));
      if (typeof node !== 'object') return;
      const type = Array.isArray(node['@type']) ? node['@type'].join(' ') : node['@type'];
      if (type && WANTED.test(type) && node.name) {
        push(node.name, 'jsonld', {
          phone: node.telephone || node.phone || '',
          email: node.email || '',
          website: node.url || node.website || '',
          address: textOf(node.address),
          city: node.address?.addressLocality || '',
          source_url: node.url || ''
        });
      }
      if (node.seller?.name) push(node.seller.name, 'jsonld', { phone: node.seller.telephone || '', website: node.seller.url || '' });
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
      push(el.getAttribute('content') || el.textContent, 'microdata', fromCard(el));
    }

    /* ---------- 3. Site selectors ---------- */
    for (const sel of selectors) {
      let nodes = [];
      try { nodes = Array.from(document.querySelectorAll(sel)); } catch { continue; }
      for (const el of nodes) {
        push(el.getAttribute('title') || el.getAttribute('aria-label') || el.textContent, 'selector', fromCard(el));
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
        if (t) push(t.getAttribute('title') || t.textContent, 'heuristic', fromCard(t));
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
