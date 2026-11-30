import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Session, SessionManager } from "./session.js";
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
  const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-wake-"));
  directories.push(directory);
  return directory;
}

/**
 * The turns an agent has ended.
 *
 * @param session - The session to read.
 * @param agentPath - The canonical path of the agent.
 * @returns The number of `agent.turn_ended` events.
 */
function endedTurns(session: Session, agentPath: string): number {
  return session.log
    .readAll()
    .filter(
      (event) => event.type === "agent.turn_ended" && event.agent === agentPath,
    ).length;
}

/**
 * The wakes of an agent recorded in the log.
 *
 * @param session - The session to read.
 * @param agentPath - The canonical path of the agent.
 * @returns The number of `mail.woken` events.
 */
function wakeCount(session: Session, agentPath: string): number {
  return session.log
    .readAll()
    .filter((event) => event.type === "mail.woken" && event.agent === agentPath)
    .length;
}

/**
 * Puts a waking task into the mailbox of an agent.
 *
 * @param session - The session to change.
 * @param agentPath - The canonical path of the recipient.
 */
function postTask(session: Session, agentPath: string): void {
  session.postMail(
    agentPath,
    "task",
    { text: "later", from: "/root" },
    false,
    "followup_task",
  );
}

/**
 * A session with a child whose first turn has ended and whose idle root has
 * already been woken and has finished its woken turn.
 *
 * @returns The manager, the session and the canonical path of the child.
 */
async function sessionWithSettledChild(): Promise<{
  manager: SessionManager;
  session: Session;
  child: string;
}> {
  const directory = scratch();
  const { state } = createScriptedState({ configDir: directory });
  const manager = state.sessions;
  const session = await manager.create({
    agentKind: "codex",
    workspace: directory,
  });
  const spawned = await session.spawn("/root", "child", "first");
  if (!("path" in spawned)) throw new Error("the child did not start");
  await vi.waitFor(() => {
    expect(endedTurns(session, spawned.path)).toBe(1);
  });
  // The idle root is woken by the notice; let that turn finish so that the
  // guard under test is the only thing that could start another one.
  await vi.waitFor(() => {
    expect(endedTurns(session, "/root")).toBe(1);
  });
  return { manager, session, child: spawned.path };
}

describe("the guards of a wake (FR-K-10.6)", () => {
  it("records nothing when there is no mail to deliver", async () => {
    const { session, child } = await sessionWithSettledChild();
    const before = session.log.readAll().length;
    session.deliver(child, []);
    expect(session.log.readAll()).toHaveLength(before);
  });

  it("waits for a free concurrency slot before it wakes a queued agent", async () => {
    const { manager, session, child } = await sessionWithSettledChild();
    manager.setLimits(session.id, { concurrency: 1 });
    const running = session.handles.get("/root")?.send("@stall");
    await vi.waitFor(() => {
      expect(session.tree.get("/root")?.status).toBe("running");
    });
    postTask(session, child);
    session.settlePendingWakes();
    expect(wakeCount(session, child)).toBe(0);
    expect(session.mailbox(child).unreadCount).toBe(1);

    await session.handles.get("/root")?.interrupt();
    await running?.catch(() => undefined);
    // The turn that held the only slot ended, so the queued wake runs.
    await vi.waitFor(() => {
      expect(wakeCount(session, child)).toBe(1);
      expect(endedTurns(session, child)).toBe(2);
    });
    expect(session.mailbox(child).unreadCount).toBe(0);
    const prompt = session.log
      .readAll()
      .filter(
        (event) => event.type === "agent.prompt.sent" && event.agent === child,
      )
      .at(-1);
    expect(prompt?.data).toMatchObject({ reason: "mail_woken" });
    expect(prompt?.data.text).toContain("later");
  });

  it("swallows a failed wake input and keeps the delivery", async () => {
    const { session, child } = await sessionWithSettledChild();
    const handle = session.handles.get(child);
    if (!handle) throw new Error("the child has no handle");
    session.handles.set(child, {
      ...handle,
      send: async () => {
        throw new Error("the input was refused");
      },
    });
    postTask(session, child);
    session.settlePendingWakes();
    expect(wakeCount(session, child)).toBe(1);
    expect(session.mailbox(child).unreadCount).toBe(0);
  });

  it("wakes a legacy piece of mail that carries no sequence", async () => {
    const { session, child } = await sessionWithSettledChild();
    session.applyLegacyUnread({
      seq: 1,
      ts: "2026-01-01T00:00:00.000Z",
      type: "mailbox.unread",
      agent: child,
      data: { kind: "task", payload: { text: "legacy" }, at: "" },
    });
    session.settlePendingWakes();
    const woken = session.log
      .readAll()
      .find((event) => event.type === "mail.woken" && event.agent === child);
    expect(woken).toBeDefined();
    expect(woken?.data).not.toHaveProperty("cause");
  });

  it("does not wake a crashed or closed agent and keeps its mail", async () => {
    const { session, child } = await sessionWithSettledChild();
    session.setAgentStatus(child, "crashed");
    postTask(session, child);
    session.settlePendingWakes();
    expect(wakeCount(session, child)).toBe(0);
    expect(session.mailbox(child).unreadCount).toBe(1);

    session.setAgentStatus(child, "shutdown");
    postTask(session, child);
    session.settlePendingWakes();
    expect(wakeCount(session, child)).toBe(0);
    expect(session.mailbox(child).unreadCount).toBe(2);
  });

  it("does not wake when the session is paused, ended or stopping", async () => {
    const { session, child } = await sessionWithSettledChild();
    session.setState("paused");
    postTask(session, child);
    session.settlePendingWakes();
    expect(wakeCount(session, child)).toBe(0);
    expect(session.mailbox(child).unreadCount).toBe(1);

    session.setState("ended");
    postTask(session, child);
    session.settlePendingWakes();
    expect(wakeCount(session, child)).toBe(0);
    expect(session.mailbox(child).unreadCount).toBe(2);

    session.setState("idle");
    session.beginStop();
    postTask(session, child);
    session.settlePendingWakes();
    expect(wakeCount(session, child)).toBe(0);
    expect(session.mailbox(child).unreadCount).toBe(3);
  });
});
