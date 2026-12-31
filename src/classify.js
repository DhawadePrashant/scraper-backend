/**
 * Conservative company-vs-person classification.
 *
 * A lead is saved only when the name (or a source field) shows a real firm:
 * builders, developers, agencies, brokerages, or property consultants
 * registered as businesses. Individuals and bare category phrases are kept
 * out of the lead count. Ambiguous names go to review, not into the total.
 */

const LEGAL = /\b(pvt\.?|private|ltd\.?|limited|llp|l\.l\.p\.?|inc\.?|incorporated|corp\.?|corporation|plc|opc)\b/i;

const BUSINESS = /\b(realty|realtors?|properties|estates?|developers?|builders?|buildcon|buildtech|infra|infratech|infrastructures?|associates?|consultants?|consultancy|group|housing|enterprises?|promoters?|constructions?|colonizers?|colonisers?|ventures?|holdings?|agency|agencies|brokers?|brokerage|advisors?|advisory|&\s*co\b|and\s+co\b)\b/i;

const GENERIC_ONLY = /^(real\s*estate|realestate|property|properties|realty|realtor|realtors|builder|builders|developer|developers|housing|estate|estates|agency|consultant|consultants|broker|brokers|brokerage)$/i;

const HONORIFIC = /^(mr|mrs|ms|miss|dr|shri|smt|sri|md|mohd|prof)\.?\s+/i;

const INDIAN_SURNAME = /\b(singh|kumar|sharma|verma|gupta|patel|shah|reddy|rao|naidu|nair|menon|iyer|iyengar|pillai|das|dey|ghosh|bose|banerjee|chatterjee|mukherjee|yadav|jain|agarwal|aggarwal|agrawal|mehta|desai|joshi|pandey|mishra|tiwari|dubey|chauhan|rathore|thakur|malhotra|kapoor|khanna|arora|bhatia|sethi|chopra|saini|rana|negi|bisht|khan|ahmed|ali|hussain|syed|sheikh|ansari|qureshi|patil|deshmukh|kulkarni|jadhav|more|shinde|pawar|gaikwad|bhosale|chavan|shetty|hegde|gowda|prasad|chandra|kaur|devi|bhai|bhau|adhav)\b/i;

const PROJECT = /\b(park|gardens?|villas?|heights?|residency|enclave|towers?|apartments?|phase|nagar|vihar)\b/i;

const SOURCE_PERSON = /\b(individual|person|owner|agent(?!\s*firm)|independent agent|personal)\b/i;
const SOURCE_COMPANY = /\b(agency|agencies|builder|builders|developer|developers|brokerage|company|firm|organisation|organization|consultant firm)\b/i;

const GSTIN = /\b\d{2}[A-Z]{5}\d{4}[A-Z][A-Z0-9]Z[A-Z0-9]\b/i;

const looksLikeWord = (w) => /^[A-Za-z][A-Za-z.'-]*$/.test(w);

export const ENTITY_TYPES = ['company', 'unknown', 'person', 'project', 'review', 'reject'];

function sourceText(record = {}) {
  return [
    record.source_entity, record.entity_hint, record.profile_type,
    record.user_type, record.seller_type, record.listing_type, record.category
  ].filter(Boolean).join(' ');
}

function hasBusinessWebsite(record = {}) {
  const site = String(record.website || '').toLowerCase();
  if (!site) return false;
  return !/facebook|instagram|justdial|indiamart|sulekha|tradeindia|linkedin|google/.test(site);
}

function hasGst(record = {}) {
  return GSTIN.test(String(record.gst || record.gstin || record.extra || ''));
}

/**
 * @returns {{ decision: 'company'|'person'|'reject'|'review', entity_type: string, reason: string }}
 */
export function classifyLead(name, record = {}) {
  const n = String(name || '').trim();
  if (!n) return { decision: 'reject', entity_type: 'reject', reason: 'Empty name.' };

  if (GENERIC_ONLY.test(n)) {
    return { decision: 'reject', entity_type: 'reject', reason: 'The name is only a real-estate category, not a firm.' };
  }

  const src = sourceText(record);
  if (src && SOURCE_PERSON.test(src) && !SOURCE_COMPANY.test(src)) {
    return { decision: 'person', entity_type: 'person', reason: 'The source marked this as an individual agent.' };
  }

  if (LEGAL.test(n)) {
    return { decision: 'company', entity_type: 'company', reason: 'The name has a legal suffix such as Pvt Ltd, LLP or Limited.' };
  }

  if (HONORIFIC.test(n)) {
    return { decision: 'person', entity_type: 'person', reason: 'The name starts with a personal honorific.' };
  }

  if (BUSINESS.test(n)) {
    return { decision: 'company', entity_type: 'company', reason: 'The name has a business word such as Realty, Properties, Associates or Builders.' };
  }

  const wordsNow = n.split(/\s+/);
  if (src && SOURCE_COMPANY.test(src) && !HONORIFIC.test(n) && wordsNow.length >= 2) {
    return { decision: 'company', entity_type: 'company', reason: 'The source marked this as an agency, builder or developer.' };
  }

  if (hasGst(record) || hasBusinessWebsite(record)) {
    const words = n.split(/\s+/);
    if (!(words.length <= 3 && words.every(looksLikeWord) && INDIAN_SURNAME.test(n))) {
      return { decision: 'company', entity_type: 'company', reason: 'A business website or GST-like signal is present.' };
    }
  }

  const words = n.split(/\s+/);
  if (words.length >= 1 && words.length <= 3 && words.every(looksLikeWord)) {
    if (HONORIFIC.test(n) || INDIAN_SURNAME.test(n) || words.length >= 2) {
      return { decision: 'person', entity_type: 'person', reason: 'The name looks like an individual, with no business or legal marker.' };
    }
    return { decision: 'reject', entity_type: 'reject', reason: 'A single token with no business or legal marker is not saved as a firm.' };
  }

  if (PROJECT.test(n)) {
    return { decision: 'reject', entity_type: 'project', reason: 'The name looks like a project or building, not a firm.' };
  }

  return { decision: 'review', entity_type: 'review', reason: 'The name is ambiguous and was not counted as a lead.' };
}

/** Legacy helper used by older filters. Maps the new decision onto the old labels. */
export function classifyEntity(name, record = {}) {
  const result = classifyLead(name, record);
  if (result.decision === 'company') return 'company';
  if (result.decision === 'person') return 'person';
  if (result.entity_type === 'project') return 'project';
  if (result.decision === 'reject') return 'unknown';
  return 'unknown';
}
