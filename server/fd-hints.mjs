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

/** `id` may be the app id (`fd-560700`) or the bare vendor id. */
export function rememberFdFixture(hint) {
  if (!hint || !hint.id || !hint.homeName || !hint.awayName) return;
  const id = String(hint.id).startsWith('fd-') ? String(hint.id) : `fd-${hint.id}`;
  hints.delete(id);
  hints.set(id, { ...hint, id });
  while (hints.size > MAX) hints.delete(hints.keys().next().value);
}

export function fdFixtureHint(id) {
  return hints.get(String(id ?? '')) ?? null;
}

export function fdHintCount() {
  return hints.size;
}
