/**
 * The replay of a recorded trajectory (design S-7, FR-K-6).
 *
 * The fixture is a real Codex run recorded through the evaluation runner on
 * 2026-11-29, with the workspace path rewritten to `<workspace>` and no
 * token in it. The replay feeds its inputs back to the runtime and compares
 * the trace it derives with the recording.
 *
 * @file The tests of the replay.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { matchPermissionOptions } from "../runtime/acp/adapter.js";
import { findAgentTool } from "../runtime/agent-tools.js";
import type { EventRecord } from "../runtime/events.js";
import type { Session } from "../runtime/session.js";
import { createScriptedState } from "../runtime/testing/scripted-runtime.js";
import {
  ReplayClock,
  compareTraces,
  createReplayHandle,
  normaliseEvent,
  parseReplayRecording,
  readReplayFixture,
  replayRecording,
  type ReplayRecording,
  type ReplayResult,
} from "./replay.js";

/** The fixture recorded from the real run. */
const FIXTURE = fileURLToPath(
  new URL("./fixtures/failing-test/trajectory.jsonl", import.meta.url),
);

/**
 * Builds one recorded event.
 *
 * @param seq - Its sequence number.
 * @param type - Its type.
 * @param data - Its data.
 * @param agent - The agent it belongs to, when it belongs to one.
 * @returns The event.
 */
function ev(
  seq: number,
  type: string,
  data: Record<string, unknown>,
  agent?: string,
): EventRecord {
  return {
    seq,
    ts: new Date(seq * 1000).toISOString(),
    type,
    ...(agent === undefined ? {} : { agent }),
    data,
  };
}

/** The limits a synthetic session is created with. */
const LIMITS = {
  concurrency: 2,
  livingAgents: 4,
  depth: 1,
  turnTimeoutMs: 120_000,
  activeTimeMs: 10_800_000,
  waitAgentMinMs: 10_000,
  waitAgentMaxMs: 3_600_000,
  waitAgentDefaultMs: 30_000,
};

/**
 * Builds a minimal recording with one root turn.
 *
 * @param steps - The events between the prompt and its return.
 * @param session - Overrides for the recorded session.
 * @returns The events of the recording.
 */
function minimalRecording(
  steps: readonly EventRecord[] = [],
  session: Record<string, unknown> = {},
): EventRecord[] {
  return [
    ev(1, "session.created", {
      workspace: "<workspace>",
      agentKind: "codex",
      title: "A synthetic task",
      gitRepository: true,
      branch: "main",
      limits: LIMITS,
      ...session,
    }),
    ev(2, "agent.spawned", { kind: "codex", name: "root" }, "/root"),
    ev(
      3,
      "agent.started",
      {
        protocolVersion: 1,
        agentInfo: {
          name: "@agentclientprotocol/codex-acp",
          version: "2.12.1",
        },
        authRequired: false,
      },
      "/root",
    ),
    ev(
      4,
      "agent.ask_first_applied",
      {
        asked: { source: "launch_env", modeId: "workspace-write" },
        applied: true,
        verified: true,
        reason: null,
      },
      "/root",
    ),
    ev(
      5,
      "agent.prompt.sent",
      { text: "do the task", reason: "eval_task" },
      "/root",
    ),
    ...steps,
    ev(
      99,
      "agent.prompt.returned",
      {
        reason: "end_turn",
        status: "completed",
        cause: 5,
      },
      "/root",
    ),
  ];
}

/**
 * Parses a recording and builds its replay handle.
 *
 * @param events - The events to parse.
 * @returns The parsed recording and the handle.
 */
function handleFor(events: readonly EventRecord[]): {
  recording: ReplayRecording;
  handle: ReturnType<typeof createReplayHandle>;
} {
  const recording = parseReplayRecording(events);
  return {
    recording,
    handle: createReplayHandle(recording, new ReplayClock(0)),
  };
}

