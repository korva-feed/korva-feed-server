/**
 * One day, every competition.
 *
 * The home day view must render a full day in a single request: firing one
 * request per competition would be 76 calls for a screen that a person opens
 * and closes. So the server assembles the day from what it already holds -
 * each provider's fixture cache - slices it to the requested calendar day, and
 * groups the result by competition in the order the app should draw.
 *
 * This module is pure assembly: no network, no vendor keys. The caller passes
 * "parts" (one per competition: league meta + matches + teams) and gets back a
 * day payload. server/index.mjs owns where those parts come from and their
 * caches; scripts/test-dayfeed.mjs exercises this file with stubs.
 *
 * Timezone matters: a 21:00 Cairo kickoff is 19:00 UTC, so slicing on the UTC
 * date would put it on the wrong day. Every comparison is made in the requested
 * timezone (default Africa/Cairo, the app's audience).
 */

import { applyClubColours } from './club-colours.mjs';

export const DEFAULT_TZ = 'Africa/Cairo';

/**
 * Group order for the day: the leagues he follows first, then the big European
 * five, then everything else alphabetically by country and name. Ids match the
 * provider league ids used by the app (egy/ksa for the Arab feed, pl/pd/sa/bl1/
 * fl1/cl for football-data.org).
 */
// Egypt first, then the Egyptian cups, then Saudi Arabia: an Egyptian reader opening
// اليوم should find his own league and his own cup above another country's league. The
// cup used to sit below the Saudi league because it was not in this order at all, and a
// competition outside the order ranks behind every one inside it.
export const DAY_ORDER = ['egy', 'egy-cup', 'egy-super-cup', 'ksa', 'pl', 'pd', 'sa', 'bl1', 'fl1', 'cl'];

/**
 * Within "everything else", the countries he follows come before the rest, so
 * the Egyptian second division and the King's Cup sit above, say, the Austrian
 * Bundesliga instead of being scattered alphabetically.
 */
export const DAY_COUNTRY_ORDER = ['Egypt', 'Saudi Arabia'];

/**
 * The same competition answers to several ids: the catalogue row, the served
 * feed id, and the app's short key (Egypt is `pa-egy` from PitchAPI and `egy` in
 * DAY_ORDER). Ranking by the raw id would drop Egypt and Saudi to the bottom,
 * so the id is resolved to its short key first - by feed id, then by name.
 */
export const DAY_ALIASES = {
  'pa-egy': 'egy',
  'pa-ksa': 'ksa',
  'go-ksa': 'ksa',
  'egyptian premier league': 'egy',
  'saudi pro league': 'ksa',
  'saudi league': 'ksa',
  'premier league': 'pl',
  'la liga': 'pd',
  'serie a': 'sa',
  bundesliga: 'bl1',
  'ligue 1': 'fl1',
  'champions league': 'cl',
};

const canonicalId = (id, name) => DAY_ALIASES[id]
  ?? DAY_ALIASES[String(name?.en ?? '').toLowerCase()]
  ?? id;

/** Providers prefix the vendor id (`pa-l_4DWyTT`, `go-cmr77...`). */
const bareId = (id) => String(id ?? '').replace(/^(pa|go)-/, '');

const rankOf = (id, name, priority) => {
  // Try the id as served, then the bare vendor id, then the short key. A
  // configured extra is named by its vendor id, so the bare form is what
  // matches it.
  for (const candidate of [id, bareId(id), canonicalId(id, name), canonicalId(bareId(id), name)]) {
    const i = priority.indexOf(candidate);
    if (i !== -1) return i;
  }
  return priority.length;
};

const countryRankOf = (country, order) => {
  const i = order.indexOf(String(country?.en ?? ''));
  return i === -1 ? order.length : i;
};

const dayFormatter = new Map();
const formatterFor = (tz) => {
  let f = dayFormatter.get(tz);
  if (!f) {
    // en-CA renders YYYY-MM-DD, which sorts and compares as a plain string.
    f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
    dayFormatter.set(tz, f);
  }
  return f;
};

/** The calendar day a kickoff falls on, in `tz`, as YYYY-MM-DD. */
export function dayKey(iso, tz = DEFAULT_TZ) {
  const t = new Date(iso);
  if (!Number.isFinite(t.getTime())) return null;
  return formatterFor(tz).format(t);
}

