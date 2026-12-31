/**
 * One name cleaner for every source. Applied before duplicate checks and saves.
 * Website, email and address are never passed through this function.
 */

const PAGE_TEXT = /^(view more|contact us|about us|read more|show more|load more|see all|view all|home|login|sign in)$/i;
const TOP_LIST = /^top\s+\d+\s+(companies|builders|agents|dealers|firms)\b/i;

export function decodeBrokenEntities(value) {
  let s = String(value || '');
  s = s.replace(/&quot;?/gi, '"');
  s = s.replace(/&amp;?/gi, '&');
  s = s.replace(/&#0*39;?/gi, "'");
  s = s.replace(/&apos;?/gi, "'");
  s = s.replace(/&nbsp;?/gi, ' ');
  s = s.replace(/&lt;?/gi, '<');
  s = s.replace(/&gt;?/gi, '>');
  s = s.replace(/&#x([0-9a-f]+);?/gi, (_, hex) => {
    const code = parseInt(hex, 16);
    return Number.isFinite(code) ? String.fromCodePoint(code) : '';
  });
  s = s.replace(/&#(\d+);?/g, (_, dec) => {
    const code = parseInt(dec, 10);
    return Number.isFinite(code) ? String.fromCodePoint(code) : '';
  });
  return s;
}

/**
 * @returns {{ name: string, raw_name: string, rejected: boolean, reason: string }}
 */
export function cleanCompanyDisplayName(raw) {
  const raw_name = raw == null ? '' : String(raw);
  let s = decodeBrokenEntities(raw_name);
  s = s.replace(/\([^)]*(member|director|council|secretary|treasurer|signatory|chairman|partner)[^)]*\)/ig, ' ');
  s = s.replace(/\b(governing council member|authorised signatory|authorized signatory)\b/ig, ' ');
  s = s.replace(/[\u200B-\u200D\uFEFF]/g, '');
  s = s.replace(/&/g, ' and ');
  s = s.replace(/[.'’‘`]/g, '');
  s = s.replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ');
  s = s.replace(/\s+/g, ' ').trim();

  if (!s) return { name: '', raw_name, rejected: true, reason: 'The name is empty after cleaning.' };
  if (/^\d+$/.test(s.replace(/\s+/g, ''))) {
    return { name: s, raw_name, rejected: true, reason: 'The name is only numbers.' };
  }
  if (/^(sulekha(\.com)?|sulekhacom|indiamart|magicbricks|nobroker|justdial|exportersindia|realestateindia|commonfloor|99acres|housing|squareyards|tradeindia|naredco)$/i.test(s.replace(/\s+/g, ''))) {
    return { name: s, raw_name, rejected: true, reason: 'The text is site branding, not a company name.' };
  }
  if (PAGE_TEXT.test(s) || TOP_LIST.test(s) || /^top \d+ companies in /i.test(s) || /^sign up as\b/i.test(s) || /\blogin\b/i.test(s)) {
    return { name: s, raw_name, rejected: true, reason: 'The text is page furniture, not a company name.' };
  }
  return { name: s, raw_name, rejected: false, reason: '' };
}
