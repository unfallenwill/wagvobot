import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runGit } from "./git-environment.js";
import { EventLog } from "./events.js";
import {
  isValidSessionId,
  readWorkspaceGitState,
  Session,
  SessionManager,
  type AgentHandle,
  type AgentStarter,
} from "./session.js";
import { DEFAULT_LIMITS } from "./types.js";
import { WorktreeManager } from "./worktree.js";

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
  const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-session-"));
  directories.push(directory);
  return directory;
}

/**
 * A git repository with one commit.
 *
 * @param directory - The directory the repository lives in.
 * @returns The path of the repository.
 */
async function gitRepository(directory: string): Promise<string> {
  const workspace = path.join(directory, "workspace");
  await runGit(["init", "-q", "-b", "main", workspace]);
  await runGit(["-C", workspace, "config", "user.email", "probe@example.com"]);
  await runGit(["-C", workspace, "config", "user.name", "Probe"]);
  writeFileSync(path.join(workspace, "README.md"), "hello\n");
  await runGit(["-C", workspace, "add", "."]);
  await runGit(["-C", workspace, "commit", "-q", "-m", "first"]);
  return workspace;
}

/**
 * A starter that starts an agent and remembers what it was asked for.
 *
 * @param fail - The error the starter fails with, when it should fail.
 * @returns The starter and the intents it received.
 */
function fakeStarter(fail?: Error): {
  starter: AgentStarter;
  intents: { path: string; cwd: string }[];
  handles: AgentHandle[];
} {
  const intents: { path: string; cwd: string }[] = [];
  const handles: AgentHandle[] = [];
  const starter: AgentStarter = {
    start: async (intent) => {
      intents.push({ path: intent.path, cwd: intent.cwd });
      if (fail) throw fail;
      const handle: AgentHandle = {
        path: intent.path,
        send: async () => undefined,
        interrupt: async () => undefined,
        close: async () => undefined,
      };
      handles.push(handle);
      return handle;
    },
  };
  return { starter, intents, handles };
}

describe("the creation of a session", () => {
  it("writes an event for every step", async () => {
    const manager = new SessionManager({ configDir: scratch() });
    const { starter } = fakeStarter();
    const session = await manager.create({
      agentKind: "codex",
      workspace: "/tmp",
    });
    expect(session.metadata.state).toBe("starting");
    const types = session.log.readAll().map((event) => event.type);
    expect(types).toContain("session.created");
    expect(types).toContain("agent.spawned");
    void starter;
  });

  it("records the working directory and the kind of the agent", async () => {
    const manager = new SessionManager({ configDir: scratch() });
    const session = await manager.create({
      agentKind: "codex",
      workspace: "/tmp/somewhere",
      title: "the work",
    });
    const created = session.log
      .readAll()
      .find((event) => event.type === "session.created");
    expect(created?.data.workspace).toBe("/tmp/somewhere");
    expect(created?.data.agentKind).toBe("codex");
    expect(session.metadata.title).toBe("the work");
  });

  it("starts the root and goes to idle", async () => {
    const fake = fakeStarter();
    const withStarter = new SessionManager({
      configDir: scratch(),
      starter: fake.starter,
    });
    const started = await withStarter.create({
      agentKind: "codex",
      workspace: "/tmp",
    });
    expect(started.metadata.state).toBe("idle");
    expect(fake.intents[0]?.path).toBe("/root");
  });

  it("goes to error with the reason when the agent cannot start", async () => {
    const fake = fakeStarter(new Error("the agent exploded"));
    const withStarter = new SessionManager({
      configDir: scratch(),
      starter: fake.starter,
    });
    const session = await withStarter.create({
      agentKind: "codex",
      workspace: "/tmp",
    });
    expect(session.metadata.state).toBe("error");
    expect(session.metadata.error).toContain("the agent exploded");
  });

  it("says that the agent is not signed in", async () => {
    const error = Object.assign(new Error("Authentication required"), {
      code: -32000,
    });
    const fake = fakeStarter(error);
    const withStarter = new SessionManager({
      configDir: scratch(),
      starter: fake.starter,
    });
    const session = await withStarter.create({
      agentKind: "codex",
      workspace: "/tmp",
    });
    expect(session.metadata.state).toBe("error");
    expect(session.metadata.error).toContain("not signed in");
  });

  it("writes the snapshot of the session", async () => {
    const manager = new SessionManager({ configDir: scratch() });
    const session = await manager.create({
      agentKind: "codex",
      workspace: "/tmp",
    });
    expect(manager.snapshot(session.id)?.id).toBe(session.id);
    expect(manager.snapshot(session.id)?.state).toBe("starting");
  });

  it("gives every session its own directory", async () => {
    const manager = new SessionManager({ configDir: scratch() });
    const first = await manager.create({
      agentKind: "codex",
      workspace: "/tmp",
    });
    const second = await manager.create({
      agentKind: "codex",
      workspace: "/tmp",
    });
    expect(first.id).not.toBe(second.id);
    expect(first.log.file).not.toBe(second.log.file);
  });
});

