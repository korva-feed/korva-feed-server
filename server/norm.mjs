/**
 * One normaliser for vendor club names, shared by both adapters and by the
 * alias tests.
 *
 * The alias tables are keyed by the *normalised* name, so a key must already
 * look normalised. A key written as 'olympic el qanah fc' can never match,
 * because the lookup normalises the vendor name first and 'fc'/'afc' are
 * stripped here: the entry would silently render English forever. `deadAliasKeys` exists
 * so a test can fail loudly instead.
 */
/** Letters NFD leaves alone but that must still fold, so a Turkish or Nordic club matches its alias. */
const FOLD = { 'ı': 'i', 'ø': 'o', 'ł': 'l', 'đ': 'd', 'ð': 'd', 'þ': 'th', 'æ': 'ae', 'œ': 'oe', 'ß': 'ss' };

export const normName = (s) => String(s || '')
  .normalize('NFD')
  .toLowerCase()
  .replace(/[\u0300-\u036f]/g, '')
  .replace(/[ıøłđðþæœß]/g, (c) => FOLD[c])
  .replace(/\b(fc|sc|club|cf|afc|saudi|al-|the)\b/g, ' ')
  .replace(/[^a-z0-9\u0600-\u06FF ]+/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

/** Alias keys that can never be reached, because normalising them changes them. */
export function deadAliasKeys(map) {
  return Object.keys(map ?? {}).filter((k) => normName(k) !== k);
}
