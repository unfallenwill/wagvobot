import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readAgentRecords, writeAgentRecords } from "./agent-record.js";
import { SNAPSHOT_NAME } from "./events.js";
import { projectRoot } from "../config.js";
import { createProbeCache, writeProbeCache } from "./probe/cache.js";
import { recoverState, cmdlineMatches } from "./recovery.js";
import { restoreUsage, type UsageState } from "./kernel/limits.js";
import { RuntimeFacade } from "./runtime.js";
import { createRuntimeState } from "./state.js";
import {
  createScriptedState,
  scriptedAdapter,
} from "./testing/scripted-runtime.js";
import type { FakeAgentTraceEntry } from "./testing/fake-agent.js";
import type { AgentHandle } from "./session.js";
import type { ProbeReport } from "./probe/types.js";
import type { RuntimeState } from "./state.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * A fresh directory for a test.
 *
 * @returns The path of the directory.
 */
function scratch(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-life-"));
  directories.push(directory);
  return directory;
}

/**
 * How the state of a test is set up.
 */
interface FakeStateOptions {
  /** Whether the layer that starts agents is wired. */
  readonly withAgents?: boolean;
  /** The behaviour of the scripted agent. */
  readonly mode?: string;
  /** Where the scripted agent records what it receives. */
  readonly trace?: string;
}

/**
 * What a fake handle does when it closes or is killed.
 */
interface FakeHandleBehaviours {
  /** How the handle closes; it may never settle. */
  readonly close?: () => Promise<void>;
  /** What the handle does when it is killed. */
  readonly kill?: () => void;
}

/** The messages each scripted agent recorded, by the trace it was given. */
const traces = new Map<string, FakeAgentTraceEntry[]>();

/**
 * A resident state with the scripted agent behind codex.
 *
 * @param directory - Where the state keeps its files.
 * @param options - How the state is set up.
 * @returns The state to work on.
 */
function stateWithFake(
  directory: string,
  options: FakeStateOptions = {},
): RuntimeState {
  const trace = options.trace;
  if (trace !== undefined) traces.set(trace, []);
  const { state } = createScriptedState({
    configDir: directory,
    withAgents: options.withAgents !== false,
    ...(options.mode ? { mode: options.mode } : {}),
    ...(trace === undefined
      ? {}
      : {
          onTrace: (entry: FakeAgentTraceEntry) =>
            traces.get(trace)?.push(entry),
        }),
  });
  return state;
}

/**
 * Writes a probe report that says the kind can load a session (V-5).
 *
 * @param state - The state whose probe cache is written.
 * @param kind - The kind of agent.
 */
function markResumeSupported(state: RuntimeState, kind = "codex"): void {
  const report: ProbeReport = {
    kind: kind as never,
    version: "1.0.0",
    signedIn: true,
    probedAt: new Date().toISOString(),
    outcome: "ok",
    findings: [
      {
        capability: "V-5",
        observation: "positive",
        verdict: "supported",
        method: "The session was loaded again.",
        evidence: "The agent accepted session/load.",
        details: {},
      },
    ],
    notes: [],
  };
  writeProbeCache(createProbeCache(state.configDir), report);
}

/**
 * Reads the messages the fake agent received.
 *
 * @param trace - The trace file.
 * @returns The recorded entries.
 */
function readTrace(trace: string): { method: string; params: unknown }[] {
  return (traces.get(trace) ?? []).map((entry) => ({
    method: entry.method,
    params: entry.params,
  }));
}

/**
 * A handle that does nothing, for the lifecycle paths.
 *
 * @param agentPath - The canonical path of the agent.
 * @param behaviours - What closing and killing do.
 * @returns A handle the session can drive.
 */
function fakeHandle(
  agentPath: string,
  behaviours: FakeHandleBehaviours = {},
): AgentHandle {
  return {
    path: agentPath,
    send: async () => undefined,
    interrupt: async () => undefined,
    close: behaviours.close ?? (async () => undefined),
    ...(behaviours.kill ? { kill: behaviours.kill } : {}),
  };
}

