import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RuntimeFacade } from "../runtime/runtime.js";
import { createRuntimeState } from "../runtime/state.js";
import { HOST_TOOLS } from "./host-tools.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("the host tools refuse what is not there", () => {
  it("answers with an error for a session that does not exist", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-tools-"));
    directories.push(directory);
    const state = createRuntimeState({ configDir: directory });
    const facade = new RuntimeFacade(state);
    const argumentsFor: Record<string, Record<string, unknown>> = {
      wagvobot: { session_id: "nope" },
      session_get: { session_id: "nope" },
      session_send: { session_id: "nope", text: "hello" },
      session_resume: { session_id: "nope" },
      session_stop: { session_id: "nope" },
      session_delete: { session_id: "nope" },
      session_set_limits: { session_id: "nope", limits: { concurrency: 2 } },
      session_export: { session_id: "nope" },
      agent_action: {
        session_id: "nope",
        path: "/root",
        action: "interrupt",
      },
      agent_worktree: {
        session_id: "nope",
        path: "/root",
        action: "keep",
      },
      events_wait: { session_id: "nope", after: 0 },
      event_get: { session_id: "nope", seq: 1 },
      decision_list: { session_id: "nope" },
      decision_respond: { session_id: "nope", request_id: 1 },
    };
    for (const tool of HOST_TOOLS) {
      const answer = await tool.call(argumentsFor[tool.name] ?? {}, facade);
      if (argumentsFor[tool.name] === undefined) continue;
      expect(answer.isError, tool.name).toBe(true);
      expect(answer.text, tool.name).toContain("nope");
    }
  });

  it("refuses an agent that is not in the tree", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-tools-"));
    directories.push(directory);
    const state = createRuntimeState({ configDir: directory });
    const facade = new RuntimeFacade(state);
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: os.tmpdir(),
    });
    const action = HOST_TOOLS.find((tool) => tool.name === "agent_action");
    const answer = await action?.call(
      { session_id: session.id, path: "/root/nobody", action: "interrupt" },
      facade,
    );
    expect(answer?.isError).toBe(true);
    const worktree = HOST_TOOLS.find((tool) => tool.name === "agent_worktree");
    const without = await worktree?.call(
      { session_id: session.id, path: "/root", action: "keep" },
      facade,
    );
    expect(without?.isError).toBe(true);
  });

  it("refuses an event and an item that are not there", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-tools-"));
    directories.push(directory);
    const state = createRuntimeState({ configDir: directory });
    const facade = new RuntimeFacade(state);
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: os.tmpdir(),
    });
    const get = HOST_TOOLS.find((tool) => tool.name === "event_get");
    const withoutEvent = await get?.call(
      { session_id: session.id, seq: 99 },
      facade,
    );
    expect(withoutEvent?.isError).toBe(true);
    const respond = HOST_TOOLS.find((tool) => tool.name === "decision_respond");
    const withoutItem = await respond?.call(
      { session_id: session.id, request_id: 99, option: "allow" },
      facade,
    );
    expect(withoutItem?.isError).toBe(true);
  });

  it("keeps and discards a worktree", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-tools-"));
    directories.push(directory);
    const state = createRuntimeState({ configDir: directory });
    const facade = new RuntimeFacade(state);
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: os.tmpdir(),
    });
    session.apply(
      session.log.append("agent.worktree_changed", "/root", {
        action: "create",
        branch: "wagvobot/s/auth",
        path: "/tmp/wt",
      }),
    );
    const worktree = HOST_TOOLS.find((tool) => tool.name === "agent_worktree");
    const kept = await worktree?.call(
      { session_id: session.id, path: "/root", action: "keep" },
      facade,
    );
    expect(kept?.isError).toBeUndefined();
    const discarded = await worktree?.call(
      { session_id: session.id, path: "/root", action: "discard" },
      facade,
    );
    expect(discarded?.isError).toBeUndefined();
  });

  it("closes an agent whose worktree is not recorded", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-tools-"));
    directories.push(directory);
    const state = createRuntimeState({ configDir: directory });
    const facade = new RuntimeFacade(state);
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: os.tmpdir(),
    });
    session.apply(
      session.log.append("agent.worktree_changed", "/root", {
        action: "create",
        branch: "wagvobot/s/auth",
        path: "/tmp/wt",
      }),
    );
    // Keep the worktree on the agent but drop it from the session's list, so
    // that the close path meets an agent whose worktree is not recorded.
    session.removeWorktree("/tmp/wt");
    session.handles.set("/root", {
      path: "/root",
      send: async () => undefined,
      interrupt: async () => undefined,
      close: async () => {
        throw new Error("the handle was already gone");
      },
    });
    const action = HOST_TOOLS.find((tool) => tool.name === "agent_action");
    const answer = await action?.call(
      { session_id: session.id, path: "/root", action: "close" },
      facade,
    );
    expect(answer?.isError).toBeUndefined();
    expect(answer?.text).toContain("is kept");
  });

  it("records a close that failed as an exited event", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-tools-"));
    directories.push(directory);
    const state = createRuntimeState({ configDir: directory });
    const facade = new RuntimeFacade(state);
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: os.tmpdir(),
    });
    const action = HOST_TOOLS.find((tool) => tool.name === "agent_action");
    session.handles.set("/root", {
      path: "/root",
      send: async () => undefined,
      interrupt: async () => undefined,
      close: async () => {
        throw new Error("the handle was already gone");
      },
    });
    const answer = await action?.call(
      { session_id: session.id, path: "/root", action: "close" },
      facade,
    );
    expect(answer?.isError).toBeUndefined();
    const first = session.log
      .readAll()
      .find(
        (event) => event.type === "agent.exited" && event.agent === "/root",
      );
    expect(first?.data.reason).toContain("could not be closed");
    expect(first?.data.reason).toContain("the handle was already gone");
    // A close that rejects with something other than an Error is recorded.
    session.handles.set("/root", {
      path: "/root",
      send: async () => undefined,
      interrupt: async () => undefined,
      close: async () => {
        throw "the handle vanished";
      },
    });
    await action?.call(
      { session_id: session.id, path: "/root", action: "close" },
      facade,
    );
    const reasons = session.log
      .readAll()
      .filter(
        (event) => event.type === "agent.exited" && event.agent === "/root",
      )
      .map((event) => event.data.reason);
    expect(reasons.at(-1)).toContain("the handle vanished");
  });

  it("discards a worktree the session no longer records", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-tools-"));
    directories.push(directory);
    const state = createRuntimeState({ configDir: directory });
    const facade = new RuntimeFacade(state);
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: os.tmpdir(),
    });
    session.apply(
      session.log.append("agent.worktree_changed", "/root", {
        action: "create",
        branch: "wagvobot/s/auth",
        path: "/tmp/wt",
      }),
    );
    // The tree still carries the worktree, but the session's record of it is
    // gone, so the discard has nothing to remove.
    session.removeWorktree("/tmp/wt");
    const worktree = HOST_TOOLS.find((tool) => tool.name === "agent_worktree");
    const answer = await worktree?.call(
      { session_id: session.id, path: "/root", action: "discard" },
      facade,
    );
    expect(answer?.isError).toBeUndefined();
    expect(answer?.structured).toMatchObject({
      path: "/root",
      discarded: true,
      removed: false,
      branch: "wagvobot/s/auth",
    });
    const discarded = session.log
      .readAll()
      .filter((event) => event.type === "agent.worktree_changed")
      .at(-1);
    expect(discarded?.data).toMatchObject({
      action: "discard",
      branch: "wagvobot/s/auth",
      path: "/tmp/wt",
    });
    expect(discarded?.data.removed).toBeUndefined();
  });

  it("answers a question of a user with the fields", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-tools-"));
    directories.push(directory);
    const state = createRuntimeState({ configDir: directory });
    const facade = new RuntimeFacade(state);
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: os.tmpdir(),
    });
    session.apply(
      session.log.append("question.requested", "/root", {
        message: "Which cache?",
        mode: "form",
        pending: true,
        pendingId: 1,
        sessionId: session.id,
        title: "Which cache?",
        description: "The agent asks",
        context: null,
        fields: { cache: "string" },
      }),
    );
    session.holdDecision(1, () => undefined);
    const pending = session.decisions.get(1);
    if (!pending) throw new Error("the question was not folded");
    const list = HOST_TOOLS.find((tool) => tool.name === "decision_list");
    const listed = await list?.call({ session_id: session.id }, facade);
    expect(String(listed?.text)).toContain("1 item");
    const respond = HOST_TOOLS.find((tool) => tool.name === "decision_respond");
    const answered = await respond?.call(
      {
        session_id: session.id,
        request_id: pending.id,
        answer: { cache: "redis" },
      },
      facade,
    );
    expect(answered?.isError).toBeUndefined();
  });
});
