/**
 * Decide whether a firm is Active, Needs review, or Rejected.
 * Missing proof is never guessed. Official "Active" alone does not prove
 * the firm operates in the selected city.
 */
import { normalizePhone, mainDomain, SHARED_DOMAINS } from './normalize.js';

const CLOSED = /\b(permanently closed|struck off|stricken off|dissolved|liquidated|inactive|closed down|not operational)\b/i;
const OPEN = /\b(open|operational|operating|active listing)\b/i;

export function cityMentioned(record, city) {
  const want = String(city || '').trim().toLowerCase();
  if (!want) return false;
  const hay = `${record.address || ''} ${record.city || ''} ${record.service_city || ''} ${record.listing_city || ''}`.toLowerCase();
  return hay.includes(want);
}

export function assessActivity(record, city, { websiteCheck = null } = {}) {
  const blob = `${record.status || ''} ${record.open_status || ''} ${record.company_status || ''} ${record.name || ''}`;
  if (CLOSED.test(blob)) {
    return {
      lead_status: 'Rejected',
      reason: 'The listing says the firm is closed, struck off, dissolved, liquidated or inactive.',
      proof_url: record.source_url || record.proof_url || '',
      checked_at: new Date().toISOString()
    };
  }

  const unknownCity = !city || /^unknown$/i.test(String(city)) || record.city_unknown === true;
  const inCity = !unknownCity && record.in_selected_city !== false
    && (cityMentioned(record, city) || record.service_listing_in_city === true || record.in_selected_city === true);
  const phoneNorm = normalizePhone(record.phone);
  const phoneOk = !!phoneNorm && record.phone_is_directory !== true;
  const websiteOk = websiteCheck?.ok === true && websiteCheck.sameBusiness && websiteCheck.sameCity;
  const contactOk = phoneOk || websiteOk;
  const gstActive = /^active$/i.test(String(record.gst_status || ''));
  const operates = record.open === true
    || OPEN.test(String(record.open_status || ''))
    || gstActive
    || websiteOk;

  const checked_at = new Date().toISOString();
  const proof_url = record.proof_url || (websiteOk ? (websiteCheck.url || record.website) : (record.source_url || ''));

  if (inCity && contactOk && operates) {
    return { lead_status: 'Active', reason: 'City, contact and a current operating sign are present.', proof_url, checked_at };
  }

  const missing = [];
  if (unknownCity) missing.push('city is unknown');
  else if (!inCity) missing.push('no address or service listing in the selected city');
  if (!contactOk) missing.push('no valid phone and no confirmed own website');
  if (!operates) missing.push('no sign that the firm operates now');
  if (record.website && websiteCheck && !websiteOk) {
    missing.push(websiteFailureReason(websiteCheck));
  }
  if (String(record.company_status || record.status || '').toLowerCase() === 'active' && !inCity) {
    missing.push('official Active status alone does not prove city presence');
  }
  return {
    lead_status: 'Needs review',
    reason: missing.join('; ') || 'Missing proof.',
    proof_url,
    checked_at
  };
}

export function websiteFailureReason(check) {
  const raw = String(check?.reason || '');
  if (!check) return 'website check did not run';
  if (/fetch failed|abort|timeout|ENOTFOUND|ECONN|SSL|certificate|unreachable/i.test(raw)) return 'website unreachable';
  if (check.ok && !check.sameBusiness && !check.sameCity) return 'name and city not found on site';
  if (check.ok && !check.sameBusiness) return 'name not found on site';
  if (check.ok && !check.sameCity) return 'city not found on site';
  if (/returned/.test(raw)) return raw;
  return raw || 'website check failed';
}

export function isStoredWebsite(url) {
  const raw = String(url || '').trim();
  if (!raw) return false;
  if (/\.(png|jpe?g|gif|webp|svg|ico|css|js)(\?|$)/i.test(raw)) return false;
  if (/\/(logo|logos|images?|assets|static|media)\//i.test(raw)) return false;
  if (/magicbricks|commonfloor|nobroker|99acres|housing\.com|squareyards|sulekha|indiamart|justdial|exportersindia|realestateindia|naredco|staticmb|mbcdn/i.test(raw)) return false;
  return !!mainDomain(raw);
}

export async function checkWebsite(website, { name, city, timeoutMs = 8000, fetchImpl = fetch } = {}) {
  const domain = mainDomain(website);
  if (!domain || SHARED_DOMAINS.has(domain)) {
    return { ok: false, sameBusiness: false, sameCity: false, url: website || '', reason: 'No own website to check.' };
  }
  const url = /^https?:\/\//i.test(website) ? website : `https://${website}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    // GET is required: a HEAD response has no body to confirm the name and city.
    const res = await fetchImpl(url, { method: 'GET', redirect: 'follow', signal: ctrl.signal });
    if (!res || res.status >= 400) {
      return { ok: false, sameBusiness: false, sameCity: false, url, reason: `Website returned ${res?.status || 'no response'}.` };
    }
    const body = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
    const hay = body.toLowerCase();
    const token = String(name || '').toLowerCase().split(/\s+/).filter((w) => w.length > 2)[0] || '';
    const sameBusiness = token ? hay.includes(token) : false;
    const sameCity = city ? hay.includes(String(city).toLowerCase()) : false;
    return {
      ok: res.status < 400,
      sameBusiness,
      sameCity,
      url,
      reason: sameBusiness && sameCity ? 'Website shows the same business and city.' : 'Website did not show both the business name and the city.'
    };
  } catch (err) {
    return { ok: false, sameBusiness: false, sameCity: false, url, reason: err.message.split('\n')[0] };
  } finally {
    clearTimeout(timer);
  }
}
