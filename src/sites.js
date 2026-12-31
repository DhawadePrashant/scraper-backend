/**
 * Site adapters.
 *
 * `urls` is an ORDERED list of candidate URL builders per category. The engine
 * tries candidate 1; if it yields no names (URL moved / 404 / blocked) it falls
 * through to the next. Edit selectors here when a portal redesigns - nothing
 * else in the codebase needs to change.
 */

const titleCity = (slug) => slug.split('-').map((w) => w[0].toUpperCase() + w.slice(1)).join('-');
const plusCity = (name) => encodeURIComponent(name);

export const SITES = {
  /* ============================ PROPERTY PORTALS ============================ */

  '99acres': {
    label: '99acres',
    readySelector: "[class*=\"Card\"], [class*=\"card\"], [class*=\"tuple\"]",
    kind: 'portal',
    waitFor: 'domcontentloaded',
    scroll: true,
    selectors: [
      '[class*="agentCard"] [class*="name"]',
      '[class*="dealer"] [class*="name"]',
      '[class*="builderCard"] a',
      'a[class*="companyName"]',
      '.srpTuple__agentName',
      '[data-label="AGENT_NAME"]'
    ],
    categories: {
      agents: [
        (c, p) => `https://www.99acres.com/real-estate-agents-in-${c.slug}-ffid${p > 1 ? `?page=${p}` : ''}`,
        (c, p) => `https://www.99acres.com/property-dealers-in-${c.slug}${p > 1 ? `?page=${p}` : ''}`
      ],
      builders: [
        (c, p) => `https://www.99acres.com/real-estate-builders-in-${c.slug}-ffid${p > 1 ? `?page=${p}` : ''}`,
        (c, p) => `https://www.99acres.com/${c.slug}-builders${p > 1 ? `?page=${p}` : ''}`
      ]
    }
  },

  magicbricks: {
    label: 'MagicBricks',
    readySelector: "[class*=\"mb-srp\"], [class*=\"agent\"], [class*=\"dealer\"], [class*=\"card\"]",
    kind: 'portal',
    waitFor: 'domcontentloaded',
    scroll: true,
    selectors: [
      '.agentCard__name', '.m-agent-card__name',
      '[class*="agent"] [class*="name"]',
      '[class*="dealer"] [class*="name"]',
      '[class*="builder"] [class*="name"]',
      'a[class*="agentName"]', '.mb-srp__card__agent--name'
    ],
    categories: {
      agents: [
        (c, p) => `https://www.magicbricks.com/property-for-sale/residential-real-estate?cityName=${encodeURIComponent(c.name)}${p > 1 ? `&page=${p}` : ''}`,
        (c, p) => `https://www.magicbricks.com/flats-in-${c.slug}-for-sale-pppfs${p > 1 ? `?page=${p}` : ''}`,
        (c, p) => `https://www.magicbricks.com/property-dealers-in-${c.slug}${p > 1 ? `?page=${p}` : ''}`
      ],
      builders: [
        (c, p) => `https://www.magicbricks.com/property-developers-in-${c.slug}${p > 1 ? `?page=${p}` : ''}`,
        (c, p) => `https://www.magicbricks.com/builders-in-${c.slug}${p > 1 ? `?page=${p}` : ''}`,
        (c, p) => `https://www.magicbricks.com/new-projects-${c.slug}${p > 1 ? `?page=${p}` : ''}`
      ]
    }
  },

  housing: {
    label: 'Housing.com',
    readySelector: "[class*=\"Card\"], [class*=\"card\"], article",
    kind: 'portal',
    waitFor: 'domcontentloaded',
    scroll: true,
    selectors: [
      '[data-q="agent-name"]', '[class*="AgentCard"] [class*="name"]',
      '[class*="dealer"] h2', '[class*="developer"] h2',
      'a[href*="/agent/"]', 'a[href*="/developer/"]', 'a[href*="/builders/"]'
    ],
    categories: {
      agents: [
        (c, p) => `https://housing.com/real-estate-agents-in-${c.slug}${p > 1 ? `?page=${p}` : ''}`,
        (c, p) => `https://housing.com/in/buy/dealers/${c.slug}${p > 1 ? `?page=${p}` : ''}`
      ],
      builders: [
        (c, p) => `https://housing.com/in/buy/developers/${c.slug}${p > 1 ? `?page=${p}` : ''}`,
        (c, p) => `https://housing.com/builders-in-${c.slug}${p > 1 ? `?page=${p}` : ''}`
      ]
    }
  },

  squareyards: {
    label: 'SquareYards',
    readySelector: "[class*=\"card\"], [class*=\"Card\"], [class*=\"tile\"]",
    kind: 'portal',
    waitFor: 'domcontentloaded',
    scroll: true,
    selectors: [
      '[class*="agent"] [class*="name"]', '[class*="developer"] [class*="title"]',
      '[class*="builder"] h3', 'a[href*="/developer/"]', 'a[href*="/builder/"]',
      '.npCardTitle', '.agentName'
    ],
    categories: {
      agents: [
        (c, p) => `https://www.squareyards.com/real-estate-agents-in-${c.slug}${p > 1 ? `?page=${p}` : ''}`,
        (c, p) => `https://www.squareyards.com/${c.slug}-real-estate-agents${p > 1 ? `?page=${p}` : ''}`
      ],
      builders: [
        (c, p) => `https://www.squareyards.com/${c.slug}-real-estate-developers${p > 1 ? `?page=${p}` : ''}`,
        (c, p) => `https://www.squareyards.com/builders-in-${c.slug}${p > 1 ? `?page=${p}` : ''}`
      ]
    }
  },

  commonfloor: {
    label: 'CommonFloor',
    readySelector: "[class*=\"snb\"], [class*=\"card\"], [class*=\"builder\"]",
    kind: 'portal',
    waitFor: 'domcontentloaded',
    scroll: true,
    selectors: [
      '[class*="agent"] [class*="name"]', '.builder-name', '.bl-name',
      'a[href*="/builders/"]', 'a[href*="/agent/"]', '.snb-tuple-agent-name'
    ],
    categories: {
      agents: [
        (c, p) => `https://www.commonfloor.com/${c.slug}-property/agents${p > 1 ? `?page=${p}` : ''}`,
        (c, p) => `https://www.commonfloor.com/${c.slug}-real-estate-agents${p > 1 ? `?page=${p}` : ''}`,
        (c, p) => `https://www.commonfloor.com/property-dealers-in-${c.slug}${p > 1 ? `?page=${p}` : ''}`
      ],
      builders: [
        (c, p) => `https://www.commonfloor.com/builders/${c.slug}${p > 1 ? `?page=${p}` : ''}`,
        (c, p) => `https://www.commonfloor.com/${c.slug}-builders${p > 1 ? `?page=${p}` : ''}`
      ]
    }
  },

  nobroker: {
    label: 'NoBroker',
    readySelector: "[class*=\"card\"], [class*=\"Card\"], [class*=\"project\"]",
    kind: 'portal',
    note: 'NoBroker bans brokers, so only builder/developer names (via new projects) are available.',
    waitFor: 'domcontentloaded',
    scroll: true,
    selectors: [
      'h2[id^="project-title-"] + p',
      '[class*="builder"] [class*="name"]', '[class*="developer"]',
      'a[href*="/builder"]', '[class*="projectCard"] [class*="builder"]'
    ],
    categories: {
      builders: [
        (c, p) => (p > 1
          ? `https://www.nobroker.in/new-projects-in-${c.slug}-page-${p}`
          : `https://www.nobroker.in/new-projects-in-${c.slug}`),
        (c, p) => (p > 1
          ? `https://www.nobroker.in/new-projects-in-${c.slug}-mumbai-page-${p}`
          : `https://www.nobroker.in/new-projects-in-${c.slug}-mumbai`),
        (c, p) => `https://www.nobroker.in/builders-in-${c.slug}${p > 1 ? `?page=${p}` : ''}`
      ]
    }
  },

  /* ========================= BUSINESS DIRECTORIES ========================= */

  justdial: {
    label: 'Justdial',
    readySelector: ".resultbox, .resultbox_info, [class*=\"resultbox\"]",
    kind: 'directory',
    waitFor: 'domcontentloaded',
    http1: true,
    scroll: true,
    scrollRounds: 25,
    selectors: [
      '.resultbox_title_anchor', '.store-name', '.lng_cont_name',
      '[class*="jcn"] a', 'h3[class*="title"] span', '.resultbox_title_anchorbox'
    ],
    categories: {
      agents:   [(c, p) => `https://www.justdial.com/${titleCity(c.slug)}/Real-Estate-Agents${p > 1 ? `/page-${p}` : ''}`],
      builders: [(c, p) => `https://www.justdial.com/${titleCity(c.slug)}/Builders-And-Developers${p > 1 ? `/page-${p}` : ''}`],
      dealers:  [(c, p) => `https://www.justdial.com/${titleCity(c.slug)}/Property-Dealers${p > 1 ? `/page-${p}` : ''}`]
    }
  },

  sulekha: {
    label: 'Sulekha',
    readySelector: ".bussiness-name, .business-name, [class*=\"listing\"]",
    kind: 'directory',
    waitFor: 'domcontentloaded',
    scroll: true,
    selectors: [
      '.bussiness-name', '.business-name', '[class*="vendor"] h2',
      'h2 a[href*="sulekha"]', '[class*="listing"] h2', '.lst-name'
    ],
    categories: {
      agents:   [(c, p) => `https://www.sulekha.com/real-estate-agents/${c.slug}${p > 1 ? `?page=${p}` : ''}`],
      builders: [(c, p) => `https://www.sulekha.com/builders-developers/${c.slug}${p > 1 ? `?page=${p}` : ''}`],
      dealers:  [(c, p) => `https://www.sulekha.com/property-dealers/${c.slug}${p > 1 ? `?page=${p}` : ''}`]
    }
  },

  indiamart: {
    label: 'IndiaMART',
    readySelector: '.lst, .card, .prd-info, [class*="listingCard"], .companyname, .lcname',
    kind: 'directory',
    waitFor: 'domcontentloaded',
    scroll: true,
    scrollRounds: 20,
    noHeuristic: true,          // its "popular searches" widget pollutes the heuristic
    selectors: [
      '.companyname a', '.lcname a', '.cmp a', '[class*="compName"]',
      '.sup_name', '.lst-cmp-name', '.cmpnm', '.lcname'
    ],
    categories: {
      agents: [
        (c, p) => `https://dir.indiamart.com/${c.slug}/real-estate-agent.html${p > 1 ? `?pg=${p}` : ''}`,
        (c, p) => `https://dir.indiamart.com/impcat/real-estate-agent.html?cq=${plusCity(c.name)}${p > 1 ? `&pg=${p}` : ''}`
      ],
      dealers: [
        (c, p) => `https://dir.indiamart.com/${c.slug}/property-dealers.html${p > 1 ? `?pg=${p}` : ''}`,
        (c, p) => `https://dir.indiamart.com/impcat/property-dealers.html?cq=${plusCity(c.name)}${p > 1 ? `&pg=${p}` : ''}`
      ],
      builders: [
        (c, p) => `https://dir.indiamart.com/${c.slug}/builders-developers.html${p > 1 ? `?pg=${p}` : ''}`,
        (c, p) => `https://dir.indiamart.com/search.mp?ss=builders+and+developers&cq=${plusCity(c.name)}${p > 1 ? `&pg=${p}` : ''}`
      ],
      services: [
        (c, p) => `https://dir.indiamart.com/${c.slug}/real-estate-services.html${p > 1 ? `?pg=${p}` : ''}`
      ]
    }
  },

  tradeindia: {
    label: 'TradeIndia',
    readySelector: "[class*=\"card\"], [class*=\"product\"], .cmp-name",
    kind: 'directory',
    waitFor: 'networkidle',
    waitAfter: 2500,
    scroll: true,
    selectors: [
      '.cmp-name', '.company-name', '[class*="companyName"]',
      '[class*="supplier"] h3', 'a[href*="/seller/"]', '.sup-name',
      'a[href*="tradeindia.com/"][href$="/"]'
    ],
    categories: {
      agents: [
        (c, p) => `https://www.tradeindia.com/search.html?keyword=real%20estate%20agent&city=${plusCity(c.name)}${p > 1 ? `&page=${p}` : ''}`,
        (c, p) => `https://www.tradeindia.com/search.html?keyword=property%20dealer&city=${plusCity(c.name)}${p > 1 ? `&page=${p}` : ''}`
      ],
      dealers: [
        (c, p) => `https://www.tradeindia.com/search.html?keyword=property%20dealer&city=${plusCity(c.name)}${p > 1 ? `&page=${p}` : ''}`
      ],
      builders: [
        (c, p) => `https://www.tradeindia.com/search.html?keyword=builders%20and%20developers&city=${plusCity(c.name)}${p > 1 ? `&page=${p}` : ''}`
      ]
    }
  },

  /* --------------------- NEW: added for wider coverage --------------------- */

  realestateindia: {
    label: 'RealEstateIndia',
    readySelector: '.ag_name, .agent_item, [class*="agent_"]',
    kind: 'directory',
    waitFor: 'domcontentloaded',
    scroll: true,
    // .ag_name's <a> carries a title like "Foo Realty in Kharadi, Pune"; the
    // inner <h2> holds the bare company name, so target that and nothing else.
    selectors: ['.ag_name h2'],
    noHeuristic: true,
    categories: {
      agents:   [(c, p) => `https://www.realestateindia.com/agents-brokers-in-${c.slug}.htm${p > 1 ? `?page=${p}` : ''}`],
      builders: [(c, p) => `https://www.realestateindia.com/builders-developers-in-${c.slug}.htm${p > 1 ? `?page=${p}` : ''}`]
    }
  },

  exportersindia: {
    label: 'ExportersIndia',
    readySelector: 'a.com_nam, h3._company',
    kind: 'directory',
    waitFor: 'domcontentloaded',
    scroll: true,
    selectors: ['a.com_nam'],
    noHeuristic: true,          // its related-category rail pollutes the heuristic
    categories: {
      // City pages are single-page (~40 firms); the national list paginates
      // with a -N suffix, so page 2+ falls through to that.
      agents: [
        (c, p) => (p > 1
          ? `https://www.exportersindia.com/indian-suppliers/real-estate-agents-${p}.htm`
          : `https://www.exportersindia.com/${c.slug}/real-estate-agents.htm`)
      ],
      builders: [
        (c, p) => (p > 1
          ? `https://www.exportersindia.com/indian-suppliers/property-dealers-${p}.htm`
          : `https://www.exportersindia.com/${c.slug}/builders.htm`)
      ]
    }
  },

  naredco: {
    label: 'NAREDCO (members)',
    readySelector: '.nar-team-member-box-content, .title-desc',
    kind: 'directory',
    national: true,             // one national members page - city is irrelevant
    note: 'Official National Real Estate Development Council member roll; the company sits in the designation line, so titles are scrubbed off.',
    waitFor: 'domcontentloaded',
    scroll: true,
    scrollRounds: 15,
    selectors: ['.title-desc'],
    noHeuristic: true,
    cleanup: [
      // "Group Executive Director - Corporate Affairs,DLF Ltd." -> "DLF Ltd."
      ['^(?:[^,]{0,70}?(?:CMD|CEO|MD|Chairman|Chairperson|Managing Director|Director|Partner|Promoter|Proprietor|President|Executive|Authoris(?:ed|zed) Signatory|Secretary|Treasurer|Founder|Owner|Convenor|Trustee)[^,]{0,70}?,)\\s*', 'i', ''],
      // Same thing without the comma: "Authorised SignatoryBamboo Hotel..."
      ['^(?:Authoris(?:ed|zed) Signatory|Managing Director|Chairman|Director|Partner|Proprietor|CMD|CEO|MD)(?=[A-Z])', '', ''],
      // A <br> inside the name glues "&" to the next word.
      ['&(?=[A-Z][a-z])', 'g', '& '],
      // ...and glues whole words: "Alpha Corp DevelopmentPrivate Limited".
      ['([a-z])(?=(?:Private|Pvt|Limited|Ltd|Infra\\w*|Developers?|Builders?|Realty|Realtors?|Properties|Projects|Group|Associates|Promoters?|Constructions?|Estates?|Housing|Enterprises?)\\b)', 'g', '$1 '],
      ['([a-z])\\(', 'g', '$1 (']
    ],
    categories: {
      builders: [() => 'https://naredco.in/members']
    }
  }
};

export const SITE_IDS = Object.keys(SITES);
export const PORTALS = SITE_IDS.filter((k) => SITES[k].kind === 'portal');
export const DIRECTORIES = SITE_IDS.filter((k) => SITES[k].kind === 'directory');

export function resolveSites(arg) {
  if (!arg || arg === 'all') return SITE_IDS;
  if (arg === 'portals') return PORTALS;
  if (arg === 'directories') return DIRECTORIES;
  const want = arg.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const unknown = want.filter((w) => !SITE_IDS.includes(w));
  if (unknown.length) throw new Error(`Unknown site(s): ${unknown.join(', ')}. Valid: ${SITE_IDS.join(', ')}`);
  return want;
}
