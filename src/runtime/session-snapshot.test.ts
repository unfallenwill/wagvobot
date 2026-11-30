import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildSessionSnapshot,
  pendingItemSnapshot,
} from "./session-snapshot.js";
import { createRuntimeState } from "./state.js";
import type { SessionMetadata } from "./types.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * A fresh configuration directory for a test.
 *
 * @returns The path of the directory.
 */
function scratch(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-snap-"));
  directories.push(directory);
  return directory;
}

describe("the snapshot of a session", () => {
  it("carries the tree, usage, pending items, limits, markers and board", async () => {
    const state = createRuntimeState({
      configDir: scratch(),
      now: () => 1_000,
    });
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: os.tmpdir(),
    });
    session.apply(
      session.log.append("agent.status_changed", "/root", {
        status: "running",
      }),
    );
    session.apply(
      session.log.append("agent.spawned", "/root/auth", {
        kind: "codex",
        name: "auth",
      }),
    );
    const childPath = "/root/auth";
    session.apply(
      session.log.append("agent.status_changed", childPath, {
        status: "completed",
      }),
    );
    session.apply(
      session.log.append("agent.worktree_changed", childPath, {
        action: "create",
        branch: "wagvobot/s/auth",
        path: "/tmp/wagvobot/auth",
      }),
    );
    session.recordUsage("/root", { used: 10, size: 100, cost: 0.5 });
    session.lastActivity.set("/root", 900);
    session.apply(
      session.log.append("permission.requested", "/root", {
        title: "Delete the build directory",
        kind: "execute",
        pending: true,
        pendingId: 1,
        sessionId: session.id,
        description: "The agent asks to delete it.",
        context: { command: "rm -rf build" },
        options: {
          allowOnce: {
            optionId: "allow",
            name: "Allow once",
            kind: "allow_once",
          },
          reject: { optionId: "reject", name: "Deny", kind: "reject_once" },
          verbatim: [],
        },
        rule: "delete",
      }),
    );
    session.holdDecision(1, () => undefined);
    const item = session.decisions.get(1);
    if (!item) throw new Error("the pending item was not folded");

    const snapshot = buildSessionSnapshot(session.metadata, session);

    expect(snapshot.session).toEqual(session.metadata);
    expect(snapshot.session.pendingCount).toBe(1);
    expect(snapshot.agents.map((agent) => agent.path)).toEqual([
      "/root",
      childPath,
    ]);
    const root = snapshot.agents[0];
    expect(root).toMatchObject({
      status: "running",
      depth: 0,
      worktree: false,
      pendingCount: 1,
      lastActivityAt: 900,
    });
    const auth = snapshot.agents[1];
    expect(auth).toMatchObject({
      status: "completed",
      depth: 1,
      worktree: true,
      worktreeBranch: "wagvobot/s/auth",
    });
    expect(
      snapshot.usage.agents.find((agent) => agent.path === "/root"),
    ).toMatchObject({ tokens: 10, cost: 0.5, reported: true });
    expect(snapshot.pending).toMatchObject({ count: 1 });
    expect(snapshot.pending.items[0]).toMatchObject({
      id: item.id,
      rule: "delete",
      kind: "permission",
    });
    expect(
      (snapshot.pending.items[0] as { settle?: unknown }).settle,
    ).toBeUndefined();
    expect(snapshot.limits.concurrency).toBe(4);
    expect(snapshot.markers.unmanaged).toBe(false);
    expect(snapshot.board.channels.map((channel) => channel.name)).toEqual(
      expect.arrayContaining(["general", "runtime"]),
    );
  });

  it("answers from the metadata when the session only exists on disk", () => {
    const metadata: SessionMetadata = {
      id: "s-1",
      title: "Old",
      agentKind: "codex",
      workspace: "/work",
      state: "idle",
      createdAt: "then",
      updatedAt: "now",
      pendingCount: 3,
      gitRepository: true,
      unmanaged: true,
      unmanagedReason: "no ask-first mode",
      interrupted: true,
      interruptedAt: "before",
      resumeMode: "fresh",
      activeTimeMs: 42,
      limits: {
        concurrency: 2,
        livingAgents: 3,
        depth: 1,
        turnTimeoutMs: 1_000,
        activeTimeMs: 2_000,
        waitAgentMinMs: 10,
        waitAgentMaxMs: 20,
        waitAgentDefaultMs: 15,
      },
      usage: { tokens: 5, cost: 1, reported: true, agents: [] },
    };
    const snapshot = buildSessionSnapshot(metadata, null);
    expect(snapshot.agents).toEqual([]);
    expect(snapshot.pending).toEqual({ count: 3, items: [] });
    expect(snapshot.usage).toEqual(metadata.usage);
    expect(snapshot.activeTimeMs).toBe(42);
    expect(snapshot.limits.concurrency).toBe(2);
    expect(snapshot.markers).toMatchObject({
      unmanaged: true,
      interrupted: true,
      resumeMode: "fresh",
    });
    expect(snapshot.board.channels).toEqual([]);
  });

  it("fills the missing metadata of a persisted-only session", () => {
    const metadata: SessionMetadata = {
      id: "s-2",
      title: "Bare",
      agentKind: "pi",
      workspace: "/work",
      state: "paused",
      createdAt: "then",
      updatedAt: "now",
      pendingCount: 0,
      gitRepository: false,
      paused: { reason: "tokens", since: "then", summary: "spent" },
    };
    const snapshot = buildSessionSnapshot(metadata, null);
    expect(snapshot.usage).toEqual({
      tokens: 0,
      cost: 0,
      reported: false,
      agents: [],
    });
    expect(snapshot.activeTimeMs).toBe(0);
    expect(snapshot.limits.concurrency).toBe(4);
    expect(snapshot.markers.paused).toEqual(metadata.paused);
  });

  it("leaves out the callbacks of a pending item", () => {
    const item = {
      id: 7,
      sessionId: "s",
      agentPath: "/root/a",
      kind: "question" as const,
      title: "Name?",
      description: "The agent asks for a name.",
      context: null,
      fields: { properties: { name: { type: "string" } } },
      at: "now",
      settle: () => undefined,
    };
    const view = pendingItemSnapshot(item);
    expect(view).toMatchObject({ id: 7, kind: "question" });
    expect((view as { settle?: unknown }).settle).toBeUndefined();
  });
});
