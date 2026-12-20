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
 * The gate fails fast. It used to sleep until a slot freed, which meant a
 * request could sit for a minute - a worse answer than "come back shortly",
 * because the app cannot tell a slow server from a hung one. Now a caller that
 * finds the budget spent gets a retryable 429 straight away, and the day route
 * carries the competition as an error instead of waiting on it.
 */
export const FD_LIMIT = 8;
export const FD_WINDOW_MS = 60_000;

const calls = [];

/** Await this before every football-data.org request. Throws a retryable 429. */
export async function fdGate() {
  const t = Date.now();
  while (calls.length && t - calls[0] > FD_WINDOW_MS) calls.shift();
  if (calls.length < FD_LIMIT) {
    calls.push(t);
    return;
  }
  const retryAfterSeconds = Math.max(1, Math.ceil((FD_WINDOW_MS - (t - calls[0])) / 1000));
  const err = new Error(`football-data 429: retry in ${retryAfterSeconds}s`);
  err.status = 429;
  err.retryable = true;
  err.retryAfterSeconds = retryAfterSeconds;
  throw err;
}
