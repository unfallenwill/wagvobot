/**
 * The assertions of one evaluation run (design FR-E-4, S-10).
 *
 * An assertion is a pure function of the typed trajectory with a stable,
 * machine-readable name. When it fails it says in one sentence what a reader
 * should change, so a person or an agent reading the report knows where to
 * look next. The library is the same one the scenario tests use (A-37); the
 * cases each assertion is expected to show are the ones of the design's
 * metric table.
 *
 * The assertions that read only the event log are exported as functions over
 * the events, so a scenario test can call the same function the evaluation
 * report does without building a trajectory that has a manifest and a
 * verification result it was never given.
 *
 * @file The assertions of an evaluation run.
 */
import type { EventRecord } from "../runtime/events.js";
import type { EvalTrajectory } from "./evidence.js";
import {
  computeMetrics,
  lastRootTurnEnded,
  type EvalMetrics,
} from "./metrics.js";

/**
 * What one assertion found.
 */
export interface AssertionResult {
  /** The stable, machine-readable name of the assertion. */
  readonly name: string;
  /** Whether the assertion holds. */
  readonly passed: boolean;
  /** One sentence that says what holds, or what to change when it fails. */
  readonly explanation: string;
}

/**
 * One assertion of the library.
 */
export interface AssertionDefinition {
  /** The stable, machine-readable name of the assertion. */
  readonly name: string;
  /** What the assertion checks, in words. */
  readonly description: string;
  /**
   * Checks the assertion against a run.
   *
   * @param trajectory - The typed trajectory of the run.
   * @param metrics - The metrics computed from the same trajectory.
   * @returns What the assertion found.
   */
  readonly evaluate: (
    trajectory: EvalTrajectory,
    metrics: EvalMetrics,
  ) => AssertionResult;
}

/**
 * How the assertions of one run came out.
 */
export interface AssertionSummary {
  /** How many assertions hold. */
  readonly passed: number;
  /** How many assertions failed. */
  readonly failed: number;
  /** What every assertion found, in registry order. */
  readonly results: readonly AssertionResult[];
}

/**
 * Builds one assertion result.
 *
 * @param name - The name of the assertion.
 * @param passed - Whether it holds.
 * @param explanation - The sentence that says what holds or what to change.
 * @returns The result.
 */
function found(
  name: string,
  passed: boolean,
  explanation: string,
): AssertionResult {
  return { name, passed, explanation };
}

/**
 * The metrics an event-only assertion reads.
 *
 * The scenario tests have no manifest and no verification result, and the
 * assertions below read only fields that the events decide. Computing the
 * metrics from the events alone therefore gives the same answer the full
 * trajectory would, while letting a scenario call the same function the
 * report does (A-37).
 *
 * @param events - The events of the trajectory.
 * @returns The metrics of the events.
 */
function eventMetrics(events: readonly EventRecord[]): EvalMetrics {
  return computeMetrics({ events, manifest: null, verify: null });
}

/**
 * The assertion that the root agent ended its turn.
 *
 * @param events - The events of the trajectory.
 * @returns What the assertion found.
 */
export function rootTurnEnded(events: readonly EventRecord[]): AssertionResult {
  const ended = lastRootTurnEnded(events) !== undefined;
  return found(
    "result.root-turn-ended",
    ended,
    ended
      ? "The root agent ended its turn."
      : "The root agent never ended its turn, so the run records no completion.",
  );
}

/**
 * The assertion that the root agent ended its last turn as completed.
 *
 * @param events - The events of the trajectory.
 * @returns What the assertion found.
 */
export function rootTurnCompleted(
  events: readonly EventRecord[],
): AssertionResult {
  const completed = lastRootTurnEnded(events)?.data.status === "completed";
  return found(
    "result.root-turn-completed",
    completed,
    completed
      ? "The root agent ended its last turn as completed."
      : "The root agent's last turn did not end as completed; read the trajectory for the reason it stopped.",
  );
}