describe("the replay of a recorded trajectory", () => {
  it("produces the recorded trace line by line after normalisation", async () => {
    const result = await replayFixture();
    expect(result.comparison.equal).toBe(true);
    expect(result.comparison.first).toBeUndefined();
    expect(result.produced.length).toBe(result.comparison.expectedLines.length);
    expect(result.produced.length).toBe(115);
  });

  it("reports the first differing sequence when two events are swapped", async () => {
    const events = readReplayFixture(FIXTURE);
    const swapped = [...events];
    const first = swapped.findIndex((event) => event.seq === 14);
    expect(swapped[first]?.type).toBe("agent.other");
    expect(swapped[first + 1]?.seq).toBe(15);
    [swapped[first], swapped[first + 1]] = [
      swapped[first + 1] as (typeof swapped)[number],
      swapped[first] as (typeof swapped)[number],
    ];
    const result = await replayRecording(swapped, { expected: events });
    expect(result.comparison.equal).toBe(false);
    expect(result.comparison.first?.seq).toBe(14);
  });

  it("returns the kernel state at a sequence number", async () => {
    const result = await replayFixture();
    const rootAt = (seq: number): string | undefined =>
      result.stateAt(seq).tree.nodes.get("/root")?.status;
    expect(rootAt(8)).toBe("pending_init");
    expect(rootAt(9)).toBe("completed");
    expect(rootAt(10)).toBe("running");
    expect(rootAt(113)).toBe("completed");
    expect(rootAt(115)).toBe("completed");
  });
});

/**
 * Replays the fixture and returns the result.
 *
 * @returns What the replay produced.
 */
async function replayFixture(): Promise<ReplayResult> {
  return replayRecording(readReplayFixture(FIXTURE));
}

describe("the recording parser", () => {
  it("refuses a log without a session", () => {
    expect(() =>
      parseReplayRecording([ev(1, "agent.started", {}, "/root")]),
    ).toThrow("session.created");
  });

  it("refuses a return without a send", () => {
    const events = [
      ev(1, "session.created", { agentKind: "codex" }),
      ev(2, "agent.prompt.returned", { status: "completed" }, "/root"),
    ];
    expect(() => parseReplayRecording(events)).toThrow("without sending it");
  });

  it("refuses a prompt that never returns", () => {
    const events = [
      ev(1, "session.created", { agentKind: "codex" }),
      ev(2, "agent.prompt.sent", { text: "x" }, "/root"),
    ];
    expect(() => parseReplayRecording(events)).toThrow("never returned");
  });

  it("refuses a turn that did not end normally", () => {
    const events = [
      ev(1, "session.created", { agentKind: "codex" }),
      ev(2, "agent.prompt.sent", { text: "x" }, "/root"),
      ev(3, "agent.prompt.returned", { status: "errored" }, "/root"),
    ];
    expect(() => parseReplayRecording(events)).toThrow("completed turns only");
  });

  it("fills the defaults of a sparse prompt and return", () => {
    const events = [
      ev(1, "session.created", { agentKind: "codex" }),
      ev(2, "agent.prompt.sent", {}, "/root"),
      ev(3, "agent.prompt.returned", { status: "completed" }, "/root"),
    ];
    const recording = parseReplayRecording(events);
    const agent = recording.agents[0];
    expect(agent?.started).toBeUndefined();
    expect(agent?.askFirst).toBeUndefined();
    expect(agent?.turns[0]?.prompt).toBe("");
    expect(agent?.turns[0]?.reason).toBe("direct");
    expect(agent?.turns[0]?.stopReason).toBe("end_turn");
  });
});

describe("the replay clock", () => {
  it("starts at zero when the recorded time is not a number", () => {
    const clock = new ReplayClock(Number.NaN);
    expect(clock.now()).toBe(0);
    expect(clock.timestamp()).toBe("1970-01-01T00:00:00.000Z");
  });

  it("moves forward only and keeps its timers cancellable", () => {
    const clock = new ReplayClock(1000);
    const timer = clock.schedule(() => undefined);
    clock.advanceTo(2000);
    clock.advanceTo(1500);
    clock.advanceTo(Number.NaN);
    expect(clock.now()).toBe(2000);
    clock.cancel(timer);
    expect(() => clock.cancel(timer)).not.toThrow();
  });
});

