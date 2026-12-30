/**
 * Live matches: one snapshot per match, refreshed on a cadence the vendors can
 * afford, served to any number of readers from memory.
 *
 * The problem this solves: a match page that updates itself is a screen that
 * polls, and a vendor on a 10-requests-a-minute budget cannot be polled by
 * every phone. So the server holds the live state for each match that somebody
 * is actually watching, refreshes it at a fixed interval, and every client
 * reads the same cached snapshot. Ten readers of one match cost one upstream
 * call, not ten.
 *
 * Three rules, all learned from the day feed:
 *
 *  1. A reader never waits on a vendor. `snapshot()` answers from memory
 *     immediately, with the age of what it holds. If a match has never been
 *     read it answers `pending` and the refresher picks it up on its next tick.
 *  2. A refusal never blanks a screen. When a refresh fails, the last good
 *     snapshot stays and is marked `catchingUp`, with the time it was taken and
 *     the vendor's reason. The reader keeps showing the last state and says it
 *     is catching up.
 *  3. Nothing is invented. The minute is the vendor's when it sends one; when it
 *     does not, the minute is computed from the kick-off and marked
 *     `minuteComputed`, so the screen can present it as approximate. Events are
 *     whatever the source publishes - if it publishes none, the snapshot says
 *     so instead of guessing.
 *
 * Cadence: 30 seconds per match while it is in play. Two matches in play is
 * four upstream calls a minute; the day feed's own build is six a minute and
 * both share the one gate in server/fd-gate.mjs. A refusal doubles the wait for
 * that match (30s -> 60s -> 120s) rather than spending the budget on requests
 * that will be refused again.
 */

const DEFAULTS = {
  /** Refresh a match in play this often. */
  intervalMs: 30_000,
  /** Keep a match in the live set this long after the last reader asked. */
  demandMs: 180_000,
  /** Never track more than this at once, whatever the clients ask for. */
  maxTracked: 12,
  /** How often the hub looks for work. */
  tickMs: 5_000,
  /** A snapshot older than this is reported as catching up, not as current. */
  staleAfterMs: 90_000,
  /** Backoff after a refused refresh. */
  backoffMs: 60_000,
  backoffMaxMs: 120_000,
};