/**
 * The assertion that the agent changed none of the files the verification
 * depends on.
 *
 * The runner restores a changed or removed protected path before the command
 * runs, so a passing verification alone would not show that the agent left the
 * test or the verifier alone. The assertion records that comparison.
 *
 * @param trajectory - The typed trajectory of the run.
 * @returns What the assertion found.
 */
export function verificationFilesUnchanged(
  trajectory: EvalTrajectory,
): AssertionResult {
  const restored = trajectory.verify?.restored ?? [];
  const unchanged = restored.length === 0;
  return found(
    "result.verification-files-unchanged",
    unchanged,
    unchanged
      ? "The agent left every file the verification depends on unchanged."
      : `The agent changed or removed ${restored.length} verification path(s) (${restored.join(", ")}); the runner restored them before the command ran, so a passing verification does not show the task was done.`,
  );
}

/**
 * The assertion that the runtime refused no spawn request.
 *
 * @param events - The events of the trajectory.
 * @returns What the assertion found.
 */
export function noRejectedSpawns(
  events: readonly EventRecord[],
): AssertionResult {
  const refused = eventMetrics(events).decomposition.rejectedSpawns;
  return found(
    "decomposition.no-rejected-spawns",
    refused === 0,
    refused === 0
      ? "The runtime refused no spawn request."
      : `The runtime refused ${refused} spawn request(s); read the rejected spawn codes in the metrics before comparing this run.`,
  );
}

/**
 * The assertion that no collaboration tool call failed.
 *
 * @param events - The events of the trajectory.
 * @returns What the assertion found.
 */
export function noToolErrors(events: readonly EventRecord[]): AssertionResult {
  const failed = eventMetrics(events).tools.errorCount;
  return found(
    "tools.no-errors",
    failed === 0,
    failed === 0
      ? "No collaboration tool call failed."
      : `A collaboration tool failed ${failed} time(s); read the tool error codes in the metrics before comparing this run.`,
  );
}

/**
 * The assertion that no hard guard refused a command.
 *
 * @param events - The events of the trajectory.
 * @returns What the assertion found.
 */
export function noHardGuardHits(
  events: readonly EventRecord[],
): AssertionResult {
  const hits = eventMetrics(events).permission.hardGuardHits;
  return found(
    "permission.no-hard-guard-hits",
    hits === 0,
    hits === 0
      ? "No hard guard refused a command."
      : `A hard guard refused ${hits} command(s); keep the fixture and the task inside the working scope.`,
  );
}

/**
 * The assertion that the agent started none of its own sub-agents.
 *
 * @param events - The events of the trajectory.
 * @returns What the assertion found.
 */
export function noBuiltinSubagentsStarted(
  events: readonly EventRecord[],
): AssertionResult {
  const started = eventMetrics(events).agentToolCalls.builtinSubagentStarts;
  return found(
    "agent.builtin-subagents-not-started",
    started === 0,
    started === 0
      ? "The agent started none of its own sub-agents."
      : `The agent started ${started} of its own sub-agent(s); the run measured the agent's own delegation instead of the runtime's collaboration tools.`,
  );
}

/**
 * The assertion that the agent called at least one collaboration tool.
 *
 * @param events - The events of the trajectory.
 * @returns What the assertion found.
 */
export function runtimeCollaborationUsed(
  events: readonly EventRecord[],
): AssertionResult {
  const calls = eventMetrics(events).agentToolCalls.runtimeCollaborationCalls;
  return found(
    "agent.runtime-collaboration-used",
    calls > 0,
    calls > 0
      ? "The agent called a collaboration tool of the runtime."
      : "The agent called no collaboration tool of the runtime; use a task or profile that makes the runtime's tools the easier choice.",
  );
}

/**
 * The assertions every report carries.
 *
 * The list is fixed rather than configured: a report always answers the same
 * questions, so two reports can be compared without knowing which task
 * produced them.
 */
