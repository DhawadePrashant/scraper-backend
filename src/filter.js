/** Cleaning + relevance gating for scraped company names. */
import { classifyLead } from './classify.js';

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' '
};

export function decodeHtmlEntities(value) {
  return String(value || '')
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (all, body) => {
      if (body[0] === '#') {
        const hex = body[1] === 'x' || body[1] === 'X';
        const code = parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10);
        return Number.isFinite(code) ? String.fromCharCode(code) : all;
      }
      return NAMED_ENTITIES[body.toLowerCase()] ?? all;
    });
}

// Words that mark a string as a real-estate business name.
export const RE_KEYWORDS = [
  'realty','realtors','realtor','real estate','realestate','estates','estate',
  'property','properties','propertie','propmart','proptech',
  'builder','builders','buildcon','buildtech','buildwell','building',
  'developer','developers','devcon','infra','infratech','infrastructure',
  'housing','homes','home','abode','residency','residencies','residence',
  'construction','constructions','constru','nirman','nirmaan','grih','griha',
  'land','lands','plot','plots','township','colonizer','colonisers','colonizers',
  'projects','project','ventures','venture','enclave','heights','habitat',
  'space','spaces','spacez','shelter','shelters','dwell','dwelling','accommodation',
  'brokers','broker','brokerage','consultant','consultants','consultancy','associates',
  'reality','buildhome','homz','ghar','makaan','sqft','square feet','acres'
];

// Strings that are page furniture, not companies.
const JUNK_PATTERNS = [
  /^(home|login|sign ?in|sign ?up|register|menu|search|filter|sort|share|save|view|more|next|prev|previous|back|close|ok|yes|no|submit|cancel|download|app|help|contact us|about us|careers|blog|news|faq|terms|privacy|sitemap|advertise|post property|post free ad|free listing|get quote|send enquiry|enquire now|call now|whatsapp|view number|show number|verified|sponsored|featured|premium|top rated|popular|trending|new|rating|reviews?|years? in business|gst|email|phone|address|map|directions|price|budget|bhk|sq ?ft|ready to move|under construction|resale|rent|buy|sell|lease|pg|coworking|commercial|residential|all|others?|categories|locality|city|state|india)$/i,
  /^(real estate (agents?|dealers?|brokers?|consultants?|companies|developers?|builders?)( in| near)?.*)$/i,
  /^(top|best|list of|find|search)\b.{0,60}(in|near)\b/i,
  /^\d+[\d,.\s]*$/,                      // pure numbers
  /^[^a-zA-Z]+$/,                        // no letters at all
  /^(\+?\d[\d\s\-()]{6,})$/,             // phone numbers
  /@/,                                   // emails
  /^https?:/i,
  /(click here|read more|show more|load more|view all|see all)/i,
  /^(₹|rs\.?|inr)\s*[\d.,]/i,
  /^\d+(\.\d)?\s*(star|★|\/5)/i,
  // Portal self-references scraped out of their own page chrome.
  /^(99 ?acres|magic ?bricks|housing(\.com)?|square ?yards|common ?floor|no ?broker|just ?dial|sulekha(\.com)?|india ?mart|trade ?india)\b/i,
  // Internal desks and roles, not companies (CommonFloor cards expose these).
  /^(marketing|sales|support|admin|customer ?(care|support)|enquiry|enquiries|contact|builder|developer|owner|agent|dealer|broker|relationship)\s+(team|desk|dept|department|executive|manager|office)$/i,
  /^(browse|view|explore|popular|related|similar|top|other|recommended)\s/i,
  /^(suppliers?|sellers?|manufacturers?|exporters?|wholesalers?|distributors?|dealers?|traders?|service providers?)$/i,
  /\b(near me|in india|price list|contact (number|details)|get (best )?price)\b/i
];

// Industries that are definitely NOT real estate. Directory pages (IndiaMART,
// TradeIndia) surround their listings with cross-sell widgets from other
// categories, and those leak into any DOM-shaped extraction.
const OFF_INDUSTRY = /\b(t-?shirts?|garments?|apparel|textiles?|fabric|saree|footwear|jewell?ery|cosmetics?|pharma|medicines?|surgical|hospital|machinery|machine tools?|pumps?|motors?|bearings?|valves?|compressors?|generators?|transformers?|cables?|wires?|electronics?|mobile phones?|laptops?|computers?|printers?|chemicals?|fertili[sz]ers?|pesticides?|plastics?|polymers?|packaging|paper|printing press|furniture|plywood|sanitary ?ware|tiles?|marble|granite|cement bricks?|steel pipes?|scrap|agro|rice|spices?|tea|coffee|dairy|bakery|restaurants?|catering|travel|tours?|taxi|courier|logistics|freight|insurance|loans?|banking|coaching|tuition|school|college|university|software developers?|web design|digital marketing|seo services?|manpower|security guards?|housekeeping|pest control|solar panels?|led lights?|cctv|air conditioners?|refrigerat)/i;

