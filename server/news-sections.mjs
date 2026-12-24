/**
 * The Egyptian half of the news tab: our own verified data, not headlines.
 *
 * Asharq Al-Awsat carries Arab and world football, and roughly three Egyptian
 * items a day, so an Egyptian reader opened his news tab on Saudi coverage. No
 * Egyptian publisher offers a feed we may take (FilGoal's is withdrawn with a 403,
 * Yalla Kora has none, and the outlets that do publish one disallow it in
 * robots.txt), so the Egyptian section is built from what this app already knows
 * for certain: today's fixtures with their times and rounds, and last night's
 * results with their scores.
 *
 * A section that has no data says why, in the same voice as the rest of the app.
 * It never renders as an empty box, and it is never filled with a guess.
 */

const EGYPT = /egy|مصر|Egypt/i;

/** Whether a match row belongs to Egyptian football. */
export const isEgyptianMatch = (m) => {
  if (!m) return false;
  const league = String(m.leagueId ?? '');
  const comp = `${m.competition?.ar ?? ''} ${m.competition?.en ?? ''}`;
  return /egy/i.test(league) || EGYPT.test(comp);
};

const nameOf = (teams, id) => {
  const t = teams?.[id];
  return { ar: t?.name?.ar ?? '', en: t?.name?.en ?? '' };
};

/** Cairo wall-clock time for a kickoff, e.g. 17:00. */
const clock = (iso, tz) => {
  const t = Date.parse(iso ?? '');
  if (!Number.isFinite(t)) return null;
  try {
    return new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: tz })
      .format(new Date(t));
  } catch {
    return null;
  }
};

/** One match as the tab shows it: who, when, which round, and the score if any. */
export const matchRow = (m, teams, tz) => ({
  id: m.id,
  home: nameOf(teams, m.homeId),
  away: nameOf(teams, m.awayId),
  kickoff: m.kickoff ?? null,
  time: clock(m.kickoff, tz),
  round: m.roundName ?? m.round ?? null,
  competition: m.competition ?? null,
  status: m.status ?? null,
  score: (m.homeScore === null || m.homeScore === undefined) && (m.awayScore === null || m.awayScore === undefined)
    ? null
    : { home: m.homeScore, away: m.awayScore },
});

const sortByKickoff = (a, b) => (Date.parse(a.kickoff ?? 0) - Date.parse(b.kickoff ?? 0));

const section = (id, kind, titleAr, titleEn, extra) => ({ id, kind, title: { ar: titleAr, en: titleEn }, ...extra });

/**
 * The Egyptian sections, from two day bodies (today and yesterday).
 *
 * `day` is the same body /api/day serves; a body that could not be read carries
 * `errors`/`missing`, and that is what the note says rather than "no matches".
 */
export function egyptSections({ today, todayDate, yesterday, yesterdayDate, tz = 'Africa/Cairo' } = {}) {
  const out = [];

  const fixtures = (today?.matches ?? []).filter(isEgyptianMatch).map((m) => matchRow(m, today?.teams, tz)).sort(sortByKickoff);
  // A day with nothing on is not a day we could not read. The body says how many
  // competitions it asked; only a body that never got that far is unreadable.
  const todayUnread = !today || !(today.counts?.asked > 0);
  out.push(section('egy-fixtures', 'fixtures', 'مباريات النهاردة', "Today's matches", {
    date: todayDate,
    count: fixtures.length,
    matches: fixtures,
    ...(fixtures.length ? {} : {
      note: todayUnread
        ? { ar: 'مش قادرين نجيب مباريات النهاردة دلوقتي، جرّب تاني بعد شوية', en: "We could not read today's fixtures just now; try again shortly" }
        : { ar: 'مفيش مباريات مصرية النهاردة', en: 'No Egyptian matches today' },
    }),
  }));

  const results = (yesterday?.matches ?? [])
    .filter(isEgyptianMatch)
    .filter((m) => String(m.status ?? '').toLowerCase() === 'finished' || (m.homeScore !== null && m.homeScore !== undefined))
    .map((m) => matchRow(m, yesterday?.teams, tz))
    .sort(sortByKickoff);
  const yUnread = !yesterday || !(yesterday.counts?.asked > 0);
  out.push(section('egy-results', 'results', 'نتايج إمبارح', "Yesterday's results", {
    date: yesterdayDate,
    count: results.length,
    matches: results,
    ...(results.length ? {} : {
      note: yUnread
        ? { ar: 'مش قادرين نجيب نتايج إمبارح دلوقتي، جرّب تاني بعد شوية', en: "We could not read yesterday's results just now; try again shortly" }
        : { ar: 'مفيش مباريات مصرية خلصت إمبارح', en: 'No Egyptian matches finished yesterday' },
    }),
  }));

  return out;
}

