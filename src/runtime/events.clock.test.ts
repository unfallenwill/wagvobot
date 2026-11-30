import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EventLog } from "./events.js";
import { createVirtualClock } from "./testing/virtual-clock.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("the event log with a clock", () => {
  it("stamps an event with the time of the clock it was given", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-log-"));
    directories.push(directory);
    const clock = createVirtualClock(Date.UTC(2026, 0, 2, 3, 4, 5));
    const log = new EventLog(directory, clock);
    const event = log.append("session.created", undefined, {});
    expect(event.ts).toBe(clock.timestamp());
    expect(event.ts).toBe("2026-01-02T03:04:05.000Z");
    log.close();
  });
});
