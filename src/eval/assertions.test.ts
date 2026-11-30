import { describe, expect, it } from "vitest";
import type { EventRecord } from "../runtime/events.js";
import { DEFAULT_LIMITS } from "../runtime/types.js";
import {
  ASSERTIONS,
  evaluateAssertions,
  summarizeAssertions,
  type AssertionResult,
} from "./assertions.js";
import type { EvalTrajectory } from "./evidence.js";
import type { EvalManifest } from "./manifest.js";

/** The moment the synthetic trajectory starts. */
const BASE = Date.parse("2026-01-01T00:00:00.000Z");

/**
 * Builds one event of the synthetic trajectory.
 *
 * @param second - How many seconds after the start the event was written.
 * @param type - The type of the event.
 * @param agent - The agent the event is about.
 * @param data - What the event carries.
 * @returns The event, without its sequence number yet.
 */
function line(
  second: number,
  type: string,
  agent: string | undefined,
  data: Record<string, unknown>,
): Omit<EventRecord, "seq"> {
  return {
    ts: new Date(BASE + second * 1000).toISOString(),
    type,
    ...(agent === undefined ? {} : { agent }),
    data,
  };
}

/**
 * Builds a manifest for the assertion tests.
 *
 * @param maxTokens - The token limit to record, when there is one.
 * @returns The manifest with the test defaults.
 */
function manifest(maxTokens?: number): EvalManifest {
  return {
    manifestVersion: 1,
    runId: "run-1",
    task: { name: "task", title: "Task" },
    profile: { hash: "h", hashSource: "test", configurationHash: "c" },
    runtime: { name: "wagvobot", version: "1.0.0", node: "v24" },
    agent: {
      kind: "scripted",
      driver: "scripted",
      version: "1",
      builtinMultiAgent: null,
    },
    limits: {
      ...DEFAULT_LIMITS,
      ...(maxTokens === undefined ? {} : { maxTokens }),
    },
    unattended: { enabled: true, network: "none" },
    startedAt: new Date(BASE).toISOString(),
    endedAt: new Date(BASE + 6000).toISOString(),
    durationMs: 6000,
    outcome: "completed",
    workspace: { commit: "c", statusBefore: "", statusAfter: "" },
    trajectoryEvents: 6,
    verify: { passed: true, exitCode: 0, timedOut: false },
    expectations: [],
  };
}

/**
 * The lines of a trajectory on which every assertion passes.
 *
 * @returns The lines, in order.
 */
function passingLines(): Omit<EventRecord, "seq">[] {
  return [
    line(0, "agent.spawned", "/root", { kind: "scripted", name: "root" }),
    line(1, "agent.turn_started", "/root", { reason: "eval_task" }),
    line(2, "runtime.tool_called", "/root", {
      tool: "list_agents",
      arguments: {},
    }),
    line(3, "runtime.tool_returned", "/root", {
      tool: "list_agents",
      result: { agents: [] },
      isError: false,
      cause: 3,
    }),
    line(4, "agent.usage", "/root", { used: 10, size: 1000 }),
    line(5, "agent.turn_ended", "/root", { status: "completed" }),
  ];
}

/**
 * Builds a typed trajectory from lines and a manifest.
 *
 * @param lines - The events, in order.
 * @param maxTokens - The token limit to record, when there is one.
 * @param verify - The verification result; a passing one when omitted.
 * @returns The typed trajectory over the given lines.
 */
function trajectory(
  lines: readonly Omit<EventRecord, "seq">[],
  maxTokens?: number,
  verify: EvalTrajectory["verify"] = {
    passed: true,
    timedOut: false,
    exitCode: 0,
  },
): EvalTrajectory {
  return {
    events: lines.map((event, index) => ({ seq: index + 1, ...event })),
    manifest: manifest(maxTokens),
    verify,
  };
}

/**
 * Reads the result of one assertion.
 *
 * @param found - What the assertions found.
 * @param name - The name of the assertion to read.
 * @returns The result.
 */
function one(found: readonly AssertionResult[], name: string): AssertionResult {
  const result = found.find((candidate) => candidate.name === name);
  if (result === undefined)
    throw new Error(`The assertion ${name} is missing.`);
  return result;
}