describe("the trace comparison", () => {
  it("drops timestamps, tokens and the workspace path and sorts keys", () => {
    const left = normaliseEvent(
      {
        seq: 1,
        ts: "2020-01-01T00:00:00.000Z",
        type: "agent.other",
        data: {
          b: [1, { token: "secret", workspace: "/work/space" }],
          a: "/work/space/file",
          time: "2020",
        },
      },
      "/work/space",
    );
    const right = normaliseEvent(
      {
        seq: 1,
        ts: "2021-01-01T00:00:00.000Z",
        type: "agent.other",
        data: { a: "<workspace>/file", b: [1, { workspace: "<workspace>" }] },
      },
      "/work/space",
    );
    expect(left).toBe(right);
  });

  it("drops the profile hash, which is configuration rather than behaviour", () => {
    const recorded = ev(1, "session.created", { agentKind: "codex" });
    const produced = ev(1, "session.created", {
      agentKind: "codex",
      profileHash: "0".repeat(64),
    });
    expect(normaliseEvent(recorded, "")).toBe(normaliseEvent(produced, ""));
  });

  it("leaves strings alone when the workspace is empty", () => {
    expect(
      normaliseEvent(ev(1, "agent.other", { text: "/work/space" }), ""),
    ).toContain("/work/space");
  });

  it("normalises a failed effect like any other event", () => {
    const line = normaliseEvent(
      ev(1, "runtime.effect_failed", {
        effect: "worktree",
        target: "/work/space/worktree",
        reason: "git failed in /work/space",
      }),
      "/work/space",
    );
    expect(line).toContain("runtime.effect_failed");
    expect(line).toContain("<workspace>");
  });

  it("reports a longer recording and a longer replay", () => {
    const one = [ev(1, "agent.other", { text: "a" })];
    const two = [ev(1, "agent.other", { text: "a" }), ev(2, "agent.other", {})];
    expect(compareTraces(two, one, "/work").first?.seq).toBe(2);
    expect(compareTraces(two, one, "/work").first?.actual).toBe("(no event)");
    expect(compareTraces(one, two, "/work").first?.seq).toBe(2);
    expect(compareTraces(one, two, "/work").first?.expected).toBe("(no event)");
    expect(compareTraces(one, one, "/work").equal).toBe(true);
  });

  it("treats an event without a sequence number as sequence zero", () => {
    const left = [
      { ts: "x", type: "agent.other", data: {} } as unknown as EventRecord,
    ];
    const right = [
      { seq: 9, ts: "y", type: "agent.other", data: { a: 1 } } as EventRecord,
    ];
    expect(compareTraces(left, right, "/work").first?.seq).toBe(0);
  });
});