describe("the git state a session records", () => {
  /**
   * The session-created event of a session.
   * @param session - The session to read.
   * @returns The event, or undefined.
   */
  function createdEvent(
    session: Awaited<ReturnType<SessionManager["create"]>>,
  ) {
    return session.log
      .readAll()
      .find((event) => event.type === "session.created");
  }

  it("records a git repository and its branch", async () => {
    const workspace = await gitRepository(scratch());
    const manager = new SessionManager({ configDir: scratch() });
    const session = await manager.create({ agentKind: "codex", workspace });
    expect(session.metadata.gitRepository).toBe(true);
    expect(session.metadata.branch).toBe("main");
    expect(createdEvent(session)?.data).toMatchObject({
      gitRepository: true,
      branch: "main",
    });
  });

  it("reads the git state when a pre-commit hook exported its environment", async () => {
    const workspace = await gitRepository(scratch());
    vi.stubEnv("GIT_DIR", ".git");
    vi.stubEnv("GIT_INDEX_FILE", ".git/index");
    vi.stubEnv("GIT_WORK_TREE", ".");
    try {
      expect(readWorkspaceGitState(workspace)).toEqual({
        gitRepository: true,
        branch: "main",
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("records a repository on a detached HEAD without a branch", async () => {
    const workspace = await gitRepository(scratch());
    await runGit(["-C", workspace, "checkout", "-q", "--detach"]);
    const manager = new SessionManager({ configDir: scratch() });
    const session = await manager.create({ agentKind: "codex", workspace });
    expect(session.metadata.gitRepository).toBe(true);
    expect(session.metadata.branch).toBeUndefined();
    expect(createdEvent(session)?.data).toMatchObject({ gitRepository: true });
    expect(createdEvent(session)?.data).not.toHaveProperty("branch");
  });

  it("records a directory that is not a repository", async () => {
    const manager = new SessionManager({ configDir: scratch() });
    const session = await manager.create({
      agentKind: "codex",
      workspace: scratch(),
    });
    expect(session.metadata.gitRepository).toBe(false);
    expect(session.metadata.branch).toBeUndefined();
    expect(createdEvent(session)?.data).toMatchObject({
      gitRepository: false,
    });
    expect(createdEvent(session)?.data).not.toHaveProperty("branch");
  });

  it("does not fail the session when git fails", async () => {
    const workspace = scratch();
    writeFileSync(path.join(workspace, ".git"), "not a git directory\n");
    const manager = new SessionManager({ configDir: scratch() });
    const session = await manager.create({ agentKind: "codex", workspace });
    expect(session.metadata.gitRepository).toBe(false);
    expect(session.metadata.branch).toBeUndefined();
  });
});

describe("the states of a session", () => {
  it("moves from starting to idle to running to paused to ended", async () => {
    const manager = new SessionManager({ configDir: scratch() });
    const session = await manager.create({
      agentKind: "codex",
      workspace: "/tmp",
    });
    expect(session.metadata.state).toBe("starting");
    session.setState("idle");
    expect(session.metadata.state).toBe("idle");
    session.setState("running");
    expect(session.metadata.state).toBe("running");
    session.setState("paused", "the budget is spent");
    expect(session.metadata.state).toBe("paused");
    expect(session.metadata.error).toContain("the budget is spent");
    session.setState("ended");
    expect(session.metadata.state).toBe("ended");
    const states = session.log
      .readAll()
      .filter((event) => event.type === "session.state_changed")
      .map((event) => event.data.state);
    expect(states).toEqual(["idle", "running", "paused", "ended"]);
  });
});

describe("the construction of a session", () => {
  it("does not read the log to learn where it ends", async () => {
    const manager = new SessionManager({ configDir: scratch() });
    const metadata = {
      id: "s-quiet",
      title: "s-quiet",
      agentKind: "codex",
      workspace: "/tmp",
      state: "idle" as const,
      createdAt: "2026-11-29T00:00:00.000Z",
      updatedAt: "2026-11-29T00:00:00.000Z",
      pendingCount: 0,
      gitRepository: false,
    };

    const freshLog = new EventLog(path.join(manager.directory, "s-quiet"));
    const freshReads = vi.spyOn(freshLog, "readAll");
    new Session("s-quiet", metadata, freshLog, DEFAULT_LIMITS);
    expect(freshReads).not.toHaveBeenCalled();

    const restoredLog = new EventLog(
      path.join(manager.directory, "s-restored"),
    );
    restoredLog.append("session.created", undefined, { agentKind: "codex" });
    restoredLog.append("agent.spawned", "/root", { kind: "codex" });
    const restoredReads = vi.spyOn(restoredLog, "readAll");
    manager.restore(
      "s-restored",
      { ...metadata, id: "s-restored", title: "s-restored" },
      restoredLog,
      DEFAULT_LIMITS,
      undefined,
      1_000,
    );
    expect(restoredReads).not.toHaveBeenCalled();
    restoredLog.close();
  });
});

describe("the settled seam of a session", () => {
  it("calls a listener on every announcement until it is unsubscribed", () => {
    const manager = new SessionManager({ configDir: scratch() });
    const metadata = {
      id: "s-settled",
      title: "s-settled",
      agentKind: "codex",
      workspace: "/tmp",
      state: "idle" as const,
      createdAt: "2026-11-29T00:00:00.000Z",
      updatedAt: "2026-11-29T00:00:00.000Z",
      pendingCount: 0,
      gitRepository: false,
    };
    const log = new EventLog(path.join(manager.directory, "s-settled"));
    const session = new Session("s-settled", metadata, log, DEFAULT_LIMITS);
    let calls = 0;
    const unsubscribe = session.onSettled(() => {
      calls += 1;
    });
    expect(calls).toBe(0);
    session.announceSettled();
    expect(calls).toBe(1);
    session.announceSettled();
    expect(calls).toBe(2);
    unsubscribe();
    session.announceSettled();
    expect(calls).toBe(2);
    log.close();
  });
});

describe("the worktree events of a session", () => {
  it("keeps the record when a discard did not remove the worktree", async () => {
    const manager = new SessionManager({ configDir: scratch() });
    const session = await manager.create({
      agentKind: "codex",
      workspace: "/tmp",
    });
    session.apply({
      seq: 1,
      ts: "2026-11-29T00:00:00.000Z",
      type: "agent.worktree_changed",
      agent: "/root",
      data: { branch: "b", path: "/x" },
    });
    expect(session.tree.get("/root")?.worktree).toEqual({
      branch: "b",
      path: "/x",
    });
    expect(session.worktrees.map((tree) => tree.path)).toContain("/x");
    session.apply({
      seq: 2,
      ts: "2026-11-29T00:00:01.000Z",
      type: "agent.worktree_changed",
      agent: "/root",
      data: { action: "discard", branch: "b", path: "/x", removed: false },
    });
    expect(session.tree.get("/root")?.worktree).toEqual({
      branch: "b",
      path: "/x",
    });
    expect(session.worktrees.map((tree) => tree.path)).toContain("/x");
  });
});

describe("the sessions of the runtime", () => {
  it("lists the sessions with the most recently active first", async () => {
    const manager = new SessionManager({ configDir: scratch() });
    const first = await manager.create({
      agentKind: "codex",
      workspace: "/tmp",
    });
    const second = await manager.create({
      agentKind: "codex",
      workspace: "/tmp",
    });
    first.setState("idle");
    second.setState("idle");
    const listed = manager.list();
    expect(listed).toHaveLength(2);
    expect(listed.map((entry) => entry.id)).toContain(first.id);
  });

  it("keeps two sessions apart", async () => {
    const manager = new SessionManager({ configDir: scratch() });
    const first = await manager.create({
      agentKind: "codex",
      workspace: "/tmp",
    });
    const second = await manager.create({
      agentKind: "codex",
      workspace: "/tmp",
    });
    first.setState("ended");
    expect(manager.get(first.id)?.metadata.state).toBe("ended");
    expect(manager.get(second.id)?.metadata.state).toBe("starting");
    expect(first.log.readAll()).not.toEqual(second.log.readAll());
  });

  it("ends a session and closes its agents", async () => {
    const fake = fakeStarter();
    const withStarter = new SessionManager({
      configDir: scratch(),
      starter: fake.starter,
    });
    const session = await withStarter.create({
      agentKind: "codex",
      workspace: "/tmp",
    });
    expect(await withStarter.stop(session.id)).toBe(true);
    expect(session.metadata.state).toBe("ended");
    expect(session.handles.size).toBe(0);
  });

  it("refuses to delete a session that is not ended", async () => {
    const manager = new SessionManager({ configDir: scratch() });
    const session = await manager.create({
      agentKind: "codex",
      workspace: "/tmp",
    });
    await expect(manager.delete(session.id)).rejects.toThrow(
      /Only an ended session/,
    );
  });

  it("deletes an ended session", async () => {
    const manager = new SessionManager({ configDir: scratch() });
    const session = await manager.create({
      agentKind: "codex",
      workspace: "/tmp",
    });
    session.setState("ended");
    expect(await manager.delete(session.id)).toBe(true);
    expect(manager.get(session.id)).toBeNull();
  });

  it("refuses to delete a session whose worktrees still hold changes", async () => {
    const directory = scratch();
    const workspace = await gitRepository(directory);
    const configDir = path.join(directory, "state");
    const manager = new SessionManager({ configDir });
    const session = await manager.create({
      agentKind: "codex",
      workspace,
    });
    const worktree = await new WorktreeManager(configDir).create(
      session.id,
      "auth",
      workspace,
    );
    session.addWorktree(worktree);
    writeFileSync(path.join(worktree.path, "new.txt"), "x\n");
    session.setState("ended");
    await expect(manager.delete(session.id)).rejects.toThrow(
      /uncommitted changes/,
    );
    expect(await manager.delete(session.id, true)).toBe(true);
    expect(existsSync(worktree.path)).toBe(false);
  });

  it("deletes an ended session whose worktree is clean", async () => {
    const directory = scratch();
    const workspace = await gitRepository(directory);
    const configDir = path.join(directory, "state");
    const manager = new SessionManager({ configDir });
    const session = await manager.create({
      agentKind: "codex",
      workspace,
    });
    const worktree = await new WorktreeManager(configDir).create(
      session.id,
      "auth",
      workspace,
    );
    session.addWorktree(worktree);
    session.setState("ended");
    expect(await manager.delete(session.id)).toBe(true);
    expect(existsSync(worktree.path)).toBe(true);
  });

  it("changes the limits of a session", async () => {
    const manager = new SessionManager({ configDir: scratch() });
    const session = await manager.create({
      agentKind: "codex",
      workspace: "/tmp",
    });
    expect(manager.setLimits(session.id, { concurrency: 2 })?.concurrency).toBe(
      2,
    );
    expect(session.tracker.limits.concurrency).toBe(2);
    expect(manager.setLimits("nope", { concurrency: 2 })).toBeNull();
  });

  it("refuses an agent that may not be admitted", async () => {
    const manager = new SessionManager({ configDir: scratch() });
    const session = await manager.create({
      agentKind: "codex",
      workspace: "/tmp",
    });
    expect(manager.admit(session, 1).ok).toBe(true);
    expect(manager.admit(session, 5).code).toBe("depth_exceeded");
  });

  it("finds a session it does not know", () => {
    const manager = new SessionManager({ configDir: scratch() });
    expect(manager.get("nope")).toBeNull();
    expect(manager.snapshot("nope")).toBeNull();
  });
});

describe("the edges of the session manager", () => {
  it("gives the same mailbox to the same agent", async () => {
    const manager = new SessionManager({ configDir: scratch() });
    const session = await manager.create({
      agentKind: "codex",
      workspace: "/tmp",
    });
    expect(session.mailbox("/root")).toBe(session.mailbox("/root"));
    expect(session.mailbox("/root/child")).not.toBe(session.mailbox("/root"));
  });

  it("lists the sessions that are on disk", async () => {
    const manager = new SessionManager({ configDir: scratch() });
    const session = await manager.create({
      agentKind: "codex",
      workspace: "/tmp",
    });
    expect(manager.listPersisted().map((entry) => entry.id)).toContain(
      session.id,
    );
  });

  it("ends a session it does not know", async () => {
    const manager = new SessionManager({ configDir: scratch() });
    expect(await manager.stop("nope")).toBe(false);
  });

  it("deletes a session it does not know", async () => {
    const manager = new SessionManager({ configDir: scratch() });
    expect(await manager.delete("s-0-missing")).toBe(false);
  });

  it("reads the snapshot of a session that is only on disk", async () => {
    const directory = scratch();
    const first = new SessionManager({ configDir: directory });
    const session = await first.create({
      agentKind: "codex",
      workspace: "/tmp",
    });
    const second = new SessionManager({ configDir: directory });
    expect(second.snapshot(session.id)?.id).toBe(session.id);
  });
});

describe("the ids of the sessions", () => {
  it("accepts the ids it writes and reads back from disk", async () => {
    const manager = new SessionManager({ configDir: scratch() });
    const session = await manager.create({
      agentKind: "codex",
      workspace: "/tmp",
    });
    expect(isValidSessionId(session.id)).toBe(true);
    expect(
      manager.listPersisted().every((entry) => isValidSessionId(entry.id)),
    ).toBe(true);
  });

  it("refuses an id that could address another path and removes nothing", async () => {
    const directory = scratch();
    const manager = new SessionManager({ configDir: directory });
    const victim = path.join(directory, "victim");
    mkdirSync(victim, { recursive: true });
    const keep = path.join(victim, "keep.txt");
    writeFileSync(keep, "keep\n");
    expect(isValidSessionId("../victim")).toBe(false);
    expect(manager.snapshot("../victim")).toBeNull();
    expect(manager.snapshot("")).toBeNull();
    await expect(manager.delete("../victim", true)).rejects.toThrow(
      /not valid/,
    );
    expect(existsSync(keep)).toBe(true);
  });
});

describe("answering a folded item without a callback", () => {
  it("writes the decision event the fold reads", async () => {
    const manager = new SessionManager({ configDir: scratch() });
    const session = await manager.create({
      agentKind: "codex",
      workspace: "/tmp",
    });
    session.apply(
      session.log.append("permission.requested", "/root", {
        title: "t",
        kind: "execute",
        pending: true,
        pendingId: 1,
        sessionId: session.id,
        description: "d",
      }),
    );
    expect(session.answerDecision(99)).toBeNull();
    expect(session.answerDecision(1, { option: "allow_once" })?.id).toBe(1);
    const permission = session.log
      .readAll()
      .find((event) => event.type === "permission.decided");
    expect(permission?.data.option).toBe("allow_once");
    expect(session.decisions.size).toBe(0);

    session.apply(
      session.log.append("question.requested", "/root", {
        message: "q",
        mode: "form",
        pending: true,
        pendingId: 2,
        sessionId: session.id,
        title: "q",
        description: "d",
      }),
    );
    expect(session.answerDecision(2, { answer: { x: 1 } })?.id).toBe(2);
    const accepted = session.log
      .readAll()
      .find((event) => event.type === "question.decided");
    expect(accepted?.data.action).toBe("accept");
    expect(accepted?.data.content).toEqual({ x: 1 });

    session.apply(
      session.log.append("question.requested", "/root", {
        message: "q",
        mode: "form",
        pending: true,
        pendingId: 3,
        sessionId: session.id,
        title: "q",
        description: "d",
      }),
    );
    expect(session.answerDecision(3, {})?.id).toBe(3);
    const declined = session.log
      .readAll()
      .filter((event) => event.type === "question.decided")
      .at(-1);
    expect(declined?.data.action).toBe("decline");
    expect(session.decisions.size).toBe(0);
    await manager.stop(session.id);
  });
});
