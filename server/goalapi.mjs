/**
 * GOAL API adapter (https://api.goal-api.com/v1), free tier.
 *
 * Key: GOAL_API_KEY from this server's environment only, sent as
 * "Authorization: Bearer <key>". Never in the app bundle, never committed.
 *
 * Endpoints used (see docs/goalapi-shape.json):
 *   GET /v1/fixtures?leagueId=<id>&from=YYYY-MM-DD&to=YYYY-MM-DD&limit=100
 *   GET /v1/fixtures/live          (free plan allows it; 25 concurrent live caps)
 *   GET /v1/standings/<leagueId>
 *
 * Fixtures carry matchStatus, matchMinute, matchPeriod, kickoffUtc and the
 * halftime / penalty scores, so the live clock comes from matchMinute instead
 * of the "kickoff + 2h" guess the OpenLigaDB adapter has to make.
 *
 * Verified against the captured shape: the two league ids, the fixture field
 * names, and the fixture totals (Egypt 190, Saudi 306). NOT verified: the
 * standings row shape (only the row counts, 55 for Egypt because the league is
 * split into stages, 18 for Saudi, are known) and any live response. Fixture
 * pagination IS handled: the vendor caps a page at 100 rows, so a season is read
 * page by page through pagedFixtures(). The standings reader below therefore accepts several
 * common field spellings and parses numbers from strings.
 */

import { normName } from './norm.mjs';
import { AR_CLUBS } from './club-names.mjs';
import { vendorSignal } from './timeout.mjs';
import { rememberFdFixture } from './fd-hints.mjs';
import { venueLabel } from './venues.mjs';

export const GOAL_BASE = 'https://api.goal-api.com/v1';

export const LEAGUES = [
  {
    key: 'egy', id: 'cmr77dwd000irrx06go0ax033', season: '2026/2027',
    name: { ar: 'الدوري المصري', en: 'Egyptian Premier League' },
    country: { ar: 'مصر', en: 'Egypt' },
    short: 'EGY', color: '#C8102E', colorAlt: '#111111',
  },
  {
    key: 'ksa', id: 'cmr77dvw600b9rx06euixf818', season: '2026/2027',
    name: { ar: 'دوري روشن السعودي', en: 'Saudi Pro League' },
    country: { ar: 'السعودية', en: 'Saudi Arabia' },
    short: 'KSA', color: '#00563F', colorAlt: '#FFFFFF',
  },
];

// A name is never null in one language while it exists in the other: the app
// draws the Arabic cell first, and a null there is an empty name on screen.
const L = (ar, en) => ({ ar: ar ?? en ?? '', en: en ?? ar ?? '' });
const norm = normName;

/** Vendor English club name -> Arabic. Missing names fall back to English. */
/**
 * Keys are the *normalised* club name (see server/norm.mjs): lowercase, no
 * fc/sc/club/cf/saudi/the, no punctuation, single spaces. A key written any
 * other way can never match, so scripts/test-aliases.mjs fails on one instead of
 * letting it silently render English.
 */
