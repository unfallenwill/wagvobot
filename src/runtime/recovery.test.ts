import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  readAgentRecords,
  rootRecord,
  writeAgentRecords,
} from "./agent-record.js";
import { EventLog, writeSnapshot } from "./events.js";
import { DEFAULT_PROCESS_GUARD, recoverState } from "./recovery.js";
import { RuntimeFacade } from "./runtime.js";
import { createRuntimeState } from "./state.js";
import { createVirtualClock } from "./testing/virtual-clock.js";
import type { SessionMetadata } from "./types.js";
import { projectRoot } from "../config.js";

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
  const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-recover-"));
  directories.push(directory);
  return directory;
}

/**
 * The metadata of a session that is on disk.
 *
 * @param id - The identifier of the session.
 * @param state - The state the session is in.
 * @returns What the snapshot of that session holds.
 */
function metadata(
  id: string,
  state: SessionMetadata["state"],
): SessionMetadata {
  return {
    id,
    title: id,
    agentKind: "codex",
    workspace: "/tmp",
    state,
    createdAt: "2026-11-28T00:00:00.000Z",
    updatedAt: "2026-11-28T00:00:00.000Z",
    pendingCount: 0,
    gitRepository: false,
  };
}

/**
 * Writes a session directory the way the previous version did.
 *
 * The old version encrypted nothing: the log was the same JSON lines and the
 * snapshot the same `meta.json`, only the event names were different.
 *
 * @param sessionsDir - The directory the sessions live in.
 * @param id - The identifier of the session.
 * @param earlierType - The event name the previous version wrote.
 * @returns The directory of the session.
 */
function writeEarlierSession(
  sessionsDir: string,
  id: string,
  earlierType: string,
): string {
  const sessionDir = path.join(sessionsDir, id);
  mkdirSync(sessionDir, { recursive: true });
  const ts = "2026-11-28T00:00:00.000Z";
  const earlier =
    earlierType === "mailbox.unread"
      ? {
          seq: 3,
          ts,
          type: earlierType,
          agent: "/root",
          data: { id: 3, kind: "message", payload: { text: "old" }, at: ts },
        }
      : { seq: 3, ts, type: earlierType, agent: "/root", data: {} };
  const events = [
    {
      seq: 1,
      ts,
      type: "session.created",
      data: { agentKind: "codex", workspace: "/tmp" },
    },
    {
      seq: 2,
      ts,
      type: "agent.spawned",
      agent: "/root",
      data: { kind: "codex", name: "root" },
    },
    earlier,
  ];
  writeFileSync(
    path.join(sessionDir, "events.jsonl"),
    `${events.map((event) => JSON.stringify(event)).join("\n")}\n`,
  );
  writeSnapshot(sessionDir, metadata(id, "running"));
  return sessionDir;
}

