/**
 * Map a listing locality or address onto a canonical city from the project list.
 * A locality of the searched city stays that city. A clearly different city is
 * stored as that city when it is in the list. Unknown stays unknown.
 */
import { CITIES } from './cities.js';

const CITY_NAMES = CITIES.map((c) => c.name);

// Longer phrases first so "Navi Mumbai" wins over "Mumbai".
const LOCALITY_CITY = [
  ['navi mumbai', 'Navi Mumbai'],
  ['thane west', 'Thane'], ['thane east', 'Thane'],
  ['kalyan west', 'Thane'], ['kalyan east', 'Thane'], ['kalyan', 'Thane'],
  ['bhiwandi', 'Thane'], ['ambernath', 'Thane'], ['ambarnath', 'Thane'],
  ['dombivali east', 'Thane'], ['dombivali', 'Thane'], ['dombivli', 'Thane'],
  ['ulhasnagar', 'Thane'], ['mumbra', 'Thane'], ['diva', 'Thane'],
  ['wagle estate', 'Thane'], ['ghodbunder', 'Thane'], ['majiwada', 'Thane'],
  ['balkum', 'Thane'], ['manpada', 'Thane'], ['kasarvadavali', 'Thane'],
  ['wakad', 'Pune'], ['hinjewadi', 'Pune'], ['hinjawadi', 'Pune'],
  ['baner', 'Pune'], ['kharadi', 'Pune'], ['hadapsar', 'Pune'],
  ['kothrud', 'Pune'], ['viman nagar', 'Pune'], ['pimpri', 'Pune'],
  ['chinchwad', 'Pune'], ['kalyani nagar', 'Pune'],
  ['andheri', 'Mumbai'], ['malad', 'Mumbai'], ['mulund', 'Mumbai'],
  ['bandra', 'Mumbai'], ['borivali', 'Mumbai'], ['kandivali', 'Mumbai'],
  ['goregaon', 'Mumbai'], ['powai', 'Mumbai'], ['worli', 'Mumbai'],
  ['dadar', 'Mumbai'], ['kurla', 'Mumbai'], ['chembur', 'Mumbai'],
  ['ghatkopar', 'Mumbai'], ['vikhroli', 'Mumbai'], ['bhandup', 'Mumbai'],
  ['mira road', ''], ['mira-road', ''], ['bhayandar', ''],
  ['vasai', ''], ['virar', ''], ['vasai virar', ''],
  ['badlapur', ''],   ['thane', 'Thane']
];

function norm(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

export function canonicalCity(text, searchedCity = '') {
  const hay = norm(text);
  if (!hay || hay === 'unknown') {
    return { city: '', locality: '', inSelectedCity: false, unknown: true };
  }

  let locality = '';
  let city = '';

  const localities = [...LOCALITY_CITY].sort((a, b) => b[0].length - a[0].length);
  for (const [loc, mapped] of localities) {
    const re = new RegExp(`(?:^|\\s)${loc.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s|$)`);
    if (re.test(hay)) {
      locality = loc.replace(/\b\w/g, (m) => m.toUpperCase());
      if (mapped) city = mapped;
      break;
    }
  }

  if (!city) {
    for (const name of [...CITY_NAMES].sort((a, b) => b.length - a.length)) {
      const n = norm(name);
      // Whole word only, and ignore a city name that is only part of a road.
      const word = new RegExp(`(?:^|\\s)${n}(?:\\s|$)`);
      const road = new RegExp(`${n}\\s+(nashik\\s+)?(highway|road|expressway)`);
      if (word.test(hay) && !road.test(hay)) {
        city = name;
        break;
      }
    }
  }

  if (!city) {
    return { city: '', locality: locality || String(text || '').trim(), inSelectedCity: false, unknown: true };
  }

  const selected = String(searchedCity || '').trim();
  return {
    city,
    locality,
    inSelectedCity: selected ? city.toLowerCase() === selected.toLowerCase() : true,
    unknown: false
  };
}