export const AR_NAMES = {
  'olympic': 'الأوليمبي', 'olympic el qanah': 'أولمبيك القناة', 'neom': 'نيوم',
  'al ahly': 'الأهلي', 'ahly': 'الأهلي', 'zamalek': 'الزمالك', 'pyramids': 'بيراميدز',
  'al masry': 'المصري', 'masry': 'المصري',
  'ceramica cleopatra': 'سيراميكا كليوباترا', 'ceramica': 'سيراميكا كليوباترا',
  'modern sport': 'مودرن سبورت', 'modern future': 'مودرن سبورت', 'future': 'مودرن سبورت',
  'al ittihad alexandria': 'الاتحاد السكندري', 'ittihad alexandria': 'الاتحاد السكندري',
  'smouha': 'سموحة', 'ismaily': 'الإسماعيلي', 'el ismaily': 'الإسماعيلي',
  'tala ea el gaish': 'طلائع الجيش', 'talaea el gaish': 'طلائع الجيش', 'tala ea': 'طلائع الجيش',
  // spellings the live GOAL feed uses that the table did not cover yet
  'el gaish': 'طلائع الجيش', 'national bank egypt': 'البنك الأهلي',
  'ghazl el mahallah': 'غزل المحلة', 'abu qir semad': 'أبو قير للأسمدة',
  'enppi': 'إنبي', 'national bank': 'البنك الأهلي', 'national bank of egypt': 'البنك الأهلي',
  'pharco': 'فاركو', 'al mokawloon': 'المقاولون العرب', 'arab contractors': 'المقاولون العرب',
  'mokawloon': 'المقاولون العرب', 'baladeyet el mahalla': 'بلدية المحلة', 'el gouna': 'الجونة',
  'wadi degla': 'وادي دجلة', 'zed': 'زد',
  'abo qir semad': 'أبو قير للأسمدة', 'petrojet': 'بتروجت', 'haras el hodoud': 'حرس الحدود',
  'aswan': 'أسوان', 'dakhleya': 'الداخلية',
  'asyut petroleum': 'بترول أسيوط', 'suez petrojet': 'بتروجت',
  'al mokawloon al arab': 'المقاولون العرب', 'ghazl al mahalla': 'غزل المحلة',
  'al sharkeyah enppi': 'إنبي', 'al faisaly': 'الفيصلي',
  'ghazl el mahalla': 'غزل المحلة', 'el sekka el hadid': 'السكة الحديد',
  'kahraba ismailia': 'كهرباء الإسماعيلية', 'tersana': 'الترسانة',
  'al hilal': 'الهلال', 'hilal': 'الهلال', 'al nassr': 'النصر', 'nassr': 'النصر',
  'al ittihad': 'الاتحاد', 'ittihad': 'الاتحاد', 'al ahli': 'الأهلي', 'ahli': 'الأهلي',
  'al shabab': 'الشباب', 'shabab': 'الشباب', 'al ettifaq': 'الاتفاق', 'ettifaq': 'الاتفاق',
  'al taawoun': 'التعاون', 'taawoun': 'التعاون', 'al fateh': 'الفتح', 'fateh': 'الفتح',
  'al fayha': 'الفيحاء', 'fayha': 'الفيحاء', 'al riyadh': 'الرياض', 'riyadh': 'الرياض',
  'damac': 'ضمك', 'al khaleej': 'الخليج', 'khaleej': 'الخليج', 'al wehda': 'الوحدة',
  'wehda': 'الوحدة', 'al raed': 'الرائد', 'raed': 'الرائد', 'al okhdood': 'الأخدود',
  'okhdood': 'الأخدود', 'al hazem': 'الحزم', 'hazem': 'الحزم', 'abha': 'أبها',
  'al diriyah': 'الدرعية', 'diriyah': 'الدرعية', 'al najma': 'النجمة', 'najma': 'النجمة',
  'al kholood': 'الخلود', 'kholood': 'الخلود', 'al qadsiah': 'القادسية', 'qadsiah': 'القادسية',
  'al orobah': 'العروبة', 'orobah': 'العروبة', 'al tai': 'الطائي', 'tai': 'الطائي',
  'al batin': 'الباطن', 'batin': 'الباطن', 'neom': 'نيوم',
  'al jabalain': 'الجبلاين', 'al ain': 'العين', 'al shoulla': 'الشعلة',
};

/** Clubs whose crest is bundled in the app (assets/crests/*.png). */
/**
 * Keys are the *normalised* club name (see server/norm.mjs): lowercase, no
 * fc/sc/club/cf/saudi/the, no punctuation, single spaces. A key written any
 * other way can never match, so scripts/test-aliases.mjs fails on one instead of
 * letting it silently render English.
 */
export const CREST_KEYS = {
  'al ahly': 'ahly', 'ahly': 'ahly', 'zamalek': 'zam', 'pyramids': 'pyr',
  'al masry': 'mas', 'masry': 'mas', 'ceramica cleopatra': 'cer', 'ceramica': 'cer',
  'modern sport': 'fut', 'modern future': 'fut', 'future': 'fut',
  'al ittihad alexandria': 'itt', 'ittihad alexandria': 'itt', 'smouha': 'smo',
  'ismaily': 'ism', 'el ismaily': 'ism',
};