describe("the graceful stop of the daemon (FR-L-7)", () => {
  it("interrupts the turns, closes the agents and records daemon.stopped", async () => {
    const directory = scratch();
    const state = stateWithFake(directory);
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    const child = await session.spawn("/root", "child", "do it");
    if (!("path" in child)) throw new Error("the child did not start");
    await vi.waitFor(() => {
      expect(session.tree.get(child.path)?.status).toBe("completed");
    });
    const running = session.handles.get(child.path)?.send("@stall");
    await vi.waitFor(() => {
      expect(session.tree.get(child.path)?.status).toBe("running");
    });

    await state.sessions.shutdownAll({ timeoutMs: 5000 });

    await running?.catch(() => undefined);
    expect(session.metadata.state).toBe("idle");
    expect(session.metadata.interrupted).toBe(true);
    expect(session.tree.get("/root")?.status).toBe("interrupted");
    expect(session.tree.get(child.path)?.status).toBe("interrupted");
    expect(session.handles.size).toBe(0);
    const events = session.log.readAll();
    expect(events.some((event) => event.type === "daemon.stopped")).toBe(true);
    expect(
      events.some(
        (event) =>
          event.type === "agent.status_changed" &&
          event.data.reason === "daemon_stop",
      ),
    ).toBe(true);
    expect(
      readAgentRecords(session.directory).every((r) => r.pid === undefined),
    ).toBe(true);
  });
});

describe("the restart after the daemon stopped (FR-L-8, FR-L-9)", () => {
  it("marks the sessions interrupted and rebuilds their trees", async () => {
    const directory = scratch();
    const first = stateWithFake(directory);
    const created = await first.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    const child = await created.spawn("/root", "child", "do it");
    if (!("path" in child)) throw new Error("the child did not start");
    await vi.waitFor(() => {
      expect(created.tree.get(child.path)?.status).toBe("completed");
    });
    await first.sessions.shutdownAll({ timeoutMs: 5000 });

    const second = stateWithFake(directory);
    const report = recoverState(second);
    expect(report.restored).toBe(1);
    expect(report.interrupted).toBe(1);
    const restored = second.sessions.get(created.id);
    expect(restored).not.toBeNull();
    if (!restored) throw new Error("the session was not restored");
    expect(restored.metadata.state).toBe("idle");
    expect(restored.metadata.interrupted).toBe(true);
    expect(restored.metadata.interruptedAt).toBeTruthy();
    expect(restored.tree.get("/root")).not.toBeNull();
    expect(restored.tree.get("/root/child")?.parent).toBe("/root");
    expect(restored.tree.get("/root/child")?.status).toBe("interrupted");
    expect(
      restored.log.readAll().some((event) => event.type === "daemon.started"),
    ).toBe(true);
  });

  it("kills only a process whose command line matches the record", async () => {
    const directory = scratch();
    const state = createRuntimeState({ configDir: directory });
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    const tsx = path.join(projectRoot(), "node_modules", ".bin", "tsx");
    const fake = path.join(
      projectRoot(),
      "src",
      "runtime",
      "testing",
      "fake-agent.ts",
    );
    writeAgentRecords(session.directory, [
      {
        path: "/root",
        kind: "codex",
        pid: 4242,
        pgid: 4242,
        argv: [tsx, fake],
        startedAt: new Date().toISOString(),
        status: "running",
      },
      {
        path: "/root/self",
        kind: "codex",
        pid: 7777,
        pgid: 7777,
        argv: [tsx, fake],
        startedAt: new Date().toISOString(),
        status: "running",
      },
      {
        path: "/root/other",
        kind: "codex",
        pid: 4343,
        pgid: 4343,
        argv: [tsx, fake],
        startedAt: new Date().toISOString(),
        status: "running",
      },
    ]);
    const signals: { pid: number; signal: string }[] = [];
    const guard = {
      selfPid: 7777,
      alive: () => true,
      cmdline: (pid: number) =>
        pid === 4242 ? `node ${tsx} ${fake}` : "node /usr/bin/something-else",
      signal: (pid: number, signal: NodeJS.Signals) =>
        signals.push({ pid, signal }),
    };

    const report = recoverState(state, guard);

    expect(report.killed).toBe(1);
    expect(signals).toEqual([{ pid: -4242, signal: "SIGKILL" }]);
    expect(
      session.log
        .readAll()
        .some((event) => event.type === "daemon.leftover_killed"),
    ).toBe(true);
    expect(
      readAgentRecords(session.directory).every((r) => r.pid === undefined),
    ).toBe(true);
  });

  it("matches a command line by the launch it names", () => {
    expect(
      cmdlineMatches(
        ["/x/tsx", "/x/fake-agent.ts"],
        "node /x/tsx /x/fake-agent.ts",
      ),
    ).toBe(true);
    expect(cmdlineMatches(["/x/tsx", "/x/fake-agent.ts"], "sleep 1000")).toBe(
      false,
    );
    expect(cmdlineMatches([], "node /x/tsx")).toBe(false);
    expect(cmdlineMatches(["/x/tsx"], "")).toBe(false);
  });
});

