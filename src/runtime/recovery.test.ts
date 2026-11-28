import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  readAgentRecords,
  rootRecord,
  writeAgentRecords,
} from "./agent-record.js";
import { EventLog, writeSnapshot } from "./events.js";
import { recoverState } from "./recovery.js";
import { createRuntimeState } from "./state.js";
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
    });
  });

  it("rebuilds a tree from the events and drops what it cannot use", () => {
    const directory = scratch();
    const state = createRuntimeState({ configDir: directory });
    const sessionDir = path.join(state.sessions.directory, "s-rich");
    const log = new EventLog(sessionDir);
    log.append("session.created", undefined, {});
    log.append("agent.status", "/root", { status: "not-a-status" });
    log.append("agent.status", "/root", { status: "running" });
    log.append("agent.worktree", "/root", { branch: 5, path: "/x" });
    log.append("agent.worktree", "/root", { branch: "b", path: "/x" });
    log.append("agent.spawned", "noslash", { kind: "codex" });
    log.append("agent.spawned", "/root/child", {});
    log.append("agent.spawned", "/orphan/child2", { kind: "codex" });
    log.append("agent.spawned", "/root/child", { kind: "codex" });
    log.append("agent.spawned", "/root/Bad Name", { kind: "codex" });
    log.append("agent.status", "/root/child", { status: "completed" });
    log.append("mailbox.unread", "/root", { kind: 7 });
    log.append("mailbox.unread", "/root", { kind: "message" });
    log.append("mailbox.unread", "/root", {
      kind: "message",
      id: 3,
      payload: { text: "kept" },
      at: "now",
    });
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
    const mail = session.mailbox("/root").peek();
    expect(mail).toHaveLength(2);
    expect(mail[0]?.id).toBe(0);
    expect(mail[0]?.at).toBe("");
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