/**
 * The table and the scorers, from the same standings build the league screen uses.
 *
 * The table is capped: a news tab is not the league screen, and twenty rows under
 * two fixture lists buries the news. The cap says so in its own note, and the
 * table's provenance (computed from the season's results) travels with it.
 */
export function tableSection(standing, { limit = 10 } = {}) {
  const rows = (standing?.table ?? []).slice(0, limit).map((r) => {
    const team = standing?.teams?.[r.teamId];
    return {
      position: (standing.table ?? []).indexOf(r) + 1,
      teamId: r.teamId,
      team: { ar: team?.name?.ar ?? '', en: team?.name?.en ?? '' },
      played: r.played ?? null,
      won: r.won ?? null,
      drawn: r.drawn ?? null,
      lost: r.lost ?? null,
      goalsFor: r.gf ?? null,
      goalsAgainst: r.ga ?? null,
      points: r.points ?? null,
      form: r.form ?? [],
    };
  });
  const computed = standing?.notes?.tableComputed ?? null;
  const note = rows.length
    ? { ar: `أول ${rows.length} فرق${computed?.ar ? ` — ${computed.ar}` : ''}`, en: `Top ${rows.length}${computed?.en ? ` — ${computed.en}` : ''}` }
    : (standing?.failedTable
      ? { ar: 'مش قادرين نجيب الجدول دلوقتي، جرّب تاني بعد شوية', en: 'We could not read the table just now; try again shortly' }
      : { ar: 'مفيش جدول منشور للدوري ده', en: 'No table is published for this league' });
  return section('egy-table', 'table', 'جدول الدوري', 'The table', {
    count: rows.length,
    rows,
    ...(standing?.tableSource ? { source: standing.tableSource } : {}),
    note,
  });
}

/** The scorers, capped the same way, with the source that answered. */
export function scorersSection(standing, { limit = 10 } = {}) {
  const rows = (standing?.scorers ?? []).slice(0, limit).map((s, i) => ({
    position: i + 1,
    playerId: s.playerId ?? null,
    // The name and the script it is written in travel together: a row with no Arabic
    // spelling keeps its Latin name and says so, so the screen never prints a blank.
    name: { ar: s.name?.ar ?? null, en: s.name?.en ?? null },
    nameScript: s.nameScript ?? (s.name?.ar ? 'ar' : 'latin'),
    ...(s.nameLatinReason ? { nameLatinReason: s.nameLatinReason } : {}),
    team: { ar: s.teamName?.ar ?? '', en: s.teamName?.en ?? '' },
    goals: s.goals ?? null,
    photoUrl: s.photoUrl ?? null,
  }));
  const latin = rows.filter((r) => r.nameScript === 'latin').length;
  const note = rows.length
    ? (latin
      ? { ar: 'الأسماء اللي بالإنجليزي دي لإن مفيش ليها اسم عربي متاح أو مش متأكدين منه', en: 'The names in Latin have no Arabic spelling available, or one we could not confirm' }
      : null)
    : { ar: 'مش قادرين نجيب الهدافين دلوقتي، جرّب تاني بعد شوية', en: 'We could not read the scorers just now; try again shortly' };
  return section('egy-scorers', 'scorers', 'الهدافين', 'Top scorers', {
    count: rows.length,
    rows,
    ...(standing?.scorersSource ? { source: standing.scorersSource } : {}),
    ...(note ? { note } : {}),
  });
}