describe("continuing a session (FR-S-5, FR-L-8)", () => {
  it("loads the old ACP session when the kind supports it", async () => {
    const directory = scratch();
    const trace = path.join(directory, "trace-load.jsonl");
    const first = stateWithFake(directory);
    const created = await first.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    const child = await created.spawn("/root", "child", "do it");
    if (!("path" in child)) throw new Error("the child did not start");
    await vi.waitFor(() => {
      expect(created.tree.get(child.path)?.status).toBe("completed");
    });
    const stored = readAgentRecords(created.directory).find(
      (record) => record.path === "/root",
    )?.acpSessionId;
    expect(stored).toBeTruthy();
    await first.sessions.shutdownAll({ timeoutMs: 5000 });

    const second = stateWithFake(directory, { trace });
    markResumeSupported(second);
    recoverState(second);
    const answer = await new RuntimeFacade(second).sessionResume(created.id);

    expect(answer.isError).toBeUndefined();
    expect(answer.structured.resumed).toBe(true);
    expect(answer.structured.mode).toBe("load");
    const metadata = answer.structured.session as { resumeMode?: string };
    expect(metadata.resumeMode).toBe("load");
    const loaded = readTrace(trace).find(
      (entry) => entry.method === "session/load",
    );
    expect(loaded).toBeDefined();
    expect(
      (loaded as { params: { sessionId?: string } }).params.sessionId,
    ).toBe(stored);
    await second.sessions.shutdownAll({ timeoutMs: 5000 });
  });

  it("starts a fresh root with a digest when the kind cannot load", async () => {
    const directory = scratch();
    const trace = path.join(directory, "trace-fresh.jsonl");
    const first = stateWithFake(directory);
    const created = await first.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    const child = await created.spawn("/root", "child", "do it");
    if (!("path" in child)) throw new Error("the child did not start");
    await vi.waitFor(() => {
      expect(created.tree.get(child.path)?.status).toBe("completed");
    });
    created.log.append("message.user", "/root", {
      target: "/root",
      text: "please fix the bug",
      from: "user",
    });
    created.log.append("agent.message", "/root", {
      content: [{ type: "text", text: "I fixed the bug." }],
    });
    created.postToBoard({
      author: "/root",
      body: "the build is green",
      channel: "general",
    });
    created.log.append("message.user", "/root/child", {
      target: "/root/child",
      text: "a note for the child",
      from: "user",
    });
    created.log.append("message.user", "/root", {
      target: "/root",
      text: "",
      from: "user",
    });
    created.log.append("agent.message", "/root/child", {
      content: [{ type: "text", text: "child done" }],
    });
    await first.sessions.shutdownAll({ timeoutMs: 5000 });

    const second = stateWithFake(directory, { trace });
    recoverState(second);
    const answer = await new RuntimeFacade(second).sessionResume(created.id);

    expect(answer.structured.mode).toBe("fresh");
    await vi.waitFor(() => {
      const prompt = readTrace(trace).find(
        (entry) => entry.method === "session/prompt",
      );
      expect(prompt).toBeDefined();
      const text = JSON.stringify(prompt?.params);
      expect(text).toContain("Restart digest");
      expect(text).toContain("/root/child");
      expect(text).toContain("Recent conversation");
      expect(text).toContain("please fix the bug");
      expect(text).toContain("I fixed the bug.");
      expect(text).toContain("Message board highlights");
      expect(text).toContain("the build is green");
      expect(text).toContain("a note for the child");
    });
    await second.sessions.shutdownAll({ timeoutMs: 5000 });
  });

  it("takes the digest template from the profile file (S-8)", async () => {
    const directory = scratch();
    const trace = path.join(directory, "trace-digest-profile.jsonl");
    const first = stateWithFake(directory);
    const created = await first.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    created.log.append("message.user", "/root", {
      target: "/root",
      text: "hello before the stop",
      from: "user",
    });
    await first.sessions.shutdownAll({ timeoutMs: 5000 });

    const profiles = path.join(directory, "profiles");
    mkdirSync(profiles, { recursive: true });
    writeFileSync(
      path.join(profiles, "default.json"),
      JSON.stringify({
        prompts: {
          resumeDigest: [
            "# Custom digest",
            "workspace={workspace}",
            "## Recent conversation",
            "{conversation}",
            "## Message board highlights",
            "{board}",
          ].join("\n"),
        },
      }),
    );

    const second = stateWithFake(directory, { trace });
    recoverState(second);
    const answer = await new RuntimeFacade(second).sessionResume(created.id);
    expect(answer.structured.mode).toBe("fresh");
    await vi.waitFor(() => {
      const prompt = readTrace(trace).find(
        (entry) => entry.method === "session/prompt",
      );
      expect(prompt).toBeDefined();
      const text = JSON.stringify(prompt?.params);
      expect(text).toContain("# Custom digest");
      expect(text).toContain(`workspace=${directory}`);
      expect(text).toContain("hello before the stop");
    });
    await second.sessions.shutdownAll({ timeoutMs: 5000 });
  });
});

