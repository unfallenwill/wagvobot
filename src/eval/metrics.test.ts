import { describe, expect, it } from "vitest";
import type { EventRecord } from "../runtime/events.js";
import { DEFAULT_LIMITS } from "../runtime/types.js";
import type { EvalTrajectory, VerifyEvidence } from "./evidence.js";
import type { EvalManifest } from "./manifest.js";
import { computeMetrics } from "./metrics.js";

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
 * Builds a manifest with the values the metrics test needs.
 *
 * @param overrides - The fields that differ.
 * @returns The manifest with the test defaults.
 */
function manifest(overrides: Partial<EvalManifest> = {}): EvalManifest {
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
    limits: { ...DEFAULT_LIMITS },
    unattended: { enabled: true, network: "none" },
    startedAt: new Date(BASE).toISOString(),
    endedAt: new Date(BASE + 42_000).toISOString(),
    durationMs: 42_000,
    outcome: "completed",
    workspace: { commit: "c", statusBefore: "", statusAfter: "" },
    trajectoryEvents: 0,
    verify: { passed: true, exitCode: 0, timedOut: false },
    expectations: [],
    ...overrides,
  };
}

/**
 * Builds a typed trajectory from ordered lines.
 *
 * @param lines - The events, in order.
 * @param manifestValue - The manifest to attach; the default one when omitted.
 * @param verifyValue - The verification to attach; a passing one when omitted.
 * @returns The typed trajectory over the given lines.
 */
function trajectory(
  lines: readonly Omit<EventRecord, "seq">[],
  manifestValue: EvalManifest | null = manifest(),
  verifyValue: VerifyEvidence | null = {
    passed: true,
    timedOut: false,
    exitCode: 0,
  },
): EvalTrajectory {
  return {
    events: lines.map((event, index) => ({ seq: index + 1, ...event })),
    manifest: manifestValue,
    verify: verifyValue,
  };
}

/**
 * The trajectory whose expected metrics are computed by hand below.
 *
 * The numbers in the expectations are the hand-computed values:
 *
 * - spawns 2, distinct 2, worktrees 1;
 * - refused spawns 2: one `capacity_exceeded`, one `uncoded`;
 * - one message, one agent post with two mentions, one parent notification,
 *   one wake;
 * - one `wait_agent` call and one timeout;
 * - turns: /root 2, /root/a 1, /root/b 0;
 * - wake latency 1000 ms;
 * - tokens 150 (100 then +50), cost 0.02 (0.01 then +0.01);
 * - active time 31000 ms: 20000 before the first wait, 1000 during the gap
 *   between the two waits, and 10000 after the last decision;
 * - permission: one unattended approval, one unattended denial, one hard
 *   guard hit;
 * - tool calls: spawn_agent 3, wait_agent 1, send_message 1, close_agent 1;
 * - errors: spawn_agent capacity_exceeded 1 and uncoded 1, close_agent
 *   tool_failed 1;
 * - agent-side calls: exec_command 1, "Start subagent fix_money" 1,
 *   "Complete subagent fix_stats" 1; one built-in subagent start and one
 *   completion; six runtime collaboration tool calls.
 *
 * @returns The fixture whose numbers appear in the expectations.
 */