const PALETTE = [
  ['#D2122E', '#FFFFFF'], ['#0B3D91', '#C9A227'], ['#00843D', '#FFFFFF'], ['#00563F', '#FFFFFF'],
  ['#F5A623', '#111111'], ['#1B3C8C', '#FFFFFF'], ['#0D47A1', '#FFFFFF'], ['#E4002B', '#111111'],
  ['#6A1B9A', '#FFFFFF'], ['#F9A825', '#111111'],
];

const num = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const digits = String(v).replace(/[^0-9.-]/g, '');
  // "Not Started", "TBD" and friends carry no number: never read them as 0
  if (digits === '' || digits === '-' || digits === '.') return null;
  const n = Number(digits);
  return Number.isFinite(n) ? n : null;
};

export const mapStatus = (s) => {
  const v = String(s || '').toUpperCase();
  if (['FINISHED', 'FT', 'AET', 'PEN', 'AWARDED'].includes(v)) return 'finished';
  if (['POSTPONED', 'CANC', 'CANCELLED', 'ABANDONED', 'SUSPENDED', 'INT'].includes(v)) return 'postponed';
  if (['LIVE', '1H', '2H', 'HT', 'ET', 'P', 'BT', 'IN_PLAY', 'INPLAY', 'STARTED', 'PLAYING'].includes(v)) return 'live';
  return 'upcoming';
};

/** Live clock from matchMinute (number or numeric string; "Not Started" is null). */
export const liveMinute = (f) => {
  const m = num(f?.matchMinute);
  if (m !== null && m >= 0) return m;
  const elapsed = num(f?.matchElapsed);
  return elapsed !== null && elapsed >= 0 ? elapsed : undefined;
};

const teamKey = (leagueKey, id) => `go-${leagueKey}-${id}`;

/** One league's fixtures -> the app's Dataset pieces. Pure, so it can be tested. */
/**
 * A name that is not a name. The source sends "Team" for a club it cannot name,
 * and drawing that next to a real club reads as our bug.
 */
const PLACEHOLDER_NAMES = new Set(['team', 'tbd', 'tba', 'unknown', 'n/a', 'na', '-', '?', 'team fc']);
export const isPlaceholderName = (name) => {
  const key = String(name ?? '').trim().toLowerCase();
  return !key || PLACEHOLDER_NAMES.has(key);
};

/**
 * Clubs the vendor leaves unnamed, named from the badge it sends for them.
 *
 * The Egyptian Second Division A carries a club whose name comes back as
 * "Team FC" with an empty stadium and no coach, so every one of its fixtures was
 * being dropped - a club that plays every week vanished from the day and from
 * the table. Its badge is 23150_dayrout.jpg, and the club is نادي ديروط, which
 * plays in that division: its own site (dayroutsc.com) reports its matches
 * against Kahrabaa Ismailia, a club in the same table. The key is the badge's
 * own file slug, so the fix follows the badge rather than a vendor id that may
 * change.
 */
const PLACEHOLDER_CLUB_FIXES = { dayrout: 'Dayrout' };

/** The club slug inside a badge url, e.g. 23150_dayrout.jpg -> dayrout. */
const badgeSlug = (badge) => {
  const m = /_([a-z0-9]+)\.(?:jpe?g|png|webp|svg)(?:\?|$)/i.exec(String(badge ?? ''));
  return m ? m[1].toLowerCase() : null;
};

/**
 * The real name of a club the vendor leaves unnamed, or null.
 *
 * Exported because the standings table builds its own team records from the
 * vendor's rows, and it was the last place the placeholder survived: the same
 * club arrived there as "Team FC" beside its own badge.
 */
export const placeholderClubName = (badge) => PLACEHOLDER_CLUB_FIXES[badgeSlug(badge)] ?? null;