describe("the unread mail across a restart (FR-C-3)", () => {
  it("keeps the unread mail in the per-piece records and puts it back", async () => {
    const directory = scratch();
    const first = createRuntimeState({ configDir: directory });
    const created = await first.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    created.postMail(
      "/root",
      "message",
      { text: "unread hello" },
      false,
      "test",
    );
    created.postMail(
      "/root/child",
      "turn_ended",
      { agent: "/root/child", status: "completed" },
      false,
      "test",
    );

    await first.sessions.shutdownAll({ timeoutMs: 5000 });

    expect(
      created.log.readAll().filter((event) => event.type === "mailbox.unread"),
    ).toHaveLength(0);

    const second = createRuntimeState({ configDir: directory });
    const report = recoverState(second);
    expect(report.restoredMail).toBe(2);
    const restored = second.sessions.get(created.id);
    const rootMail = restored?.mailbox("/root").peek() ?? [];
    expect(rootMail).toHaveLength(1);
    const payload = rootMail[0]?.payload as { text?: string } | undefined;
    expect(payload?.text).toBe("unread hello");
    expect(restored?.mailbox("/root/child").peek()).toHaveLength(1);
  });
});

describe("a full stop and restart cycle (FR-C-3, FR-L-8)", () => {
  it("keeps an unread notification and reports the resume mode", async () => {
    const directory = scratch();
    const trace = path.join(directory, "trace-cycle.jsonl");
    const first = stateWithFake(directory);
    const created = await first.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    created.postMail(
      "/root",
      "message",
      { text: "keep me", from: "user" },
      false,
      "test",
    );

    await first.sessions.shutdownAll({ timeoutMs: 5000 });

    const second = stateWithFake(directory, { trace });
    markResumeSupported(second);
    recoverState(second);
    const restored = second.sessions.get(created.id);
    expect(restored).not.toBeNull();
    if (!restored) throw new Error("the session was not restored");
    const mail = restored.mailbox("/root").peek();
    expect((mail[0]?.payload as { text?: string } | undefined)?.text).toBe(
      "keep me",
    );

    const answer = await new RuntimeFacade(second).sessionResume(created.id);
    expect(answer.structured.resumed).toBe(true);
    expect(answer.structured.mode).toBe("load");
    await second.sessions.shutdownAll({ timeoutMs: 5000 });
  });
});

describe("the usage and the budget (FR-R-3, FR-R-4, FR-R-5)", () => {
  it("pauses the session when the reported tokens reach the limit", async () => {
    const directory = scratch();
    const state = stateWithFake(directory);
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: directory,
      limits: { maxTokens: 40 },
    });
    const facade = new RuntimeFacade(state);
    const child = await session.spawn("/root", "child", "do it");
    if (!("path" in child)) throw new Error("the child did not start");

    await vi.waitFor(() => {
      expect(session.metadata.state).toBe("paused");
    });
    expect(session.metadata.paused?.reason).toBe("tokens");
    const usage = session.usageReport();
    expect(usage.tokens).toBeGreaterThanOrEqual(42);
    expect(usage.reported).toBe(true);
    const reporting = usage.agents.find((agent) => agent.path === child.path);
    expect(reporting?.context).toEqual({ used: 42, size: 100000 });
    const silent = usage.agents.find((agent) => agent.path === "/root");
    expect(silent?.reported).toBe(false);
    expect(
      session.log
        .readAll()
        .some(
          (event) =>
            event.type === "session.paused" && event.data.channel === "runtime",
        ),
    ).toBe(true);

    const refused = await facade.sessionSend(session.id, "/root", "hello");
    expect(refused.isError).toBe(true);
    expect(refused.structured.code).toBe("budget_exhausted");
    const spawn = await session.spawn("/root", "another", "more");
    expect("code" in spawn && spawn.code).toBe("budget_exhausted");

    state.sessions.setLimits(session.id, { maxTokens: 1000 });
    expect(session.metadata.state).toBe("idle");
    expect(session.metadata.paused).toBeUndefined();
    await state.sessions.shutdownAll({ timeoutMs: 5000 });
  });
});

