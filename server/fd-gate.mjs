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
 */
import { createGate } from './standings.mjs';

export const FD_LIMIT = 8;
export const FD_WINDOW_MS = 60_000;

/** Await this before every football-data.org request. */
export const fdGate = createGate({ limit: FD_LIMIT, windowMs: FD_WINDOW_MS });