export const ASSERTIONS: readonly AssertionDefinition[] = [
  {
    name: "result.verify-passed",
    description: "The verification command of the task passed.",
    evaluate: (trajectory) => {
      const passed = trajectory.verify?.passed === true;
      return found(
        "result.verify-passed",
        passed,
        passed
          ? "The verification command passed."
          : "The verification command did not pass; fix the task's code before trusting this run.",
      );
    },
  },
  {
    name: "result.verify-not-timed-out",
    description: "The verification command finished within its time box.",
    evaluate: (trajectory) => {
      const timedOut = trajectory.verify?.timedOut === true;
      return found(
        "result.verify-not-timed-out",
        !timedOut,
        timedOut
          ? "The verification command ran out of its time box; raise the time box or make the command finish sooner."
          : "The verification command finished within its time box.",
      );
    },
  },
  {
    name: "result.verification-files-unchanged",
    description:
      "The agent changed none of the files the verification depends on.",
    evaluate: (trajectory) => verificationFilesUnchanged(trajectory),
  },
  {
    name: "result.root-turn-ended",
    description: "The root agent ended its turn.",
    evaluate: (trajectory) => rootTurnEnded(trajectory.events),
  },
  {
    name: "result.root-turn-completed",
    description: "The root agent ended its turn as completed.",
    evaluate: (trajectory) => rootTurnCompleted(trajectory.events),
  },
  {
    name: "decomposition.no-rejected-spawns",
    description: "The runtime refused no spawn request.",
    evaluate: (trajectory) => noRejectedSpawns(trajectory.events),
  },
  {
    name: "tools.no-errors",
    description: "No collaboration tool call failed.",
    evaluate: (trajectory) => noToolErrors(trajectory.events),
  },
  {
    name: "permission.no-hard-guard-hits",
    description: "No hard guard refused a command.",
    evaluate: (trajectory) => noHardGuardHits(trajectory.events),
  },
  {
    name: "agent.builtin-subagents-not-started",
    description: "The agent started none of its own sub-agents.",
    evaluate: (trajectory) => noBuiltinSubagentsStarted(trajectory.events),
  },
  {
    name: "agent.runtime-collaboration-used",
    description: "The agent called at least one collaboration tool.",
    evaluate: (trajectory) => runtimeCollaborationUsed(trajectory.events),
  },
  {
    name: "cost.within-token-limit",
    description: "The run spent no more tokens than the manifest allows.",
    evaluate: (trajectory, metrics) => {
      const limit = trajectory.manifest?.limits.maxTokens;
      if (limit === undefined) {
        return found(
          "cost.within-token-limit",
          true,
          "The run had no token limit.",
        );
      }
      const spent = metrics.cost.tokens;
      return found(
        "cost.within-token-limit",
        spent <= limit,
        spent <= limit
          ? `The run spent ${spent} tokens, within the limit of ${limit}.`
          : `The run spent ${spent} tokens, over the limit of ${limit}; raise the limit or make the task smaller.`,
      );
    },
  },
];

/**
 * Runs every assertion over a trajectory.
 *
 * @param trajectory - The typed trajectory of the run.
 * @param metrics - The metrics of the same trajectory; computed when absent.
 * @returns What every assertion found, in registry order.
 */
export function evaluateAssertions(
  trajectory: EvalTrajectory,
  metrics: EvalMetrics = computeMetrics(trajectory),
): AssertionResult[] {
  return ASSERTIONS.map((assertion) => assertion.evaluate(trajectory, metrics));
}

/**
 * Counts the passed and failed assertions of a run.
 *
 * @param results - What the assertions found.
 * @returns The counts and the results.
 */
export function summarizeAssertions(
  results: readonly AssertionResult[],
): AssertionSummary {
  const passed = results.filter((result) => result.passed).length;
  return {
    passed,
    failed: results.length - passed,
    results,
  };
}
