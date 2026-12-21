/**
 * What we already know about a football-data fixture, kept so a match can be
 * served from another provider when football-data refuses.
 *
 * The app's match id is `fd-<football-data id>`, and that id is the only thing a
 * deep link carries. When football-data is rate limited, the id alone cannot be
 * turned back into a fixture: football-data's own resource is what would say
 * which two clubs are playing. So every place that already holds a big-five
 * fixture records the four facts a lookup needs - the competition, the kick-off,
 * and both club names - keyed by the app id.
 *
 * This is a hint, not a cache of results: nothing here is shown to anyone. It
 * only lets a refused request be answered from PitchAPI instead of failing.
 *
 * Bounded, oldest first, so a long-running server cannot grow it without limit.
 */
const MAX = 600;
const hints = new Map();

/**
 * The id is stored exactly as the app will ask for it - `fd-560700`,
 * `go-ksa-412345` - and never rewritten. A hint filed under a mangled key is a
 * hint that is never found, which is how a Saudi match silently fell back to the
 * plain list while the twin was there.
 */
export function rememberFdFixture(hint) {
  if (!hint || !hint.id || !hint.homeName || !hint.awayName) return;
  const id = String(hint.id);
  hints.delete(id);
  hints.set(id, { ...hint, id });
  while (hints.size > MAX) hints.delete(hints.keys().next().value);
}

export function fdFixtureHint(id) {
  const key = String(id ?? '');
  if (!key) return null;
  return hints.get(key) ?? hints.get(`fd-${key}`) ?? null;
}

export function fdHintCount() {
  return hints.size;
}

/**
 * Record a hint for every fixture a day body carries, fresh or carried forward.
 *
 * The hints live in this process, so a deploy empties them, and a competition
 * the vendor refused is served from the previous build without ever passing
 * through the code that records a hint. The result was a match page that could
 * not be answered from another provider right after a restart: it had the id and
 * nothing else. One pass over the day body costs nothing and keeps the fallback
 * usable for exactly the fixtures the day list is showing.
 */
export function rememberDayFixtures(body) {
  const teams = body?.teams ?? {};
  for (const m of body?.matches ?? []) {
    const id = String(m?.id ?? '');
    if (!id.startsWith('fd-')) continue;
    const home = teams[m.homeId] ?? null;
    const away = teams[m.awayId] ?? null;
    const homeName = typeof home?.name === 'string' ? home.name : home?.name?.en ?? '';
    const awayName = typeof away?.name === 'string' ? away.name : away?.name?.en ?? '';
    if (!homeName || !awayName) continue;
    rememberFdFixture({
      id, leagueId: m.leagueId, homeId: m.homeId, awayId: m.awayId,
      kickoff: m.kickoff,
      homeName, awayName,
      homeShort: home?.short ?? '', awayShort: away?.short ?? '',
      homeCrest: home?.crestUrl ?? '', awayCrest: away?.crestUrl ?? '',
      venue: typeof m?.venue === 'string' ? m.venue : m?.venue?.en ?? '',
    });
  }
}
