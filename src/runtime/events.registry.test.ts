import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EventLog } from "./events.js";

const directories: string[] = [];

/**
 * A fresh directory for one event log.
 *
 * @returns The path of the directory.
 */
function scratch(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-registry-"));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("the typed append", () => {
  it("accepts a registry key and the data its schema describes", () => {
    const log = new EventLog(scratch());
    const event = log.append("agent.prompt.sent", "/root", {
      text: "hello",
      reason: "user_message",
    });
    expect(event.type).toBe("agent.prompt.sent");
    expect(log.readAll()).toHaveLength(1);
  });

  it("refuses data its schema does not describe", () => {
    const log = new EventLog(scratch());
    expect(() =>
      // @ts-expect-error -- the schema requires a string text
      log.append("agent.prompt.sent", "/root", { text: 1, reason: "x" }),
    ).toThrow();
    expect(log.readAll()).toHaveLength(0);
  });

  it("does not typecheck a name outside the registry", () => {
    const log = new EventLog(scratch());
    expect(() =>
      // @ts-expect-error -- only a registry key may be appended
      log.append("not.an.event", "/root", {}),
    ).toThrow();
  });
});
