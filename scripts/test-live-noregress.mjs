/**
 * A match that has been seen in play is never un-played.
 *
 * The vendor does drop a live match back to "not started" with a fresh age - it loses
 * the thread mid-match - and a status that moves backwards on the day feed is the one
 * failure a live app cannot have. This checks the rule directly: feed the hub a started
 * snapshot, then a not_started one, and the status must stay live.
 *
 * Run: node scripts/test-live-noregress.mjs
 */
import assert from 'node:assert/strict';
import { createLiveHub, resolveStatus } from '../server/live.mjs';

let clock = Date.parse('2026-12-29T15:20:00Z');
const now = () => clock;
const kickoff = '2026-12-29T15:00:00Z';

const answers = [
  { status: 'live', minute: 21, homeScore: 1, awayScore: 0, kickoff },
  // The vendor loses the match: not started, fresh age, no cancellation.
  { status: 'upcoming', minute: null, homeScore: null, awayScore: null, kickoff, liveAgeSeconds: 2 },
  // Still lost, empty answer.
  null,
  // And it comes back.
  { status: 'live', minute: 34, homeScore: 2, awayScore: 0, kickoff },
  { status: 'finished', minute: 90, homeScore: 2, awayScore: 0, kickoff },
];
const hub = createLiveHub({
  fetchOne: async () => answers.shift() ?? null,
  now,
  intervalMs: 0,
  tickMs: 0,
  staleAfterMs: 10 * 60_000,
});
hub.track(['m1']);

const step = async (label) => {
  clock += 1_000;
  await hub.tick();
  const s = hub.snapshot('m1');
  console.log(label, '->', s.status, 'min', s.minute, 'everStarted', s.everStarted, 'degraded', s.degraded);
  return s;
};

const first = await step('started');
assert.equal(first.status, 'live', 'a started match is live');

const dropped = await step('vendor says not started');
assert.equal(dropped.status, 'live', 'a match seen in play is not walked back to upcoming');
assert.equal(dropped.everStarted, true);

const empty = await step('vendor answers nothing');
assert.equal(empty.status, 'live', 'an empty answer does not un-play it either');

const back = await step('vendor recovers');
assert.equal(back.status, 'live');
assert.equal(back.minute, 34, 'the minute follows the vendor when it returns');

const done = await step('finished');
assert.equal(done.status, 'finished', 'a finish is the one status allowed to follow');

// A match that has never been seen started is never called live by the clock. Inside
// the grace it is a late kick-off; past the grace it is a match that has begun while
// our numbers are late, which is a flag on an upcoming status, not a live badge.
const atKickoff = Date.parse(kickoff);
assert.deepEqual(resolveStatus({ vendorStatus: 'not_started', kickoff, now: atKickoff + 4 * 60_000 }), {
  status: 'upcoming', statusSource: 'vendor',
});
assert.deepEqual(resolveStatus({ vendorStatus: 'not_started', kickoff, now: atKickoff + 10 * 60_000 }), {
  status: 'upcoming', delayed: true, statusSource: 'vendor',
});
assert.deepEqual(resolveStatus({ vendorStatus: 'not_started', kickoff, now: atKickoff + 45 * 60_000 }), {
  status: 'upcoming', startedWaiting: true, statusSource: 'clock',
});
assert.deepEqual(resolveStatus({ vendorStatus: 'not_started', kickoff, now: atKickoff + 150 * 60_000 }), {
  status: 'upcoming', delayed: true, statusSource: 'vendor',
});
// A postponed match is an answer, never "begun".
const postponed = resolveStatus({ vendorStatus: 'postponed', kickoff, now: atKickoff + 45 * 60_000 });
assert.equal(postponed.cancelled, true);
assert.equal(postponed.startedWaiting, undefined);
assert.equal(resolveStatus({ vendorStatus: 'started', kickoff, now: clock }).status, 'live');
assert.equal(resolveStatus({ vendorStatus: 'finished', kickoff, now: clock }).status, 'finished');

console.log('live-noregress: all checks passed');