export function mapLeague(leagueKey, fixtures, defOverride = null) {
  const def = defOverride ?? LEAGUES.find((l) => l.key === leagueKey);
  if (!def) throw new Error(`unknown league ${leagueKey}`);
  const leagueId = `go-${def.key}`;
  const teams = {};
  const matches = [];
  const details = {};
  const table = new Map();
  let logoUrl = null;
  let dropped = 0;

  const touch = (id, name, badge) => {
    const key = teamKey(def.key, id ?? norm(name));
    if (!teams[key]) {
      const n = norm(name);
      const idx = Object.keys(teams).length;
      teams[key] = {
        id: key, leagueId,
        name: L(AR_NAMES[n] ?? AR_CLUBS[n] ?? name, name),
        short: String(name || '').replace(/[^A-Za-z\u0600-\u06FF ]/g, '').split(/\s+/)
          .filter(Boolean).map((w) => w[0]).join('').slice(0, 3).toUpperCase(),
        city: def.country,
        colors: PALETTE[idx % PALETTE.length],
        stadium: L('', ''), founded: 0, coach: L('', ''),
        glyph: idx % 20,
        crestKey: CREST_KEYS[n],
        crestUrl: badge || undefined,
      };
      table.set(key, { teamId: key, played: 0, won: 0, drawn: 0, lost: 0, gf: 0, ga: 0, points: 0, form: [] });
    }
    return key;
  };

  for (const f of (Array.isArray(fixtures) ? fixtures : fixtures ? [fixtures] : [])) {
    if (!f || !f.homeTeamId || !f.awayTeamId) continue;
    const homeBadge = f.teamHomeBadge ?? f.homeTeam?.badge;
    const awayBadge = f.teamAwayBadge ?? f.awayTeam?.badge;
    // A club the vendor cannot name is named from its badge before the
    // placeholder check, so its fixtures are drawn instead of dropped.
    const homeName = PLACEHOLDER_CLUB_FIXES[badgeSlug(homeBadge)] ?? f.homeTeam?.name ?? f.homeTeamName;
    const awayName = PLACEHOLDER_CLUB_FIXES[badgeSlug(awayBadge)] ?? f.awayTeam?.name ?? f.awayTeamName;
    // The source fills in a placeholder for a club it cannot name - "Team" is
    // the one we have seen, on the Egyptian second division. A row reading
    // الإسماعيلي against "Team" is worse than a missing fixture, so the fixture
    // is dropped rather than drawn.
    if (isPlaceholderName(homeName) || isPlaceholderName(awayName)) {
      dropped += 1;
      continue;
    }
    const homeId = touch(f.homeTeamId, homeName, homeBadge);
    const awayId = touch(f.awayTeamId, awayName, awayBadge);
    const status = mapStatus(f.matchStatus);
    const scored = status === 'finished' || status === 'live';
    const hs = scored ? num(f.homeTeamScore ?? f.homeTeamFtScore) : null;
    const as = scored ? num(f.awayTeamScore ?? f.awayTeamFtScore) : null;
    const id = `go-${def.key}-${f.id}`;
    if (!logoUrl && f.leagueLogo) logoUrl = f.leagueLogo;

    // Recorded so a Saudi match can be resolved to its PitchAPI twin later, by
    // the UTC day and both club names. GOAL owns the score and the table; the
    // sheet, the events and the statistics come from PitchAPI, and only when the
    // resolution is unambiguous.
    rememberFdFixture({
      id, leagueId: def.key,
      homeId, awayId,
      kickoff: new Date(f.kickoffUtc || f.matchDate).toISOString(),
      homeName: f.homeTeam?.name ?? f.homeTeamName ?? '', awayName: f.awayTeam?.name ?? f.awayTeamName ?? '',
      homeShort: teams[homeId]?.short ?? '', awayShort: teams[awayId]?.short ?? '',
      homeCrest: teams[homeId]?.crestUrl ?? '', awayCrest: teams[awayId]?.crestUrl ?? '',
      venue: f.matchStadium ?? '',
      status, homeScore: hs, awayScore: as,
      minute: status === 'live' ? liveMinute(f) : undefined,
    });
    matches.push({
      id, leagueId, homeId, awayId,
      kickoff: new Date(f.kickoffUtc || f.matchDate).toISOString(),
      status,
      minute: status === 'live' ? liveMinute(f) : undefined,
      homeScore: hs, awayScore: as,
      round: L(f.matchRound ? `الجولة ${f.matchRound}` : '', f.matchRound ? `Matchday ${f.matchRound}` : ''),
      // The heading the app groups by, in the same words as `round`: a row that carries
      // one and not the other is reported as named while the screen shows nothing under
      // it. roundSort orders the rounds of one competition.
      ...(() => {
        const day = Number(f.matchRound);
        if (!Number.isFinite(day) || day <= 0) return { roundName: null, roundSort: null };
        return { roundName: L(`الجولة ${day}`, `Matchday ${day}`), roundSort: 100 + day };
      })(),
      // The vendor sends the ground in English; the Arabic name comes from the venue
      // table, and an unknown ground is left without one rather than printed in Latin
      // inside an Arabic card.
      venue: venueLabel(f.matchStadium ?? ''),
    });
    details[id] = { events: [], stats: null, lineups: null, h2h: [], ratings: [] };

    if (status === 'finished' && hs !== null && as !== null) {
      const h = table.get(homeId);
      const a = table.get(awayId);
      h.played += 1; a.played += 1;
      h.gf += hs; h.ga += as; a.gf += as; a.ga += hs;
      if (hs > as) { h.won += 1; h.points += 3; a.lost += 1; h.form.push('W'); a.form.push('L'); }
      else if (hs < as) { a.won += 1; a.points += 3; h.lost += 1; h.form.push('L'); a.form.push('W'); }
      else { h.drawn += 1; a.drawn += 1; h.points += 1; a.points += 1; h.form.push('D'); a.form.push('D'); }
    }
  }

  const computed = Array.from(table.values()).sort(
    (x, y) => y.points - x.points || (y.gf - y.ga) - (x.gf - x.ga) || y.gf - x.gf,
  );
  for (const row of computed) row.form = row.form.slice(-5);

  return {
    league: {
      id: leagueId, name: def.name, country: def.country, short: def.short,
      color: def.color, colorAlt: def.colorAlt, freeFeed: true,
      logoUrl: logoUrl ?? def.logoUrl ?? undefined,
    },
    teams, matches, details, computed,
  };
}

