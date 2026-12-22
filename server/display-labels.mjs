/**
 * The competition and country labels the product owner has decided on.
 *
 * One place, applied by every screen, so the wording cannot drift between the
 * catalogue, the day, a match header and a club card.
 *
 * Two rules, and they are display rules only:
 *  1. One competition is not carried in the app at all - not in the catalogue, not
 *     on the day, not as a league screen.
 *  2. Where that competition's clubs still surface (a European tie, a match
 *     header, a club card, a table row), its league and its country are written
 *     with the labels below.
 *
 * Nothing here touches an id, a join or a fixture match. A club is matched to its
 * fixtures by id and by normalised name; renaming a competition must never reach
 * either, or a club stops matching its own matches.
 */

/** The competition that is not carried, by vendor id and by app id. */
const HIDDEN_IDS = new Set(['l_16Sq13', 'pa-l_16Sq13']);

/** What its league and country are called where they still appear. */
export const LEAGUE_LABEL = { ar: 'الدوري الصهيوني', en: 'Israeli League' };
export const COUNTRY_LABEL = { ar: 'الكيان الصهيوني', en: 'Israel' };

const strip = (id) => String(id ?? '').replace(/^pa-/, '');

/** Is this competition the one we do not carry? Accepts an id or a league object. */
export function isHiddenCompetition(entry) {
  if (!entry) return false;
  if (typeof entry === 'string') return HIDDEN_IDS.has(entry) || HIDDEN_IDS.has(strip(entry));
  return HIDDEN_IDS.has(String(entry.id ?? ''))
    || HIDDEN_IDS.has(String(entry.vendorId ?? ''))
    || HIDDEN_IDS.has(strip(entry.id ?? entry.vendorId ?? ''));
}

/** The country name, in the wording the owner chose. */
export function labelCountry(country) {
  if (!country) return country;
  const en = String(country.en ?? '');
  const ar = String(country.ar ?? '');
  if (/^israel$/i.test(en) || /إسرائيل/.test(ar)) return { ...country, ar: COUNTRY_LABEL.ar, en: COUNTRY_LABEL.en };
  return country;
}

/** The league name, in the wording the owner chose. */
export function labelLeague(entry) {
  if (!entry || typeof entry !== 'object') return entry;
  const out = isHiddenCompetition(entry)
    ? { ...entry, name: { ...(entry.name ?? {}), ar: LEAGUE_LABEL.ar, en: LEAGUE_LABEL.en } }
    : entry;
  return out.country ? { ...out, country: labelCountry(out.country) } : out;
}

/** Drop the competition we do not carry from a list of leagues. */
export function withoutHiddenLeagues(list) {
  return Array.isArray(list) ? list.filter((l) => !isHiddenCompetition(l)) : list;
}

/**
 * Rewrite the labels anywhere a payload carries them, and drop the hidden
 * competition from any league list on the way. Applied to every response that can
 * name a competition, so a screen cannot be the one that was forgotten.
 */
export function applyDisplayLabels(body) {
  if (!body || typeof body !== 'object') return body;
  const out = { ...body };
  if (Array.isArray(out.leagues)) out.leagues = withoutHiddenLeagues(out.leagues).map(labelLeague);
  if (Array.isArray(out.competitions)) {
    out.competitions = withoutHiddenLeagues(out.competitions)
      .map((c) => (c && c.name ? { ...c, name: labelLeague({ ...c, id: c.id, vendorId: c.vendorId }).name } : c));
  }
  // A payload that names one competition at the top level: a standings body, a
  // league header, a club card.
  if (out.name && (isHiddenCompetition(out.leagueId) || isHiddenCompetition(out.id) || isHiddenCompetition(out.vendorId))) {
    out.name = { ...(typeof out.name === 'object' ? out.name : { en: out.name }), ar: LEAGUE_LABEL.ar, en: LEAGUE_LABEL.en };
  }
  if (out.leagueName && (isHiddenCompetition(out.leagueId) || isHiddenCompetition(out.id))) {
    out.leagueName = { ...LEAGUE_LABEL };
  }
  // A club card carries its competition inside the club.
  if (out.team && typeof out.team === 'object' && out.team.leagueName
      && (isHiddenCompetition(out.team.leagueId) || isHiddenCompetition(out.leagueId) || isHiddenCompetition(out.id))) {
    out.team = { ...out.team, leagueName: { ...LEAGUE_LABEL } };
  }
  // A single competition named beside a match or a club card.
  for (const key of ['competition', 'league']) {
    if (out[key] && typeof out[key] === 'object') {
      const labelled = labelLeague(out[key]);
      out[key] = labelled;
    }
  }
  if (out.country) out.country = labelCountry(out.country);
  return out;
}