describe("an agent that cannot be governed (FR-P-2)", () => {
  it("refuses to create a session without the confirmation and creates nothing", async () => {
    const directory = scratch();
    const configFile = path.join(directory, "config.json");
    writeFileSync(
      configFile,
      JSON.stringify({ agents: { "my-agent": ["my-agent", "--acp"] } }),
    );
    const state = createRuntimeState({
      configDir: directory,
    });
    const facade = new RuntimeFacade(state);

    await expect(
      state.sessions.create({
        agentKind: "my-agent" as never,
        workspace: directory,
      }),
    ).rejects.toThrow(/confirm_unmanaged/);
    expect(state.sessions.listPersisted()).toHaveLength(0);

    const refused = await facade.sessionCreate({
      agentKind: "my-agent",
      workspace: directory,
    });
    expect(refused.isError).toBe(true);
    expect(refused.structured.code).toBe("unmanaged_confirmation_required");

    const created = await facade.sessionCreate({
      agentKind: "my-agent",
      workspace: directory,
      confirmUnmanaged: true,
    });
    expect(created.isError).toBeUndefined();
    const metadata = created.structured.session as {
      unmanaged?: boolean;
      unmanagedReason?: string;
    };
    expect(metadata.unmanaged).toBe(true);
    expect(metadata.unmanagedReason).toBeTruthy();
  });

  it("marks the session unmanaged when the mode cannot be confirmed", async () => {
    const directory = scratch();
    const { state } = createScriptedState({ configDir: directory });
    state.registry.addCustom("codex", {
      ...scriptedAdapter(),
      askFirst: { source: "mode", modeId: "workspace-write" },
    });
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    expect(session.metadata.unmanaged).toBe(true);
    expect(session.metadata.unmanagedReason).toBeTruthy();
    session.markUnmanaged("a second reason");
    expect(
      session.log.readAll().filter((event) => event.type === "agent.unmanaged"),
    ).toHaveLength(2);
    expect(
      session.log.readAll().some((event) => event.type === "agent.unmanaged"),
    ).toBe(true);
    await state.sessions.shutdownAll({ timeoutMs: 5000 });
  });
});

describe("the global process limit (A-1)", () => {
  it("is read from the user configuration and refuses a spawn", async () => {
    const directory = scratch();
    const configFile = path.join(directory, "config.json");
    writeFileSync(
      configFile,
      JSON.stringify({ limits: { globalProcessLimit: 1 } }),
    );
    const state = createRuntimeState({
      configDir: directory,
    });
    expect(state.globalProcessLimit).toBe(1);
    expect(state.sessions.globalProcessLimit).toBe(1);
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    const child = await session.spawn("/root", "child", "do it");
    expect("code" in child && child.code).toBe("capacity_exceeded");
    const status = new RuntimeFacade(state).hostStatus();
    expect(status.structured.globalProcessLimit).toBe(1);
    expect(status.structured.agentKinds).toContain("codex");
  });

  it("defaults to sixteen when the configuration says nothing", () => {
    const directory = scratch();
    const state = createRuntimeState({
      configDir: directory,
    });
    expect(state.globalProcessLimit).toBe(16);
  });
});

describe("the idle unload (FR-R-6)", () => {
  it("stays off until it is configured and the probe says V-5 is supported", async () => {
    const directory = scratch();
    const state = stateWithFake(directory);
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: directory,
      limits: { idleUnloadMs: 1000 },
    });
    expect(state.sessions.idleUnloadWindow(session)).toBeNull();
    expect(await state.sessions.unloadIdleAgents(Date.now() + 10_000)).toEqual(
      [],
    );

    markResumeSupported(state);
    expect(state.sessions.idleUnloadWindow(session)).toBe(1000);
    const unloaded = await state.sessions.unloadIdleAgents(Date.now() + 10_000);
    expect(unloaded).toEqual(["/root"]);
    expect(session.handles.size).toBe(0);
    expect(
      session.log.readAll().some((event) => event.type === "agent.unloaded"),
    ).toBe(true);
    await state.sessions.shutdownAll({ timeoutMs: 5000 });
  });
});