/** YYYY-MM-DD + n days, without drifting across DST (noon UTC anchor). */
export function addDays(date, n) {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/**
 * Assemble one day.
 *
 * parts: [{ id, name, country, short, color, colorAlt, logoUrl, provider,
 *           delayed, matches: Match[], teams: Record<string, Team> }]
 *
 * Returns the competitions that actually play that day, each with its own
 * matches in kickoff order, plus a flat match list and a shared team map so the
 * app can render rows without a second request. A competition with no fixtures
 * that day is omitted - the day view is a list of what is on, not of what
 * exists.
 */
export function buildDay({
  date, tz = DEFAULT_TZ, parts = [], priority = DAY_ORDER, countryOrder = DAY_COUNTRY_ORDER, now = Date.now(),
}) {
  const competitions = [];
  const teams = {};
  const matches = [];
  const errors = [];

  for (const part of parts) {
    if (!part) continue;
    const forDay = (part.matches ?? [])
      .filter((m) => m && m.kickoff && dayKey(m.kickoff, tz) === date)
      .sort((a, b) => new Date(a.kickoff).getTime() - new Date(b.kickoff).getTime());
    if (part.error) errors.push({ id: part.id, error: String(part.error) });
    if (!forDay.length) continue;

    for (let i = 0; i < forDay.length; i += 1) {
      const m = forDay[i];
      for (const id of [m.homeId, m.awayId]) {
        const team = part.teams?.[id];
        if (team) teams[id] = team;
      }
      // Every match carries its competition name in both languages, so a card
      // showing one match does not have to go back to the competition list to
      // find out what it is.
      const named = m.competition ? m : { ...m, competition: part.name ?? { ar: null, en: null } };
      forDay[i] = named;
      matches.push(named);
    }

    // Verified club colours, so the kit-coloured ring on each player is real.
    applyClubColours(part.teams ?? {});
    competitions.push({
      id: part.id,
      name: part.name,
      country: part.country,
      short: part.short,
      color: part.color,
      colorAlt: part.colorAlt,
      logoUrl: part.logoUrl,
      provider: part.provider,
      // Which source answered, when a part came from a second provider because
      // the first refused. Absent on a normal part.
      ...(part.source ? { source: part.source } : {}),
      ...(part.fallback ? { fallback: true } : {}),
      // When a competition's rows come from the last read we hold rather than a read
      // just now, the time of that read rides along, so a screen can say how old it is
      // instead of drawing a stored fact as a current one.
      ...(part.readAt ? { readAt: part.readAt } : {}),
      delayed: Boolean(part.delayed),
      count: forDay.length,
      live: forDay.filter((m) => m.status === 'live' || m.status === 'ht').length,
      matches: forDay,
    });
  }

  // One fixture, drawn once.
  //
  // A tie can arrive from two sources - the cup's own feed and a league feed that also
  // carries the cup - and the day then drew the same match twice, once with Arabic club
  // names and once with Latin ones, so a name comparison missed it. Two rows are the
  // same fixture when they start within ten minutes of each other and each club matches
  // by name in either language. The row that carries a round heading, and then one whose
  // clubs have crests, is the one kept.
  const fold = (v) => String(v ?? '')
    .normalize('NFKD')
    .replace(/[\u064B-\u0652\u0640]/g, '')
    .toLowerCase()
    .replace(/[^a-z\u0621-\u064A0-9]+/g, ' ')
    .trim()
    .replace(/^ال/, '');
  const namesOf = (id) => {
    const t = teams[id] ?? {};
    return [t.name?.ar, t.name?.en].map(fold).filter(Boolean);
  };
  // بتروجيت and بتروجت are the same club with a long vowel between them, so a substring
  // test misses it; the consonant skeleton is what transliteration agrees on.
  const skel = (n) => n.replace(/[اويىهة\s]/g, '');
  const sameClub = (a, b) => {
    const x = namesOf(a);
    const y = namesOf(b);
    if (x.some((n) => y.some((m) => n === m || (n.length >= 4 && m.length >= 4 && (n.includes(m) || m.includes(n)))))) return true;
    return x.some((n) => y.some((m) => {
      const p = skel(n);
      const q = skel(m);
      return p.length >= 4 && q.length >= 4 && (p === q || p.includes(q) || q.includes(p));
    }));
  };
  const scoreOf = (m) => (m?.round?.ar ? 2 : 0)
    + ((teams[m?.homeId]?.crestUrl || teams[m?.awayId]?.crestUrl) ? 1 : 0);
  let deduped = 0;
  const keptGlobal = new Set();
  for (const comp of competitions) {
    const kept = [];
    for (const m of comp.matches) {
      if (keptGlobal.has(m)) continue;
      const ko = Date.parse(m?.kickoff ?? '');
      const twin = [...keptGlobal].find((other) => other !== m
        && Number.isFinite(ko)
        && Math.abs(Date.parse(other?.kickoff ?? '') - ko) <= 10 * 60_000
        && ((sameClub(other.homeId, m.homeId) && sameClub(other.awayId, m.awayId))
          || (sameClub(other.homeId, m.awayId) && sameClub(other.awayId, m.homeId))));
      if (twin) {
        // Drop the weaker of the two: when this row is the better one, the earlier row
        // leaves the day entirely and this one takes its place; otherwise this row is the
        // one that leaves.
        deduped += 1;
        if (scoreOf(m) > scoreOf(twin)) {
          // This row is the better one: the earlier row leaves the day and this one takes
          // its place in its own competition.
          const at = matches.indexOf(twin);
          if (at >= 0) matches.splice(at, 1);
          const holder = competitions.find((c) => c.matches.includes(twin));
          if (holder) holder.matches = holder.matches.filter((x) => x !== twin);
          keptGlobal.delete(twin);
          kept.push(m);
          keptGlobal.add(m);
        } else {
          // The earlier row stands, so this one leaves the day entirely.
          const atSelf = matches.indexOf(m);
          if (atSelf >= 0) matches.splice(atSelf, 1);
        }
        continue;
      }
      kept.push(m);
      keptGlobal.add(m);
    }
    comp.matches = kept;
  }
  // The counts follow what each competition actually keeps, including a competition that
  // lost its only fixture to a twin in another feed.
  for (const comp of competitions) {
    comp.count = comp.matches.length;
    comp.live = comp.matches.filter((x) => x.status === 'live' || x.status === 'ht').length;
  }

  // One entry per competition per day. The cup path and the competition path can both
  // read the same cup, and a fill from held rows made that visible: an empty كأس مصر
  // section sat next to a filled one, with counts.deduped saying 2 and both entries
  // shipped. A duplicate is never right on a screen, so it is merged here rather than
  // tolerated: the entry with fixtures wins, and any fixture the other one had that it
  // lacks is added.
  // A competition that lost every fixture to a twin in another feed has nothing on this
  // day and does not belong in the list: that is what left an empty كأس مصر section beside
  // the filled one, because the cup path and the goal-api path carried the same two ties
  // and the twin rule emptied the first.
  for (let i = competitions.length - 1; i >= 0; i -= 1) {
    if (!(competitions[i]?.matches?.length)) competitions.splice(i, 1);
  }

  let duplicates = 0;
  const byId = new Map();
  // Merge on identity, not only on id: the Egypt Cup arrives from the cup path as
  // egy-cup and from goal-api as go-cmr..., same Arabic name, same competition. Two
  // sections with one name side by side is the same fault as a duplicate id.
  const identityOf = (comp) => {
    const name = String(comp?.name?.ar ?? comp?.name?.en ?? '').trim();
    return name ? `name:${name}` : `id:${String(comp?.id ?? '')}`;
  };
  for (const comp of competitions) {
    const id = identityOf(comp);
    const held = byId.get(id);
    if (!held) { byId.set(id, comp); continue; }
    const richer = (comp.matches?.length ?? 0) > (held.matches?.length ?? 0) ? comp : held;
    const other = richer === comp ? held : comp;
    const seen = new Set((richer.matches ?? []).map((m) => m?.id));
    const extra = (other.matches ?? []).filter((m) => m?.id && !seen.has(m.id));
    if (extra.length) {
      richer.matches = [...(richer.matches ?? []), ...extra]
        .sort((a, b) => new Date(a.kickoff).getTime() - new Date(b.kickoff).getTime());
    }
    if (!richer.fallback && other.fallback) {
      richer.fallback = true;
      richer.readAt = other.readAt ?? richer.readAt ?? null;
    }
    richer.count = richer.matches.length;
    richer.live = richer.matches.filter((m) => m.status === 'live' || m.status === 'ht').length;
    byId.set(id, richer);
    duplicates += 1;
  }
  const uniqueComps = [...byId.values()];

  // The same fixture can arrive in two parts that only become one competition after the
  // merge above: today's cup tie came from the cup path and from goal-api as الأهلي
  // against بتروجيت at the same kickoff. The fixture dedupe ran before the merge, so it
  // saw them in two competitions it treated as separate and both rows reached one section.
  // Run it once more, now that a section is final.
  for (const comp of uniqueComps) {
    const kept = [];
    for (const m of comp.matches ?? []) {
      const ko = Date.parse(m?.kickoff ?? '');
      const twin = kept.find((other) => Number.isFinite(ko)
        && Math.abs(Date.parse(other?.kickoff ?? '') - ko) <= 10 * 60_000
        && ((sameClub(other.homeId, m.homeId) && sameClub(other.awayId, m.awayId))
          || (sameClub(other.homeId, m.awayId) && sameClub(other.awayId, m.homeId))));
      if (!twin) { kept.push(m); continue; }
      deduped += 1;
      const winner = scoreOf(m) > scoreOf(twin) ? m : twin;
      const loser = winner === m ? twin : m;
      if (!winner?.roundName?.ar && loser?.roundName?.ar) winner.roundName = loser.roundName;
      if (winner?.homeScore == null && loser?.homeScore != null) {
        winner.homeScore = loser.homeScore;
        winner.awayScore = loser.awayScore;
        winner.status = loser.status ?? winner.status;
      }
      if (winner === m) kept[kept.indexOf(twin)] = m;
    }
    comp.matches = kept;
    comp.count = kept.length;
    comp.live = kept.filter((x) => x?.status === 'live' || x?.status === 'ht').length;
  }

  uniqueComps.sort((a, b) => {
    const r = rankOf(a.id, a.name, priority) - rankOf(b.id, b.name, priority);
    if (r !== 0) return r;
    const cr = countryRankOf(a.country, countryOrder) - countryRankOf(b.country, countryOrder);
    if (cr !== 0) return cr;
    const country = String(a.country?.en ?? '').localeCompare(String(b.country?.en ?? ''));
    if (country !== 0) return country;
    return String(a.name?.en ?? '').localeCompare(String(b.name?.en ?? ''));
  });

  // An assertion, not a wish: a duplicate that survives the merge is a screen fault, so
  // it says so in the log rather than shipping quietly.
  {
    const seenIds = new Set();
    for (const comp of uniqueComps) {
      const id = String(comp?.id ?? '');
      if (seenIds.has(id)) console.warn('[day] duplicate competition after merge:', id);
      seenIds.add(id);
    }
  }

  const counts = {
    competitions: uniqueComps.length,
    matches: matches.length,
    ...(deduped ? { deduped } : {}),
    ...(duplicates ? { mergedCompetitions: duplicates } : {}),
    live: uniqueComps.reduce((s, c) => s + c.live, 0),
    // How many competitions the caller asked about, so the app can say "12 of 76
    // competitions covered" instead of implying the day is complete.
    asked: parts.filter(Boolean).length,
  };

  return {
    date,
    tz,
    updatedAt: new Date(now).toISOString(),
    priority,
    competitions: uniqueComps,
    matches,
    teams,
    counts,
    errors,
  };
}

/**
 * A provider dataset -> one part per competition, in the shape buildDay wants.
 * Each provider normalises to the same dataset (leagues, teams, matches), so the
 * day can mix Egypt from one vendor with England from another.
 */
export function partsFromDataset(body, provider, delayed = false) {
  return (body?.leagues ?? []).map((lg) => ({
    id: lg.id,
    name: lg.name,
    country: lg.country,
    short: lg.short,
    color: lg.color,
    colorAlt: lg.colorAlt,
    logoUrl: lg.logoUrl,
    provider,
    delayed: Boolean(delayed),
    teams: Object.fromEntries(Object.entries(body.teams ?? {}).filter(([, t]) => t.leagueId === lg.id)),
    matches: (body.matches ?? []).filter((m) => m.leagueId === lg.id),
  }));
}

/**
 * The next calendar day after `date` that has at least one fixture in these
 * parts, looking `maxDays` ahead. Null when the window holds nothing, so the app
 * can say "no matches" instead of inventing a date.
 */
export function nextMatchday({ date, tz = DEFAULT_TZ, parts = [], maxDays = 14 }) {
  const days = new Set();
  for (const part of parts) {
    for (const m of part?.matches ?? []) {
      const k = m?.kickoff ? dayKey(m.kickoff, tz) : null;
      if (k) days.add(k);
    }
  }
  for (let i = 1; i <= maxDays; i += 1) {
    const d = addDays(date, i);
    if (days.has(d)) return d;
  }
  return null;
}

/**
 * The day cache. A day view is opened repeatedly on the same date, and the
 * providers behind it are rate-limited, so one assembly is reused for
 * `ttlMs`. A failed rebuild keeps serving the last good day with `stale: true`
 * rather than blanking a screen that worked a minute ago.
 */
const IN_PLAY = new Set(['live', 'ht', '1h', '2h', 'et', 'p', 'bt', 'inplay']);

/**
 * Whether a day kept in the database may be shown without waiting for a rebuild.
 *
 * The rule is about wrongness, not age: a day that is minutes old is close enough
 * to current, and a day with nothing in play cannot be showing a score that is
 * still moving. A day with a match in play is only served from the database when
 * it is very fresh - an old score shown as current is the one failure that makes
 * the app untrustworthy rather than slow.
 */
export function snapshotUsable(body, ageMs, now = Date.now()) {
  if (!body || !Array.isArray(body.matches)) return false;
  if (!Number.isFinite(ageMs)) return false;
  // A day that was built while something was absent is a copy to fall back on for
  // minutes, never a day to answer with for hours.
  if (body.partial === true && ageMs > 10 * 60_000) return false;
  const inPlay = body.matches.some((m) => IN_PLAY.has(String(m?.status ?? '').toLowerCase()));
  // A match in play changes every minute: only a copy from the last few minutes can be
  // served in its place.
  if (inPlay) return ageMs < 3 * 60_000;
  // A fixture whose kick-off has passed but which the copy still calls upcoming may have
  // started since, so that copy goes stale on the half hour.
  const started = body.matches.some((m) => {
    const ko = Date.parse(m?.kickoff ?? '');
    return Number.isFinite(ko) && ko <= now && !['finished', 'postponed', 'cancelled', 'canceled'].includes(String(m?.status ?? '').toLowerCase());
  });
  if (started) return ageMs < 30 * 60_000;
  // Nothing in play and nothing that should have started: results are final and
  // kick-offs are set, so the stored day can answer for hours instead of making the
  // first reader after a quiet spell pay for a full rebuild.
  return ageMs < 6 * 60 * 60_000;
}

export function createDayCache({ ttlMs = 60_000, now = () => Date.now(), store = null, keyPrefix = 'day:v1' } = {}) {
  const state = new Map();
  async function get(date, loader, { force = false } = {}) {
    const s = state.get(date);
    const t = now();
    if (s && !force && t - s.at < ttlMs) return { ...s.body, cached: true, stale: false };
    // An expired day is answered with the day we already have, and rebuilt behind
    // the request. The home screen is the first thing opened, and making it wait on
    // a full assembly every minute is the difference between a screen that appears
    // and one that loads. Only a date never built waits for its first build.
    if (s && !force) {
      if (!s.refreshing) {
        s.refreshing = true;
        Promise.resolve()
          .then(loader)
          .then((body) => state.set(date, { at: now(), body, refreshing: false }))
          .catch(() => { s.refreshing = false; });
      }
      return { ...s.body, cached: true, stale: true };
    }
    // Nothing in memory: a restart, or the first tap on this date. A day kept in the
    // database answers at once and is rebuilt behind the request, so a deploy does
    // not make the first reader wait for a full assembly.
    if (!s && !force && store) {
      const saved = await Promise.resolve(store.read(`${keyPrefix}:${date}`)).catch(() => null);
      const builtAt = saved?.updatedAt ? Date.parse(saved.updatedAt) : NaN;
      const age = Number.isFinite(builtAt) ? t - builtAt : Infinity;
      if (saved?.body && snapshotUsable(saved.body, age)) {
        const seeded = { at: builtAt, body: saved.body, refreshing: true };
        state.set(date, seeded);
        Promise.resolve()
          .then(loader)
          .then((body) => {
            state.set(date, { at: now(), body, refreshing: false });
            Promise.resolve(store.write(`${keyPrefix}:${date}`, body)).catch(() => {});
          })
          .catch(() => { seeded.refreshing = false; });
        return { ...saved.body, cached: true, stale: true, ageSeconds: Math.round(age / 1000) };
      }
    }
    try {
      const body = await loader();
      state.set(date, { at: t, body, refreshing: false });
      if (store) Promise.resolve(store.write(`${keyPrefix}:${date}`, body)).catch(() => {});
      return { ...body, cached: false, stale: false };
    } catch (e) {
      if (s) return { ...s.body, cached: true, stale: true, error: String(e && e.message ? e.message : e) };
      throw e;
    }
  }
  return { get, _state: state };
}

/**
 * Run `fn` over `items` with at most `limit` in flight. A day assembled from
 * dozens of competitions must not open dozens of vendor connections at once -
 * several of these providers rate-limit per account, not per request.
 */
export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const i = next;
      next += 1;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}
