/**
 * The static timeline of one evaluation run (design FR-E-5, A-30, S-10).
 *
 * The timeline is one lane per agent, and each lane lists the events that
 * matter for reading a team: sub-agent spawns, messages between agents,
 * `wait_agent` calls and permission decisions. The page is a single file
 * with inline CSS and no external resource, so it opens offline and keeps
 * working after the run's temporary state is gone.
 *
 * The page is built from the event log alone. It is deliberately plain: a
 * reader opens it in a browser, and the same file can be parsed by a test or
 * an agent without running a browser.
 *
 * @file The static timeline of an evaluation run.
 */
import { writeFileSync } from "node:fs";
import path from "node:path";
import type { EventRecord } from "../runtime/events.js";

/** The name of the timeline file inside a run directory. */
export const TIMELINE_FILE = "timeline.html";

/** The path of the root agent. */
const ROOT_AGENT = "/root";

/** The kinds of activity the timeline shows. */
export const TIMELINE_CATEGORIES = [
  "spawn",
  "message",
  "wait",
  "permission",
] as const;

/** One of the kinds of activity the timeline shows. */
export type TimelineCategory = (typeof TIMELINE_CATEGORIES)[number];

/**
 * One marker of a lane.
 */
export interface TimelineMarker {
  /** The sequence number of the event the marker came from. */
  readonly seq: number;
  /** What kind of activity the marker shows. */
  readonly category: TimelineCategory;
  /** The sentence a reader sees. */
  readonly text: string;
}

/**
 * The activity of one agent.
 */
export interface TimelineLane {
  /** The path of the agent. */
  readonly agent: string;
  /** The markers of the lane, in event order. */
  readonly markers: readonly TimelineMarker[];
}

/**
 * The timeline of one run.
 */
export interface Timeline {
  /** The id of the run. */
  readonly runId: string;
  /** How many events the trajectory held. */
  readonly eventCount: number;
  /** One lane per agent, the root first. */
  readonly lanes: readonly TimelineLane[];
}

/**
 * Whether a value is a plain record.
 *
 * @param value - The value to check.
 * @returns Whether it is an object that is not an array or null.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reads a non-empty string.
 *
 * @param value - The value to read.
 * @returns The text, or null when the value is not a non-empty string.
 */
function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * The parent path of an agent, when it has one.
 *
 * @param agent - The path of the agent, such as `/root/child`.
 * @returns The parent path, or null for the root.
 */
function parentOf(agent: string): string | null {
  const slash = agent.lastIndexOf("/");
  return slash > 0 ? agent.slice(0, slash) : null;
}

/**
 * A marker together with the agent whose lane it belongs to.
 */
interface LocatedMarker {
  /** The path of the agent whose lane holds the marker. */
  readonly agent: string;
  /** What the lane shows. */
  readonly marker: TimelineMarker;
}

/**
 * Places a marker in a lane, when the event names an agent.
 *
 * @param agent - The agent whose lane holds the marker, or null.
 * @param event - The event the marker came from.
 * @param category - What kind of activity the marker shows.
 * @param label - The sentence a reader sees.
 * @returns The located marker, or null when there is no agent.
 */
function located(
  agent: string | null,
  event: EventRecord,
  category: TimelineCategory,
  label: string,
): LocatedMarker | null {
  return agent === null
    ? null
    : {
        agent,
        marker: { seq: event.seq, category, text: label },
      };
}

/**
 * Turns a spawn event into a marker in the parent's lane.
 *
 * @param event - The recorded spawn.
 * @returns The marker, or null for the root or a spawn without an agent.
 */
function spawnMarker(event: EventRecord): LocatedMarker | null {
  const child = text(event.agent);
  if (child === null || child === ROOT_AGENT) return null;
  const name = text(event.data.name);
  const worktree = event.data.worktree === true;
  const detail =
    (name === null ? "" : ` (${name})`) + (worktree ? " in a worktree" : "");
  return {
    agent: parentOf(child) ?? child,
    marker: {
      seq: event.seq,
      category: "spawn",
      text: `Spawned ${child}${detail}`,
    },
  };
}

/**
 * Turns an inter-agent message into a marker in the sender's lane.
 *
 * @param event - The recorded message.
 * @returns The marker, or null when the sender or the recipient is missing.
 */
function messageMarker(event: EventRecord): LocatedMarker | null {
  const from = text(event.data.from) ?? text(event.agent);
  const to = text(event.data.to);
  if (from === null || to === null) return null;
  const via = text(event.data.via);
  return located(
    from,
    event,
    "message",
    `Message to ${to}${via === null ? "" : ` via ${via}`}`,
  );
}

/**
 * Turns a `wait_agent` call into a marker in the caller's lane.
 *
 * @param event - The tool-call event.
 * @returns The marker, or null for another tool or a call without an agent.
 */
