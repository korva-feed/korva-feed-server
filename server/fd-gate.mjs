/**
 * One budget for football-data.org, shared by everything that calls it.
 *
 * The free tier allows 10 requests a minute for the whole account, and two
 * callers were spending it from two separate counters: a day build (up to six
 * requests) plus a standings request (one or two) could reach the cap, and at
 * 00:58 the Champions League build came back 429 while the day view was open.
 * One gate for both callers keeps the combined rate under the cap, so a screen
 * that opens a table while the day is loading cannot spend the budget twice.
 *
 * Eight a minute leaves headroom for a retry without bursting over ten.
 *
 * The gate fails fast for a reader. It used to sleep until a slot freed, which
 * meant a request could sit for a minute - a worse answer than "come back
 * shortly", because the app cannot tell a slow server from a hung one. A caller
 * that finds the budget spent gets a retryable 429 straight away.
 *
 * Two things were added once the big five started answering 429 mid-evening:
 *
 *  1. A per-competition backoff. When the vendor itself answers 429 for a
 *     competition, every later caller for that competition is told to come back
 *     when the vendor said, instead of spending the shared window on a request
 *     that is going to be refused. The window is the account's; the refusal is
 *     the competition's, and only the second one can be remembered per
 *     competition.
 *  2. A polite mode for background work. The boot warm-up passes { wait: true }
 *     and a reserve of slots: it sleeps instead of failing, and it only takes a
 *     slot while at least RESERVED_FOR_READERS are still free, so a warm pass
 *     can never be the reason a reader is told to come back later.
 */
export const FD_LIMIT = 8;
export const FD_WINDOW_MS = 60_000;

/** Slots a wait-mode caller leaves alone, so a reader always has room. */
export const RESERVED_FOR_READERS = 3;

const calls = [];
/** scope (competition key) -> epoch ms until which the vendor is refusing it. */
const backoff = new Map();

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function rateLimitError(retryAfterSeconds) {
  const err = new Error(`football-data 429: retry in ${retryAfterSeconds}s`);
  err.status = 429;
  err.retryable = true;
  err.retryAfterSeconds = retryAfterSeconds;
  return err;
}

function trim(t) {
  while (calls.length && t - calls[0] > FD_WINDOW_MS) calls.shift();
}

/**
 * Record that the vendor refused a competition, so the next caller for it does
 * not spend a slot finding out again. `seconds` comes from the response when the
 * vendor sent a Retry-After.
 */
export function fdNoteRateLimit(scope, seconds = 60) {
  const key = scope || '*';
  const ms = Math.max(1, Number(seconds) || 60) * 1000;
  const until = Date.now() + ms;
  if ((backoff.get(key) ?? 0) < until) backoff.set(key, until);
}

/** Seconds left on a competition's backoff, 0 when it is not backed off. */
export function fdBackoffSeconds(scope) {
  const until = backoff.get(scope || '*') ?? 0;
  return Math.max(0, Math.ceil((until - Date.now()) / 1000));
}

/** Test hook: forget the window and every backoff. */
export function fdResetGate() {
  calls.length = 0;
  backoff.clear();
}

/**
 * Await this before every football-data.org request.
 *
 * `scope` is the competition key (`pl`, `pd`, ...). It is optional, because the
 * account window is what most callers need; passing it adds the per-competition
 * backoff check.
 *
 * Throws a retryable 429 by default. With `{ wait: true }` it sleeps for a slot
 * instead, which is what the background warm-up wants.
 */
export async function fdGate(scope, options = {}) {
  // Tolerate fdGate({ wait: true }).
  if (scope && typeof scope === 'object') {
    options = scope;
    scope = options.scope;
  }
  const wait = !!options.wait;
  const key = scope || '*';
  // A wait-mode caller leaves the reserve alone; a reader may use every slot.
  const limit = wait ? Math.max(1, FD_LIMIT - RESERVED_FOR_READERS) : FD_LIMIT;
  const giveUpAt = Date.now() + (options.maxWaitMs ?? 5 * 60_000);

  for (;;) {
    const left = fdBackoffSeconds(key);
    if (left > 0) {
      if (!wait) throw rateLimitError(left);
      if (Date.now() > giveUpAt) throw rateLimitError(left);
      await sleep(Math.min(left, 30) * 1000);
      continue;
    }
    const t = Date.now();
    trim(t);
    if (calls.length < limit) {
      calls.push(t);
      return;
    }
    const retryAfterSeconds = Math.max(1, Math.ceil((FD_WINDOW_MS - (t - calls[0])) / 1000));
    if (!wait) throw rateLimitError(retryAfterSeconds);
    // A waiting caller sleeps inside its own budget and no longer: a background
    // retry that sleeps for the whole window held a day request open past its
    // ceiling, and the day lost every competition instead of one.
    const budgetLeft = giveUpAt - Date.now();
    if (budgetLeft < 300) throw rateLimitError(retryAfterSeconds);
    await sleep(Math.min(FD_WINDOW_MS - (t - calls[0]) + 150, budgetLeft));
  }
}