describe("the edges of the graceful stop", () => {
  it("kills a handle that outlives the overall window", async () => {
    const directory = scratch();
    const state = createRuntimeState({ configDir: directory });
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    let killed = false;
    session.handles.set(
      "/root",
      fakeHandle("/root", {
        close: () => new Promise<void>(() => {}),
        kill: () => {
          killed = true;
        },
      }),
    );

    await state.sessions.shutdownAll({ timeoutMs: 10 });

    expect(killed).toBe(true);
    expect(session.metadata.state).toBe("idle");
  });

  it("records a kill that throws and keeps shutting down the other agents", async () => {
    const directory = scratch();
    const state = createRuntimeState({ configDir: directory });
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    let otherKilled = false;
    session.handles.set(
      "/root",
      fakeHandle("/root", {
        close: () => new Promise<void>(() => {}),
        kill: () => {
          throw new Error("no such process");
        },
      }),
    );
    session.handles.set(
      "/root/child",
      fakeHandle("/root/child", {
        close: () => new Promise<void>(() => {}),
        kill: () => {
          throw "gone";
        },
      }),
    );
    session.handles.set(
      "/root/other",
      fakeHandle("/root/other", {
        close: () => new Promise<void>(() => {}),
        kill: () => {
          otherKilled = true;
        },
      }),
    );

    await state.sessions.shutdownAll({ timeoutMs: 10 });

    expect(otherKilled).toBe(true);
    expect(session.handles.size).toBe(0);
    expect(session.metadata.state).toBe("idle");
    const reasons = session.log
      .readAll()
      .filter((event) => event.type === "agent.exited")
      .map((event) => event.data.reason);
    expect(reasons).toContain("The agent could not be killed: no such process");
    expect(reasons).toContain("The agent could not be killed: gone");
  });

  it("leaves an ended session alone and keeps an unknown record status", async () => {
    const directory = scratch();
    const state = createRuntimeState({ configDir: directory });
    const ended = await state.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    ended.setState("ended");
    const open = await state.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    writeAgentRecords(open.directory, [
      {
        path: "/root",
        kind: "codex",
        argv: ["codex"],
        startedAt: new Date().toISOString(),
        status: "unknown",
      },
    ]);

    await state.sessions.shutdownAll();

    expect(ended.metadata.state).toBe("ended");
    expect(readAgentRecords(open.directory)[0]?.status).toBe("unknown");
  });
});

describe("the edges of continuing a session", () => {
  it("returns a paused session to idle when its limits allow it", async () => {
    const directory = scratch();
    const state = createRuntimeState({ configDir: directory });
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    session.setState("paused");

    const outcome = await state.sessions.resume(session.id);

    expect(outcome).toEqual({ resumed: true, mode: "load" });
    expect(session.metadata.state).toBe("idle");
  });

  it("keeps a paused session paused while it is still over budget", async () => {
    const directory = scratch();
    const state = createRuntimeState({ configDir: directory });
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    state.sessions.setLimits(session.id, { maxTokens: 1 });
    session.apply(
      session.log.append("agent.usage", "/root", { used: 5, size: 0, cost: 0 }),
    );
    session.setState("paused");

    const outcome = await state.sessions.resume(session.id);

    expect(outcome?.resumed).toBe(false);
    expect(session.metadata.state).toBe("paused");
  });

  it("continues a session whose root handle is still alive", async () => {
    const directory = scratch();
    const state = stateWithFake(directory);
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });

    const outcome = await state.sessions.resume(session.id);

    expect(outcome).toEqual({ resumed: true, mode: "load" });
    await state.sessions.shutdownAll({ timeoutMs: 5000 });
  });

  it("goes to idle without a starter and reports that it could not start", async () => {
    const directory = scratch();
    const state = createRuntimeState({ configDir: directory });
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    session.apply(
      session.log.append("daemon.stopped", undefined, { reason: "test" }),
    );

    const outcome = await state.sessions.resume(session.id);

    expect(outcome).toEqual({ resumed: false, mode: "fresh" });
    expect(session.metadata.state).toBe("idle");
  });

  it("falls back to a fresh root when the load is refused", async () => {
    const directory = scratch();
    const trace = path.join(directory, "trace-refused.jsonl");
    const first = stateWithFake(directory);
    const created = await first.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    await first.sessions.shutdownAll({ timeoutMs: 5000 });

    const second = stateWithFake(directory, { mode: "no-load", trace });
    markResumeSupported(second);
    recoverState(second);
    const answer = await new RuntimeFacade(second).sessionResume(created.id);

    expect(answer.structured.mode).toBe("fresh");
    await vi.waitFor(() => {
      const prompt = readTrace(trace).find(
        (entry) => entry.method === "session/prompt",
      );
      expect(prompt).toBeDefined();
      const text = JSON.stringify(prompt?.params);
      expect(text).toContain("No message was recorded.");
      expect(text).toContain("No post was recorded.");
    });
    await second.sessions.shutdownAll({ timeoutMs: 5000 });
  });

  it("reports a resume that fails", async () => {
    const directory = scratch();
    const state = createRuntimeState({ configDir: directory });
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    state.sessions.setStarter({
      start: async () => {
        throw new Error("the root cannot start");
      },
    });
    session.apply(
      session.log.append("daemon.stopped", undefined, { reason: "test" }),
    );

    const answer = await new RuntimeFacade(state).sessionResume(session.id);

    expect(answer.isError).toBe(true);
    expect(answer.structured.code).toBe("resume_failed");
  });

  it("continues the root when the user writes to an interrupted session", async () => {
    const directory = scratch();
    const state = createRuntimeState({ configDir: directory });
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    const sent: string[] = [];
    state.sessions.setStarter({
      start: async () => ({
        path: "/root",
        send: async (text: string) => {
          sent.push(text);
        },
        interrupt: async () => undefined,
        close: async () => undefined,
      }),
    });
    session.apply(
      session.log.append("daemon.stopped", undefined, { reason: "test" }),
    );

    const answer = await new RuntimeFacade(state).sessionSend(
      session.id,
      "/root",
      "carry on",
    );

    expect(answer.isError).toBeUndefined();
    expect(sent.some((text) => text.includes("carry on"))).toBe(true);
  });
});