function waitMarker(event: EventRecord): LocatedMarker | null {
  if (event.data.tool !== "wait_agent") return null;
  const args = isRecord(event.data.arguments) ? event.data.arguments : {};
  const timeout =
    typeof args.timeoutMs === "number"
      ? args.timeoutMs
      : typeof args.timeout === "number"
        ? args.timeout
        : null;
  return located(
    text(event.agent),
    event,
    "wait",
    "Waited for another agent" +
      (timeout === null ? "" : ` (up to ${String(timeout)} ms)`),
  );
}

/**
 * Turns a permission request or decision into a marker in the agent's lane.
 *
 * @param event - The recorded request or decision.
 * @returns The marker, or null when the event names no agent.
 */
function permissionMarker(event: EventRecord): LocatedMarker | null {
  if (event.type === "permission.requested") {
    const kind = text(event.data.kind);
    return located(
      text(event.agent),
      event,
      "permission",
      `Permission requested${kind === null ? "" : ` (${kind})`}`,
    );
  }
  const decidedBy = text(event.data.decidedBy) ?? "unknown";
  const option = text(event.data.option);
  return located(
    text(event.agent),
    event,
    "permission",
    `Permission decided by ${decidedBy}${option === null ? "" : `: ${option}`}`,
  );
}

/**
 * Turns one event into a marker, when the event is one the timeline shows.
 *
 * @param event - The event to read.
 * @returns The marker and its agent, or null for an event the page leaves out.
 */
function markerOf(event: EventRecord): LocatedMarker | null {
  if (event.type === "agent.spawned") return spawnMarker(event);
  if (event.type === "message.sent") return messageMarker(event);
  if (event.type === "runtime.tool_called") return waitMarker(event);
  if (
    event.type === "permission.requested" ||
    event.type === "permission.decided"
  ) {
    return permissionMarker(event);
  }
  return null;
}

/**
 * Orders agent paths, the root first and the rest by name.
 *
 * @param agents - The agent paths to order.
 * @returns The ordered paths.
 */
function orderedAgents(agents: ReadonlySet<string>): string[] {
  const children = [...agents]
    .filter((agent) => agent !== ROOT_AGENT)
    .sort((first, second) => first.localeCompare(second));
  return agents.has(ROOT_AGENT) ? [ROOT_AGENT, ...children] : children;
}

/**
 * Collects every agent the trajectory mentions.
 *
 * @param events - The trajectory to read.
 * @returns The agent paths, the root first and the rest sorted.
 */
function collectAgents(events: readonly EventRecord[]): string[] {
  const agents = new Set<string>();
  const add = (value: unknown): void => {
    const agent = text(value);
    if (agent !== null) agents.add(agent);
  };
  for (const event of events) {
    add(event.agent);
    add(event.data.from);
    add(event.data.to);
    add(event.data.recipient);
  }
  return orderedAgents(agents);
}

/**
 * Builds the timeline of a run from its events.
 *
 * @param runId - Which run the lanes belong to.
 * @param events - The events of the run, in order.
 * @returns One lane per agent, with the markers of each.
 */
export function buildTimeline(
  runId: string,
  events: readonly EventRecord[],
): Timeline {
  const agents = new Set(collectAgents(events));
  const byAgent = new Map<string, TimelineMarker[]>();
  for (const event of events) {
    const found = markerOf(event);
    if (found === null) continue;
    agents.add(found.agent);
    const markers = byAgent.get(found.agent) ?? [];
    markers.push(found.marker);
    byAgent.set(found.agent, markers);
  }
  const ordered = orderedAgents(agents);
  return {
    runId,
    eventCount: events.length,
    lanes: ordered.map((agent) => ({
      agent,
      markers: byAgent.get(agent) ?? [],
    })),
  };
}

/**
 * Escapes text for an HTML body or attribute.
 *
 * @param value - The text to escape.
 * @returns The text with the HTML special characters replaced.
 */
function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** The label of each marker kind. */
const CATEGORY_LABELS: Readonly<Record<TimelineCategory, string>> = {
  spawn: "Spawn",
  message: "Message",
  wait: "Wait",
  permission: "Permission",
};

