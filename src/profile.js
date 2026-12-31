/**
 * Read contact and operating fields from a company profile or project page.
 * Directory switchboard numbers are not treated as the firm's own phone.
 */
import { SHARED_DOMAINS, mainDomain, normalizePhone } from './normalize.js';

export const DIRECTORY_PHONES = new Set([
  '+918929175327', // RealEstateIndia shared contact line seen on unrelated profiles
  '+919700318318'  // ExportersIndia site helpline
]);

const SITE_PHONE = /9700[\s-]*318[\s-]*318|8929175327/;

export function isDirectoryUrl(url) {
  const domain = mainDomain(url);
  if (!domain) return /nobroker\.in|magicbricks|commonfloor|99acres|housing\.com|squareyards|sulekha|indiamart|justdial|tradeindia|exportersindia|realestateindia|naredco/i.test(String(url || ''));
  return SHARED_DOMAINS.has(domain);
}

export function profileUrlOf(row) {
  const candidates = [row.profile_url, row.source_url, row.url].filter(Boolean);
  return candidates.find((u) => /^https?:/i.test(u) && isDirectoryUrl(u) && !/\/(search|agents-brokers-in-|real-estate-agents|new-projects-in-|property-dealers-in-)/i.test(u)) || '';
}

function textOf(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ');
}

function jsonLd(html) {
  const out = [];
  const re = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) {
    try { out.push(JSON.parse(m[1])); } catch { /* skip broken json-ld */ }
  }
  return out;
}

function walkLd(node, hit) {
  if (!node) return;
  if (Array.isArray(node)) return node.forEach((n) => walkLd(n, hit));
  if (typeof node !== 'object') return;
  if (node.address) {
    const a = node.address;
    hit.address = hit.address || [a.streetAddress, a.addressLocality, a.addressRegion, a.postalCode].filter(Boolean).join(', ');
    hit.locality = hit.locality || a.addressLocality || '';
    hit.region = hit.region || a.addressRegion || '';
  }
  if (node.telephone) hit.phones.push(node.telephone);
  if (node.url && !isDirectoryUrl(node.url)) hit.website = hit.website || node.url;
  for (const v of Object.values(node)) walkLd(v, hit);
}

export function parseProfileHtml(html, pageUrl = '') {
  const hit = { address: '', locality: '', region: '', phones: [], website: '', gst: '', gst_status: '', open_status: '', established: '' };
  for (const block of jsonLd(html)) walkLd(block, hit);

  const plain = textOf(html);
  const gst = plain.match(/\b\d{2}[A-Z]{5}\d{4}[A-Z][A-Z0-9]Z[A-Z0-9]\b/);
  if (gst) hit.gst = gst[0];
  if (/gst\s*(status)?\s*[:\-]?\s*active/i.test(plain)) hit.gst_status = 'Active';

  if (/\b(open now|open today|operational)\b/i.test(plain)) hit.open_status = 'Open';
  const year = plain.match(/Year of Establishment\s*(\d{4})/i);
  if (year) hit.established = year[1];

  for (const tel of String(html).matchAll(/tel:([^"'>\s]+)/gi)) hit.phones.push(tel[1]);
  for (const n of plain.matchAll(/\b(?:\+91[\s-]?)?[6-9]\d{9}\b/g)) hit.phones.push(n[0]);

  const badSite = /weblink\.in|exportersindia|realestateindia|nobroker|indiamart|sulekha|google|facebook|gstatic|w3\.org/i;
  const site = String(html).match(/href=["'](https?:\/\/[^"']+)["'][^>]*>\s*(?:https?:\/\/)?(?:www\.)?[a-z0-9.-]+\.[a-z]{2,}/i);
  if (site && !isDirectoryUrl(site[1]) && !badSite.test(site[1])) hit.website = hit.website || site[1];
  const bare = plain.match(/\bwww\.[a-z0-9.-]+\.[a-z]{2,}\b/i);
  if (bare && !isDirectoryUrl(bare[0]) && !badSite.test(bare[0])) hit.website = hit.website || bare[0];

  const phones = [];
  for (const raw of hit.phones) {
    if (SITE_PHONE.test(String(raw).replace(/\s/g, ''))) continue;
    const norm = normalizePhone(raw);
    if (!norm || DIRECTORY_PHONES.has(norm)) continue;
    if (!phones.includes(norm)) phones.push(norm);
  }

  const pns = phones.some((p) => /^\+91[78]0/.test(p) || /^\+9179/.test(p));
  return {
    phone: phones[0] || '',
    phone_note: pns ? 'IndiaMART listing phone, often a virtual PNS number' : (phones[0] ? 'listing phone' : ''),
    website: hit.website && !isDirectoryUrl(hit.website) ? hit.website : '',
    address: hit.address,
    locality: hit.locality,
    region: hit.region,
    gst: hit.gst,
    gst_status: hit.gst_status,
    open_status: hit.open_status,
    established: hit.established,
    proof_url: pageUrl
  };
}

export function mergeProfile(row, profile) {
  if (!profile) return row;
  return {
    ...row,
    phone: row.phone && !DIRECTORY_PHONES.has(normalizePhone(row.phone)) ? row.phone : (profile.phone || row.phone || ''),
    phone_note: profile.phone_note || row.phone_note || '',
    website: row.website && !isDirectoryUrl(row.website) ? row.website : (profile.website || ''),
    address: row.address || profile.address || '',
    locality: row.locality || profile.locality || '',
    gst: row.gst || profile.gst || '',
    gst_status: row.gst_status || profile.gst_status || '',
    open_status: row.open_status || profile.open_status || '',
    open: row.open || profile.open_status === 'Open',
    established: profile.established || row.established || '',
    proof_url: profile.proof_url || row.proof_url || row.source_url || '',
    source_url: profile.proof_url || row.source_url || ''
  };
}
