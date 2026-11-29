import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionManager } from "./session.js";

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
});