/** The CSS of the page, inline so the file needs no other resource. */
const STYLE = `
:root { color-scheme: light dark; --line: #d0d7de; --muted: #57606a; --bg: #ffffff; --fg: #1f2328; }
@media (prefers-color-scheme: dark) { :root { --line: #3d444d; --muted: #9198a1; --bg: #0d1117; --fg: #e6edf3; } }
body { margin: 0; padding: 24px; font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; background: var(--bg); color: var(--fg); }
h1 { font-size: 22px; margin: 0 0 4px; }
h2 { font-size: 16px; margin: 0 0 8px; display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap; }
code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
.summary, .count { color: var(--muted); font-size: 13px; }
.legend { display: flex; gap: 16px; flex-wrap: wrap; list-style: none; padding: 0; margin: 12px 0 20px; }
.legend li { display: flex; gap: 6px; align-items: center; }
.key { width: 12px; height: 12px; border-radius: 3px; display: inline-block; }
.lane { border: 1px solid var(--line); border-radius: 8px; padding: 12px 16px; margin: 0 0 14px; }
.markers { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
.marker { display: grid; grid-template-columns: 88px 1fr auto; gap: 10px; align-items: baseline; border-left: 4px solid var(--line); padding: 4px 8px; }
.marker .kind { font-weight: 600; font-size: 13px; }
.marker .seq { color: var(--muted); font-size: 12px; }
.marker-spawn { border-left-color: #1f883d; }
.marker-message { border-left-color: #0969da; }
.marker-wait { border-left-color: #9a6700; }
.marker-permission { border-left-color: #8250df; }
.key.spawn { background: #1f883d; } .key.message { background: #0969da; }
.key.wait { background: #9a6700; } .key.permission { background: #8250df; }
.empty { color: var(--muted); margin: 0; }
@media (max-width: 560px) { .marker { grid-template-columns: 1fr; } }
`;

/**
 * Renders the timeline as a self-contained HTML page.
 *
 * @param timeline - The timeline to render.
 * @returns The complete page.
 */
export function renderTimeline(timeline: Timeline): string {
  const markerCount = timeline.lanes.reduce(
    (total, lane) => total + lane.markers.length,
    0,
  );
  const legend = TIMELINE_CATEGORIES.map(
    (category) =>
      `        <li><span class="key ${category}" aria-hidden="true"></span>${CATEGORY_LABELS[category]}</li>`,
  ).join("\n");
  const lanes = timeline.lanes
    .map((lane, index) => {
      const heading = `lane-${String(index)}`;
      const markers =
        lane.markers.length === 0
          ? `        <p class="empty">No spawn, message, wait or permission decision was recorded for this agent.</p>`
          : `        <ol class="markers" aria-label="Activity of ${escapeHtml(lane.agent)}">\n` +
            lane.markers
              .map(
                (marker) =>
                  `          <li class="marker marker-${marker.category}" data-kind="${marker.category}" data-seq="${String(marker.seq)}">` +
                  `<span class="kind">${CATEGORY_LABELS[marker.category]}</span>` +
                  `<span class="text">${escapeHtml(marker.text)}</span>` +
                  `<span class="seq">#${String(marker.seq)}</span></li>`,
              )
              .join("\n") +
            "\n        </ol>";
      return (
        `      <section class="lane" data-lane="${escapeHtml(lane.agent)}" data-agent="${escapeHtml(lane.agent)}" aria-labelledby="${heading}">\n` +
        `        <h2 id="${heading}"><code>${escapeHtml(lane.agent)}</code><span class="count">${String(lane.markers.length)} marker${lane.markers.length === 1 ? "" : "s"}</span></h2>\n` +
        `${markers}\n` +
        `      </section>`
      );
    })
    .join("\n");
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Evaluation timeline — ${escapeHtml(timeline.runId)}</title>
    <style>${STYLE}</style>
  </head>
  <body>
    <header>
      <h1>Evaluation timeline</h1>
      <p class="summary">Run <code>${escapeHtml(timeline.runId)}</code> · ${String(timeline.lanes.length)} agent${timeline.lanes.length === 1 ? "" : "s"} · ${String(timeline.eventCount)} event${timeline.eventCount === 1 ? "" : "s"} · ${String(markerCount)} marker${markerCount === 1 ? "" : "s"}</p>
      <ul class="legend" aria-label="Marker kinds">
${legend}
      </ul>
    </header>
    <main aria-label="Agent lanes">
${lanes}
    </main>
    <footer>
      <p class="summary">Static page, generated offline from the run's trajectory; it loads no external resource.</p>
    </footer>
  </body>
</html>
`;
}

/**
 * Builds the timeline page of a run from its events.
 *
 * @param runId - Which run the page is about.
 * @param events - The events of the run, in order.
 * @returns The self-contained HTML page.
 */
export function buildTimelineHtml(
  runId: string,
  events: readonly EventRecord[],
): string {
  return renderTimeline(buildTimeline(runId, events));
}

/**
 * Writes the timeline page into a run directory.
 *
 * @param directory - Where the run's evidence lives.
 * @param runId - Which run the page is about.
 * @param events - The events of the run, in order.
 * @returns The path of the page that was written.
 */
export function writeTimeline(
  directory: string,
  runId: string,
  events: readonly EventRecord[],
): string {
  const file = path.join(directory, TIMELINE_FILE);
  writeFileSync(file, buildTimelineHtml(runId, events));
  return file;
}
