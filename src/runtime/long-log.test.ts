/**
 * The cost of reading and folding a long log (V-18, S-5).
 *
 * The measurement decides whether the fold and the reads need an in-memory
 * index. It writes a log of ten thousand events, then measures the whole-file
 * read and the fold. The result is printed so the step record can quote it.
 *
 * @file The cost of reading and folding a long log.
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EventLog } from "./events.js";
import { reduce } from "./kernel/reduce.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * Appends one event of the long log, by the position in the cycle.
 *
 * @param log - The log to append to.
 * @param index - The position of the event.
 */
function appendLongEvent(log: EventLog, index: number): void {
  switch (index % 8) {
    case 0:
      log.append("agent.other", "/root", { index });
      return;
    case 1:
      log.append("agent.usage", "/root", { used: index, size: 100_000 });
      return;
    case 2:
      log.append("agent.turn_started", "/root", { reason: "direct" });
      return;
    case 3:
      log.append("agent.turn_ended", "/root", {
        status: "completed",
        reason: "end_turn",
      });
      return;
    case 4:
      log.append("mail.posted", "/root", {
        recipient: "/root",
        kind: "message",
        id: index,
        payload: { text: "a long session" },
        atBoundary: false,
        wakes: false,
        reason: "user_message",
      });
      return;
    case 5:
      log.append("mail.delivered", "/root", {
        recipient: "/root",
        mail: [{ id: index - 1, kind: "message" }],
      });
      return;
    case 6:
      log.append("board.post_created", "/root", {
        post: index,
        channel: "general",
        thread: index,
        author: "/root",
        time: "now",
        body: "a post",
        mentions: [],
      });
      return;
    default:
      log.append("agent.status_changed", "/root", { status: "completed" });
  }
}

describe("a long log (V-18)", () => {
  it("reads and folds ten thousand events in one pass", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-long-"));
    directories.push(directory);
    const log = new EventLog(directory);
    const count = 10_000;
    const appendStart = performance.now();
    for (let index = 1; index <= count; index += 1) {
      appendLongEvent(log, index);
    }
    log.close();
    const appendMs = performance.now() - appendStart;

    const readStart = performance.now();
    const events = log.readAll();
    const readMs = performance.now() - readStart;

    const foldStart = performance.now();
    const state = reduce(events);
    const foldMs = performance.now() - foldStart;

    console.log(
      `V-18 long log: ${events.length} events, append ${appendMs.toFixed(0)} ms, ` +
        `readAll ${readMs.toFixed(0)} ms, reduce ${foldMs.toFixed(0)} ms, ` +
        `read+fold ${(readMs + foldMs).toFixed(0)} ms`,
    );
    expect(events).toHaveLength(count);
    expect(readMs + foldMs).toBeLessThan(5_000);
    expect(state.board.posts.size).toBe(1_250);
    expect(state.mailboxes.get("/root")?.counter).toBe(9_996);
    expect(state.mailboxes.get("/root")?.unread).toHaveLength(0);
  }, 30_000);
});