describe("the sessions of an earlier version (A-41)", () => {
  const EARLIER_TYPES = [
    "session.state",
    "session.limits",
    "agent.status",
    "agent.worktree",
    "agent.ask_first",
    "tool.called",
    "tool.returned",
    "mailbox.unread",
  ];

  it.each(EARLIER_TYPES)(
    "leaves a log holding %s out of the listing, the recovery and the lookup",
    async (earlierType) => {
      const directory = scratch();
      const state = createRuntimeState({ configDir: directory });
      const id = "s-old-version";
      const sessionDir = writeEarlierSession(
        state.sessions.directory,
        id,
        earlierType,
      );
      const logBefore = readFileSync(path.join(sessionDir, "events.jsonl"));
      const snapshotBefore = readFileSync(path.join(sessionDir, "meta.json"));

      expect(state.sessions.listPersisted()).toHaveLength(0);
      const report = recoverState(state);
      expect(report.restored).toBe(0);
      expect(report.recordedEarlier).toBe(1);
      expect(state.sessions.get(id)).toBeNull();
      expect(readFileSync(path.join(sessionDir, "events.jsonl"))).toEqual(
        logBefore,
      );
      expect(readFileSync(path.join(sessionDir, "meta.json"))).toEqual(
        snapshotBefore,
      );
      expect(() => state.sessions.snapshot(id)).toThrow(
        /recorded by an earlier version/,
      );
      const answer = new RuntimeFacade(state).sessionGet(id);
      expect(answer.isError).toBe(true);
      expect(answer.text).toMatch(/recorded by an earlier version/);
      await expect(state.sessions.delete(id, true)).rejects.toThrow(
        /recorded by an earlier version/,
      );
      expect(readFileSync(path.join(sessionDir, "meta.json"))).toEqual(
        snapshotBefore,
      );
    },
  );

  it("treats a snapshot without a log as a session of this version", () => {
    const directory = scratch();
    const state = createRuntimeState({ configDir: directory });
    const id = "s-no-log";
    const sessionDir = path.join(state.sessions.directory, id);
    mkdirSync(sessionDir, { recursive: true });
    writeSnapshot(sessionDir, metadata(id, "idle"));

    expect(state.sessions.listPersisted().map((entry) => entry.id)).toContain(
      id,
    );
    const report = recoverState(state);
    expect(report.restored).toBe(1);
    expect(report.recordedEarlier).toBe(0);
  });
});

