/**
 * The clock and timer port (design S-3, FR-K-4).
 *
 * The runtime never reads the system time or schedules a timer by itself: the
 * current time, the way an event is stamped, and the timers that bound a turn,
 * a close and a wait all come from this port. A test passes a virtual clock
 * and decides how time moves, so the same script produces the same trajectory
 * twice.
 *
 * The interface is free of Node builtins: a virtual clock in an in-process
 * scenario and the system clock of the daemon both implement it.
 *
 * @file The clock and timer port.
 */

/**
 * The handle of a timer the clock scheduled.
 *
 * It is opaque to the runtime: only the clock that made it knows what it is,
 * and it is given back to the same clock to cancel the timer.
 */
export interface TimerHandle {
  /** What the clock uses to find the timer again. */
  readonly id: unknown;
}

/**
 * The clock of the runtime: the current time and the timers built on it.
 */
export interface Clock {
  /**
   * The current time, in milliseconds since the epoch.
   *
   * @returns The current time.
   */
  now(): number;

  /**
   * The current time as an ISO 8601 string, for the event log.
   *
   * It is stamped from {@link Clock.now} so that a virtual clock makes every
   * timestamp reproducible.
   *
   * @returns The current time in the format the events carry.
   */
  timestamp(): string;

  /**
   * Schedules a callback to run after a delay.
   *
   * @param callback - What to run when the delay is up.
   * @param delayMs - How long to wait, in milliseconds.
   * @returns The handle that cancels the timer.
   */
  schedule(callback: () => void, delayMs: number): TimerHandle;

  /**
   * Cancels a timer that has not run yet.
   *
   * @param handle - The handle {@link Clock.schedule} returned.
   */
  cancel(handle: TimerHandle): void;
}
