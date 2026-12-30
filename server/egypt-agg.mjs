/**
 * Egypt's scorer table, summed from the match player stats we are licensed to read.
 *
 * PitchAPI publishes no league leaderboard, but it does publish every player's line for
 * every match. A season's scorers are those lines added up: one request per finished
 * match, summed once, then updated from the matches played since. Nothing here invents a
 * number - a player's goals are the sum of the goals the provider recorded for him, and a
 * match that could not be read is reported rather than counted as a 0-0.
 *
 * The crawl is deliberately slow and off the request path: it walks a few matches at a
 * time and keeps its progress in Postgres, so a deploy resumes instead of restarting.
 */

/** The stat values inside one player's line, by the feed's stable inner key. */
import { normName } from './norm.mjs';

const STAT_KEYS = {
  goals: ['goals'],
  assists: ['assists'],
  yellow: ['yellow_cards', 'yellowcards', 'yellow_card', 'yellow'],
  red: ['red_cards', 'redcards', 'red_card', 'red'],
  rating: ['rating', 'player_rating'],
};

export function playerStats(line) {
  const out = {};
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    const key = String(node.key ?? node.name ?? '').toLowerCase();
    const field = Object.entries(STAT_KEYS).find(([, names]) => names.includes(key))?.[0];
    if (field) {
      const stat = node.stat && typeof node.stat === 'object' ? node.stat : null;
      const raw = node.value ?? node.raw ?? node.total ?? stat?.value ?? stat?.total ?? stat?.raw;
      const n = Number(raw);
      if (Number.isFinite(n) && out[field] === undefined) out[field] = n;
    }
    for (const v of Object.values(node)) walk(v);
  };
  walk(line);
  return out;
}

/**
 * One match's player lines -> per-player goals and assists.
 *
 * The provider lists the players inside `players`; each line carries the player's id and
 * name, which is what the accumulator keys on. A line with no id is skipped rather than
 * guessed at.
 */
export function matchContributions(body) {
  const rows = [];
  const seen = new Set();
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    const player = node.player ?? (node.id && node.name ? node : null);
    if (player?.id && !seen.has(player.id)) {
      const stats = playerStats(node);
      if (stats.goals !== undefined || stats.assists !== undefined) {
        seen.add(player.id);
        rows.push({
          playerId: String(player.id),
          name: String(player.name ?? ''),
          teamId: node.team_id ?? node.team?.id ?? null,
          teamName: node.team?.name ?? null,
          goals: stats.goals ?? 0,
          assists: stats.assists ?? 0,
          // Cards and the rating are kept only when the vendor sent them: a field it did
          // not send is unknown, not zero, and the player's match list says so.
          ...(stats.yellow !== undefined ? { yellow: stats.yellow } : {}),
          ...(stats.red !== undefined ? { red: stats.red } : {}),
          ...(stats.rating !== undefined ? { rating: stats.rating } : {}),
        });
      }
    }
    for (const [k, v] of Object.entries(node)) {
      if (k === 'player') continue;
      visit(v);
    }
  };
  visit(body);
  return rows;
}

/** Add one match's contributions into the running totals. */
export function addToTotals(totals, rows) {
  const next = { ...totals };
  for (const row of rows) {
    const prev = next[row.playerId] ?? { playerId: row.playerId, name: row.name, teamId: row.teamId, teamName: row.teamName, goals: 0, assists: 0, matches: 0 };
    next[row.playerId] = {
      ...prev,
      name: row.name || prev.name,
      teamId: row.teamId ?? prev.teamId,
      teamName: row.teamName ?? prev.teamName,
      goals: prev.goals + row.goals,
      assists: prev.assists + row.assists,
      matches: prev.matches + 1,
    };
  }
  return next;
}

/** The totals -> the app's scorer rows, ranked by goals then assists. */
export function toScorerRows(totals, { limit = 30 } = {}) {
  return Object.values(totals)
    .filter((p) => p.goals > 0)
    .sort((a, b) => b.goals - a.goals || b.assists - a.assists || String(a.name).localeCompare(String(b.name)))
    .slice(0, limit)
    .map((p, i) => ({
      playerId: p.playerId,
      name: { ar: p.nameAr ?? p.name, en: p.name },
      teamName: (p.teamNameAr ?? p.teamName) ? { ar: p.teamNameAr ?? p.teamName, en: p.teamName ?? p.teamNameAr } : null,
      teamId: p.teamId,
      goals: p.goals,
      assists: p.assists,
      matches: p.matches,
      rank: i + 1,
      photoUrl: null,
    }));
}

const arabicText = (v) => /[\u0600-\u06FF]/.test(String(v ?? ''));

/**
 * Clubs the league's own scorer list names differently from our team record.
 *
 * The list and our fixtures come from different services, and two of the twenty clubs
 * are spelled differently in each. The alias only ever recognises the same club while
 * matching a name; it never replaces the name the rest of the app prints. Both entries
 * were checked against the two lists, not guessed from a resemblance.
 */
export const LEAGUE_CLUB_ALIASES = {
  'الشرقية إنبي': ['إنبي'],
  'القناة': ['أولمبيك القناة'],
};

/** The club a name belongs to, with the league's spelling as the canonical key. */
export function canonicalClub(name) {
  const k = normName(String(name ?? ''));
  if (!k) return '';
  for (const [league, ours] of Object.entries(LEAGUE_CLUB_ALIASES)) {
    const lk = normName(league);
    if (k === lk || ours.some((o) => k === normName(o))) return lk;
  }
  return k;
}

/**
 * Say which script each name is in.
 *
 * A row with no Arabic spelling must not put the vendor's Latin name in the Arabic
 * field: the app would render it as an Arabic name and a reader would meet an
 * English word in an Arabic list with nothing saying why. The Latin name stays in
 * `name.en` and the row is marked, so the app can print it as it is.
 */
