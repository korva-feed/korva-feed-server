/**
 * Sliding-window rate limits, in memory, per process.
 *
 * A comment section on a free host has no shared cache to put a counter in, so
 * the counter is a Map of timestamps. That is honest for one instance and says
 * what it cannot do: a second instance would keep its own counters, and a
 * restart forgets them. With one Render service that is the whole fleet.
 *
 * Every rule is a pair of [max, windowMs]. A key is allowed when it is under
 * every one of its rules, so a burst rule and a daily rule live side by side.
 */
const MAX_KEYS = 20_000;

export function createLimiter() {
  /** key -> array of timestamps, oldest first */
  const buckets = new Map();

  const live = (key, windowMs, now) => {
    const all = buckets.get(key);
    if (!all) return [];
    const cut = now - windowMs;
    // Timestamps are appended in order, so the live tail is a slice from the
    // first entry that is still inside the longest window.
    let i = 0;
    while (i < all.length && all[i] <= cut) i += 1;
    const tail = i === 0 ? all : all.slice(i);
    if (tail.length) buckets.set(key, tail);
    else buckets.delete(key);
    return tail;
  };

  const blockedBy = (stamps, rules, now) => {
    for (const [max, windowMs] of rules) {
      const inWindow = stamps.filter((t) => now - t < windowMs);
      if (inWindow.length >= max) {
        const oldest = inWindow[0];
        return Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      }
    }
    return 0;
  };

  const trim = () => {
    if (buckets.size <= MAX_KEYS) return;
    // Nothing here is worth unbounded memory: drop the least recently used
    // fifth rather than growing until the process is killed.
    const keys = [...buckets.keys()];
    for (const k of keys.slice(0, Math.ceil(keys.length / 5))) buckets.delete(k);
  };

  return {
    /** Check every rule and record the hit when it is allowed. */
    hit(key, rules) {
      const now = Date.now();
      const stamps = live(key, Math.max(...rules.map((r) => r[1])), now);
      const wait = blockedBy(stamps, rules, now);
      if (wait) return { ok: false, retryAfter: wait };
      stamps.push(now);
      buckets.set(key, stamps);
      trim();
      return { ok: true, retryAfter: 0 };
    },
    /** Check without recording: for a failed login, which must count itself. */
    check(key, rules) {
      const now = Date.now();
      const stamps = live(key, Math.max(...rules.map((r) => r[1])), now);
      const wait = blockedBy(stamps, rules, now);
      return wait ? { ok: false, retryAfter: wait } : { ok: true, retryAfter: 0 };
    },
    /** Record one event without checking (a wrong password, a filter refusal). */
    record(key, windowMs = 3_600_000) {
      const now = Date.now();
      const stamps = live(key, windowMs, now);
      stamps.push(now);
      buckets.set(key, stamps);
      trim();
    },
    /** How many events this key has inside a window, for the strike ladder. */
    count(key, windowMs) {
      return live(key, windowMs, Date.now()).length;
    },
    reset(key) {
      buckets.delete(key);
    },
    size: () => buckets.size,
  };
}

/**
 * The limits themselves, named so the design and the code cannot drift.
 *
 * The numbers are defaults, chosen to be survivable on a match night rather
 * than generous: one comment every four seconds is faster than anyone types in
 * Arabic, and sixty an hour is more than a fan says in one match.
 */
export const LIMITS = {
  commentPhone: [[1, 4_000], [12, 300_000], [60, 3_600_000]],
  // Per-IP is a backstop against one machine, not the main control: on an
  // Egyptian mobile connection the address is usually shared by many people
  // behind the carrier's NAT, so a tight per-IP number would gag a crowd that
  // is doing nothing wrong. The phone limit above is what holds the line.
  commentIp: [[60, 60_000], [600, 3_600_000]],
  commentMatch: [[600, 3_600_000]],
  loginPhone: [[5, 900_000]],
  loginIp: [[60, 3_600_000]],
  recoverPhone: [[5, 3_600_000]],
  signupIp: [[15, 3_600_000]],
  reportAccount: [[20, 3_600_000]],
  /** Filter refusals that make a mute, and how long the mute is. */
  filterBurst: [[3, 600_000]],
  /** Reactions are cheap, but a script with a session could still hammer them. */
  reactionAccount: [[60, 60_000]],
  predictAccount: [[30, 60_000]],
};

/** The strike ladder. Defaults, for Ahmed to change, not policy he agreed to. */
export const STRIKES = {
  filterMuteMs: 15 * 60_000,
  confirmMuteMs: 24 * 3_600_000,
  repeatMuteMs: 7 * 24 * 3_600_000,
  banAfter: 3,
};

/** The connecting address, as Render's proxy saw it. */
export function clientIp(req) {
  const header = String(req.headers['x-forwarded-for'] ?? '');
  if (header) {
    // The rightmost entry is the one the platform's own proxy appended. Taking
    // the leftmost would let a client choose its own bucket by sending a fake
    // header, which is the whole point of the per-IP limit.
    const parts = header.split(',').map((s) => s.trim()).filter(Boolean);
    if (parts.length) return parts[parts.length - 1];
  }
  return req.socket?.remoteAddress ?? 'unknown';
}
