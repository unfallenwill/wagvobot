import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decisionOfQuestion } from "./agents.js";
import { matchPermissionOptions } from "./acp/adapter.js";
import { messageTextOf } from "./acp/events.js";
import type { PendingItem } from "./decisions.js";
import type { EventRecord } from "./events.js";
import { ROOT_PATH } from "./tree.js";
import type { Session } from "./session.js";
import { createRuntimeState, type RuntimeState } from "./state.js";
import { projectRoot } from "../config.js";
import type { AgentAdapter } from "./types.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * The event types of the table of FR-D-4, plus the lifecycle events of an
 * agent that the runtime writes itself.
 */
const FR_D4_TYPES = new Set([
  "agent.message.delta",
  "agent.message",
  "agent.thought",
  "agent.tool_call",
  "agent.plan",
  "agent.usage",
  "agent.inner_subagent",
  "agent.other",
]);

/** The lifecycle events the runtime writes around the updates of the agent. */
const LIFECYCLE_TYPES = new Set([
  "agent.spawned",
  "agent.started",
  "agent.session_loaded",
  "agent.ask_first",
  "agent.unmanaged",
  "agent.worktree",
  "agent.status",
  "agent.turn_ended",
  "agent.resumed",
  "agent.unloaded",
  "agent.prompt.opening",
  "agent.prompt.sent",
  "agent.prompt.returned",
  "agent.turn_started",
  "agent.exited",
]);

/**
 * The adapter of the scripted agent, in the place of a real one.
 *
 * @param mode - The behaviour of the scripted agent.
 * @returns A stand-in for a real agent.
 */
function fakeAdapter(mode: string): AgentAdapter {
  return {
    kind: "codex",
    title: "Fake Agent",
    launch: {
      argv: [
        path.join(projectRoot(), "node_modules", ".bin", "tsx"),
        path.join(projectRoot(), "src", "runtime", "testing", "fake-agent.ts"),
        ...(mode ? [mode] : []),
      ],
    },
    askFirst: { source: "launch_env", modeId: "default" },
    mapPermission: matchPermissionOptions,
    shutdown: { eofGraceMs: 200, termGraceMs: 500, killGraceMs: 1000 },
    isInstalled: () => true,
  };
}

/**
 * A session with the scripted agent behind it.
 *
 * @returns The state and the session.
 */
async function sessionWithFakeAgent(): Promise<{
  state: RuntimeState;
  session: Session;
}> {
  const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-events-"));
  directories.push(directory);
  const state = createRuntimeState({ configDir: directory, withAgents: true });
  state.registry.addCustom("codex", fakeAdapter(""));
  const session = await state.sessions.create({
    agentKind: "codex",
    workspace: directory,
  });
  return { state, session };
}

/**
 * Waits for the authoritative message of an agent to be written.
 *
 * @param session - The session to watch.
 * @param agentPath - The canonical path of the agent.
 * @param count - How many messages to wait for.
 * @returns Nothing; the wait ends when the count is reached.
 */
async function waitForMessages(
  session: Session,
  agentPath: string,
  count: number,
): Promise<void> {
  await vi.waitFor(() => {
    expect(
      session.log
        .readAll()
        .filter(
          (event) =>
            event.type === "agent.message" && event.agent === agentPath,
        ),
    ).toHaveLength(count);
  });
}

/**
 * Spawns the worker of a session and waits for its first turn to be recorded.
 *
 * @param session - The session to spawn in.
 * @returns The canonical path of the worker.
 */
async function spawnWorker(session: Session): Promise<string> {
  const child = await session.spawn(ROOT_PATH, "worker", "do the thing");
  if (!("path" in child)) throw new Error("the child did not start");
  await waitForMessages(session, child.path, 1);
  return child.path;
}

/**
 * Sends `@question` to an agent and waits for the pending item.
 *
 * @param session - The session the agent belongs to.
 * @param agentPath - The canonical path of the agent.
 * @returns The turn and the queued item.
 */
async function startQuestion(
  session: Session,
  agentPath: string,
): Promise<{ running: Promise<void> | undefined; item: PendingItem }> {
  const running = session.handles.get(agentPath)?.send("@question");
  await vi.waitFor(() => {
    expect(session.decisions.size).toBe(1);
  });
  const [item] = session.decisions.list();
  if (!item) throw new Error("the question was not queued");
  return { running, item };
}

/**
 * The text of the last authoritative message of a session.
 *
 * @param session - The session to read.
 * @returns Its text.
 */
function lastMessageText(session: Session): string {
  const message = session.log
    .readAll()
    .filter((event) => event.type === "agent.message")
    .at(-1);
  return String(message?.data.text);
}

/**
 * One event of a type, when the session logged it.
 *
 * @param session - The session to read.
 * @param type - The event type to look for.
 * @returns The event, or undefined when it was not logged.
 */
function eventOfType(session: Session, type: string): EventRecord | undefined {
  return session.log.readAll().find((event) => event.type === type);
}

