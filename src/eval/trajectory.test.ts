import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { EventRecord } from "../runtime/events.js";
import { writeTrajectory } from "./trajectory.js";

describe("the trajectory of a run", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "wagvobot-trajectory-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("writes one event per line", () => {
    const events: EventRecord[] = [
      { seq: 1, ts: "a", type: "session.created", data: {} },
      { seq: 2, ts: "b", type: "permission.decided", agent: "/root", data: {} },
    ];
    const file = path.join(root, "trajectory.jsonl");
    writeTrajectory(file, events);
    const lines = readFileSync(file, "utf-8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({
      type: "session.created",
    });
    expect(JSON.parse(lines[1] ?? "")).toMatchObject({
      type: "permission.decided",
    });
  });

  it("writes an empty file when there are no events", () => {
    const file = path.join(root, "empty.jsonl");
    writeTrajectory(file, []);
    expect(readFileSync(file, "utf-8")).toBe("");
  });
});
