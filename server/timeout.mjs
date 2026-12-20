/**
 * Hard ceiling on a single vendor call.
 *
 * The day view used to hang because one slow vendor held the whole route open:
 * the route awaits every competition, so a fetch with no deadline is a screen
 * that never paints. Six seconds is generous for a JSON fixture list and short
 * enough that a dead vendor costs its own league, not the day.
 */
export const VENDOR_TIMEOUT_MS = 6_000;

export const vendorSignal = (ms = VENDOR_TIMEOUT_MS) => AbortSignal.timeout(ms);