describe("the events of a normal turn", () => {
  it("keeps the FR-D-4 names and records one authoritative message", async () => {
    const { state, session } = await sessionWithFakeAgent();
    const child = await session.spawn(ROOT_PATH, "worker", "do the thing");
    if (!("path" in child)) throw new Error("the child did not start");
    await waitForMessages(session, child.path, 1);

    const events = session.log
      .readAll()
      .filter((event) => event.agent === child.path);
    const types = events
      .map((event) => event.type)
      .filter((type) => type.startsWith("agent."));

    // Every agent event is either a lifecycle event or one of the FR-D-4
    // names; the double prefix the old code wrote is gone.
    for (const type of types) {
      expect(
        FR_D4_TYPES.has(type) || LIFECYCLE_TYPES.has(type),
        `${type} is not an FR-D-4 event`,
      ).toBe(true);
    }
    expect(types).not.toContain("agent.agent.message.delta");

    // A normal turn of the scripted agent is exactly the mapped updates.
    const mapped = new Set(types.filter((type) => !LIFECYCLE_TYPES.has(type)));
    expect([...mapped].sort()).toEqual(
      [
        "agent.message",
        "agent.message.delta",
        "agent.other",
        "agent.thought",
        "agent.tool_call",
        "agent.usage",
      ].sort(),
    );

    const authoritative = events.filter(
      (event) => event.type === "agent.message",
    );
    expect(authoritative).toHaveLength(1);
    const text = String(authoritative[0]?.data.text);
    expect(text).toContain("Working on: do the thing");
    expect(text).toContain("Implemented.");
    // The turn streamed two message ids, so no single id names the text.
    expect(authoritative[0]?.data.messageId).toBeUndefined();

    await state.sessions.stop(session.id);
  });

  it("writes no authoritative message for an interrupted turn", async () => {
    const { state, session } = await sessionWithFakeAgent();
    const running = session.handles.get(ROOT_PATH)?.send("@stall");
    await vi.waitFor(() => {
      expect(session.tree.get(ROOT_PATH)?.status).toBe("running");
    });
    await session.handles.get(ROOT_PATH)?.interrupt();
    await running;

    const events = session.log.readAll();
    expect(
      events.some(
        (event) => event.type === "agent.message" && event.agent === ROOT_PATH,
      ),
    ).toBe(false);
    expect(events.some((event) => event.type === "agent.agent.message")).toBe(
      false,
    );

    await state.sessions.stop(session.id);
  });
});

describe("a complete message the protocol delivers", () => {
  it("is the authoritative record and is not written twice", async () => {
    const { state, session } = await sessionWithFakeAgent();
    const running = session.handles.get(ROOT_PATH)?.send("@complete");
    await running;

    const messages = session.log
      .readAll()
      .filter(
        (event) => event.type === "agent.message" && event.agent === ROOT_PATH,
      );
    expect(messages).toHaveLength(1);
    expect(messages[0]?.data).toMatchObject({
      messageId: "msg-complete",
      content: [{ type: "text", text: "Complete reply." }],
    });
    expect(messageTextOf(messages[0]?.data ?? {})).toBe("Complete reply.");

    await state.sessions.stop(session.id);
  });
});

describe("the helpers of the reply record", () => {
  it("reads the text of a fragment in every shape the protocol allows", () => {
    expect(messageTextOf({ content: "plain" })).toBe("plain");
    expect(
      messageTextOf({
        content: [{ type: "text", text: "a" }, "b", { type: "image" }],
      }),
    ).toBe("ab");
    expect(messageTextOf({ content: { type: "text", text: "c" } })).toBe("c");
    expect(messageTextOf({ content: { type: "image" } })).toBe("");
    expect(messageTextOf({ text: "d" })).toBe("d");
    expect(messageTextOf({})).toBe("");
  });

  it("turns an answer into a decision for the agent", () => {
    expect(decisionOfQuestion({ answer: { cache: "redis" } })).toEqual({
      action: "accept",
      content: { cache: "redis" },
    });
    expect(decisionOfQuestion({ option: "cancel" })).toEqual({
      action: "cancel",
    });
    expect(decisionOfQuestion({})).toEqual({ action: "decline" });
  });
});

describe("a question of an agent", () => {
  it("becomes a pending item, is answered and unblocks the turn", async () => {
    const { state, session } = await sessionWithFakeAgent();
    const childPath = await spawnWorker(session);
    const { running, item } = await startQuestion(session, childPath);

    expect(item).toMatchObject({
      kind: "question",
      agentPath: childPath,
      title: "Which cache should I use?",
      fields: { type: "object", required: ["cache"] },
      context: { type: "object" },
    });
    // The turn waits for the user, and waiting is not active time (A-15).
    expect(session.tracker.waitingCount).toBe(1);
    expect(eventOfType(session, "question.requested")).toMatchObject({
      agent: childPath,
      data: { message: "Which cache should I use?" },
    });

    session.decisions.answer(item.id, { answer: { cache: "redis" } });
    await running;

    expect(session.decisions.size).toBe(0);
    expect(session.tracker.waitingCount).toBe(0);
    expect(session.tree.get(childPath)).toMatchObject({ status: "completed" });
    expect(eventOfType(session, "question.decided")).toMatchObject({
      data: { action: "accept", content: { cache: "redis" } },
    });
    await waitForMessages(session, childPath, 2);
    expect(lastMessageText(session)).toContain("question => accept");

    await state.sessions.stop(session.id);
  });

  it("declines the question when the user gives no answer", async () => {
    const { state, session } = await sessionWithFakeAgent();
    const childPath = await spawnWorker(session);
    const { running, item } = await startQuestion(session, childPath);

    session.decisions.answer(item.id, {});
    await running;

    expect(eventOfType(session, "question.decided")).toMatchObject({
      data: { action: "decline" },
    });
    expect(lastMessageText(session)).toContain("question => decline");

    await state.sessions.stop(session.id);
  });

  it("cancels the question when the user cancels it", async () => {
    const { state, session } = await sessionWithFakeAgent();
    const childPath = await spawnWorker(session);
    const { running, item } = await startQuestion(session, childPath);

    session.decisions.answer(item.id, { option: "cancel" });
    await running;

    expect(eventOfType(session, "question.decided")).toMatchObject({
      data: { action: "cancel" },
    });
    expect(lastMessageText(session)).toContain("question => cancel");

    await state.sessions.stop(session.id);
  });
});