describe("the replay channel", () => {
  it("drives the handshake and the channel lifecycle", async () => {
    const { handle } = handleFor(minimalRecording());
    const channel = await handle.driver.open({ kind: "codex", cwd: "/tmp" });
    expect(channel.pid).toBeUndefined();
    expect(channel.exited).toBe(false);
    expect(channel.exitInfo).toBeUndefined();
    expect(channel.stderrTail).toBe("");
    await expect(channel.exitSeen).resolves.toEqual({
      code: null,
      signal: null,
      stderrTail: "",
    });
    expect((await channel.initialize()).protocolVersion).toBe(1);
    expect((await channel.newSession()).sessionId).toBe("replay-session");
    expect((await channel.applyAskFirst()).verified).toBe(true);
    await channel.cancel();
    await channel.close();
    await channel.closeSession();
    channel.kill();
    const onEvent = vi.fn();
    channel.attach({ command: [], cwd: "/tmp", onEvent });
    const outcome = await channel.prompt("do the task");
    expect(outcome.stopReason).toBe("end_turn");
    await expect(channel.prompt("do the task")).rejects.toThrow(
      "no recorded prompt left",
    );
    await expect(
      handle.driver.open({ kind: "codex", cwd: "/tmp" }),
    ).rejects.toThrow("no agent left");
  });

  it("answers the handshake from a sparse recording", async () => {
    const events = [
      ev(1, "session.created", { agentKind: "codex" }),
      ev(2, "agent.started", { agentInfo: {} }, "/root"),
      ev(
        3,
        "agent.ask_first_applied",
        { applied: false, verified: false, reason: "no" },
        "/root",
      ),
      ev(4, "agent.prompt.sent", { text: "x" }, "/root"),
      ev(5, "agent.prompt.returned", { status: "completed" }, "/root"),
    ];
    const { handle } = handleFor(events);
    const channel = await handle.driver.open({ kind: "codex", cwd: "/tmp" });
    const init = await channel.initialize();
    expect(init.protocolVersion).toBe(1);
    expect(init.authRequired).toBe(false);
    expect(init.agentInfo).toEqual({
      name: "replayed-agent",
      version: "replayed",
    });
    const ask = await channel.applyAskFirst();
    expect(ask).toEqual({ applied: false, verified: false, reason: "no" });
  });

  it("reports a signed-out agent and a missing handshake", async () => {
    const events = [
      ev(1, "session.created", { agentKind: "codex" }),
      ev(2, "agent.started", { authRequired: true }, "/root"),
      ev(3, "agent.prompt.sent", { text: "x" }, "/root"),
      ev(4, "agent.prompt.returned", { status: "completed" }, "/root"),
    ];
    const { handle } = handleFor(events);
    const channel = await handle.driver.open({ kind: "codex", cwd: "/tmp" });
    const init = await channel.initialize();
    expect(init.authRequired).toBe(true);
    expect(init.agentInfo).toBeUndefined();
    expect(await channel.applyAskFirst()).toEqual({
      applied: true,
      verified: true,
    });
  });

  it("feeds updates, effect results, permissions and questions", async () => {
    const saw: string[] = [];
    const incidents: string[] = [];
    const events = minimalRecording([
      ev(6, "agent.other", {}, "/root"),
      ev(
        7,
        "runtime.tool_returned",
        { tool: "spawn_agent", isError: false },
        "/root",
      ),
      ev(
        8,
        "permission.requested",
        {
          sessionId: "s-1",
          toolCallId: "c-1",
          name: "exec",
          title: "run",
          kind: "execute",
          rawInput: { command: "ls" },
          options: [{ optionId: "a", name: "allow", kind: "allow_once" }],
        },
        "/root",
      ),
      ev(
        9,
        "question.requested",
        {
          sessionId: "s-1",
          message: "which?",
          mode: "form",
          requestedSchema: {},
        },
        "/root",
      ),
    ]);
    const { handle } = handleFor(events);
    const channel = await handle.driver.open({ kind: "codex", cwd: "/tmp" });
    channel.attach({
      command: [],
      cwd: "/tmp",
      onEvent: (event) => saw.push(`${event.type}:${event.updateKind}`),
      onPermissionRequest: async (request) => {
        incidents.push(
          `${request.sessionId}:${request.toolCallId}:${request.title}`,
        );
        return { outcome: "cancelled" };
      },
      onElicitationRequest: async (request) => {
        incidents.push(`${request.sessionId}:${request.message}`);
        return { action: "decline" };
      },
    });
    expect((await channel.prompt("a-session", "do the task")).stopReason).toBe(
      "end_turn",
    );
    expect(saw).toEqual(["agent.other:", "runtime.tool_returned:"]);
    expect(incidents).toEqual(["s-1:c-1:run", "s-1:which?"]);
  });

  it("fills the defaults of a bare permission and question", async () => {
    const requests: string[] = [];
    const events = minimalRecording([
      ev(6, "permission.requested", {}, "/root"),
      ev(7, "question.requested", {}, "/root"),
      ev(8, "agent.other", { sessionUpdate: 7 }, "/root"),
    ]);
    const { handle } = handleFor(events);
    const channel = await handle.driver.open({ kind: "codex", cwd: "/tmp" });
    channel.attach({
      command: [],
      cwd: "/tmp",
      onEvent: (event) => requests.push(event.updateKind),
      onPermissionRequest: async (request) => {
        requests.push(`${request.sessionId}/${request.title}/${request.kind}`);
        return { outcome: "cancelled" };
      },
      onElicitationRequest: async (request) => {
        requests.push(
          `${request.sessionId}/${request.message}/${request.mode}`,
        );
        return { action: "cancel" };
      },
    });
    await channel.prompt("s", "do the task");
    expect(requests).toEqual(["replay-session//", "replay-session//", ""]);
  });

  it("refuses a prompt that no recording matches", async () => {
    const { handle } = handleFor(minimalRecording());
    const channel = await handle.driver.open({ kind: "codex", cwd: "/tmp" });
    channel.attach({ command: [], cwd: "/tmp", onEvent: () => undefined });
    await expect(channel.prompt("s", "another task")).rejects.toThrow(
      "differs from the recording",
    );
  });

  it("refuses an update when no runtime is attached", async () => {
    const events = minimalRecording([ev(6, "agent.other", {}, "/root")]);
    const { handle } = handleFor(events);
    const channel = await handle.driver.open({ kind: "codex", cwd: "/tmp" });
    channel.attach({ command: [], cwd: "/tmp" });
    await expect(channel.prompt("s", "do the task")).rejects.toThrow(
      "not attached",
    );
  });

  it("refuses a permission without a callback", async () => {
    const events = minimalRecording([
      ev(6, "permission.requested", {}, "/root"),
    ]);
    const { handle } = handleFor(events);
    const channel = await handle.driver.open({ kind: "codex", cwd: "/tmp" });
    channel.attach({ command: [], cwd: "/tmp", onEvent: () => undefined });
    await expect(channel.prompt("s", "do the task")).rejects.toThrow(
      "no callback",
    );
  });

  it("refuses a question without a callback", async () => {
    const events = minimalRecording([ev(6, "question.requested", {}, "/root")]);
    const { handle } = handleFor(events);
    const channel = await handle.driver.open({ kind: "codex", cwd: "/tmp" });
    channel.attach({ command: [], cwd: "/tmp", onEvent: () => undefined });
    await expect(channel.prompt("s", "do the task")).rejects.toThrow(
      "no callback",
    );
  });
});

