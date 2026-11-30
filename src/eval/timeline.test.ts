import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { EventRecord } from "../runtime/events.js";
import { readReplayFixture } from "./replay.js";
import {
  buildTimeline,
  buildTimelineHtml,
  TIMELINE_FILE,
  writeTimeline,
  type Timeline,
} from "./timeline.js";

/** The moment the synthetic timelines start. */
const BASE = Date.parse("2026-01-01T00:00:00.000Z");

/**
 * Builds one event of a synthetic trajectory.
 *
 * @param seq - The sequence number.
 * @param type - What kind of event it is.
 * @param agent - The agent the event is about, when it is about one.
 * @param data - What the event carries.
 * @returns One record with a sequence number, timestamp, type and payload.
 */
function event(
  seq: number,
  type: string,
  agent: string | undefined,
  data: Record<string, unknown>,
): EventRecord {
  return {
    seq,
    ts: new Date(BASE + seq * 1000).toISOString(),
    type,
    ...(agent === undefined ? {} : { agent }),
    data,
  };
}

/**
 * The events of a run with two children and every kind of marker.
 *
 * @returns The records of the run.
 */
function teamEvents(): EventRecord[] {
  return [
    event(1, "agent.spawned", "/root", { kind: "scripted", name: "root" }),
    event(2, "agent.spawned", "/root/child-1", {
      kind: "scripted",
      name: "worker",
      worktree: true,
    }),
    event(3, "message.sent", "/root", {
      from: "/root",
      to: "/root/child-1",
      text: "fix it",
      via: "send_message",
    }),
    event(4, "runtime.tool_called", "/root", {
      tool: "wait_agent",
      arguments: { timeoutMs: 1000 },
    }),
    event(5, "permission.requested", "/root", { kind: "execute" }),
    event(6, "permission.decided", "/root", {
      decidedBy: "unattended policy",
      option: "approve",
    }),
    event(7, "mail.posted", "/root/child-2", {
      recipient: "/root/child-2",
      kind: "task",
    }),
  ];
}

/**
 * Reads the text of one marker.
 *
 * @param timeline - The timeline to read.
 * @param lane - The index of the lane.
 * @param index - The index of the marker in the lane.
 * @returns The text, or undefined when the marker is absent.
 */
function markerText(
  timeline: Timeline,
  lane: number,
  index: number,
): string | undefined {
  return timeline.lanes[lane]?.markers[index]?.text;
}

/**
 * Reads the agent of every lane.
 *
 * @param timeline - The timeline to read.
 * @returns The agent paths in lane order.
 */
function laneAgents(timeline: Timeline): string[] {
  return timeline.lanes.map((lane) => lane.agent);
}

describe("the lanes of an evaluation timeline", () => {
  it("gives every agent a lane and puts the markers in the right one", () => {
    const timeline = buildTimeline("run-1", teamEvents());
    expect(timeline.runId).toBe("run-1");
    expect(timeline.eventCount).toBe(7);
    expect(laneAgents(timeline)).toEqual([
      "/root",
      "/root/child-1",
      "/root/child-2",
    ]);
    expect(timeline.lanes[0]?.markers.map((marker) => marker.category)).toEqual(
      ["spawn", "message", "wait", "permission", "permission"],
    );
    expect(markerText(timeline, 0, 0)).toBe(
      "Spawned /root/child-1 (worker) in a worktree",
    );
    expect(markerText(timeline, 0, 1)).toBe(
      "Message to /root/child-1 via send_message",
    );
    expect(markerText(timeline, 0, 2)).toBe(
      "Waited for another agent (up to 1000 ms)",
    );
    expect(markerText(timeline, 0, 3)).toBe("Permission requested (execute)");
    expect(markerText(timeline, 0, 4)).toBe(
      "Permission decided by unattended policy: approve",
    );
    expect(timeline.lanes.slice(1).map((lane) => lane.markers)).toEqual([
      [],
      [],
    ]);
  });

  it("puts a nested spawn in its parent's lane", () => {
    const timeline = buildTimeline("run-1", [
      event(1, "agent.spawned", "/root/child-1/grandchild", { name: "deep" }),
    ]);
    expect(laneAgents(timeline)).toEqual([
      "/root/child-1",
      "/root/child-1/grandchild",
    ]);
    expect(markerText(timeline, 0, 0)).toBe(
      "Spawned /root/child-1/grandchild (deep)",
    );
  });

  it("falls back to the event agent and reads the other wait shapes", () => {
    const timeline = buildTimeline("run-1", [
      event(1, "message.sent", "/root", { to: "/root/child-1" }),
      event(2, "runtime.tool_called", "/root", {
        tool: "wait_agent",
        arguments: { timeout: 500 },
      }),
      event(3, "runtime.tool_called", "/root", {
        tool: "wait_agent",
        arguments: "not a record",
      }),
      event(4, "permission.decided", "/root", { decidedBy: "rule" }),
      event(5, "message.sent", "/root/a", { text: "nowhere" }),
      event(6, "runtime.tool_called", "/root/b", { tool: "list_agents" }),
      event(7, "agent.spawned", undefined, {}),
      event(8, "permission.requested", undefined, { kind: "execute" }),
      event(9, "permission.decided", undefined, { decidedBy: "rule" }),
      event(10, "agent.turn_ended", "/root", { status: "completed" }),
    ]);
    const markers = timeline.lanes
      .filter((lane) => lane.agent === "/root")
      .flatMap((lane) => lane.markers.map((marker) => marker.text));
    expect(markers).toEqual([
      "Message to /root/child-1",
      "Waited for another agent (up to 500 ms)",
      "Waited for another agent",
      "Permission decided by rule",
    ]);
    // The last three events have no marker, but their agents still have a lane
    // when the event names one.
    expect(timeline.lanes.map((lane) => lane.agent)).toContain("/root/b");
  });

  it("handles a spawn without a parent path or name, and bare permission fields", () => {
    const timeline = buildTimeline("run-1", [
      event(1, "agent.spawned", "child", {}),
      event(2, "permission.requested", "/root", {}),
      event(3, "permission.decided", "/root", {}),
    ]);
    expect(laneAgents(timeline)).toEqual(["/root", "child"]);
    expect(markerText(timeline, 0, 0)).toBe("Permission requested");
    expect(markerText(timeline, 0, 1)).toBe("Permission decided by unknown");
    expect(markerText(timeline, 1, 0)).toBe("Spawned child");
  });

  it("has no lanes when the trajectory has no agent", () => {
    const timeline = buildTimeline("run-1", []);
    expect(timeline.lanes).toEqual([]);
    expect(timeline.eventCount).toBe(0);
  });
});