describe("the assertion library", () => {
  it("names every assertion and explains every result in one sentence", () => {
    const found = evaluateAssertions(trajectory(passingLines()));
    expect(found.map((result) => result.name)).toEqual([
      "result.verify-passed",
      "result.verify-not-timed-out",
      "result.verification-files-unchanged",
      "result.root-turn-ended",
      "result.root-turn-completed",
      "decomposition.no-rejected-spawns",
      "tools.no-errors",
      "permission.no-hard-guard-hits",
      "agent.builtin-subagents-not-started",
      "agent.runtime-collaboration-used",
      "cost.within-token-limit",
    ]);
    for (const result of found) {
      expect(result.explanation.endsWith(".")).toBe(true);
      expect(result.explanation).not.toContain("\n");
    }
    expect(ASSERTIONS).toHaveLength(found.length);
  });

  it("passes every assertion on a clean run", () => {
    const summary = summarizeAssertions(
      evaluateAssertions(trajectory(passingLines(), 1000)),
    );
    expect(summary.passed).toBe(ASSERTIONS.length);
    expect(summary.failed).toBe(0);
  });

  it("fails the verification assertion when the command did not pass", () => {
    const found = evaluateAssertions(
      trajectory(passingLines(), undefined, {
        passed: false,
        timedOut: false,
        exitCode: 1,
      }),
    );
    expect(one(found, "result.verify-passed").passed).toBe(false);
    expect(one(found, "result.verify-not-timed-out").passed).toBe(true);
  });

  it("fails the verification-files assertion when a path was restored", () => {
    const base = trajectory(passingLines());
    const found = evaluateAssertions({
      ...base,
      verify: {
        passed: true,
        timedOut: false,
        exitCode: 0,
        restored: ["test/"],
      },
    });
    const result = one(found, "result.verification-files-unchanged");
    expect(result.passed).toBe(false);
    expect(result.explanation).toContain("test/");
  });

  it("passes the verification-files assertion when nothing was restored", () => {
    const found = evaluateAssertions(trajectory(passingLines()));
    expect(one(found, "result.verification-files-unchanged").passed).toBe(true);
  });

  it("passes the verification-files assertion on an interrupted clean run", () => {
    const base = trajectory(passingLines());
    const found = evaluateAssertions({
      ...base,
      verify: {
        passed: false,
        timedOut: false,
        exitCode: null,
        skipped: true,
        restored: [],
      },
    });
    expect(one(found, "result.verification-files-unchanged").passed).toBe(true);
    expect(one(found, "result.verify-passed").passed).toBe(false);
  });

  it("reads the last root turn, so a wake-driven second turn decides", () => {
    const lines = [
      ...passingLines().map((event) =>
        event.type === "agent.turn_ended"
          ? { ...event, data: { status: "crashed", reason: "boom" } }
          : event,
      ),
      line(6, "agent.turn_started", "/root", { reason: "mail_woken" }),
      line(7, "agent.turn_ended", "/root", { status: "completed" }),
    ];
    const found = evaluateAssertions(trajectory(lines));
    expect(one(found, "result.root-turn-ended").passed).toBe(true);
    expect(one(found, "result.root-turn-completed").passed).toBe(true);
  });

  it("fails both verification assertions when the command timed out", () => {
    const found = evaluateAssertions(
      trajectory(passingLines(), undefined, {
        passed: false,
        timedOut: true,
        exitCode: null,
      }),
    );
    expect(one(found, "result.verify-passed").passed).toBe(false);
    expect(one(found, "result.verify-not-timed-out").passed).toBe(false);
  });

  it("fails when the root wrote no turn-end event", () => {
    const lines = passingLines().filter(
      (event) => event.type !== "agent.turn_ended",
    );
    const found = evaluateAssertions(trajectory(lines));
    expect(one(found, "result.root-turn-ended").passed).toBe(false);
    expect(one(found, "result.root-turn-completed").passed).toBe(false);
  });

  it("fails when the root turn ended as failed", () => {
    const lines = passingLines().map((event) =>
      event.type === "agent.turn_ended"
        ? { ...event, data: { status: "failed" } }
        : event,
    );
    const found = evaluateAssertions(trajectory(lines));
    expect(one(found, "result.root-turn-ended").passed).toBe(true);
    expect(one(found, "result.root-turn-completed").passed).toBe(false);
  });

  it("fails when the runtime refused a spawn", () => {
    const lines = [
      ...passingLines(),
      line(6, "runtime.tool_returned", "/root", {
        tool: "spawn_agent",
        errorCode: "depth_exceeded",
        isError: true,
      }),
    ];
    const result = one(
      evaluateAssertions(trajectory(lines)),
      "decomposition.no-rejected-spawns",
    );
    expect(result.passed).toBe(false);
    expect(result.explanation).toContain("1");
  });

  it("fails when a collaboration tool failed", () => {
    const lines = [
      ...passingLines(),
      line(6, "runtime.tool_returned", "/root", {
        tool: "close_agent",
        errorCode: "tool_failed",
        isError: true,
      }),
    ];
    const result = one(
      evaluateAssertions(trajectory(lines)),
      "tools.no-errors",
    );
    expect(result.passed).toBe(false);
    expect(result.explanation).toContain("1");
  });

  it("fails when a hard guard refused a command", () => {
    const lines = [
      ...passingLines(),
      line(6, "permission.decided", "/root", {
        rule: "hard guard",
        option: null,
        decidedBy: "unattended policy",
      }),
    ];
    const result = one(
      evaluateAssertions(trajectory(lines)),
      "permission.no-hard-guard-hits",
    );
    expect(result.passed).toBe(false);
    expect(result.explanation).toContain("1");
  });

  it("fails when the agent started one of its own sub-agents", () => {
    const lines = [
      ...passingLines(),
      line(6, "agent.tool_call", "/root", {
        sessionUpdate: "tool_call",
        title: "Start subagent fix_money",
      }),
    ];
    const result = one(
      evaluateAssertions(trajectory(lines)),
      "agent.builtin-subagents-not-started",
    );
    expect(result.passed).toBe(false);
    expect(result.explanation).toContain("1");
  });

  it("fails when the agent called no collaboration tool", () => {
    const lines = passingLines().filter(
      (event) => event.type !== "runtime.tool_called",
    );
    const result = one(
      evaluateAssertions(trajectory(lines)),
      "agent.runtime-collaboration-used",
    );
    expect(result.passed).toBe(false);
  });

  it("fails when the run spent more tokens than the manifest allows", () => {
    const result = one(
      evaluateAssertions(trajectory(passingLines(), 5)),
      "cost.within-token-limit",
    );
    expect(result.passed).toBe(false);
    expect(result.explanation).toContain("10");
  });

  it("passes the token assertion when the run has no limit", () => {
    const result = one(
      evaluateAssertions(trajectory(passingLines())),
      "cost.within-token-limit",
    );
    expect(result.passed).toBe(true);
  });
});
