const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

/**
 * The wait after each failed attempt (ADR-0012): 10 s, 1 min, 5 min, 30 min, 2 h, 6 h, 12 h, 24 h. The first attempt
 * is made at once, so a delivery gets one attempt plus one per entry here: nine in all, over about two days.
 */
export const RETRY_DELAYS_MS: readonly number[] = [10 * SECOND, MINUTE, 5 * MINUTE, 30 * MINUTE, 2 * HOUR, 6 * HOUR, 12 * HOUR, 24 * HOUR];

/** Attempts a delivery gets before it is `failed`. */
export const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;

/** Each wait is spread by this share either way, so that endpoints that failed together do not all come back together. */
export const JITTER_RATIO = 0.2;

/**
 * How long to wait after the `attemptsMade`-th attempt (counted from 1) failed, in milliseconds, or null when that
 * was the last one. `random` returns [0, 1) and is a parameter so that tests can walk the whole range.
 */
export function retryDelayMs(attemptsMade: number, random: () => number = Math.random): number | null {
  if (!Number.isInteger(attemptsMade) || attemptsMade < 1) throw new RangeError(`attemptsMade must be a positive integer, got ${attemptsMade}`);
  const base = RETRY_DELAYS_MS[attemptsMade - 1];
  if (base === undefined) return null;
  const draw = random();
  if (!(draw >= 0 && draw < 1)) throw new RangeError(`random() must be in [0, 1), got ${draw}`);
  return Math.round(base * (1 + JITTER_RATIO * (2 * draw - 1)));
}
