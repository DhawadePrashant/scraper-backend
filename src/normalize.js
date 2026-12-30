/**
 * Cleaning used before a company is written to the shared registry.
 *
 * Name, website and phone are reduced to a stable key so two sources that
 * spell the same firm differently still land on one lead. Shared directory
 * and social domains are ignored: they do not identify the company.
 */

const LEGAL_ENDINGS = [
  /\bprivate\s+limited\b/g,
  /\bpvt\.?\s*ltd\.?\b/g,
  /\bpvt\b/g,
  /\blimited\b/g,
  /\bltd\.?\b/g,
  /\bllp\b/g,
  /\bl\.l\.p\.?\b/g,
  /\binc\.?\b/g,
  /\bincorporated\b/g,
  /\bcorp\.?\b/g,
  /\bcorporation\b/g,
  /\bplc\b/g,
  /\bopc\b/g
];

export const SHARED_DOMAINS = new Set([
  'facebook.com', 'fb.com', 'instagram.com', 'linkedin.com', 'twitter.com', 'x.com',
  'youtube.com', 'google.com', 'goo.gl', 'g.page', 'wa.me', 'whatsapp.com',
  'justdial.com', 'jdmagicbox.com', 'indiamart.com', 'sulekha.com', 'tradeindia.com',
  'exportersindia.com', 'realestateindia.com', '99acres.com', 'magicbricks.com',
  'housing.com', 'squareyards.com', 'commonfloor.com', 'nobroker.in', 'naredco.in'
]);

export function collapseSpaces(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

export function decodeHtmlEntities(value) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return String(value || '').replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (all, body) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X';
      const code = parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10);
      return Number.isFinite(code) ? String.fromCharCode(code) : all;
    }
    return named[body.toLowerCase()] ?? all;
  });
}

/** Lowercase, strip punctuation, drop legal endings such as Pvt Ltd / LLP. */
export function cleanCompanyName(name) {
  let s = collapseSpaces(decodeHtmlEntities(name).replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')).toLowerCase();
  s = s.replace(/&/g, ' and ');
  s = s.replace(/[^a-z0-9\s]/g, ' ');
  s = collapseSpaces(s);
  for (const re of LEGAL_ENDINGS) s = s.replace(re, ' ');
  s = collapseSpaces(s);
  // "A.B.C." becomes "a b c"; join those initials so it matches "ABC".
  s = s.replace(/\b(?:[a-z0-9]\s+){1,}[a-z0-9]\b/g, (m) => m.replace(/\s+/g, ''));
  return collapseSpaces(s);
}

export function normalizeCity(city) {
  return collapseSpaces(city).toLowerCase();
}

/**
 * Indian numbers become +91XXXXXXXXXX. Anything that is not a 10-digit
 * mobile/landline after stripping 0 / 91 prefixes is left empty.
 */
export function normalizePhone(phone) {
  if (phone == null || phone === '') return '';
  let digits = String(phone).replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('91') && digits.length >= 12) digits = digits.slice(-10);
  else if (digits.startsWith('0') && digits.length === 11) digits = digits.slice(1);
  else if (digits.length > 10) digits = digits.slice(-10);
  if (digits.length !== 10) return '';
  if (!/^[2-9]/.test(digits)) return '';
  return `+91${digits}`;
}

export function mainDomain(website) {
  if (!website) return '';
  let raw = String(website).trim();
  if (!raw) return '';
  if (!/^https?:\/\//i.test(raw)) raw = `http://${raw}`;
  let host = '';
  try { host = new URL(raw).hostname.toLowerCase(); } catch { return ''; }
  host = host.replace(/^www\./, '');
  if (!host || !host.includes('.')) return '';
  if (SHARED_DOMAINS.has(host)) return '';
  const parts = host.split('.');
  if (parts.length > 2 && ['co', 'com', 'org', 'net', 'gov'].includes(parts[parts.length - 2])) {
    const base = parts.slice(-3).join('.');
    if (SHARED_DOMAINS.has(base)) return '';
    return base;
  }
  const base = parts.slice(-2).join('.');
  if (SHARED_DOMAINS.has(base)) return '';
  return base;
}

export function namesSimilar(a, b) {
  const left = cleanCompanyName(a);
  const right = cleanCompanyName(b);
  if (!left || !right || left === right) return false;
  if (left.includes(right) || right.includes(left)) {
    return Math.min(left.length, right.length) >= 6;
  }
  const as = new Set(left.split(' ').filter((w) => w.length > 2));
  const bs = new Set(right.split(' ').filter((w) => w.length > 2));
  if (!as.size || !bs.size) return false;
  let hit = 0;
  for (const w of as) if (bs.has(w)) hit++;
  return hit / Math.max(as.size, bs.size) >= 0.8;
}

export function emptyToNull(value) {
  const s = collapseSpaces(value);
  return s ? s : null;
}