function handComputedTrajectory(): EvalTrajectory {
  return trajectory([
    line(0, "session.created", undefined, {}),
    line(0, "agent.spawned", "/root", { kind: "codex", name: "root" }),
    line(1, "agent.turn_started", "/root", { reason: "eval_task" }),
    line(2, "agent.usage", "/root", {
      used: 100,
      size: 8000,
      cost: { amount: 0.01 },
    }),
    line(3, "runtime.tool_called", "/root", {
      tool: "spawn_agent",
      arguments: { task_name: "a" },
    }),
    line(4, "runtime.tool_returned", "/root", {
      tool: "spawn_agent",
      result: { path: "/root/a", status: "idle" },
      isError: false,
      cause: 5,
    }),
    line(5, "agent.spawned", "/root/a", {
      kind: "codex",
      name: "a",
      worktree: true,
    }),
    line(6, "agent.spawned", "/root/b", { kind: "codex", name: "b" }),
    line(7, "runtime.tool_called", "/root", {
      tool: "spawn_agent",
      arguments: { task_name: "c" },
    }),
    line(8, "runtime.tool_returned", "/root", {
      tool: "spawn_agent",
      errorCode: "capacity_exceeded",
      isError: true,
      cause: 9,
    }),
    line(9, "runtime.tool_called", "/root", {
      tool: "spawn_agent",
      arguments: { task_name: "d" },
    }),
    line(10, "runtime.tool_returned", "/root", {
      tool: "spawn_agent",
      isError: true,
      cause: 11,
    }),
    line(11, "message.sent", "/root/a", {
      from: "/root/a",
      to: "/root",
      text: "done",
      via: "send_message",
    }),
    line(12, "board.post_created", "/root/a", {
      post: 1,
      channel: "general",
      author: "/root/a",
      body: "done",
      mentions: ["/root", "/root/b"],
    }),
    line(13, "board.post_created", "/root", {
      post: 2,
      channel: "runtime",
      author: "/root",
      body: "summary",
      system: true,
    }),
    line(14, "mail.posted", "/root", {
      recipient: "/root",
      kind: "turn_ended",
      id: 1,
      payload: {},
      atBoundary: false,
      wakes: true,
      reason: "child_turn_ended",
    }),
    line(15, "mail.woken", "/root", {
      recipient: "/root",
      reason: "turn_ended",
      kind: "turn_ended",
      cause: 16,
    }),
    line(16, "runtime.tool_called", "/root", {
      tool: "wait_agent",
      arguments: {},
    }),
    line(17, "runtime.tool_returned", "/root", {
      tool: "wait_agent",
      result: { senders: [] },
      isError: false,
      cause: 18,
    }),
    line(18, "agent.turn_started", "/root", { reason: "wake" }),
    line(19, "agent.turn_started", "/root/a", { reason: "eval_task" }),
    line(20, "agent.usage", "/root", {
      used: 150,
      size: 8001,
      cost: { amount: 0.02 },
    }),
    line(21, "permission.requested", "/root", {
      title: "cmd",
      kind: "execute",
      pending: true,
    }),
    line(22, "permission.decided", "/root", {
      rule: "local git",
      option: "allow_once",
      answer: null,
      decidedBy: "unattended policy",
      cause: 23,
    }),
    line(23, "permission.requested", "/root", {
      title: "cmd2",
      kind: "execute",
      pending: true,
    }),
    line(24, "permission.decided", "/root", {
      rule: "hard guard",
      option: null,
      answer: null,
      decidedBy: "unattended policy",
      cause: 25,
    }),
    line(25, "runtime.tool_called", "/root", {
      tool: "send_message",
      arguments: {},
    }),
    line(26, "runtime.tool_returned", "/root", {
      tool: "send_message",
      result: { target: "/root/a" },
      isError: false,
      cause: 27,
    }),
    line(27, "runtime.tool_called", "/root", {
      tool: "close_agent",
      arguments: {},
    }),
    line(28, "runtime.tool_returned", "/root", {
      tool: "close_agent",
      errorCode: "tool_failed",
      isError: true,
      cause: 29,
    }),
    line(29, "agent.tool_call", "/root", {
      sessionUpdate: "tool_call",
      name: "exec_command",
      title: "npm test",
      status: "in_progress",
      toolCallId: "c1",
    }),
    line(30, "agent.tool_call", "/root", {
      sessionUpdate: "tool_call_update",
      name: "exec_command",
      title: "npm test",
      status: "completed",
      toolCallId: "c1",
    }),
    line(31, "agent.tool_call", "/root", {
      sessionUpdate: "tool_call",
      title: "Start subagent fix_money",
      kind: "other",
      toolCallId: "c2",
    }),
    line(32, "agent.tool_call", "/root", {
      sessionUpdate: "tool_call",
      title: "Complete subagent fix_stats",
      kind: "other",
      toolCallId: "c3",
    }),
    line(33, "agent.turn_ended", "/root/a", { status: "completed" }),
    line(34, "agent.turn_ended", "/root", {
      status: "completed",
      reason: "end_turn",
    }),
  ]);
}

