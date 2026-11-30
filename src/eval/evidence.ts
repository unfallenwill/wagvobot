/**
 * The typed trajectory the assertions and metrics read (design FR-E-4, S-10).
 *
 * The trajectory of a run is the events of its session, the manifest that says
 * what ran, and the result of the verification command. Assertions and
 * metrics are pure functions of this value: they never read the clock or the
 * file system, so a recorded run can be judged again later and the same
 * numbers come out.
 *
 * @file The typed trajectory of an evaluation run.
 */
import type { EventRecord } from "../runtime/events.js";
import type { EvalManifest } from "./manifest.js";
import type { VerifyResult } from "./verify.js";

/**
 * What the verification command of a run did, as the report records it.
 *
 * A run that an interrupt stopped has no verification result; the report then
 * records `skipped` with the reason, so a reader is not left guessing whether
 * the command passed.
 */
export interface VerifyEvidence {
  /** Whether the command passed: it exited 0 within the time box. */
  readonly passed: boolean;
  /** Whether the time box ended the command. */
  readonly timedOut: boolean;
  /** The exit code, or null when the process did not exit by itself. */
  readonly exitCode: number | null;
  /** The program that ran, when one did. */
  readonly command?: string;
  /** The arguments of the program, when one ran. */
  readonly args?: readonly string[];
  /** How long the command took, in milliseconds, when one ran. */
  readonly durationMs?: number;
  /** Whether the verification was skipped. */
  readonly skipped?: boolean;
  /** Why the verification was skipped. */
  readonly reason?: string;
  /**
   * The verification files the agent changed or removed and the runner
   * restored before the command ran.
   *
   * An empty list means the agent left every protected path alone. The list
   * is recorded even when the verification was skipped, so a reader can tell
   * a clean aborted run from one where the agent had already changed them.
   */
  readonly restored?: readonly string[];
}

/**
 * The typed trajectory of one run: its events, its manifest and its verify
 * result.
 *
 * The manifest and the verification are optional because a bare recording can
 * be read without them; a live run always has both.
 */
export interface EvalTrajectory {
  /** The events of the session, in the order they were written. */
  readonly events: readonly EventRecord[];
  /** The manifest of the run, when the recording has one. */
  readonly manifest: EvalManifest | null;
  /** What the verification command did, when the run has one. */
  readonly verify: VerifyEvidence | null;
}

/**
 * Turns the result of a verification into the form the report records.
 *
 * An interrupted run has no verification result; it is recorded as skipped
 * rather than as a failure, because the command never ran.
 *
 * @param verify - What the verification produced, or null when it was skipped.
 * @param restored - The protected paths the runner restored before the
 *   command ran; empty when it restored nothing.
 * @param reason - Why the command did not run, when it did not.
 * @returns What the report records.
 */
export function verifyEvidence(
  verify: VerifyResult | null,
  restored: readonly string[] = [],
  reason?: string,
): VerifyEvidence | null {
  if (verify === null) {
    return {
      passed: false,
      timedOut: false,
      exitCode: null,
      skipped: true,
      reason: reason ?? "the run was interrupted",
      restored,
    };
  }
  return {
    passed: verify.passed,
    timedOut: verify.timedOut,
    exitCode: verify.exitCode,
    command: verify.command,
    args: verify.args,
    durationMs: verify.durationMs,
    restored,
  };
}