/**
 * Standings rows -> StandingRow[], one table per league.
 *
 * Two things about the vendor payload that broke this before:
 *  - The numbers live under overallLeague* keys (overallLeaguePlayed, PTS, W, D,
 *    L, GF, GA, Position) and arrive as strings, so reading played/points/won
 *    alone found nothing and every club came out at zero.
 *  - The response repeats the same clubs across stages (Current, Championship
 *    Group, Relegation Group, and an unlabelled copy): 55 rows for 20 clubs.
 *    Keeping every stage put a club in the table two or three times.
 * So: read the overallLeague* spellings, keep one stage (the live "Current"
 * table, else the largest one), and dedupe by team id.
 */
export function mapStandings(leagueKey, rows, teams, defOverride = null) {
  const def = defOverride ?? LEAGUES.find((l) => l.key === leagueKey);
  const mapped = [];
  for (const r of rows ?? []) {
    if (!r) continue;
    const team = r.team && typeof r.team === 'object' ? r.team : null;
    const name = r.teamName ?? r.name ?? team?.name ?? (typeof r.team === 'string' ? r.team : '');
    const id = r.teamId ?? team?.id ?? r.id ?? norm(name);
    const key = teamKey(def.key, id);
    if (!teams[key]) continue; // a club the fixtures never introduced
    const stage = r.stageName ?? r.stage ?? r.groupName ?? r.group ?? null;
    const stageLabel = stage === null || stage === undefined || stage === '' ? null : String(stage);
    const position = num(r.overallLeaguePosition ?? r.position ?? r.rank ?? r.place);
    mapped.push({
      teamId: key,
      played: num(r.overallLeaguePlayed ?? r.played ?? r.matchesPlayed ?? r.gamesPlayed ?? r.playedGames ?? r.mp) ?? 0,
      won: num(r.overallLeagueW ?? r.win ?? r.won ?? r.wins ?? r.w) ?? 0,
      drawn: num(r.overallLeagueD ?? r.draw ?? r.drawn ?? r.draws ?? r.d) ?? 0,
      lost: num(r.overallLeagueL ?? r.loss ?? r.lost ?? r.losses ?? r.l) ?? 0,
      gf: num(r.overallLeagueGF ?? r.goalsFor ?? r.goals_for ?? r.scored ?? r.gf ?? r.forGoals) ?? 0,
      ga: num(r.overallLeagueGA ?? r.goalsAgainst ?? r.goals_against ?? r.conceded ?? r.ga ?? r.againstGoals) ?? 0,
      points: num(r.overallLeaguePTS ?? r.points ?? r.pts ?? r.point) ?? 0,
      form: [],
      stage: stageLabel,
      position,
    });
  }

  // One stage only: the "Current" table when the vendor labels one, otherwise
  // whichever stage carries the most rows.
  const stageCounts = new Map();
  for (const row of mapped) stageCounts.set(row.stage, (stageCounts.get(row.stage) ?? 0) + 1);
  let chosen = Array.from(stageCounts.keys()).find((k) => typeof k === 'string' && k.toLowerCase() === 'current');
  if (chosen === undefined) {
    chosen = Array.from(stageCounts.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  }

  const seen = new Set();
  const out = [];
  for (const row of mapped) {
    if (row.stage !== chosen) continue;
    if (seen.has(row.teamId)) continue; // same club listed twice in one stage
    seen.add(row.teamId);
    const { stage, position, ...rest } = row;
    // The vendor's stage name is English ("Current"), and an Arabic screen that prints
    // it is showing the vendor's word rather than ours. The one label every competition
    // carries is the live table, so it is named in Arabic; any other stage keeps the
    // vendor's own wording rather than a guess.
    const stageAr = typeof stage === 'string' && stage.trim().toLowerCase() === 'current' ? 'الترتيب الحالي' : stage;
    out.push({ ...rest, ...(stage ? { stage: { ar: stageAr, en: stage } } : {}), _position: position });
  }

  // The vendor's own order when every row carries a position, else points.
  const ordered = out.every((r) => typeof r._position === 'number' && Number.isFinite(r._position));
  out.sort((x, y) => (ordered
    ? x._position - y._position
    : y.points - x.points || (y.gf - y.ga) - (x.gf - x.ga) || y.gf - x.gf));
  for (const row of out) delete row._position;
  return out;
}

/**
 * Is this fixture worth polling? Accepts a raw vendor fixture (matchStatus /
 * kickoffUtc) or an already mapped match (status / kickoff), because the cache
 * holds raw fixtures.
 */
export function fixtureOpen(f, now = Date.now()) {
  const status = mapStatus(f?.matchStatus ?? f?.status);
  if (status === 'finished' || status === 'postponed') return false;
  const raw = f?.kickoffUtc ?? f?.kickoff ?? f?.matchDate;
  const t = new Date(raw).getTime();
  if (!Number.isFinite(t)) return false;
  return t > now - 3 * 3600_000 && t < now + 6 * 3600_000;
}

/** Worth polling only while a fixture is live or close to kickoff. */
export function hasOpenMatch(matches, now = Date.now()) {
  return (matches ?? []).some((m) => fixtureOpen(m, now));
}

/**
 * A refusal from GOAL, with the reason the headers give.
 *
 * Their 429 is two different things: a burst ceiling (130 a second, 6,000 a
 * minute) that clears on its own, or the plan's DAILY quota, which only clears at
 * the reset. A bare "goal-api 429" cannot tell them apart, and the answer differs
 * - wait a minute, or stop asking until tomorrow - so the headers travel with the
 * error instead of being thrown away.
 */
async function refusal(res) {
  const parts = [`goal-api ${res.status}`];
  const type = res.headers.get('x-ratelimit-type');
  const remaining = res.headers.get('x-ratelimit-remaining');
  const reset = res.headers.get('x-ratelimit-reset');
  const retryAfter = res.headers.get('retry-after');
  let code = '';
  let said = '';
  try {
    const text = await res.text();
    try {
      const body = JSON.parse(text);
      code = String(body?.code ?? body?.error?.code ?? body?.error ?? body?.message ?? '').slice(0, 60);
      said = String(body?.message ?? body?.error?.message ?? body?.detail ?? '').slice(0, 120);
    } catch {
      // Not JSON: the text itself is the only thing they told us.
      said = text.slice(0, 120).replace(/\s+/g, ' ');
    }
  } catch { /* a body we cannot read tells us nothing */ }
  if (code) parts.push(code);
  if (said && said !== code) parts.push(said);
  if (type) parts.push(`window ${type}`);
  if (remaining !== null && remaining !== undefined) parts.push(`remaining ${remaining}`);
  if (reset) parts.push(`reset ${reset}`);
  if (retryAfter) parts.push(`retry-after ${retryAfter}`);
  // Their documentation says a refusal carries the four rate-limit headers. If
  // one does not, the honest answer is to say what it did send rather than to
  // assume they were there and got lost: every header name and value goes into
  // the message, capped, so the next refusal answers the question by itself.
  if (!type && !remaining && !reset) {
    const sent = [];
    for (const [k, v] of res.headers.entries()) {
      if (sent.length >= 12) break;
      sent.push(`${k}=${String(v).slice(0, 40)}`);
    }
    parts.push(sent.length ? `headers [${sent.join('; ')}]` : 'no headers');
  }
  const err = new Error(parts.join(', '));
  err.status = res.status;
  err.retryable = res.status === 429;
  const retry = Number(retryAfter);
  if (Number.isFinite(retry) && retry > 0) err.retryAfterSeconds = retry;
  return err;
}

async function call(path, apiKey) {
  const res = await fetch(`${GOAL_BASE}${path}`, {
    headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
    signal: vendorSignal(),
  });
  if (!res.ok) throw await refusal(res);
  const body = await res.json();
  return Array.isArray(body) ? body : body.data ?? body.fixtures ?? body.response ?? [];
}

/** Like call(), but keeps the envelope's pagination block. */
async function callWithPagination(path, apiKey) {
  const res = await fetch(`${GOAL_BASE}${path}`, {
    headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
    signal: vendorSignal(),
  });
  if (!res.ok) throw await refusal(res);
  const body = await res.json();
  if (Array.isArray(body)) return { data: body, pagination: null };
  return {
    data: body.data ?? body.fixtures ?? body.response ?? [],
    pagination: body.pagination ?? null,
  };
}

/**
 * Every fixture for a competition, page by page.
 *
 * The vendor caps a page at 100 rows: a whole Saudi season is 306 fixtures, so a
 * single call returns a third of the season and the rest silently disappears -
 * which is exactly what happened before this existed. Each page is requested
 * with an explicit offset, pages are merged by fixture id, and the loop stops on
 * `pagination.hasMore === false`, on a short page, or once the reported total is
 * reached. maxPages is a guard, not the expected path.
 *
 * `pagedFixtures` is load-bearing: without it the Saudi league drops to 100
 * fixtures. scripts/test-goalapi.mjs fails if it goes missing.
 */
export async function pagedFixtures(leagueId, apiKey, { from, to, pageSize = 100, maxPages = 12 } = {}) {
  const f = from ?? `${new Date().getFullYear()}-07-01`;
  const t = to ?? `${new Date().getFullYear() + 1}-06-30`;
  const out = new Map();
  let offset = 0;
  for (let page = 0; page < maxPages; page += 1) {
    const { data, pagination } = await callWithPagination(
      `/fixtures?leagueId=${encodeURIComponent(leagueId)}&from=${f}&to=${t}&limit=${pageSize}&offset=${offset}`,
      apiKey,
    );
    for (const m of data) {
      out.set(m?.id ?? `${m?.homeTeamId}-${m?.awayTeamId}-${m?.kickoffUtc}`, m);
    }
    if (!data.length) break;
    const total = Number(pagination?.total);
    if (Number.isFinite(total) && out.size >= total) break;
    const hasMore = pagination ? Boolean(pagination.hasMore) : data.length === pageSize;
    if (!hasMore) break;
    offset += pageSize;
  }
  return Array.from(out.values());
}

export function fetchFixtures(leagueKey, apiKey, opts = {}) {
  const def = LEAGUES.find((l) => l.key === leagueKey);
  if (!def) throw new Error(`unknown league ${leagueKey}`);
  return pagedFixtures(def.id, apiKey, opts);
}

export const fetchLive = (apiKey) => call('/fixtures/live', apiKey);

/** Any GOAL competition by vendor id, for leagues outside the fixed list. */
export function fetchFixturesById(leagueId, apiKey, opts = {}) {
  return pagedFixtures(leagueId, apiKey, opts);
}

export function fetchStandingsById(leagueId, apiKey) {
  return call(`/standings/${encodeURIComponent(leagueId)}`, apiKey);
}

export function fetchStandings(leagueKey, apiKey) {
  const def = LEAGUES.find((l) => l.key === leagueKey);
  if (!def) throw new Error(`unknown league ${leagueKey}`);
  return call(`/standings/${def.id}`, apiKey);
}

/**
 * Cache. Fixtures change slowly; the live endpoint is rate limited (1,000
 * requests/day, 25 concurrent live matches on the free plan), so it is polled
 * at most every 30 s and only while this league has an open match, and its
 * response is applied only to fixtures already in the list.
 */
export function createCache({ fetchFixtures: getFixtures, fetchLive: getLive, now = () => Date.now() }) {
  const state = new Map();
  const LIVE_MS = 30_000;
  const OPEN_MS = 60_000;
  const IDLE_MS = 10 * 60_000;

  const inflight = new Map();
  async function fixturesFor(key, { force = false } = {}) {
    const s = state.get(key);
    const t = now();
    const ttl = s && hasOpenMatch(s.matches, t) ? OPEN_MS : IDLE_MS;
    if (!force && s && t - s.at < ttl) return s;
    // A second caller for the same competition waits on the first call instead
    // of making another one. Every request counts against the plan's daily
    // quota, so a burst of readers must not become a burst of calls.
    const pending = inflight.get(key);
    if (pending) return pending;
    const run = (async () => {
      try {
        const list = await getFixtures(key);
        const next = { matches: list, at: now(), liveAt: s?.liveAt ?? 0 };
        state.set(key, next);
        return next;
      } catch (e) {
        if (s) return s; // keep the last good fixtures
        throw e;
      } finally {
        inflight.delete(key);
      }
    })();
    inflight.set(key, run);
    return run;
  }

  /** Overlay live scores on the fixtures we already hold. Never fetches a league. */
  async function withLive(key) {
    const s = await fixturesFor(key);
    const t = now();
    if (!hasOpenMatch(s.matches, t) || t - s.liveAt < LIVE_MS) return s.matches;
    try {
      const live = await getLive();
      const byId = new Map();
      for (const f of live ?? []) byId.set(f.id ?? f.apiId, f);
      s.matches = s.matches.map((f) => {
        const hit = byId.get(f.id) ?? byId.get(f.apiId);
        if (!hit) return f;
        const status = mapStatus(hit.matchStatus);
        if (status === 'upcoming' || status === 'postponed') return f;
        const hs = num(hit.homeTeamScore ?? hit.homeTeamFtScore);
        const as = num(hit.awayTeamScore ?? hit.awayTeamFtScore);
        return {
          ...f,
          matchStatus: hit.matchStatus ?? f.matchStatus,
          matchMinute: hit.matchMinute ?? f.matchMinute,
          homeTeamScore: hs ?? f.homeTeamScore,
          awayTeamScore: as ?? f.awayTeamScore,
        };
      });
      s.liveAt = t;
    } catch {
      /* a live hiccup must not blank the fixtures */
    }
    return s.matches;
  }

  return { fixturesFor, withLive, _state: state };
}

export async function buildGoalDataset(apiKey, { keys = ['ksa'], cache } = {}) {
  if (!apiKey) throw new Error('server has no GOAL_API_KEY configured');
  const c = cache ?? createCache({
    fetchFixtures: (k) => fetchFixtures(k, apiKey),
    fetchLive: () => fetchLive(apiKey),
  });
  const out = { leagues: [], teams: {}, matches: [], details: {}, standings: {}, scorers: {}, players: {}, news: [] };
  const errors = [];

  for (const key of keys) {
    try {
      const raw = await c.withLive(key);
      const part = mapLeague(key, raw);
      let table = part.computed;
      try {
        const rows = await fetchStandings(key, apiKey);
        const mapped = mapStandings(key, rows, part.teams);
        if (mapped.length) table = mapped;
      } catch (e) {
        errors.push(`${key} standings: ${e && e.message ? e.message : e}`);
      }
      out.leagues.push(part.league);
      Object.assign(out.teams, part.teams);
      out.matches.push(...part.matches);
      Object.assign(out.details, part.details);
      out.standings[part.league.id] = table;
      out.scorers[part.league.id] = [];
    } catch (e) {
      errors.push(`${key}: ${e && e.message ? e.message : e}`);
    }
  }
  if (!out.leagues.length) throw new Error(errors.join('; ') || 'goal-api returned nothing');
  return { ...out, updatedAt: new Date().toISOString(), source: 'goalapi', errors };
}