describe("the edges of the recovery", () => {
  it("does nothing when there is no session directory", () => {
    const directory = scratch();
    const state = createRuntimeState({
      configDir: path.join(directory, "nothing-here"),
    });
    expect(recoverState(state)).toEqual({
      restored: 0,
      interrupted: 0,
      killed: 0,
      restoredMail: 0,
      recordedEarlier: 0,
    });
  });

  it("keeps the optional markers a log carries", () => {
    const directory = scratch();
    const state = createRuntimeState({ configDir: directory });
    const sessionDir = path.join(state.sessions.directory, "s-markers");
    const log = new EventLog(sessionDir);
    log.append("session.created", undefined, {
      workspace: "/tmp",
      agentKind: "codex",
      title: "t",
      branch: "main",
    });
    log.append("agent.unmanaged", "/root", { reason: "no rules" });
    log.append("session.state_changed", undefined, {
      state: "error",
      error: "boom",
    });
    log.append("agent.resumed", "/root", { mode: "fresh" });
    log.close();
    writeSnapshot(sessionDir, metadata("s-markers", "idle"));

    expect(recoverState(state).restored).toBe(1);
    const restored = state.sessions.get("s-markers");
    expect(restored?.metadata.branch).toBe("main");
    expect(restored?.metadata.error).toBe("boom");
    expect(restored?.metadata.unmanaged).toBe(true);
    expect(restored?.metadata.unmanagedReason).toBe("no rules");
    expect(restored?.metadata.resumeMode).toBe("fresh");
  });

  it("rebuilds a tree from the events and drops what it cannot use", () => {
    const directory = scratch();
    const state = createRuntimeState({ configDir: directory });
    const sessionDir = path.join(state.sessions.directory, "s-rich");
    const log = new EventLog(sessionDir);
    log.append("session.created", undefined, {});
    log.append("agent.status_changed", "/root", { status: "not-a-status" });
    log.append("agent.status_changed", "/root", { status: "running" });
    log.append("agent.worktree_changed", "/root", { branch: 5, path: "/x" });
    log.append("agent.worktree_changed", "/root", { branch: "b", path: "/x" });
    log.append("agent.spawned", "noslash", { kind: "codex" });
    log.append("agent.spawned", "/root/child", {});
    log.append("agent.spawned", "/orphan/child2", { kind: "codex" });
    log.append("agent.spawned", "/root/child", { kind: "codex" });
    log.append("agent.spawned", "/root/Bad Name", { kind: "codex" });
    log.append("agent.status_changed", "/root/child", { status: "completed" });
    log.close();
    writeSnapshot(sessionDir, metadata("s-rich", "idle"));

    const report = recoverState(state);

    expect(report.restored).toBe(1);
    const session = state.sessions.get("s-rich");
    expect(session).not.toBeNull();
    if (!session) throw new Error("the session was not restored");
    expect(session.tree.get("/root")).not.toBeNull();
    expect(session.tree.get("/root/child")).not.toBeNull();
    expect(session.tree.get("/root/child2")).not.toBeNull();
    expect(session.tree.get("/root/Bad Name")).toBeNull();
    expect(session.tree.get("noslash")).toBeNull();
    expect(session.tree.get("/root")?.worktree).toEqual({
      branch: "b",
      path: "/x",
    });
    expect(session.tree.get("/root/child")?.status).toBe("interrupted");
  });

  it("keeps an ended session ended and skips an empty directory", () => {
    const directory = scratch();
    const state = createRuntimeState({ configDir: directory });
    const empty = path.join(state.sessions.directory, "s-empty");
    mkdirSync(empty, { recursive: true });
    const endedDir = path.join(state.sessions.directory, "s-ended");
    new EventLog(endedDir).append("session.created", undefined, {});
    writeSnapshot(endedDir, metadata("s-ended", "ended"));

    const report = recoverState(state);

    expect(report.restored).toBe(1);
    expect(report.interrupted).toBe(0);
    const ended = state.sessions.get("s-ended");
    expect(ended).not.toBeNull();
    if (!ended) throw new Error("the ended session was not restored");
    expect(ended.metadata.state).toBe("ended");
    expect(ended.metadata.interrupted).toBeUndefined();
    expect(
      ended.log.readAll().some((event) => event.type === "daemon.started"),
    ).toBe(false);
  });

  it("checks every shape a leftover record can have", async () => {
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
    const argv = [tsx, fake];
    const startedAt = new Date().toISOString();
    writeAgentRecords(session.directory, [
      { path: "/a", kind: "codex", argv, startedAt, status: "unknown" },
      {
        path: "/b",
        kind: "codex",
        pid: 9999,
        pgid: 9999,
        argv,
        startedAt,
        status: "running",
      },
      {
        path: "/c",
        kind: "codex",
        pid: 1005,
        pgid: 9999,
        argv,
        startedAt,
        status: "running",
      },
      {
        path: "/d",
        kind: "codex",
        pid: 1003,
        pgid: 1003,
        argv,
        startedAt,
        status: "running",
      },
      {
        path: "/e",
        kind: "codex",
        pid: 1004,
        pgid: 1004,
        argv,
        startedAt,
        status: "running",
      },
      {
        path: "/f",
        kind: "codex",
        pid: 1000,
        pgid: -1000,
        argv,
        startedAt,
        status: "running",
      },
      {
        path: "/g",
        kind: "codex",
        pid: 1006,
        argv,
        startedAt,
        status: "running",
      },
    ]);
    const signals: number[] = [];
    const guard = {
      selfPid: 9999,
      alive: (pid: number) => pid !== 1003,
      cmdline: (pid: number) => (pid === 1004 ? null : `node ${tsx} ${fake}`),
      signal: (pid: number) => signals.push(pid),
    };

    const report = recoverState(state, guard);

    expect(report.killed).toBe(2);
    expect(signals).toEqual([1000, 1006]);
    expect(
      readAgentRecords(session.directory).every((r) => r.pid === undefined),
    ).toBe(true);
  });
});