describe("the edges of the session creation", () => {
  it("takes a title and limits and refuses a target that is not there", async () => {
    const directory = scratch();
    const state = createRuntimeState({ configDir: directory });
    const facade = new RuntimeFacade(state);
    const created = await facade.sessionCreate({
      agentKind: "codex",
      workspace: directory,
      title: "the work",
      limits: { concurrency: 2 },
    });
    expect(created.isError).toBeUndefined();
    const metadata = created.structured.session as {
      title: string;
      limits?: { concurrency?: number };
    };
    expect(metadata.title).toBe("the work");
    expect(metadata.limits?.concurrency).toBe(2);

    const sessionId = String((created.structured.session as { id: string }).id);
    const missing = await facade.sessionSend(
      sessionId,
      "/root/nobody",
      "hello",
    );
    expect(missing.isError).toBe(true);
  });
});

describe("the edges of the idle unload", () => {
  it("skips a running agent, a missing node and an agent that just worked", async () => {
    const directory = scratch();
    const state = createRuntimeState({ configDir: directory });
    markResumeSupported(state);
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: directory,
      limits: { idleUnloadMs: 1000 },
    });
    const off = await state.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    expect(state.sessions.idleUnloadWindow(off)).toBeNull();
    const start = Date.now();
    session.touch("/root");
    session.setAgentStatus("/root", "running");
    session.handles.set("/root", fakeHandle("/root"));
    session.handles.set("/root/ghost", fakeHandle("/root/ghost"));
    expect(await state.sessions.unloadIdleAgents(start + 10_000)).toEqual([]);
    session.setAgentStatus("/root", "completed");
    expect(await state.sessions.unloadIdleAgents(start)).toEqual([]);
    expect(await state.sessions.unloadIdleAgents(start + 10_000)).toEqual([
      "/root",
    ]);
  });
});

describe("the edges of spawning", () => {
  it("refuses an unknown parent and records a start that fails", async () => {
    const directory = scratch();
    const state = createRuntimeState({ configDir: directory });
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    const orphan = await session.spawn("/root/nobody", "child", "do it");
    expect("code" in orphan && orphan.code).toBe("unknown_agent_kind");

    state.sessions.setStarter({
      start: async () => {
        throw new Error("the agent exploded");
      },
    });
    const failed = await session.spawn("/root", "child", "do it");
    expect("code" in failed && failed.code).toBe("start_failed");
    expect(session.tree.get("/root/child")?.status).toBe("errored");
  });

  it("records the errored status of a start that fails", async () => {
    const directory = scratch();
    const state = createRuntimeState({ configDir: directory });
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    state.sessions.setStarter({
      start: async () => {
        throw new Error("the agent exploded");
      },
    });
    const failed = await session.spawn("/root", "child", "do it");
    expect("code" in failed && failed.code).toBe("start_failed");
    const status = session.log
      .readAll()
      .find(
        (event) =>
          event.type === "agent.status_changed" &&
          event.agent === "/root/child",
      );
    expect(status?.data).toMatchObject({ status: "errored" });
  });

  it("queues the task when there is no layer to start agents", async () => {
    const directory = scratch();
    const state = createRuntimeState({ configDir: directory });
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    const child = await session.spawn("/root", "child", "do it");
    expect("path" in child && child.status).toBe("pending_init");
    expect(session.mailbox("/root/child").peek()[0]?.kind).toBe("task");
  });
});

describe("the edges of the event tools", () => {
  it("answers an empty page and a complete event", () => {
    const directory = scratch();
    const state = createRuntimeState({ configDir: directory });
    return state.sessions
      .create({ agentKind: "codex", workspace: directory })
      .then((session) => {
        const facade = new RuntimeFacade(state);
        const empty = facade.eventsWait(session.id, 999, 10);
        expect(empty.structured.events).toEqual([]);
        expect(empty.text).toBe("There is no new event.");
        expect(facade.eventGet(session.id, 1).isError).toBeUndefined();
      });
  });
});

