/**
 * The event the reducers of the kernel fold (FR-K-2, S-5).
 *
 * The kernel may import nothing but itself and zod. This module therefore
 * describes the shape of one event of a session log without importing the
 * runtime's `EventLog`; the log's `EventRecord` is structurally the same, so a
 * reader passes it without a conversion.
 *
 * The kernel treats time as data (A-31): an event carries the time it was
 * written, and the fold derives durations from those timestamps. It never asks
 * the system what time it is.
 *
 * @file The event shape the kernel folds.
 */

/**
 * One event of a session log.
 */
export interface KernelEvent {
  /** The number of the event within its session; it never repeats. */
  readonly seq: number;
  /** When the event was written, as an ISO 8601 string. */
  readonly ts: string;
  /** The type of the event. */
  readonly type: string;
  /** The agent the event is about, when it is about one. */
  readonly agent?: string;
  /** What the event carries. */
  readonly data: Record<string, unknown>;
}

/**
 * The time of an event, in milliseconds.
 *
 * The timestamps of the log are ISO strings produced by the clock port. The
 * fold needs numbers to add durations, and `Date.parse` reads an ISO string
 * without consulting the system clock. An unreadable timestamp counts as the
 * epoch, so a malformed event cannot break the fold.
 *
 * @param event - The event to read.
 * @returns The time of the event in milliseconds.
 */
export function timeOf(event: KernelEvent): number {
  const parsed = Date.parse(event.ts);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Whether a value is a plain record of event data.
 *
 * @param value - The value to check.
 * @returns Whether the value is an object that is not an array or null.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