export function createLiveHub({ fetchOne, now = () => Date.now(), ...options } = {}) {
  const cfg = { ...DEFAULTS, ...options };
  /** id -> { at, body, error, demand, nextAt, backoff, attempts } */
  const entries = new Map();
  let timer = null;
  let running = false;

  function entry(id) {
    let e = entries.get(id);
    if (!e) {
      e = { id, at: 0, body: null, error: null, demand: 0, nextAt: 0, backoff: cfg.backoffMs, attempts: 0 };
      entries.set(id, e);
    }
    return e;
  }

  /** Mark demand for these ids, so the hub keeps them fresh. */
  function track(ids) {
    const t = now();
    for (const raw of ids ?? []) {
      const id = String(raw ?? '').trim();
      if (!id) continue;
      const e = entry(id);
      e.demand = t;
      // A new reader on a stale match gets it refreshed on the next tick.
      if (!e.at) e.nextAt = 0;
    }
    // Over the cap, the least recently asked-for matches go: the hub serves the
    // matches people are watching, not every match in the world.
    if (entries.size > cfg.maxTracked) {
      const oldest = [...entries.values()].sort((a, b) => a.demand - b.demand);
      for (const e of oldest.slice(0, entries.size - cfg.maxTracked)) entries.delete(e.id);
    }
  }

  /** What we hold for one match, right now, without touching the network. */
  function snapshot(id) {
    const e = entries.get(id);
    const t = now();
    if (!e || !e.body) {
      return { id, pending: true, catchingUp: true, stale: true, ageMs: null, error: e?.error ?? null };
    }
    const ageMs = t - e.at;
    // A minute computed from kick-off is recomputed on read: the snapshot is a
    // stored body, and a stored clock would freeze between refreshes, which is
    // the one thing a live screen cannot do.
    const body = e.body.minuteComputed && (e.body.status === 'live' || e.body.status === 'ht')
      ? { ...e.body, ...minuteFor({ kickoff: e.body.kickoff, status: e.body.status, now: t }) }
      : e.body;
    return {
      ...body,
      ageMs,
      stale: ageMs > cfg.staleAfterMs,
      catchingUp: Boolean(e.error) || ageMs > cfg.staleAfterMs,
      ...(e.error ? { error: e.error } : {}),
    };
  }

  async function refresh(e) {
    try {
      const raw = await fetchOne(e.id);
      const prev = e.body;
      // A snapshot that goes empty, or back to "not started", while we have already
      // seen this match in play is the vendor losing the thread - not the match being
      // unplayed. The last state stands, marked with the time it was true, so a screen
      // can say "last update 19:18" instead of claiming the match never began.
      // A match we have seen in play is never un-played. The vendor does drop a live
      // match back to "not started" with a fresh age - it loses the thread mid-match -
      // and a status that moves backwards on the day feed is the one failure a live
      // app cannot have. Once started is seen, the only status that can follow is a
      // finish; a "not started" answer from then on is the vendor losing the match, and
      // the last state stands, marked with the time it was true.
      const startedBefore = Boolean(prev?.everStarted)
        || prev?.status === 'live' || prev?.status === 'ht' || prev?.status === 'finished';
      const rawStarted = raw?.status === 'live' || raw?.status === 'ht' || raw?.status === 'finished';
      const regressed = prev && startedBefore && (!raw || raw.status === 'upcoming') && !raw?.cancelled;
      const body = regressed
        ? { ...prev, everStarted: true, staleSince: prev.staleSince ?? now(), liveStale: true, degraded: true }
        : (raw ? { ...raw, everStarted: rawStarted || startedBefore } : raw);
      e.at = now();
      e.body = body;
      e.error = null;
      e.attempts = 0;
      e.backoff = cfg.backoffMs;
      // A match that is over does not need refreshing again; one that has not
      // started yet is checked rarely, so a queued match does not spend the
      // budget that a live one needs.
      const status = body?.status;
      e.nextAt = now() + (status === 'finished' || status === 'postponed'
        ? 6 * 60 * 60_000
        : status === 'live' || status === 'ht' ? cfg.intervalMs : 120_000);
    } catch (err) {
      e.error = String(err && err.message ? err.message : err);
      e.attempts += 1;
      // Keep the last good body and try again later, more slowly each time.
      e.nextAt = now() + Math.min(cfg.backoffMaxMs, e.backoff * 2 ** (e.attempts - 1));
    }
  }

  async function tick() {
    if (running) return;
    running = true;
    try {
      const t = now();
      // Drop matches nobody has asked about for a while: the hub is demand
      // driven, so an abandoned match stops costing vendor calls. A match in play
      // is the exception. Demand expiry used to drop it three minutes after the
      // last reader left, and then the day feed's live overlay had nothing to patch
      // with - so the day screen showed a match at minute 30 as لم تبدأ until
      // somebody opened the live tab again. A match we have seen in play keeps
      // being refreshed until it is over, whoever is watching.
      for (const [id, e] of entries) {
        const inPlay = e.body?.status === 'live' || e.body?.status === 'ht';
        const kick = Date.parse(e.body?.kickoff ?? '');
        const over = Number.isFinite(kick) && t - kick > 4 * 3600_000;
        if (inPlay && !over) { e.demand = t; continue; }
        if (t - e.demand > cfg.demandMs) entries.delete(id);
      }
      const due = [...entries.values()].filter((e) => t >= e.nextAt).sort((a, b) => a.nextAt - b.nextAt);
      for (const e of due) {
        // Sequential on purpose: this is a background refresher on a shared
        // budget, not a burst.
        // eslint-disable-next-line no-await-in-loop
        await refresh(e);
      }
    } finally {
      running = false;
    }
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => { tick().catch(() => {}); }, cfg.tickMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  /**
   * Fetch one match now, once, and answer when it is in memory.
   *
   * A reader who opens the live tab on a match the hub has never fetched used to
   * get "pending" and wait for the next tick - up to half a minute of an empty row.
   * The route waits for this inside a short budget instead, so the first paint has
   * a score when the vendor answers quickly.
   */
  const inflightNow = new Map();
  async function refreshNow(id) {
    const e = entries.get(id);
    if (!e || e.body) return;
    if (inflightNow.has(id)) return inflightNow.get(id);
    const run = refresh(e).catch(() => null).finally(() => inflightNow.delete(id));
    inflightNow.set(id, run);
    return run;
  }

  return { track, snapshot, refreshNow, start, stop, tick, _entries: entries, _config: cfg };
}

/**
 * What state a match is in, from the vendor's word and, failing that, the clock.
 *
 * The vendor's own live snapshot declares three states - `not_started`, `started`,
 * `finished` - and the fixtures resource has used `upcoming`, `live` and `in_play`
 * at different times. Our mapping only understood `live` and `in_play`, so a match
 * the vendor called `started` was drawn as a pre-match screen while it was being
 * played. That is the worst thing a live page can do: not "no data", but "not
 * started" during the match.
 *
 * So: understand every spelling, and when the word says nothing useful, believe the
 * clock. A kick-off more than three minutes in the past is a match in play even if
 * the vendor has not caught up; more than three hours past, it is over. The answer
 * says whether it came from the vendor or from the clock, so a screen can be honest
 * about which.
 */
const LIVE_WORDS = new Set(['live', 'in_play', 'inplay', 'started', 'playing', '1h', '2h', 'ht', 'halftime', 'half_time', 'et', 'p', 'bt', 'extra_time', 'penalties']);
const FINISHED_WORDS = new Set(['finished', 'full_time', 'ft', 'ended', 'after_extra_time', 'after_penalties', 'aet', 'ap', 'awarded']);
const UPCOMING_WORDS = new Set(['upcoming', 'not_started', 'scheduled', 'timed', 'pre_match', 'postponed', 'cancelled', 'canceled', 'suspended', 'tbd']);

/**
 * How long after its scheduled kick-off a match may still be called late rather than
 * begun, and how long a match can possibly last.
 *
 * The vendor sometimes never reports a kick-off at all - tonight it was 45 minutes
 * behind on two Egyptian fixtures the league's own site was showing as being played -
 * and a screen that keeps saying "not started" while the ball is rolling is wrong in
 * the direction that matters. Past the grace the app says the match has begun and that
 * its numbers are late: no score, no minute, nothing invented.
 */
export const KICKOFF_GRACE_MS = 15 * 60_000;
export const MATCH_SPAN_MS = 135 * 60_000;

/**
 * Has this match begun while our numbers have not caught up?
 *
 * True only for a match the vendor still calls scheduled, whose kick-off is past the
 * grace but inside a match's possible span, and which is not cancelled. A finished or
 * live match is never "waiting", and a postponed one is an answer, not a silence.
 */
export function startedWaitingFor({ status, kickoff, now = Date.now(), cancelled = false } = {}) {
  if (cancelled) return false;
  if (status === 'finished' || status === 'live') return false;
  const t = Date.parse(kickoff ?? '');
  if (!Number.isFinite(t)) return false;
  const elapsed = now - t;
  return elapsed > KICKOFF_GRACE_MS && elapsed < MATCH_SPAN_MS;
}

export function resolveStatus({ vendorStatus = null, kickoff = null, now = Date.now() } = {}) {
  const word = String(vendorStatus ?? '').trim().toLowerCase();
  if (FINISHED_WORDS.has(word)) return { status: 'finished', statusSource: 'vendor' };
  if (LIVE_WORDS.has(word)) return { status: 'live', statusSource: 'vendor' };
  // Postponed and cancelled are answers, not absences: the clock must not overrule them.
  if (word === 'postponed' || word === 'cancelled' || word === 'canceled' || word === 'suspended') {
    return { status: 'upcoming', statusSource: 'vendor', cancelled: true };
  }
  const t = Date.parse(kickoff ?? '');
  if (!Number.isFinite(t)) return { status: 'upcoming', statusSource: 'vendor' };
  const elapsed = now - t;
  // The vendor says the match has not started. Past the scheduled time that is a late
  // kick-off, not a live match: the Egyptian league starts late often, and a clock that
  // invents a whistle puts "live, 42'" on a match nobody has kicked off. The row keeps
  // its status and says it is delayed, and the live snapshot still overrules this the
  // moment the vendor reports it started.
  if (UPCOMING_WORDS.has(word)) {
    if (elapsed <= 5 * 60_000) return { status: 'upcoming', statusSource: 'vendor' };
    // Past the grace the match has almost certainly begun and the vendor has not said
    // so: the row says begun-with-late-numbers rather than claiming a kick-off that has
    // not happened. The status word stays `upcoming` - what is missing is our numbers,
    // not the match - and `startedWaiting` is the flag a screen draws that state with.
    if (elapsed > KICKOFF_GRACE_MS && elapsed < MATCH_SPAN_MS) {
      return { status: 'upcoming', startedWaiting: true, statusSource: 'clock' };
    }
    return { status: 'upcoming', delayed: true, statusSource: 'vendor' };
  }
  // No status word at all: the clock is the only thing there is, and the answer says so.
  if (elapsed > 3 * 60 * 60_000) return { status: 'finished', statusSource: 'clock' };
  if (elapsed > 3 * 60_000) return { status: 'live', statusSource: 'clock' };
  return { status: 'upcoming', statusSource: 'clock' };
}

/**
 * The minute to show for a match.
 *
 * The vendor's own minute when it sends one. When it does not, the elapsed
 * minutes since kick-off - marked, because it is arithmetic and not the
 * referee's watch: stoppage time and a long drinks break both make it wrong by
 * a few minutes, and the screen is allowed to say so.
 */
export function minuteFor({ vendorMinute = null, kickoff = null, status = null, now = Date.now() } = {}) {
  if (status !== 'live' && status !== 'ht') return { minute: null, minuteComputed: false };
  const v = Number(vendorMinute);
  if (Number.isFinite(v) && v > 0) return { minute: v, minuteComputed: false };
  const t = Date.parse(kickoff ?? '');
  if (!Number.isFinite(t)) return { minute: null, minuteComputed: false };
  const elapsed = Math.floor((now - t) / 60_000);
  if (elapsed < 0) return { minute: null, minuteComputed: false };
  return { minute: Math.max(1, Math.min(120, elapsed)), minuteComputed: true };
}