describe("the pending items across a restart (S-5)", () => {
  it("invalidates the requests of the previous run and records it", () => {
    const directory = scratch();
    const state = createRuntimeState({ configDir: directory });
    const sessionDir = path.join(state.sessions.directory, "s-pending");
    const log = new EventLog(sessionDir);
    log.append("session.created", undefined, { agentKind: "codex" });
    log.append("agent.spawned", "/root", { kind: "codex", name: "root" });
    log.append("agent.status_changed", "/root", { status: "running" });
    log.append("permission.requested", "/root", {
      title: "run",
      kind: "execute",
      pending: true,
      pendingId: 1,
      sessionId: "s-pending",
    });
    log.append("question.requested", "/root", {
      message: "which?",
      mode: "form",
      pending: true,
      pendingId: 2,
      sessionId: "s-pending",
    });
    log.close();
    writeSnapshot(sessionDir, metadata("s-pending", "idle"));

    const report = recoverState(state);

    expect(report.interrupted).toBe(1);
    const session = state.sessions.get("s-pending");
    if (!session) throw new Error("the session was not restored");
    expect(session.decisions.size).toBe(0);
    const events = session.log.readAll();
    expect(
      events.find((event) => event.type === "permission.decided")?.data,
    ).toMatchObject({
      requestId: 1,
      decidedBy: "runtime",
      reason: "invalidated by a restart",
    });
    expect(
      events.find((event) => event.type === "question.decided")?.data,
    ).toMatchObject({
      requestId: 2,
      decidedBy: "runtime",
      action: "decline",
      reason: "invalidated by a restart",
    });
  });
});

describe("the active time across a restart (FR-R-4)", () => {
  it("does not charge the time the daemon was down", async () => {
    const directory = scratch();
    const start = Date.UTC(2026, 10, 30, 9, 0, 0);
    const clock = createVirtualClock(start);
    const state = createRuntimeState({ configDir: directory, clock });
    const id = "s-killed";
    const sessionDir = path.join(state.sessions.directory, id);
    const log = new EventLog(sessionDir, clock);
    log.append("session.created", undefined, {
      agentKind: "codex",
      workspace: "/tmp",
    });
    log.append("agent.spawned", "/root", { kind: "codex", name: "root" });
    log.append("agent.status_changed", "/root", { status: "running" });
    log.append("agent.turn_started", "/root", { reason: "user_message" });
    await clock.advance(5 * 60 * 1000);
    log.append("agent.usage", "/root", { used: 10, size: 100 });
    log.close();
    writeSnapshot(sessionDir, {
      ...metadata(id, "running"),
      activeTimeMs: 9 * 60 * 60 * 1000,
    });
    await clock.advance(9 * 60 * 60 * 1000 - 5 * 60 * 1000);

    const report = recoverState(state);

    expect(report.restored).toBe(1);
    const restored = state.sessions.get(id);
    if (!restored) throw new Error("the session was not restored");
    expect(restored.tracker.activeTimeMs).toBe(5 * 60 * 1000);
    expect(restored.tracker.exhausted).toBe(false);
    expect(restored.metadata.state).toBe("running");
  });
});

describe("the default process guard", () => {
  it("looks at and signals the real process table", () => {
    const guard = DEFAULT_PROCESS_GUARD;
    expect(guard.selfPid).toBe(process.pid);
    expect(guard.alive(process.pid)).toBe(true);
    expect(guard.alive(999_999)).toBe(false);
    expect(guard.cmdline(process.pid)).toContain("node");
    expect(guard.cmdline(999_999)).toBeNull();
    expect(() => guard.signal(999_999, "SIGKILL")).not.toThrow();
    expect(() => guard.signal(process.pid, "SIGCONT")).not.toThrow();
  });
});

describe("the edges of the agent record", () => {
  it("ignores what it cannot read and finds the root", () => {
    const directory = scratch();
    writeFileSync(path.join(directory, "agents.json"), "not json");
    expect(readAgentRecords(directory)).toEqual([]);
    writeFileSync(
      path.join(directory, "agents.json"),
      JSON.stringify([
        {
          path: "/root",
          kind: "codex",
          argv: ["codex"],
          startedAt: "now",
          status: "running",
        },
        { nope: true },
      ]),
    );
    expect(readAgentRecords(directory)).toHaveLength(1);
    expect(rootRecord(directory)?.path).toBe("/root");
    expect(rootRecord(scratch())).toBeNull();
    writeAgentRecords(directory, []);
    expect(readAgentRecords(directory)).toEqual([]);
  });
});
