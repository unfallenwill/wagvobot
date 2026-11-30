/**
 * The record of a failed side effect (design 4.3 FR-K-3, D-38).
 *
 * Each of the four effects whose failure used to leave no trace is made to
 * fail in process: no agent process and no Codex is started. The tests check
 * the event the failure writes and that the behaviour of the corner is the
 * one it had before the event existed.
 *
 * @file The tests of `runtime.effect_failed`.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { matchPermissionOptions } from "./acp/adapter.js";
import { findAgentTool } from "./agent-tools.js";
import { effectFailureReason } from "./effect-failure.js";
import type { EventRecord } from "./events.js";
import { RuntimeFacade } from "./runtime.js";
import { SessionManager } from "./session.js";
import { createRuntimeState } from "./state.js";
import { createScriptedState } from "./testing/scripted-runtime.js";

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
  const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-effect-"));
  directories.push(directory);
  return directory;
}

/**
 * The `runtime.effect_failed` events of a log.
 *
 * @param events - The events to read.
 * @returns The failed-effect events, in order.
 */
function failuresOf(events: readonly EventRecord[]): EventRecord[] {
  return events.filter((event) => event.type === "runtime.effect_failed");
}

describe("the failure of a side effect", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("records a root resume that fails and still answers resume_failed", async () => {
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
    const failures = failuresOf(session.log.readAll());
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      agent: "/root",
      data: {
        effect: "resume",
        target: session.id,
        reason: "the root cannot start",
      },
    });
  });

  it("records a cancel that fails while stopping and still ends the session", async () => {
    const { state } = createScriptedState({ configDir: scratch() });
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: scratch(),
    });
    const root = session.handles.get("/root");
    expect(root).toBeDefined();
    if (root) {
      root.interrupt = async () => {
        throw new Error("cancel refused");
      };
    }

    await state.sessions.stop(session.id);

    expect(session.metadata.state).toBe("ended");
    const failures = failuresOf(session.log.readAll());
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      agent: "/root",
      data: { effect: "cancel", target: "/root", reason: "cancel refused" },
    });
  });

  it("records a cancel that fails when a limit pauses the session", async () => {
    const { state } = createScriptedState({ configDir: scratch() });
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: scratch(),
    });
    const root = session.handles.get("/root");
    expect(root).toBeDefined();
    if (root) {
      root.interrupt = async () => {
        throw new Error("cancel refused");
      };
    }
    state.sessions.setLimits(session.id, { maxTokens: 1 });
    session.apply(
      session.log.append("agent.usage", "/root", {
        used: 5,
        size: 0,
        cost: 0,
      }),
    );

    expect(session.checkBudget()).toBe(true);

    expect(session.metadata.state).toBe("paused");
    await vi.waitFor(() => {
      expect(failuresOf(session.log.readAll())).toHaveLength(1);
    });
    const failures = failuresOf(session.log.readAll());
    expect(failures[0]?.data).toEqual({
      effect: "cancel",
      target: "/root",
      reason: "cancel refused",
    });
    if (root) root.interrupt = async () => undefined;
    await state.sessions.stop(session.id);
  });

  it("records a cancel that fails when the daemon stops the sessions", async () => {
    const { state } = createScriptedState({ configDir: scratch() });
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: scratch(),
    });
    const root = session.handles.get("/root");
    expect(root).toBeDefined();
    if (root) {
      root.interrupt = async () => {
        throw new Error("cancel refused");
      };
    }

    await state.sessions.shutdownAll({ timeoutMs: 1000 });

    const failures = failuresOf(session.log.readAll());
    expect(failures).toHaveLength(1);
    expect(failures[0]?.data).toEqual({
      effect: "cancel",
      target: "/root",
      reason: "cancel refused",
    });
  });

  it("records a cancel the interrupt tool cannot deliver and still succeeds", async () => {
    const manager = new SessionManager({ configDir: scratch() });
    const session = await manager.create({
      agentKind: "codex",
      workspace: scratch(),
    });
    session.apply(
      session.log.append("agent.spawned", "/root/child", {
        kind: "codex",
        name: "child",
      }),
    );
    session.handles.set("/root/child", {
      path: "/root/child",
      send: async () => undefined,
      interrupt: async () => {
        throw new Error("cancel refused");
      },
      close: async () => undefined,
    });
    const context = {
      identity: { sessionId: session.id, agentPath: "/root" },
      session,
      matchPermission: matchPermissionOptions,
    };

    const answer = await findAgentTool("interrupt_agent")?.call(
      { target: "/root/child" },
      context,
    );

    expect(answer?.isError).toBeUndefined();
    expect(session.tree.get("/root/child")?.status).toBe("interrupted");
    const failures = failuresOf(session.log.readAll());
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      agent: "/root/child",
      data: {
        effect: "cancel",
        target: "/root/child",
        reason: "cancel refused",
      },
    });
  });

  it("records the cancel of a turn that overran its limit and still ends it", async () => {
    const { state, driver } = createScriptedState({ configDir: scratch() });
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: scratch(),
    });
    const child = await session.spawn("/root", "child", "do the thing");
    expect("path" in child).toBe(true);
    if (!("path" in child)) return;
    await vi.waitFor(() => {
      expect(session.tree.get(child.path)?.status).toBe("completed");
    });
    session.apply(
      session.log.append("session.limits_changed", undefined, {
        limits: { ...session.tracker.limits, turnTimeoutMs: 100 },
      }),
    );
    const connection = driver.agents[1]?.connection;
    expect(connection).toBeDefined();
    if (connection) {
      const realCancel = connection.cancel.bind(connection);
      vi.spyOn(connection, "cancel").mockImplementation(async (sessionId) => {
        await realCancel(sessionId);
        throw new Error("cancel refused");
      });
    }

    await session.handles.get(child.path)?.send("@stall");

    expect(session.tree.get(child.path)?.status).toBe("interrupted");
    await vi.waitFor(() => {
      expect(failuresOf(session.log.readAll())).toHaveLength(1);
    });
    const failures = failuresOf(session.log.readAll());
    expect(failures[0]?.data).toEqual({
      effect: "cancel",
      target: child.path,
      reason: "cancel refused",
    });
    vi.restoreAllMocks();
    await state.sessions.stop(session.id);
  });

  it("records a worktree that cannot be created and still refuses the spawn", async () => {
    const { state } = createScriptedState({ configDir: scratch() });
    const workspace = scratch();
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace,
    });

    const child = await session.spawn("/root", "worker", "do it", true);

    expect("code" in child && child.code).toBe("worktree_unavailable");
    expect(session.tree.get("/root/worker")?.status).toBe("errored");
    const failures = failuresOf(session.log.readAll());
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      agent: "/root/worker",
      data: { effect: "worktree", target: "/root/worker" },
    });
    expect(String(failures[0]?.data.reason)).toContain(
      "The worktree could not be created",
    );
  });

  it("records a snapshot that cannot be written and keeps it non-fatal", async () => {
    const { state } = createScriptedState({ configDir: scratch() });
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: scratch(),
    });
    const snapshot = path.join(session.log.directory, "meta.json");
    rmSync(snapshot);
    mkdirSync(snapshot);

    expect(() => session.writeSnapshot()).not.toThrow();
    expect(session.writeSnapshot()).toBeUndefined();

    const failures = failuresOf(session.log.readAll());
    expect(failures).toHaveLength(2);
    for (const failure of failures) {
      expect(failure.data.effect).toBe("snapshot");
      expect(failure.data.target).toBe(session.log.directory);
      expect(String(failure.data.reason)).toContain("meta.json");
    }
  });

  it("swallows a failure event the log itself cannot take", async () => {
    const { state } = createScriptedState({ configDir: scratch() });
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: scratch(),
    });
    const snapshot = path.join(session.log.directory, "meta.json");
    rmSync(snapshot);
    mkdirSync(snapshot);
    vi.spyOn(session.log, "append").mockImplementation(() => {
      throw new Error("the log is gone");
    });

    expect(() => session.writeSnapshot()).not.toThrow();
    expect(session.writeSnapshot()).toBeUndefined();
  });
});

describe("the reason of a failed effect", () => {
  it("takes the message of an error", () => {
    expect(effectFailureReason(new Error("boom"))).toBe("boom");
  });

  it("takes the text of a thrown value that is not an error", () => {
    expect(effectFailureReason("refused")).toBe("refused");
  });
});
