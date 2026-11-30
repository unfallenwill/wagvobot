import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runGit } from "./git-environment.js";
import { RuntimeFacade } from "./runtime.js";
import { createScriptedState } from "./testing/scripted-runtime.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * A permission request the default rules approve.
 */
describe("a permission request the default rules approve", () => {
  it("answers at once and posts the approval to the runtime channel", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-pending-"));
    directories.push(directory);
    const { state } = createScriptedState({ configDir: directory });
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    const child = await session.spawn("/root", "child", "do the thing");
    if (!("path" in child)) return;
    await vi.waitFor(() => {
      expect(session.tree.get(child.path)?.status).toBe("completed");
    });
    await session.handles
      .get(child.path)
      ?.send("@permission execute cat README.md");
    expect(session.decisions.size).toBe(0);
    const threads = session.board.listThreads("runtime", undefined, 100).items;
    expect(
      threads.some((thread) =>
        thread.preview.includes("approved automatically"),
      ),
    ).toBe(true);
    await state.sessions.stop(session.id);
  });
});

describe("a permission request for a collaboration tool", () => {
  it("is approved without asking the user", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-pending-"));
    directories.push(directory);
    const { state } = createScriptedState({ configDir: directory });
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    const child = await session.spawn("/root", "child", "do the thing");
    if (!("path" in child)) return;
    await vi.waitFor(() => {
      expect(session.tree.get(child.path)?.status).toBe("completed");
    });
    await session.handles
      .get(child.path)
      ?.send("@permission execute mcp.wagvobot.spawn_agent");
    expect(session.decisions.size).toBe(0);
    const threads = session.board.listThreads("runtime", undefined, 100).items;
    expect(
      threads.some((thread) => thread.preview.includes("collaboration tool")),
    ).toBe(true);
    await state.sessions.stop(session.id);
  });
});

describe("a permission request with no readable fields", () => {
  it("uses the tool-call update to judge it", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-pending-"));
    directories.push(directory);
    const { state } = createScriptedState({ configDir: directory });
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    const child = await session.spawn("/root", "child", "do the thing");
    if (!("path" in child)) return;
    await vi.waitFor(() => {
      expect(session.tree.get(child.path)?.status).toBe("completed");
    });
    await session.handles
      .get(child.path)
      ?.send("@permission-correlated git status");
    expect(session.decisions.size).toBe(0);
    const threads = session.board.listThreads("runtime", undefined, 100).items;
    expect(threads.some((thread) => thread.preview.includes("local git"))).toBe(
      true,
    );
    await state.sessions.stop(session.id);
  });
});

describe("a permission request the rules ask about", () => {
  it("waits for the user and carries on", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-pending-"));
    directories.push(directory);
    const { state } = createScriptedState({ configDir: directory });
    const facade = new RuntimeFacade(state);
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    const child = await session.spawn("/root", "child", "do the thing");
    if (!("path" in child)) return;
    const handle = session.handles.get(child.path);
    const running = handle?.send("@permission execute rm -rf build");
    // The request waits for the user.
    await vi.waitFor(() => {
      expect(session.decisions.size).toBe(1);
    });
    const item = session.decisions.list()[0];
    expect(item.kind).toBe("permission");
    expect(item.rule).toBeTruthy();
    session.answerDecision(item.id, { option: "allow_once" });
    await running;
    const events = session.log.readAll().map((event) => event.type);
    expect(events).toContain("permission.decided");
    await state.sessions.stop(session.id);
    void facade;
  });

  it("cancels the request when the user gives no option", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-pending-"));
    directories.push(directory);
    const { state } = createScriptedState({ configDir: directory });
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    const child = await session.spawn("/root", "child", "do the thing");
    if (!("path" in child)) return;
    await vi.waitFor(() => {
      expect(session.tree.get(child.path)?.status).toBe("completed");
    });
    const running = session.handles
      .get(child.path)
      ?.send("@permission execute rm -rf build");
    await vi.waitFor(() => {
      expect(session.decisions.size).toBe(1);
    });
    const item = session.decisions.list()[0];
    session.answerDecision(item.id, {});
    await running;
    const decided = session.log
      .readAll()
      .find((event) => event.type === "permission.decided");
    expect(decided?.data.option).toBeNull();
    await state.sessions.stop(session.id);
  });
});

describe("the message of the user to an agent", () => {
  it("starts a turn in an idle agent", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-send-"));
    directories.push(directory);
    const { state } = createScriptedState({ configDir: directory });
    const facade = new RuntimeFacade(state);
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    const child = await session.spawn("/root", "child", "do the thing");
    if (!("path" in child)) return;
    // The first turn of the new agent ends before the user writes to it.
    await vi.waitFor(() => {
      expect(session.tree.get(child.path)?.status).toBe("completed");
    });
    const answer = await facade.sessionSend(session.id, child.path, "hello");
    expect(answer.isError).toBeUndefined();
    await vi.waitFor(() => {
      expect(session.tree.get(child.path)?.status).toBe("completed");
    });
    // The message to a child is copied to the root, which is not woken by the
    // copy (FR-K-10.5); the root is woken by the child's turn-ended notice
    // (FR-K-10.1), and the copy rides on that wake.
    const events = session.log.readAll();
    const copies = events.filter(
      (event) =>
        event.type === "mail.posted" && event.data.kind === "direct_copy",
    );
    expect(copies).toHaveLength(1);
    expect(copies[0]?.data).toMatchObject({
      recipient: "/root",
      wakes: false,
      reason: "direct_message_copy",
    });
    const woken = events.find(
      (event) => event.type === "mail.woken" && event.agent === "/root",
    );
    expect(woken?.data.kind).toBe("turn_ended");
    await state.sessions.stop(session.id);
  });
});

describe("the worktree of a task", () => {
  it("is created before the agent starts", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-worktree-"));
    directories.push(directory);
    const workspace = path.join(directory, "workspace");
    mkdirSync(workspace, { recursive: true });
    await runGit(["init", "-q", "-b", "main", workspace]);
    await runGit([
      "-C",
      workspace,
      "config",
      "user.email",
      "probe@example.com",
    ]);
    await runGit(["-C", workspace, "config", "user.name", "Probe"]);
    writeFileSync(path.join(workspace, "README.md"), "hello\n");
    await runGit(["-C", workspace, "add", "."]);
    await runGit(["-C", workspace, "commit", "-q", "-m", "first"]);
    const { state } = createScriptedState({
      configDir: path.join(directory, "state"),
    });
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace,
    });
    const child = await session.spawn("/root", "worker", "do it", true);
    expect("path" in child).toBe(true);
    if (!("path" in child)) return;
    const node = session.tree.get(child.path);
    expect(node?.worktree?.branch).toBe("wagvobot/" + session.id + "/worker");
    await state.sessions.stop(session.id);
  });

  it("is refused when the working directory is not a git repository", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-worktree-"));
    directories.push(directory);
    const { state } = createScriptedState({ configDir: directory });
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    const child = await session.spawn("/root", "worker", "do it", true);
    expect("code" in child).toBe(true);
    if ("code" in child) expect(child.code).toBe("worktree_unavailable");
    await state.sessions.stop(session.id);
  });
});