const TRAILING_NOISE = [
  /\s*[-–|,]\s*(99acres|magicbricks|housing\.com|squareyards|square yards|commonfloor|nobroker|justdial|just dial|sulekha|indiamart|india mart|tradeindia|trade india).*$/i,
  /\s*\(\s*verified\s*\)\s*$/i,
  /\s*\b(verified|sponsored|featured|premium member|trusted seller|gst verified|response rate.*|member since.*)\b\s*$/i,
  /\s*\d+(\.\d)?\s*(★|star[s]?|\/\s*5)\s*$/i,
  /\s*\(\s*\d+\s*(reviews?|ratings?|properties|listings?)\s*\)\s*$/i,
  /\s*\|\s*$/
];

export function cleanName(raw) {
  if (!raw) return '';
  let s = decodeHtmlEntities(String(raw))
    .replace(/[\u200B-\u200D\uFEFF]/g, '')   // zero-width chars
    .replace(/\s+/g, ' ')
    .trim();

  s = s.replace(/^\s*\d{1,3}\s*[.)\-]\s+/, '');      // "12. Acme Realty"
  s = s.replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, '');
  s = s.replace(/^[\s,;:|]+|[\s,;:|]+$/g, '');
  for (const re of TRAILING_NOISE) s = s.replace(re, '').trim();
  s = s.replace(/\s*[-–,|]\s*$/, '').trim();

  // Collapse ALL CAPS of 4+ words into Title Case for readability, keep acronyms.
  if (s.length > 6 && s === s.toUpperCase() && /[A-Z]{3,}/.test(s)) {
    s = s.toLowerCase().replace(/\b([a-z])/g, (m, c) => c.toUpperCase());
  }
  return s.trim();
}

export function isOffIndustry(name) {
  return OFF_INDUSTRY.test(name) && !isRealEstateName(name);
}

export function isJunk(name) {
  if (!name || name.length < 3 || name.length > 100) return true;
  const letters = (name.match(/[a-zA-Z]/g) || []).length;
  if (letters < 3) return true;
  if (name.split(/\s+/).length > 12) return true;              // sentence, not a name
  if (/[.!?]$/.test(name) && name.split(/\s+/).length > 6) return true;
  if (isOffIndustry(name)) return true;
  return JUNK_PATTERNS.some((re) => re.test(name));
}

export function isRealEstateName(name) {
  const l = ' ' + name.toLowerCase() + ' ';
  return RE_KEYWORDS.some((k) => l.includes(k));
}

/** Dedupe key: case/punctuation/suffix insensitive. */
export function dedupeKey(name) {
  return name
    .toLowerCase()
    .replace(/\b(pvt|private|ltd|limited|llp|inc|co|company|and|&|the)\b/g, '')
    .replace(/[^a-z0-9]/g, '');
}

/**
 * @param {boolean} strict  require a real-estate keyword in the name itself.
 *                          Off by default: every URL we scrape is already a
 *                          real-estate category page, so "Sharma Associates"
 *                          on a property-dealers page is relevant even though
 *                          the name alone does not say so.
 */
export function refine(rows, { strict = false, include = ['company'] } = {}) {
  const seen = new Map();
  for (const row of rows) {
    const name = cleanName(row.name);
    if (isJunk(name)) continue;
    const re = isRealEstateName(name);
    if (strict && !re) continue;
    const classified = classifyLead(name, row);
    const entity = classified.decision === 'company' ? 'company' : classified.entity_type;
    if (classified.decision !== 'company' && !include.includes(entity) && !include.includes(classified.decision)) continue;
    const key = dedupeKey(name);
    if (!key || key.length < 3) continue;
    const prev = seen.get(key);
    if (prev) {
      prev.sources = [...new Set([...prev.sources, row.source])];
      prev.cities = [...new Set([...prev.cities, row.city].filter(Boolean))];
      prev.hits += 1;
      if (name.length > prev.company.length) prev.company = name;  // keep fullest form
      continue;
    }
    seen.set(key, {
      company: name,
      sources: [row.source],
      cities: [row.city].filter(Boolean),
      category: row.category || '',
      entity_type: entity,
      keyword_match: re,
      strategy: row.strategy || '',
      hits: 1
    });
  }
  return [...seen.values()].sort((a, b) => a.company.localeCompare(b.company));
}