describe("the edges of the load route", () => {
  it("reports a resume that fails because the agent is not signed in", async () => {
    const directory = scratch();
    const first = stateWithFake(directory);
    const created = await first.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    await first.sessions.shutdownAll({ timeoutMs: 5000 });

    const second = stateWithFake(directory, { mode: "auth" });
    markResumeSupported(second);
    recoverState(second);
    const answer = await new RuntimeFacade(second).sessionResume(created.id);

    expect(answer.isError).toBe(true);
    expect(answer.structured.code).toBe("resume_failed");
  });
});

describe("the accounting across a restart (FR-R-3, FR-R-4)", () => {
  it("restores the usage and the active time and enforces the budget", async () => {
    const directory = scratch();
    let now = 1_000;
    const first = createRuntimeState({ configDir: directory, now: () => now });
    const created = await first.sessions.create({
      agentKind: "codex",
      workspace: directory,
      limits: { maxTokens: 100 },
    });
    created.log.append("agent.usage", "/root", {
      used: 60,
      size: 200,
      cost: { amount: 0.5 },
    });
    created.recordUsage("/root", { used: 60, size: 200, cost: 0.5 });
    created.log.append("agent.usage", "/root", {
      used: 80,
      size: 200,
      cost: { amount: 0.75 },
    });
    created.recordUsage("/root", { used: 80, size: 200, cost: 0.75 });
    created.apply(
      created.log.append("agent.turn_started", "/root", { reason: "test" }),
    );
    now += 5_000;
    created.apply(
      created.log.append("agent.turn_ended", "/root", { status: "completed" }),
    );
    created.writeSnapshot();
    expect(created.tracker.totals).toEqual({
      tokens: 80,
      cost: 0.75,
      reported: true,
    });

    const second = createRuntimeState({ configDir: directory, now: () => now });
    recoverState(second);
    const restored = second.sessions.get(created.id);
    if (!restored) throw new Error("the session was not restored");
    expect(restored.tracker.totals).toEqual({
      tokens: 80,
      cost: 0.75,
      reported: true,
    });
    expect(restored.tracker.usageOf("/root")).toEqual({
      tokens: 80,
      cost: 0.75,
      reported: true,
    });
    expect(restored.tracker.contextOf("/root")).toEqual({
      used: 80,
      size: 200,
    });
    expect(restored.tracker.activeTimeMs).toBe(5_000);
    expect(restored.tracker.exhaustedBy()).toBeNull();

    const paused = restored.recordUsage("/root", {
      used: 120,
      size: 200,
      cost: 0.75,
    });
    expect(paused).toBe(true);
    expect(restored.metadata.state).toBe("paused");
    expect(restored.tracker.totals.tokens).toBe(120);
  });

  it("falls back to the usage in the snapshot when the log has none", async () => {
    const directory = scratch();
    const first = createRuntimeState({ configDir: directory });
    const created = await first.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    // The accounting is written to the snapshot only, so the log carries no
    // `agent.usage` event and the snapshot is the seed the recovery uses.
    restoreUsage(created.tracker.state as UsageState, {
      agents: [
        {
          path: "/root",
          tokens: 30,
          cost: 0.1,
          reported: true,
          context: { used: 30, size: 100 },
        },
      ],
    });
    created.writeSnapshot();

    const second = createRuntimeState({ configDir: directory });
    recoverState(second);
    const restored = second.sessions.get(created.id);
    expect(
      created.log.readAll().some((event) => event.type === "agent.usage"),
    ).toBe(false);
    expect(restored?.tracker.totals).toEqual({
      tokens: 30,
      cost: 0.1,
      reported: true,
    });
  });

  it("restores a snapshot that carries no usage", async () => {
    const directory = scratch();
    const first = createRuntimeState({ configDir: directory });
    const created = await first.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    created.writeSnapshot();
    const file = path.join(created.directory, SNAPSHOT_NAME);
    const metadata = JSON.parse(readFileSync(file, "utf-8")) as Record<
      string,
      unknown
    >;
    delete metadata.usage;
    delete metadata.activeTimeMs;
    writeFileSync(file, JSON.stringify(metadata));

    const second = createRuntimeState({ configDir: directory });
    recoverState(second);
    const restored = second.sessions.get(created.id);
    expect(restored?.tracker.totals).toEqual({
      tokens: 0,
      cost: 0,
      reported: false,
    });
    expect(restored?.tracker.activeTimeMs).toBe(0);
  });
});
