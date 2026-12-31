/** Split a city list into rounds of about `size` cities. */
export function planRounds(cities, size = 4) {
  const list = Array.isArray(cities) ? cities : [];
  const n = Math.max(1, size);
  const rounds = [];
  for (let i = 0; i < list.length; i += n) rounds.push(list.slice(i, i + n));
  return rounds;
}

export function nextRoundIndex(currentRound, totalRounds) {
  if (currentRound >= totalRounds) return null;
  return currentRound + 1;
}