describe("the controlled replay channel", () => {
  it("holds a turn until the conductor feeds its steps and finishes it", async () => {
    const recording = parseReplayRecording(
      minimalRecording([ev(6, "agent.other", { sessionUpdate: "x" }, "/root")]),
    );
    const handle = createReplayHandle(recording, new ReplayClock(0), {
      controlled: true,
    });
    const channel = await handle.driver.open({ kind: "codex", cwd: "/tmp" });
    expect(handle.driver.channels).toHaveLength(1);
    expect(channel.agentPath).toBe("/root");
    expect(channel.hasActiveTurn).toBe(false);
    const saw: string[] = [];
    channel.attach({
      command: [],
      cwd: "/tmp",
      onEvent: (event) => saw.push(event.type),
    });
    const outcome = channel.prompt("do the task");
    expect(channel.hasActiveTurn).toBe(true);
    const step = recording.agents[0]?.turns[0]?.steps[0];
    expect(step).toBeDefined();
    await channel.feedStep(step as EventRecord);
    channel.finishTurn();
    await expect(outcome).resolves.toEqual({ stopReason: "end_turn" });
    expect(saw).toEqual(["agent.other"]);
    expect(channel.hasActiveTurn).toBe(false);
  });

  it("refuses a step or a finish with no turn active", async () => {
    const recording = parseReplayRecording(minimalRecording());
    const handle = createReplayHandle(recording, new ReplayClock(0), {
      controlled: true,
    });
    const channel = await handle.driver.open({ kind: "codex", cwd: "/tmp" });
    await expect(channel.feedStep(ev(1, "agent.other", {}))).rejects.toThrow(
      "no turn active",
    );
    expect(() => channel.finishTurn()).toThrow("not active");
  });

  it("reports the system prompt capability from the recorded opening", async () => {
    const withOpening = handleFor([
      ev(1, "session.created", { agentKind: "codex" }),
      ev(2, "agent.started", {}, "/root"),
      ev(3, "agent.prompt.opening", { text: "hello" }, "/root"),
      ev(4, "agent.prompt.sent", { text: "x" }, "/root"),
      ev(5, "agent.prompt.returned", { status: "completed" }, "/root"),
    ]).handle;
    const opened = await withOpening.driver.open({
      kind: "codex",
      cwd: "/tmp",
    });
    expect((await opened.initialize()).sessionCapabilities.systemPrompt).toBe(
      true,
    );
    const plain = handleFor(minimalRecording()).handle;
    const bare = await plain.driver.open({ kind: "codex", cwd: "/tmp" });
    expect((await bare.initialize()).sessionCapabilities.systemPrompt).toBe(
      false,
    );
  });
});

