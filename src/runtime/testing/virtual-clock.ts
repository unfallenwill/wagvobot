/**
 * A clock whose time a test decides (design S-3).
 *
 * It implements the clock port with a timer queue of its own: a timer fires
 * only when the test advances the clock past it, so a scenario that uses the
 * default thirty-minute turn limit finishes in the time it takes to plant the
 * timers and advance the time. The same input therefore takes the same path
 * every run.
 *
 * It is a test-only helper, the way the scripted driver is: the daemon uses
 * the system clock.
 *
 * @file A clock whose time a test decides.
 */
import type { Clock, TimerHandle } from "../ports/clock.js";

/**
 * One timer the virtual clock holds.
 */
interface VirtualTimer {
  /** The number that tells the timers apart. */
  readonly id: number;
  /** The time it is due, in milliseconds since the epoch. */
  readonly due: number;
  /** The order it was scheduled in, for timers due at the same time. */
  readonly seq: number;
  /** What to run when the time is up. */
  readonly callback: () => void;
}

/**
 * The clock a scenario uses when it decides the time itself.
 */
export interface VirtualClock extends Clock {
  /**
   * Moves the clock forward and runs every timer that falls due.
   *
   * The timers run in the order they are due, and the timers due at the same
   * time run in the order they were scheduled. Between two timers the call
   * lets the event loop turn, so a callback that schedules work, or a turn
   * that ends, settles before the clock moves on.
   *
   * @param milliseconds - How far to move the clock.
   * @returns Nothing; every timer that falls due has run when it resolves.
   */
  advance(milliseconds: number): Promise<void>;

  /** How many timers are still waiting. */
  readonly pending: number;
}

/**
 * Builds a virtual clock.
 *
 * @param start - The time it starts at, in milliseconds since the epoch.
 * @returns The clock the scenario advances.
 */
export function createVirtualClock(start = 0): VirtualClock {
  let now = start;
  let counter = 0;
  const timers = new Map<number, VirtualTimer>();

  /**
   * The timer that is due first, when one falls within the target time.
   *
   * @param target - The time the clock is advancing to.
   * @returns The timer, or undefined when none is due.
   */
  const dueNext = (target: number): VirtualTimer | undefined => {
    let found: VirtualTimer | undefined;
    for (const timer of timers.values()) {
      if (timer.due > target) continue;
      if (
        found === undefined ||
        timer.due < found.due ||
        (timer.due === found.due && timer.seq < found.seq)
      ) {
        found = timer;
      }
    }
    return found;
  };

  return {
    now: () => now,
    timestamp: () => new Date(now).toISOString(),
    schedule: (callback, delayMs) => {
      counter += 1;
      const timer: VirtualTimer = {
        id: counter,
        due: now + delayMs,
        seq: counter,
        callback,
      };
      timers.set(timer.id, timer);
      return { id: timer.id } satisfies TimerHandle;
    },
    cancel: (handle: TimerHandle) => {
      timers.delete(handle.id as number);
    },
    advance: async (milliseconds: number) => {
      const target = now + milliseconds;
      let next = dueNext(target);
      while (next !== undefined) {
        timers.delete(next.id);
        now = Math.max(now, next.due);
        next.callback();
        await new Promise<void>((resolve) => setImmediate(resolve));
        next = dueNext(target);
      }
      now = target;
    },
    get pending() {
      return timers.size;
    },
  };
}