describe("the timeline page", () => {
  /**
   * Builds the page of the team run.
   *
   * @returns The rendered page.
   */
  function page(): string {
    return buildTimelineHtml("run-1", teamEvents());
  }

  it("is self-contained: no external URL and no external resource", () => {
    const html = page();
    expect(html).not.toMatch(/https?:\/\//i);
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<link");
    expect(html).not.toContain("@import");
    expect(html).not.toContain("url(");
    expect(html).toContain("<style>");
  });

  it("has one lane per agent", () => {
    const html = page();
    expect((html.match(/data-lane="/g) ?? []).length).toBe(3);
    expect(html).toContain('data-lane="/root"');
    expect(html).toContain('data-lane="/root/child-1"');
    expect(html).toContain('data-lane="/root/child-2"');
  });

  it("marks spawns, messages, waits and permission decisions", () => {
    const html = page();
    for (const kind of ["spawn", "message", "wait", "permission"]) {
      expect(html).toContain(`data-kind="${kind}"`);
    }
    expect(html).toContain("Spawned /root/child-1");
    expect(html).toContain("Message to /root/child-1");
    expect(html).toContain("Waited for another agent");
    expect(html).toContain("Permission decided by unattended policy");
  });

  it("labels the page and its lanes for a reader", () => {
    const html = page();
    expect(html).toContain('<html lang="en">');
    expect(html).toContain("<title>Evaluation timeline — run-1</title>");
    expect(html).toContain('aria-label="Marker kinds"');
    expect(html).toContain('aria-label="Agent lanes"');
    expect(html).toContain(
      '<ol class="markers" aria-label="Activity of /root">',
    );
    expect(html).toContain("<h1>Evaluation timeline</h1>");
    expect(html).toContain(
      "No spawn, message, wait or permission decision was recorded",
    );
    expect(html).toContain("3 agents");
  });

  it("uses the singular for one agent and one marker", () => {
    const html = buildTimelineHtml("run-1", [
      event(1, "permission.requested", "/root", { kind: "execute" }),
    ]);
    expect(html).toContain("1 agent ·");
    expect(html).toContain("1 marker<");
    expect(html).toContain("1 marker</span>");
  });

  it("renders an empty trajectory without a lane", () => {
    const html = buildTimelineHtml("run-1", []);
    expect(html).toContain("0 agents");
    expect(html).toContain("0 markers");
    expect(html).not.toContain('data-lane="');
  });

  it("escapes the text it puts into the page", () => {
    const html = buildTimelineHtml("run-1", [
      event(1, "permission.requested", "/root/a&b<c>\"d'e", { kind: "exec" }),
    ]);
    expect(html).toContain("&amp;");
    expect(html).toContain("&lt;");
    expect(html).toContain("&gt;");
    expect(html).toContain("&quot;");
    expect(html).toContain("&#39;");
    expect(html).not.toContain("/root/a&b<c>");
  });

  it("renders a real recorded trajectory from its run layout", () => {
    const fixture = fileURLToPath(
      new URL("./fixtures/failing-test/trajectory.jsonl", import.meta.url),
    );
    const events = readReplayFixture(fixture);
    const html = buildTimelineHtml("2026-11-29T14-22-57-433Z-r01-abc", events);
    expect(events.length).toBeGreaterThan(0);
    expect(html).toContain('data-lane="/root"');
    expect(html).toContain("Run <code>2026-11-29T14-22-57-433Z-r01-abc</code>");
    expect(html).not.toMatch(/https?:\/\//i);
  });
});

describe("writing the timeline", () => {
  let directory: string;

  afterEach(() => {
    if (directory !== undefined)
      rmSync(directory, { recursive: true, force: true });
  });

  it("writes timeline.html into the run directory", () => {
    directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-timeline-"));
    const file = writeTimeline(directory, "run-1", teamEvents());
    expect(file).toBe(path.join(directory, TIMELINE_FILE));
    expect(readFileSync(file, "utf-8")).toBe(
      buildTimelineHtml("run-1", teamEvents()),
    );
  });
});