describe("the recording-order conductor", () => {
  it("refuses a recorded spawn the runtime rejects", async () => {
    const events = [
      ev(1, "session.created", {
        agentKind: "codex",
        gitRepository: false,
        limits: LIMITS,
      }),
      ev(2, "agent.spawned", { kind: "codex", name: "root" }, "/root"),
      ev(3, "agent.started", {}, "/root"),
      ev(
        4,
        "agent.ask_first_applied",
        { applied: true, verified: true },
        "/root",
      ),
      ev(
        5,
        "runtime.tool_called",
        { tool: "spawn_agent", arguments: {} },
        "/root",
      ),
      ev(
        6,
        "runtime.tool_returned",
        { tool: "spawn_agent", result: {}, isError: true },
        "/root",
      ),
      ev(7, "agent.prompt.sent", { text: "x" }, "/root"),
      ev(8, "agent.prompt.returned", { status: "completed" }, "/root"),
    ];
    await expect(replayRecording(events)).rejects.toThrow("was refused");
  });

  it("logs a recorded collaboration call that spawns nothing", async () => {
    const events = minimalRecording([
      ev(
        6,
        "runtime.tool_called",
        { tool: "list_agents", arguments: {} },
        "/root",
      ),
      ev(
        7,
        "runtime.tool_returned",
        {
          tool: "list_agents",
          result: { text: "ok" },
          isError: false,
          cause: 6,
        },
        "/root",
      ),
    ]);
    const result = await replayRecording(events);
    expect(result.produced.length).toBeGreaterThan(0);
  });

  it("skips a recorded return of an agent it never started", async () => {
    const events = [
      ev(1, "session.created", {
        agentKind: "codex",
        gitRepository: false,
        limits: LIMITS,
      }),
      ev(2, "agent.spawned", { kind: "codex", name: "root" }, "/root"),
      ev(3, "agent.started", {}, "/root"),
      ev(
        4,
        "agent.ask_first_applied",
        { applied: true, verified: true },
        "/root",
      ),
      ev(5, "agent.spawned", { kind: "codex", name: "ghost" }, "/root/ghost"),
      ev(6, "agent.prompt.sent", { text: "ghost task" }, "/root/ghost"),
      ev(7, "agent.prompt.returned", { status: "completed" }, "/root/ghost"),
      ev(8, "agent.prompt.sent", { text: "root task" }, "/root"),
      ev(9, "agent.prompt.returned", { status: "completed" }, "/root"),
    ];
    const result = await replayRecording(events);
    expect(result.produced.length).toBeGreaterThan(0);
  });
});

describe("the replay of a synthetic session", () => {
  it("replays a sparse session without git state, title or limits", async () => {
    const events = minimalRecording([], {
      title: undefined,
      gitRepository: false,
      branch: undefined,
      limits: undefined,
    });
    const result = await replayRecording(events, {
      workspace: "/tmp/replay-x",
    });
    expect(result.produced.length).toBeGreaterThan(0);
    expect(result.comparison.equal).toBe(false);
  });

  it("refuses a recording with no root turn", async () => {
    const events = [
      ev(1, "session.created", { agentKind: "codex", gitRepository: false }),
      ev(2, "agent.prompt.sent", { text: "x" }, "/other"),
      ev(3, "agent.prompt.returned", { status: "completed" }, "/other"),
    ];
    await expect(replayRecording(events)).rejects.toThrow(
      "no turn for the root",
    );
  });

  it("refuses a recording whose session names no known agent kind", async () => {
    const events = minimalRecording([], { agentKind: undefined });
    await expect(replayRecording(events)).rejects.toThrow();
  });
});

