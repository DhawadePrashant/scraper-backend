/** Top Indian real-estate markets. Add/remove freely. */
export const CITIES = [
  { name: 'Delhi',      slug: 'delhi' },
  { name: 'New Delhi',  slug: 'new-delhi' },
  { name: 'Gurgaon',    slug: 'gurgaon' },
  { name: 'Noida',      slug: 'noida' },
  { name: 'Ghaziabad',  slug: 'ghaziabad' },
  { name: 'Faridabad',  slug: 'faridabad' },
  { name: 'Mumbai',     slug: 'mumbai' },
  { name: 'Navi Mumbai',slug: 'navi-mumbai' },
  { name: 'Thane',      slug: 'thane' },
  { name: 'Pune',       slug: 'pune' },
  { name: 'Bangalore',  slug: 'bangalore' },
  { name: 'Hyderabad',  slug: 'hyderabad' },
  { name: 'Chennai',    slug: 'chennai' },
  { name: 'Kolkata',    slug: 'kolkata' },
  { name: 'Ahmedabad',  slug: 'ahmedabad' },
  { name: 'Surat',      slug: 'surat' },
  { name: 'Jaipur',     slug: 'jaipur' },
  { name: 'Lucknow',    slug: 'lucknow' },
  { name: 'Indore',     slug: 'indore' },
  { name: 'Bhopal',     slug: 'bhopal' },
  { name: 'Nagpur',     slug: 'nagpur' },
  { name: 'Chandigarh', slug: 'chandigarh' },
  { name: 'Kochi',      slug: 'kochi' },
  { name: 'Coimbatore', slug: 'coimbatore' },
  { name: 'Vadodara',   slug: 'vadodara' },
  { name: 'Visakhapatnam', slug: 'visakhapatnam' },
  { name: 'Patna',      slug: 'patna' },
  { name: 'Dehradun',   slug: 'dehradun' },
  { name: 'Mohali',     slug: 'mohali' },
  { name: 'Mysore',     slug: 'mysore' }
];

export const citiesByName = (names) => {
  if (!names?.length) return CITIES;
  const want = names.map((n) => n.toLowerCase().trim());
  const hit = CITIES.filter((c) => want.includes(c.name.toLowerCase()) || want.includes(c.slug));
  // Allow cities not in the built-in list.
  const extra = want
    .filter((w) => !hit.some((c) => c.name.toLowerCase() === w || c.slug === w))
    .map((w) => ({ name: w.replace(/\b\w/g, (m) => m.toUpperCase()), slug: w.replace(/\s+/g, '-') }));
  return [...hit, ...extra];
};