describe("the metrics of an evaluation run", () => {
  it("computes the result and decomposition metrics by hand", () => {
    const metrics = computeMetrics(handComputedTrajectory());
    expect(metrics.result).toEqual({
      verifyPassed: true,
      verifyTimedOut: false,
      rootTurnEnded: true,
      rootTurnCompleted: true,
      outcome: "completed",
    });
    expect(metrics.decomposition).toEqual({
      spawns: 2,
      distinctChildAgents: 2,
      childrenWithWorktrees: 1,
      rejectedSpawns: 2,
      rejectedSpawnsByErrorCode: {
        capacity_exceeded: 1,
        uncoded: 1,
      },
    });
  });

  it("computes the communication metrics by hand", () => {
    const metrics = computeMetrics(handComputedTrajectory());
    expect(metrics.communication).toEqual({
      agentMessages: 1,
      agentBoardPosts: 1,
      mentions: 2,
      parentNotifications: 1,
      wakes: 1,
    });
  });

  it("computes the coordination metrics and the wake latency by hand", () => {
    const metrics = computeMetrics(handComputedTrajectory());
    expect(metrics.coordination).toEqual({
      waitAgentCalls: 1,
      waitAgentTimeouts: 1,
      turnsPerAgent: { "/root": 2, "/root/a": 1, "/root/b": 0 },
      notificationToWake: {
        count: 1,
        totalMs: 1000,
        meanMs: 1000,
        maxMs: 1000,
      },
    });
  });

  it("computes the cost and the context by hand", () => {
    const metrics = computeMetrics(handComputedTrajectory());
    expect(metrics.cost.tokens).toBe(150);
    expect(metrics.cost.cost).toBeCloseTo(0.02, 10);
    expect(metrics.cost.wallClockMs).toBe(42_000);
    expect(metrics.cost.activeTimeMs).toBe(31_000);
    expect(metrics.cost.context).toEqual({
      used: 150,
      window: 8001,
      byAgent: { "/root": { used: 150, window: 8001 } },
    });
  });

  it("computes the permission metrics by hand", () => {
    const metrics = computeMetrics(handComputedTrajectory());
    expect(metrics.permission).toEqual({
      requests: 2,
      autoApprovedByRule: 0,
      unattendedApprovals: 1,
      unattendedDenials: 1,
      hardGuardHits: 1,
    });
  });

  it("computes the tool and agent-side call metrics by hand", () => {
    const metrics = computeMetrics(handComputedTrajectory());
    expect(metrics.tools).toEqual({
      calls: {
        spawn_agent: 3,
        wait_agent: 1,
        send_message: 1,
        close_agent: 1,
      },
      errors: {
        spawn_agent: { capacity_exceeded: 1, uncoded: 1 },
        close_agent: { tool_failed: 1 },
      },
      errorCount: 3,
    });
    expect(metrics.agentToolCalls).toEqual({
      builtinSubagentStarts: 1,
      runtimeCollaborationCalls: 6,
      builtinSubagentCompletions: 1,
      byNameOrTitle: {
        exec_command: 1,
        "Start subagent fix_money": 1,
        "Complete subagent fix_stats": 1,
      },
    });
  });

  it("describes the last root turn, not the first", () => {
    const metrics = computeMetrics(
      trajectory([
        line(1, "agent.turn_started", "/root", { reason: "eval_task" }),
        line(2, "agent.turn_ended", "/root", { status: "crashed" }),
        line(3, "agent.turn_started", "/root", { reason: "mail_woken" }),
        line(4, "agent.turn_ended", "/root", { status: "completed" }),
      ]),
    );
    expect(metrics.result.rootTurnEnded).toBe(true);
    expect(metrics.result.rootTurnCompleted).toBe(true);
  });

  it("returns zeros for an empty trajectory without a manifest", () => {
    const metrics = computeMetrics({
      events: [],
      manifest: null,
      verify: null,
    });
    expect(metrics.result.verifyPassed).toBe(false);
    expect(metrics.result.rootTurnEnded).toBe(false);
    expect(metrics.result.outcome).toBeNull();
    expect(metrics.decomposition.spawns).toBe(0);
    expect(metrics.coordination.notificationToWake).toEqual({
      count: 0,
      totalMs: 0,
      meanMs: 0,
      maxMs: 0,
    });
    expect(metrics.cost).toEqual({
      tokens: 0,
      cost: 0,
      wallClockMs: 0,
      activeTimeMs: 0,
      context: { used: 0, window: 0, byAgent: {} },
    });
  });

  it("falls back to the event span for the wall-clock time", () => {
    const metrics = computeMetrics({
      events: [
        { seq: 1, ...line(0, "session.created", undefined, {}) },
        {
          seq: 2,
          ...line(7, "session.state_changed", undefined, { state: "idle" }),
        },
      ],
      manifest: null,
      verify: null,
    });
    expect(metrics.cost.wallClockMs).toBe(7000);
  });

  it("counts the deciders of the permission engine separately", () => {
    const metrics = computeMetrics(
      trajectory([
        line(1, "permission.requested", "/root", { title: "a", kind: "x" }),
        line(2, "permission.decided", "/root", {
          rule: "read",
          option: "allow_once",
          decidedBy: "rule",
        }),
        line(3, "permission.decided", "/root", {
          rule: "deny",
          option: null,
          decidedBy: "rule",
        }),
        line(4, "permission.decided", "/root", {
          rule: "read",
          option: "allow_once",
          decidedBy: "user",
        }),
        line(5, "permission.decided", "/root", {
          rule: "outside",
          decidedBy: "unattended policy",
        }),
        line(6, "permission.decided", "/root", {
          rule: "hard guard",
          option: null,
          decidedBy: "unattended policy",
        }),
      ]),
    );
    expect(metrics.permission).toEqual({
      requests: 1,
      autoApprovedByRule: 1,
      unattendedApprovals: 0,
      unattendedDenials: 2,
      hardGuardHits: 1,
    });
  });

  it("survives events whose fields are missing or of the wrong type", () => {
    const metrics = computeMetrics(
      trajectory(
        [
          line(1, "agent.spawned", undefined, {}),
          line(2, "board.post_created", undefined, {}),
          line(3, "board.post_created", undefined, {
            author: "/root/a",
            system: true,
          }),
          line(4, "board.post_created", undefined, {
            author: "user",
            mentions: "not a list",
          }),
          line(5, "runtime.tool_called", "/root", {}),
          line(6, "runtime.tool_returned", "/root", {
            isError: true,
          }),
          line(7, "runtime.tool_returned", "/root", {
            tool: "wait_agent",
            result: "not a record",
            isError: false,
          }),
          line(8, "runtime.tool_returned", "/root", {
            tool: "wait_agent",
            result: { senders: "not a list" },
          }),
          line(9, "mail.woken", "/root", { cause: "not a number" }),
          line(10, "mail.woken", "/root", { cause: 999 }),
          line(11, "agent.tool_call", "/root", {
            sessionUpdate: "tool_call",
            name: "",
            title: "",
          }),
          line(12, "agent.tool_call", "/root", { sessionUpdate: "other" }),
          line(13, "agent.tool_call", "/root", {
            sessionUpdate: "tool_call",
            title: "read_file",
          }),
          line(15, "agent.turn_started", undefined, { reason: "x" }),
          line(16, "agent.turn_ended", "/root", { status: "failed" }),
        ],
        manifest({ outcome: "failed" }),
        null,
      ),
    );
    expect(metrics.decomposition).toEqual({
      spawns: 0,
      distinctChildAgents: 0,
      childrenWithWorktrees: 0,
      rejectedSpawns: 0,
      rejectedSpawnsByErrorCode: {},
    });
    expect(metrics.communication).toEqual({
      agentMessages: 0,
      agentBoardPosts: 0,
      mentions: 0,
      parentNotifications: 0,
      wakes: 2,
    });
    expect(metrics.coordination.waitAgentTimeouts).toBe(0);
    expect(metrics.coordination.turnsPerAgent).toEqual({});
    expect(metrics.coordination.notificationToWake.count).toBe(0);
    expect(metrics.tools).toEqual({
      calls: { unknown: 1 },
      errors: { unknown: { uncoded: 1 } },
      errorCount: 1,
    });
    expect(metrics.agentToolCalls.byNameOrTitle).toEqual({
      unknown: 1,
      read_file: 1,
    });
    expect(metrics.agentToolCalls.builtinSubagentStarts).toBe(0);
    expect(metrics.agentToolCalls.builtinSubagentCompletions).toBe(0);
    expect(metrics.result).toEqual({
      verifyPassed: false,
      verifyTimedOut: false,
      rootTurnEnded: true,
      rootTurnCompleted: false,
      outcome: "failed",
    });
  });

  it("counts a wait that returned mail as not timed out", () => {
    const metrics = computeMetrics(
      trajectory([
        line(1, "runtime.tool_returned", "/root", {
          tool: "wait_agent",
          result: { senders: ["/root/a"] },
        }),
      ]),
    );
    expect(metrics.coordination.waitAgentTimeouts).toBe(0);
  });

  it("counts a verification that timed out", () => {
    const metrics = computeMetrics(
      trajectory([], manifest(), {
        passed: false,
        timedOut: true,
        exitCode: null,
      }),
    );
    expect(metrics.result.verifyPassed).toBe(false);
    expect(metrics.result.verifyTimedOut).toBe(true);
  });

  it("does not charge the time the daemon was down as active time", () => {
    // A turn that was open when the daemon was killed ends at the last event
    // the earlier run recorded (at 300 s), not at the restart nine hours
    // later, as the runtime folds it (FR-R-4).
    const metrics = computeMetrics(
      trajectory([
        line(0, "agent.turn_started", "/root", { reason: "eval_task" }),
        line(300, "agent.message", "/root", { text: "still working" }),
        line(32_400, "daemon.started", undefined, {
          pid: 1,
          recovered: true,
        }),
      ]),
    );
    expect(metrics.cost.activeTimeMs).toBe(300_000);
  });
});