describe("the replay of an unscrubbed recording", () => {
  it("normalises the recorded workspace even when the recording names a path this machine does not have", async () => {
    const recorded = path.join(
      os.tmpdir(),
      "wagvobot-replay-absent",
      "workspace",
    );
    const events = unscrub(readReplayFixture(FIXTURE), recorded);
    expect(existsSync(recorded)).toBe(false);
    const result = await replayRecording(events);
    expect(result.comparison.equal).toBe(true);
    expect(result.comparison.first).toBeUndefined();
    expect(result.comparison.expectedLines).toEqual(
      result.comparison.actualLines,
    );
  });

  it("gives two concurrent replays a directory of their own", async () => {
    const seen: string[] = [];
    const events = readReplayFixture(FIXTURE);
    const [first, second] = await Promise.all([
      replayRecording(events, {
        onWorkspace: (workspace) => seen.push(workspace),
      }),
      replayRecording(events, {
        onWorkspace: (workspace) => seen.push(workspace),
      }),
    ]);
    expect(first.comparison.equal).toBe(true);
    expect(second.comparison.equal).toBe(true);
    expect(seen).toHaveLength(2);
    expect(seen[0]).not.toBe(seen[1]);
  });

  it("removes the temporary workspace when the replay succeeds", async () => {
    let workspace: string | undefined;
    const result = await replayRecording(readReplayFixture(FIXTURE), {
      onWorkspace: (path) => {
        workspace = path;
      },
    });
    expect(result.comparison.equal).toBe(true);
    expect(workspace).toBeDefined();
    expect(existsSync(workspace as string)).toBe(false);
  });

  it("removes the temporary workspace when the replay throws", async () => {
    let workspace: string | undefined;
    const events = [
      ev(1, "session.created", {
        agentKind: "codex",
        gitRepository: false,
        limits: LIMITS,
      }),
      ev(2, "agent.spawned", { kind: "codex", name: "root" }, "/root"),
      ev(3, "agent.started", {}, "/root"),
      ev(
        4,
        "agent.ask_first_applied",
        { applied: true, verified: true },
        "/root",
      ),
      ev(
        5,
        "runtime.tool_called",
        { tool: "spawn_agent", arguments: {} },
        "/root",
      ),
      ev(
        6,
        "runtime.tool_returned",
        { tool: "spawn_agent", result: {}, isError: true },
        "/root",
      ),
      ev(7, "agent.prompt.sent", { text: "x" }, "/root"),
      ev(8, "agent.prompt.returned", { status: "completed" }, "/root"),
    ];
    await expect(
      replayRecording(events, {
        onWorkspace: (path) => {
          workspace = path;
        },
      }),
    ).rejects.toThrow("was refused");
    expect(workspace).toBeDefined();
    expect(existsSync(workspace as string)).toBe(false);
  });

  it("keeps a workspace the caller passed", async () => {
    const workspace = mkdtempSync(
      path.join(os.tmpdir(), "wagvobot-replay-keep-"),
    );
    try {
      const result = await replayRecording(readReplayFixture(FIXTURE), {
        workspace,
      });
      expect(result.comparison.equal).toBe(true);
      expect(existsSync(workspace)).toBe(true);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});

describe("the replay of a recording with a worktree", () => {
  it("replays the recorded worktree without creating one with git", async () => {
    const directory = mkdtempSync(
      path.join(os.tmpdir(), "wagvobot-replay-worktree-"),
    );
    let result: ReplayResult | undefined;
    let events: readonly EventRecord[] = [];
    try {
      events = await buildWorktreeRecording(directory);
      expect(
        events.some((event) => event.type === "agent.worktree_changed"),
      ).toBe(true);
      result = await replayRecording(events);
      expect(result.comparison.equal).toBe(true);
      expect(result.comparison.first).toBeUndefined();
      expect(result.produced.length).toBe(events.length);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30_000);
});

/**
 * Rewrites the scrubbed workspace placeholder back to a real path.
 *
 * @param events - The events to rewrite.
 * @param workspace - The path the recording was made in.
 * @returns The events with the path in place of the placeholder.
 */
function unscrub(
  events: readonly EventRecord[],
  workspace: string,
): readonly EventRecord[] {
  return events.map(
    (event) =>
      JSON.parse(
        JSON.stringify(event).split("<workspace>").join(workspace),
      ) as EventRecord,
  );
}

/**
 * Runs one git command, for the test's own repository.
 *
 * The replay must not run git; the tests that build a recording may, because
 * a recording is made by a live run.
 *
 * @param args - The arguments of the command.
 */
function git(args: readonly string[]): void {
  execFileSync("git", [...args], { stdio: "ignore" });
}

/**
 * Makes a directory a git repository with one commit.
 *
 * @param workspace - The directory to initialise.
 */
function initializeRepository(workspace: string): void {
  mkdirSync(workspace, { recursive: true });
  git(["init", "-q", "-b", "main", workspace]);
  git(["-C", workspace, "config", "user.email", "replay@example.com"]);
  git(["-C", workspace, "config", "user.name", "Replay"]);
  writeFileSync(path.join(workspace, "README.md"), "hello\n");
  git(["-C", workspace, "add", "."]);
  git(["-C", workspace, "commit", "-q", "-m", "first"]);
}

/**
 * Waits until an agent has ended the given number of turns.
 *
 * @param session - The session to watch.
 * @param agent - The canonical path of the agent.
 * @param count - The number of ended turns to wait for.
 */
async function waitForTurns(
  session: Session,
  agent: string,
  count: number,
): Promise<void> {
  await vi.waitFor(() => {
    const ended = session.log
      .readAll()
      .filter(
        (event) => event.type === "agent.turn_ended" && event.agent === agent,
      ).length;
    expect(ended).toBeGreaterThanOrEqual(count);
  });
}

/**
 * Builds a real recording that spawns one child in a worktree.
 *
 * The recording is driven by the in-process scripted agent, the same seam the
 * runtime tests use. It calls the spawn tool the way the agent server does,
 * so the recording holds `runtime.tool_called` and `runtime.tool_returned`
 * the replay conductor drives.
 *
 * @param directory - The directory the repository and the state live in.
 * @returns The recorded events.
 */
async function buildWorktreeRecording(
  directory: string,
): Promise<readonly EventRecord[]> {
  const workspace = path.join(directory, "workspace");
  initializeRepository(workspace);
  const { state, driver } = createScriptedState({
    configDir: path.join(directory, "config"),
  });
  try {
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace,
    });
    const args = {
      task_name: "alpha",
      message: "do alpha",
      worktree: true,
    };
    const called = session.log.append("runtime.tool_called", "/root", {
      tool: "spawn_agent",
      arguments: args,
    });
    const answer = await findAgentTool("spawn_agent")?.call(args, {
      identity: { sessionId: session.id, agentPath: "/root" },
      session,
      matchPermission: matchPermissionOptions,
    });
    session.log.append("runtime.tool_returned", "/root", {
      tool: "spawn_agent",
      result: answer?.structured ?? {},
      isError: answer?.isError === true,
      cause: called.seq,
    });
    await waitForTurns(session, "/root/alpha", 1);
    await waitForTurns(session, "/root", 1);
    await session.handles.get("/root")?.send("summarise", "eval_task");
    await waitForTurns(session, "/root", 2);
    return session.log.readAll();
  } finally {
    await driver.stopAll();
  }
}

describe("reading a fixture", () => {
  it("reports an invalid JSON line and a line that is not an event", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-fixture-"));
    try {
      const invalid = path.join(directory, "invalid.jsonl");
      writeFileSync(invalid, "not json\n");
      expect(() => readReplayFixture(invalid)).toThrow("not valid JSON");
      const wrong = path.join(directory, "wrong.jsonl");
      writeFileSync(wrong, '{"type":1,"data":{}}\n');
      expect(() => readReplayFixture(wrong)).toThrow("not a recorded event");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("fills the defaults of a sparse event line", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-fixture-"));
    try {
      const file = path.join(directory, "sparse.jsonl");
      writeFileSync(file, '{"type":"agent.other","data":{}}\n');
      const events = readReplayFixture(file);
      expect(events).toEqual([
        { seq: 1, ts: "", type: "agent.other", data: {} },
      ]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
