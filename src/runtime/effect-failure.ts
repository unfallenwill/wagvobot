/**
 * Records the failure of a side effect as an event (D-38, FR-K-3).
 *
 * The runtime performs the effects the kernel decides on. When one of them
 * fails, the failure is a fact of the session, not an exception that escapes:
 * it is written as `runtime.effect_failed`, which says which kind of effect
 * failed, what it was for, and why.
 *
 * Recording a failure must never become a failure of its own. The append is
 * therefore guarded: if the log cannot take the event, the caller keeps the
 * behaviour it had before this event existed.
 *
 * @file The record of a failed side effect.
 */
import type { EventLog } from "./events.js";
import type { EffectKind } from "./kernel/events/registry.js";

/**
 * The reason of a failure, in words a session log can hold.
 *
 * @param error - What the effect failed with.
 * @returns The message of an error, or the text of any other throw.
 */
export function effectFailureReason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Appends a `runtime.effect_failed` event, swallowing a failed append.
 *
 * @param log - The log of the session the effect belonged to.
 * @param effect - Which kind of effect failed.
 * @param target - The agent path, session id or session directory.
 * @param reason - Why the effect failed.
 * @param agent - The agent the effect was for, when it was for one.
 */
export function appendEffectFailure(
  log: EventLog,
  effect: EffectKind,
  target: string,
  reason: string,
  agent?: string,
): void {
  try {
    log.append("runtime.effect_failed", agent, { effect, target, reason });
  } catch {
    // A failure to record a failure must not become another failure (D-38).
  }
}
