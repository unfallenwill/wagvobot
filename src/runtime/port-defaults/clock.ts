/**
 * The system clock, the default implementation of the clock port (S-3).
 *
 * This is the only directory of the runtime where the system time is read and
 * a system timer is set directly. The rest of the runtime reaches them through
 * the {@link Clock} port, so the gate check can reject a direct read anywhere
 * else.
 *
 * @file The system clock.
 */
import type { Clock, TimerHandle } from "../ports/clock.js";

/**
 * The clock the daemon and the existing tests use.
 *
 * Timers run on the system timers, and the current time is the system time.
 */
export const systemClock: Clock = {
  now: () => Date.now(),
  timestamp: () => new Date().toISOString(),
  schedule: (callback, delayMs) => ({
    id: setTimeout(callback, delayMs),
  }),
  cancel: (handle: TimerHandle) => {
    clearTimeout(handle.id as ReturnType<typeof setTimeout>);
  },
};

/**
 * Builds the system clock on a caller-supplied time function.
 *
 * A test that already passes a `now` function keeps its own clock while the
 * timers stay the system ones.
 *
 * @param now - The clock the caller decides the time with.
 * @returns A clock whose time is that function's and whose timers are the
 *   system ones.
 */
export function clockWithNow(now: () => number): Clock {
  return {
    ...systemClock,
    now,
    timestamp: () => new Date(now()).toISOString(),
  };
}
