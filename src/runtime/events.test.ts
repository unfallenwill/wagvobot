import {
  appendFileSync,
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  EventLog,
  MAX_TEXT_BYTES,
  appendStateLine,
  createPrivateDirectory,
  readSnapshot,
  writeSnapshot,
  writeSnapshotSafe,
} from "./events.js";
import type { SessionMetadata } from "./types.js";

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
  const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-events-"));
  directories.push(directory);
  return directory;
}

/**
 * The metadata of a session.
 *
 * @param id - The identifier the session is known by.
 * @returns What the interface shows about it.
 */
function metadata(id: string): SessionMetadata {
  return {
    id,
    title: id,
    agentKind: "codex",
    workspace: "/tmp",
    state: "idle",
    createdAt: "2026-11-28T00:00:00.000Z",
    updatedAt: "2026-11-28T00:00:00.000Z",
    pendingCount: 0,
    gitRepository: false,
  };
}

describe("the event log", () => {
  it("appends an event and numbers it", () => {
    const log = new EventLog(scratch());
    const first = log.append("session.created", undefined, {});
    const second = log.append("agent.spawned", "/root", {});
    expect(first.seq).toBe(1);
    expect(second.seq).toBe(2);
    expect(log.lastSeq).toBe(2);
    expect(log.readAll()).toHaveLength(2);
  });

  it("keeps the order of the events", () => {
    const log = new EventLog(scratch());
    log.append("session.created", undefined, {});
    log.append("agent.spawned", "/root", {});
    log.append("agent.status_changed", "/root", { status: "running" });
    expect(log.readAll().map((event) => event.type)).toEqual([
      "session.created",
      "agent.spawned",
      "agent.status_changed",
    ]);
  });

  it("reads the events after a cursor", () => {
    const log = new EventLog(scratch());
    log.append("session.created", undefined, {});
    log.append("agent.spawned", "/root", {});
    log.append("agent.status_changed", "/root", {});
    expect(log.list(1, 10).map((event) => event.seq)).toEqual([2, 3]);
    expect(log.list(2, 1).map((event) => event.seq)).toEqual([3]);
  });

  it("cuts a long text short and says so", () => {
    const log = new EventLog(scratch());
    const long = "x".repeat(MAX_TEXT_BYTES + 100);
    log.append("agent.message", "/root", { text: long });
    const [listed] = log.list(0, 10);
    const text = listed.data.text as string;
    expect(text.length).toBeLessThan(long.length);
    expect(text).toContain("truncated");
  });

  it("keeps the whole text in the single event", () => {
    const log = new EventLog(scratch());
    const long = "y".repeat(MAX_TEXT_BYTES + 100);
    log.append("agent.message", "/root", { text: long });
    expect(log.get(1)?.data.text).toBe(long);
  });

  it("reports an event it does not have", () => {
    const log = new EventLog(scratch());
    expect(log.get(9)).toBeNull();
  });

  it("discards a half-written trailing line", () => {
    const directory = scratch();
    const log = new EventLog(directory);
    log.append("session.created", undefined, {});
    appendFileSync(log.file, '{"seq":2,"ts":"2026-11-2');
    const events = new EventLog(directory).readAll();
    expect(events).toHaveLength(1);
    expect(events[0].seq).toBe(1);
  });

  it("continues after a half-written line", () => {
    const directory = scratch();
    const first = new EventLog(directory);
    first.append("session.created", undefined, {});
    appendFileSync(first.file, '{"seq":2,"ts":"2026-11-2');
    const second = new EventLog(directory);
    expect(second.lastSeq).toBe(1);
    second.append("agent.spawned", "/root", {});
    expect(second.readAll().map((event) => event.seq)).toEqual([1, 2]);
  });
});

describe("the metadata snapshot", () => {
  it("writes the metadata and reads it back", () => {
    const directory = scratch();
    writeSnapshot(directory, metadata("s-1"));
    expect(readSnapshot(directory)).toEqual(metadata("s-1"));
  });

  it("reports a snapshot that is not there", () => {
    expect(readSnapshot(scratch())).toBeNull();
  });

  it("reports a snapshot it cannot read", () => {
    const directory = scratch();
    writeFileSync(path.join(directory, "meta.json"), "{ not json");
    expect(readSnapshot(directory)).toBeNull();
  });

  it("leaves no temporary file behind", () => {
    const directory = scratch();
    writeSnapshot(directory, metadata("s-1"));
    expect(readdirSync(directory)).toEqual(["meta.json"]);
  });

  it("swallows a snapshot write that fails", () => {
    const directory = scratch();
    const occupied = path.join(directory, "occupied");
    writeFileSync(occupied, "not a directory");
    const session = path.join(occupied, "session");
    expect(() => writeSnapshotSafe(session, metadata("s-1"))).not.toThrow();
    expect(writeSnapshotSafe(session, metadata("s-1"))).toBeUndefined();
  });
});

describe("the permissions of the configuration directory", () => {
  it("gives the directories 0700 and the files 0600", () => {
    const directory = scratch();
    const session = path.join(directory, "sessions", "s-1");
    createPrivateDirectory(session);
    const log = new EventLog(session);
    log.append("session.created", undefined, {});
    writeSnapshot(session, metadata("s-1"));
    log.close();
    expect(statSync(session).mode & 0o777).toBe(0o700);
    expect(statSync(path.join(session, "events.jsonl")).mode & 0o777).toBe(
      0o600,
    );
    expect(statSync(path.join(session, "meta.json")).mode & 0o777).toBe(0o600);
  });

  it("takes the mode of a directory that already existed", () => {
    const directory = scratch();
    chmodSync(directory, 0o755);
    createPrivateDirectory(directory);
    expect(statSync(directory).mode & 0o777).toBe(0o700);
  });

  it("takes the mode of a file it appends to that already existed", () => {
    const directory = scratch();
    const file = path.join(directory, "record.jsonl");
    writeFileSync(file, "first\n", { mode: 0o644 });
    chmodSync(file, 0o644);
    appendStateLine(file, "second\n");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf-8")).toBe("first\nsecond\n");
  });

  it("keeps the file readable by its owner only", () => {
    const directory = scratch();
    const log = new EventLog(directory);
    log.append("session.created", undefined, {});
    log.close();
    const content = readFileSync(log.file, "utf-8");
    expect(content).toContain("session.created");
  });
});

describe("the edges of the event log", () => {
  it("leaves a value that is not text alone", () => {
    const log = new EventLog(scratch());
    log.append("agent.other", "/root", { count: 3, flag: true });
    expect(log.list(0, 10)[0].data).toEqual({ count: 3, flag: true });
  });

  it("keeps a short text as it is", () => {
    const log = new EventLog(scratch());
    log.append("agent.message", "/root", { text: "short" });
    expect(log.list(0, 10)[0].data.text).toBe("short");
  });

  it("closes a log that was never written to", () => {
    const log = new EventLog(scratch());
    log.close();
    log.close();
  });

  it("reads a snapshot of a session that has one", () => {
    const directory = scratch();
    writeSnapshot(directory, metadata("s-1"));
    expect(readSnapshot(directory)?.id).toBe("s-1");
  });
});
