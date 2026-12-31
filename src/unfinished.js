/**
 * Cities that still have unattempted source/category/page jobs.
 * National one-page sources are ignored: their cursor is not a city position.
 */
export function unfinishedFromEvidence({
  cities,
  pages,
  sites,
  rounds = null,
  cursors = [],
  raw = [],
  attempts = []
}) {
  const left = [];
  for (const city of cities) {
    const incomplete = sites.some((site) => {
      if (site.national) return false;
      const cats = site.categories?.length ? site.categories : ['agents'];
      return cats.some((category) => {
        for (let page = 1; page <= pages; page++) {
          if (!jobAttempted({ site, city, category, page, cities, cats, pages, rounds, cursors, raw, attempts })) {
            return true;
          }
        }
        return false;
      });
    });
    if (incomplete) left.push(city);
  }
  return left;
}

function jobAttempted({ site, city, category, page, cities, cats, pages, rounds, cursors, raw, attempts }) {
  const cityKey = city.toLowerCase();
  if (attempts.some((row) =>
    row.source_id === site.id
    && String(row.city || '').toLowerCase() === cityKey
    && row.category === category
    && Number(row.page) === page
    && !row.skipped
  )) return true;

  if (raw.some((row) =>
    row.source === site.label
    && String(row.searched_city || row.city || '').toLowerCase() === cityKey
    && (!row.category || row.category === category)
    && pageOf(row) === page
  )) return true;

  const cursor = latestCursor(cursors, site.id);
  if (!cursor?.city) return false;
  const completed = cursorCompleted(cursor, city, category, page, cities, cats, pages, rounds);
  const rawHasPages = raw.some((row) => row.source === site.label && pageOf(row) > 0);
  // Page-level raw rows beat a cursor that walked past skipped pages.
  if (rawHasPages) return completed && cursorOn(cursor, city, category, page);
  return cursorPastOrDone(cursor, city, category, page, cities, cats, pages, rounds);
}

function pageOf(row) {
  const direct = Number(row.page || 0);
  if (direct > 0) return direct;
  const url = String(row.url || row.source_url || '');
  const match = url.match(/[?&]page=(\d+)/i);
  return match ? Number(match[1]) : 0;
}

function cursorOn(cursor, city, category, page) {
  return String(cursor.city || '').toLowerCase() === city.toLowerCase()
    && cursor.category === category
    && Number(cursor.page || 0) === page;
}

function cursorCompleted(cursor, city, category, page, cities, cats, pages, rounds) {
  if (!cursorOn(cursor, city, category, page)) return false;
  const roundCities = roundCitiesFor(city, cities, rounds);
  const index = indexInRound(cursor.city, cursor.category, Number(cursor.page || 0), roundCities, cats, pages);
  return index >= 0 && Number(cursor.job_index || 0) > index;
}

function cursorPastOrDone(cursor, city, category, page, cities, cats, pages, rounds) {
  const cursorCity = cities.findIndex((name) => name.toLowerCase() === String(cursor.city).toLowerCase());
  const wantCity = cities.findIndex((name) => name.toLowerCase() === city.toLowerCase());
  if (cursorCity < 0 || wantCity < 0) return false;
  if (cursorCity > wantCity) return true;
  if (cursorCity < wantCity) return false;
  const cursorCat = cats.indexOf(cursor.category);
  const wantCat = cats.indexOf(category);
  if (cursorCat < 0 || wantCat < 0) return false;
  if (cursorCat > wantCat) return true;
  if (cursorCat < wantCat) return false;
  const cursorPage = Number(cursor.page || 0);
  if (cursorPage > page) return true;
  if (cursorPage < page) return false;
  return cursorCompleted(cursor, city, category, page, cities, cats, pages, rounds);
}

function roundCitiesFor(city, cities, rounds) {
  if (Array.isArray(rounds)) {
    const hit = rounds.find((round) => round.some((name) => String(name).toLowerCase() === city.toLowerCase()));
    if (hit) return hit;
  }
  return cities;
}

function indexInRound(city, category, page, roundCities, cats, pages) {
  const cityIdx = roundCities.findIndex((name) => String(name).toLowerCase() === String(city).toLowerCase());
  const catIdx = cats.indexOf(category);
  if (cityIdx < 0 || catIdx < 0) return -1;
  return ((cityIdx * cats.length) + catIdx) * pages + (page - 1);
}

function latestCursor(cursors, siteId) {
  return cursors
    .filter((row) => row.source_id === siteId)
    .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')))[0] || null;
}