export function markNames(rows = []) {
  return rows.map((r) => {
    const ar = arabicText(r?.name?.ar) ? r.name.ar : null;
    return { ...r, name: { ar, en: r?.name?.en ?? (ar ? null : r?.name?.ar ?? null) }, nameScript: ar ? 'ar' : 'latin' };
  });
}

/**
 * Take the official page's Arabic spelling where it names the same player.
 *
 * The two sources never meet on a string for most Egyptians: the official page writes
 * محمود ممدوح and the vendor writes Mahmoud Mamdouh. Where the club and the goal count
 * agree and exactly one candidate fits, that is the same player and his Arabic spelling
 * is taken from the official list. Two candidates is no match, and the row is left as it
 * was rather than guessed at.
 */
export function mergeOfficialNames(rows = [], official = []) {
  const differences = [];
  const key = (v) => normName(String(v ?? ''));
  const idOf = (r) => String(r?.teamId ?? '').replace(/^pa-egy-/, '');
  // The official list and our summed one need not share a club id space - the league
  // numbers clubs its own way - so a club is the same club when both sides carry an id
  // and they agree, and otherwise when the Arabic name agrees.
  const sameClub = (a, b) => {
    const ia = idOf(a);
    const ib = idOf(b);
    if (ia && ib && ia === ib) return true;
    const na = canonicalClub(a?.teamName?.ar);
    return Boolean(na) && na === canonicalClub(b?.teamName?.ar);
  };
  const byName = new Map();
  for (const r of rows) {
    for (const said of [r?.name?.ar, r?.name?.en]) {
      const k = said ? key(said) : '';
      if (k) byName.set(k, r);
    }
  }
  for (const row of official) {
    let agg = [row?.name?.ar, row?.name?.en].map((said) => (said ? byName.get(key(said)) : null)).find(Boolean) ?? null;
    if (!agg) {
      // Same club and the same goal count. Exactly one candidate or no match at all.
      const cands = rows.filter((r) => sameClub(r, row) && r.goals === row.goals);
      // Two official rows at one club on the same number would both claim the single
      // candidate, which is a guess with a name attached to it. A row that is not
      // unique on its own side is not a match either.
      // Two rows naming the same player are one player, not two rivals: the league list
      // and the page's list overlap, and each must not block the other.
      const nameOf = (r) => key(r?.name?.ar ?? r?.name?.en);
      const rivals = official.filter((o) => o !== row && sameClub(o, row) && o.goals === row.goals && nameOf(o) !== nameOf(row));
      if (cands.length === 1 && !rivals.length) agg = cands[0];
    }
    if (!agg) continue;
    // The official spelling wins over ours even when we already have one: our Arabic came
    // from a Wikipedia lookup, and where that name could not be tied to this player the
    // gate would withhold it and the row would fall back to Latin. The league's own list
    // naming this player at this club is exactly the evidence the gate asks for. A
    // spelling that is replaced is recorded rather than quietly overwritten.
    if (arabicText(row?.name?.ar) && agg.nameArSource !== 'official') {
      const had = arabicText(agg.name?.ar) ? agg.name.ar : null;
      if (had && had !== row.name.ar) differences.push({ player: row.name.ar, nameOfficial: row.name.ar, nameAggregated: had });
      agg.name = { ...agg.name, ar: row.name.ar };
      agg.nameScript = 'ar';
      agg.nameArSource = 'official';
      byName.set(key(row.name.ar), agg);
    }
    // A list marked namesOnly is used for its spelling and nothing else. The league's
    // list covers every scorer of the season, which makes it the best source for an
    // Arabic name and a dangerous source for a number: matched loosely on club and goal
    // count it once took a six-goal forward down to one. Names come from it; the goals
    // stay the sum of the match lines we read ourselves.
    if (row.namesOnly) continue;
    if (agg.goals !== row.goals) differences.push({ player: row?.name?.ar ?? row?.name?.en ?? '', official: row.goals, aggregated: agg.goals });
    agg.goals = row.goals;
  }
  return differences;
}

const tokens = (v) => String(v ?? '').trim().split(/\s+/).filter(Boolean);

/**
 * Whether an Arabic name we looked up can be served as that player's name.
 *
 * A single Latin word is a nickname - "Zizo", "Zico" - and a Wikipedia title lookup on
 * a nickname lands on whichever person carries it, not on this player. An Arabic name
 * much fuller than the Latin one is the same mistake in the other direction: the
 * article belonged to someone else. Either way the row keeps its Latin name and is
 * marked, because a wrong Arabic name on a scorer list is worse than an English one.
 * Only an Arabic spelling an Arabic source gave for this player at this club - the
 * official scorer page - is exempt.
 */
export function nameArabicTrustworthy(row) {
  if (!arabicText(row?.name?.ar)) return false;
  if (row?.nameArSource === 'official') return true;
  const en = tokens(row?.name?.en);
  const ar = tokens(row?.name?.ar);
  if (en.length < 2) return false;
  if (ar.length - en.length >= 2) return false;
  return true;
}

/** Withhold an Arabic name that cannot be confirmed, keeping it beside the row. */
export function markUnconfirmedNames(rows = []) {
  return rows.map((r) => {
    if (!arabicText(r?.name?.ar) || nameArabicTrustworthy(r)) return r;
    return {
      ...r,
      name: { ar: null, en: r?.name?.en ?? r?.name?.ar ?? null },
      nameScript: 'latin',
      nameLatinReason: 'unconfirmed-arabic',
      nameArUnconfirmed: r.name.ar,
    };
  });
}
