/**
 * Tell a COMPANY apart from an individual agent and from a project/building name.
 *
 * Portal listing pages mix all three: MagicBricks' search results carry the
 * posting agent (often a person), and NoBroker's project pages carry project
 * names alongside their developers. The user wants companies, so each name is
 * tagged and the CSV keeps companies by default.
 */

// Unambiguous legal-entity markers - these win over everything else.
const LEGAL = /\b(pvt\.?|private|ltd\.?|limited|llp|l\.l\.p|inc\.?|incorporated|corp\.?|corporation|plc|opc)\b/i;

// Markers strong enough to settle it on their own: a name carrying one of these
// is a firm even when it also contains a project-ish word.
const STRONG_BUSINESS = /\b(group|developers?|builders?|buildcon|buildtech|realty|reality|realtors?|properties|propmart|infra|infratech|infrastructures?|enterprises?|associates?|promoters?|constructions?|colonizers?|colonisers?|consultants?|consultancy|ventures?|housing|estates?|holdings?|udyog|nirman|nirmaan)\b/i;

// Weaker business markers - real, but a project word beside one is ambiguous,
// so these are tested after PROJECT.
const BUSINESS = /\b(group|enterprises?|udyog|associates?|assoc|consultants?|consultancy|advisors?|advisory|developers?|developer|builders?|buildcon|buildtech|realty|reality|realtors?|properties|property|propmart|infra|infratech|infrastructures?|ventures?|promoters?|constructions?|construction|estates?|estate|agency|agencies|services?|solutions?|brokers?|brokerage|homes|housing|projects?|sons|bros\.?|brothers|international|traders?|trading|marketing|developments?|holdings?|assets?|spaces?|shelters?|nirman|nirmaan|colonizers?|colonisers?|township|land ?mark|realestate|co\.|& co|and co)\b/i;

// Words that mark a BUILDING / PROJECT rather than a firm.
const PROJECT = /\b(park|parkland|gardens?|villas?|villaments?|heights?|height|residency|residencies|residences?|residential|enclave|greens?|grove|towers?|tower|court|courtyard|avenue|meadows?|vista|vistara|paradise|nest|habitat|county|grande|elite|regency|retreat|serenity|symphony|melodies|harmony|horizon|skyline|pinnacle|crest|ridge|oasis|orchid|lotus|lily|primrose|wisteria|jasmine|tulip|magnolia|maple|cedar|oak|aspen|blossom|bloom|galaxy|cosmos|utopia|eden|arcadia|sanctuary|boulevard|promenade|plaza|square|mall|arcade|apartments?|apartment|flats?|floors?|phase|block|wing|annexe|units?|downtown|midtown|uptown|one world|world villas|aalishan|clan|nagar|vihar|puram|kunj|dham|bhavan)\b/i;

// Honorifics / obvious personal-name shapes.
const HONORIFIC = /^(mr|mrs|ms|miss|dr|shri|smt|sri|md|mohd|prof)\.?\s/i;
const INDIAN_SURNAME = /\b(singh|kumar|sharma|verma|gupta|patel|shah|reddy|rao|naidu|nair|menon|iyer|iyengar|pillai|das|dey|ghosh|bose|banerjee|chatterjee|mukherjee|yadav|jain|agarwal|aggarwal|agrawal|mehta|desai|joshi|pandey|mishra|tiwari|dubey|chauhan|rathore|thakur|malhotra|kapoor|khanna|arora|bhatia|sethi|chopra|saini|rana|negi|bisht|khan|ahmed|ali|hussain|syed|sheikh|ansari|qureshi|patil|deshmukh|kulkarni|jadhav|more|shinde|pawar|gaikwad|bhosale|chavan|shetty|hegde|gowda|prasad|chandra|kaur|devi|bhai|bhau)\b/i;

const looksLikeWord = (w) => /^[A-Za-z][A-Za-z.'-]*$/.test(w);

export function classifyEntity(name) {
  const n = name.trim();
  const words = n.split(/\s+/);

  if (LEGAL.test(n)) return 'company';
  if (HONORIFIC.test(n)) return 'person';
  if (STRONG_BUSINESS.test(n)) return 'company';
  if (PROJECT.test(n)) return 'project';
  if (BUSINESS.test(n)) return 'company';

  // Nothing above matched, so the name carries no business or project marker.
  // At one or two plain words that is overwhelmingly an individual - these come
  // from portals that list the posting agent next to the listing.
  if (words.every(looksLikeWord)) {
    if (words.length <= 2) return 'person';
    if (words.length === 3 && INDIAN_SURNAME.test(n)) return 'person';
  }
  return 'unknown';
}

export const ENTITY_TYPES = ['company', 'unknown', 'person', 'project'];
