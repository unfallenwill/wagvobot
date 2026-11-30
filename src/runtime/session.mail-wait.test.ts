import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionManager, type AgentHandle } from "./session.js";
import { createVirtualClock } from "./testing/virtual-clock.js";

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
  const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-wait-mail-"));
  directories.push(directory);
  return directory;
}

/**
 * A session with a root and no agent process behind it.
 *
 * @returns The session, ready to take mail.
 */
async function session(): Promise<
  Awaited<ReturnType<SessionManager["create"]>>
> {
  const directory = scratch();
  const workspace = path.join(directory, "workspace");
  mkdirSync(workspace, { recursive: true });
  const manager = new SessionManager({
    configDir: path.join(directory, "config"),
  });
  return manager.create({ agentKind: "codex", workspace });
}

/**
 * A session whose root already read a user message as its input.
 *
 * The user's message is posted as mail and the same text is recorded as the
 * input that carried it, which is what the runtime does for a message to an
 * idle root (FR-T-12). The piece therefore stays unread but is marked
 * `prompted`.
 *
 * @returns The session, its virtual clock and the number of the carried mail.
 */
async function promptedSession(): Promise<{
  session: Awaited<ReturnType<SessionManager["create"]>>;
  clock: ReturnType<typeof createVirtualClock>;
  mailId: number;
}> {
  const directory = scratch();
  const workspace = path.join(directory, "workspace");
  mkdirSync(workspace, { recursive: true });
  const clock = createVirtualClock(0);
  const manager = new SessionManager({
    configDir: path.join(directory, "config"),
    clock,
  });
  const created = await manager.create({ agentKind: "codex", workspace });
  const posted = created.postMail(
    "/root",
    "message",
    { from: "user", text: "look at this" },
    false,
    "user_message",
  );
  created.apply(
    created.log.append("agent.turn_started", "/root", {
      reason: "user_message",
    }),
  );
  created.apply(
    created.log.append("agent.prompt.sent", "/root", {
      text: "look at this",
      reason: "user_message",
      mail: [posted.item.id],
    }),
  );
  return { session: created, clock, mailId: posted.item.id };
}

describe("waiting for mail", () => {
  it("returns at once when mail is already waiting", async () => {
    const created = await session();
    created.postMail(
      "/root",
      "message",
      { from: "/root/child" },
      false,
      "test",
    );
    const started = performance.now();
    await created.waitForMail("/root", 5_000);
    expect(performance.now() - started).toBeLessThan(100);
    expect(created.mailbox("/root").unreadCount).toBe(1);
  });

  it("returns as soon as mail is posted", async () => {
    const created = await session();
    const waiting = created.waitForMail("/root", 5_000);
    created.postMail(
      "/root",
      "message",
      { from: "/root/child" },
      false,
      "test",
    );
    await waiting;
    expect(created.mailbox("/root").unreadCount).toBe(1);
  });

  it("returns when the timeout runs out", async () => {
    const created = await session();
    await expect(created.waitForMail("/root", 5)).resolves.toBeUndefined();
    expect(created.mailbox("/root").unreadCount).toBe(0);
  });

  it("does not return at once for the mail the input already carried", async () => {
    const { session: created, clock, mailId } = await promptedSession();
    expect(created.mailbox("/root").peek()[0]).toMatchObject({
      id: mailId,
      prompted: true,
    });
    let settled = false;
    const waiting = created.waitForMail("/root", 10_000).then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    await clock.advance(10_000);
    await waiting;
    expect(settled).toBe(true);
    expect(
      created.log.readAll().some((event) => event.type === "mail.delivered"),
    ).toBe(false);
  });

  it("still wakes for a child's turn-ended mail next to a prompted piece", async () => {
    const { session: created, mailId } = await promptedSession();
    const sent: string[] = [];
    const handle: AgentHandle = {
      path: "/root",
      send: async (text) => {
        sent.push(text);
      },
      interrupt: async () => undefined,
      close: async () => undefined,
    };
    created.handles.set("/root", handle);
    created.setState("idle");
    const notice = created.postMail(
      "/root",
      "turn_ended",
      { agent: "/root/child", status: "completed" },
      false,
      "child_turn_ended",
    );
    expect(created.settleMail("/root")).toBe(true);
    await Promise.resolve();
    expect(sent).toHaveLength(1);
    expect(
      created
        .mailbox("/root")
        .peek()
        .map((item) => item.id),
    ).toEqual([mailId]);
    expect(notice.item.id).not.toBe(mailId);
  });
});
