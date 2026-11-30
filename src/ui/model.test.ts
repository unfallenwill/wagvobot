import { describe, expect, it } from "vitest";
import {
  ACTIVITY_TEXT_LIMIT,
  asRecord,
  buildActivities,
  buildConversation,
  defaultAgentPath,
  eventText,
  eventTypeOf,
  extractText,
  filterActivities,
  formatDuration,
  isClosed,
  isUnmanagedKind,
  parseLimits,
  planText,
  questionFields,
  systemNoteOf,
  truncateActivity,
  usageText,
  type AgentView,
  type EventView,
} from "./model.js";

/**
 * Builds one event.
 *
 * @param seq - The position in the log.
 * @param type - What happened.
 * @param agent - Who it happened to, when known.
 * @param data - The payload of the event.
 * @returns The event record.
 */
function event(
  seq: number,
  type: string,
  agent: string | undefined,
  data: Record<string, unknown> = {},
): EventView {
  return {
    seq,
    ts: "now",
    type,
    ...(agent === undefined ? {} : { agent }),
    data,
  };
}

describe("reading values", () => {
  it("reads only objects as records", () => {
    expect(asRecord({ a: 1 })).toEqual({ a: 1 });
    expect(asRecord(null)).toEqual({});
    expect(asRecord([1])).toEqual({});
    expect(asRecord("x")).toEqual({});
  });

  it("reads text from the shapes the protocol uses", () => {
    expect(extractText("plain")).toBe("plain");
    expect(extractText(["a", { text: "b" }])).toBe("ab");
    expect(extractText({ text: "c" })).toBe("c");
    expect(extractText({ content: { text: "d" } })).toBe("d");
    expect(extractText({ other: 1 })).toBe("");
    expect(extractText(undefined)).toBe("");
  });

  it("normalizes the doubled event prefix", () => {
    expect(eventTypeOf(event(1, "agent.agent.message", "/root"))).toBe(
      "agent.message",
    );
    expect(eventTypeOf(event(1, "agent.status_changed", "/root"))).toBe(
      "agent.status_changed",
    );
  });

  it("reads the text of an event", () => {
    expect(eventText(event(1, "agent.message", "/root", { text: "hi" }))).toBe(
      "hi",
    );
    expect(
      eventText(
        event(1, "agent.message", "/root", { content: { text: "body" } }),
      ),
    ).toBe("body");
  });
});

describe("system notes", () => {
  it("describes every note type", () => {
    expect(
      systemNoteOf(
        event(1, "agent.status_changed", "/root", { status: "running" }),
      ),
    ).toContain("running");
    expect(
      systemNoteOf(
        event(2, "agent.turn_ended", "/root", { status: "completed" }),
      ),
    ).toContain("completed");
    expect(
      systemNoteOf(
        event(3, "session.state_changed", undefined, { state: "idle" }),
      ),
    ).toContain("idle");
    expect(
      systemNoteOf(event(4, "session.paused", undefined, { summary: "spent" })),
    ).toBe("spent");
    expect(
      systemNoteOf(event(5, "agent.unmanaged", "/root", { reason: "no mode" })),
    ).toContain("no mode");
    expect(
      systemNoteOf(event(6, "permission.requested", "/root")),
    ).toBeUndefined();
    expect(systemNoteOf(event(7, "permission.decided", "/root"))).toContain(
      "answered",
    );
    expect(
      systemNoteOf(
        event(7, "permission.decided", "/root", { decidedBy: "user" }),
      ),
    ).toContain("answered");
    expect(
      systemNoteOf(
        event(7, "permission.decided", "/root", { decidedBy: "rule" }),
      ),
    ).toBeUndefined();
    expect(
      systemNoteOf(
        event(7, "permission.decided", "/root", {
          decidedBy: "collaboration tool",
        }),
      ),
    ).toBeUndefined();
    expect(systemNoteOf(event(8, "agent.message", "/root"))).toBeUndefined();
  });

  it("falls back when a note carries no value", () => {
    expect(systemNoteOf(event(1, "agent.status_changed", undefined))).toContain(
      "The agent is unknown",
    );
    expect(systemNoteOf(event(2, "agent.turn_ended", undefined))).toContain(
      "unknown",
    );
    expect(
      systemNoteOf(event(3, "session.state_changed", undefined)),
    ).toContain("unknown");
    expect(systemNoteOf(event(4, "session.paused", undefined))).toBe(
      "The session was paused.",
    );
    expect(systemNoteOf(event(5, "agent.unmanaged", "/root"))).toContain(
      "no reason given",
    );
    expect(systemNoteOf(event(7, "permission.decided", undefined))).toContain(
      "an agent",
    );
  });
});

describe("the conversation", () => {
  it("merges streamed fragments and lets the complete reply replace them", () => {
    const conversation = buildConversation(
      [
        event(1, "agent.message.delta", "/root", { content: { text: "Hel" } }),
        event(2, "agent.message.delta", "/root", { content: { text: "lo" } }),
        event(3, "agent.message", "/root", { content: { text: "Hello!" } }),
      ],
      "/root",
    );
    expect(conversation).toHaveLength(1);
    expect(conversation[0]).toMatchObject({
      role: "agent",
      text: "Hello!",
      streaming: false,
    });
  });

  it("starts a new message after another event", () => {
    const conversation = buildConversation(
      [
        event(1, "agent.message.delta", "/root", { text: "one" }),
        event(2, "agent.status_changed", "/root", { status: "running" }),
        event(3, "agent.message.delta", "/root", { text: "two" }),
      ],
      "/root",
    );
    expect(conversation.map((item) => item.text)).toEqual([
      "one",
      "/root is running.",
      "two",
    ]);
  });

  it("shows user messages for the agent and the session notes", () => {
    const conversation = buildConversation(
      [
        event(1, "message.user", undefined, { text: "hello", target: "/root" }),
        event(2, "message.user", undefined, {
          text: "other",
          target: "/root/a",
        }),
        event(3, "session.state_changed", undefined, { state: "running" }),
        event(4, "agent.message", "/root/a", { text: "not mine" }),
        event(5, "message.user", undefined, { text: "everywhere" }),
      ],
      "/root",
      [{ agentPath: "/root", text: "sent" }],
    );
    expect(conversation.map((item) => [item.role, item.text])).toEqual([
      ["user", "hello"],
      ["system", "The session is running."],
      ["user", "everywhere"],
      ["user", "sent"],
    ]);
  });
});

describe("the activity stream", () => {
  it("describes messages, tools, plans, usage and thoughts", () => {
    const long = "x".repeat(ACTIVITY_TEXT_LIMIT + 10);
    const activities = buildActivities(
      [
        event(1, "agent.message", "/root", { text: long }),
        event(2, "agent.tool_call", "/root", {
          title: "Run tests",
          rawInput: { command: "npm test" },
          rawOutput: "all green",
        }),
        event(3, "agent.plan", "/root", {
          entries: [{ status: "in_progress", content: "write code" }],
        }),
        event(4, "agent.usage", "/root", { used: 10, size: 100, cost: 2 }),
        event(5, "agent.thought", "/root", { text: "thinking" }),
        event(6, "agent.other", "/root", {}),
        event(7, "agent.message", "/root/a", { text: "not mine" }),
      ],
      "/root",
    );
    expect(activities[0]).toMatchObject({ kind: "message", truncated: true });
    expect(activities[0].full).toBe(long);
    expect(activities[1]).toMatchObject({
      kind: "tool_call",
      label: "Run tests",
      text: JSON.stringify({ command: "npm test" }),
    });
    expect(activities[2]).toMatchObject({
      kind: "command_output",
      truncated: false,
    });
    expect(activities[3]).toMatchObject({ kind: "plan" });
    expect(activities[3].text).toContain("write code");
    expect(activities[4]).toMatchObject({ kind: "usage" });
    expect(activities[4].text).toContain("cost 2");
    expect(activities[5]).toMatchObject({ kind: "thought" });
    expect(activities.some((activity) => activity.agent === "/root/a")).toBe(
      false,
    );
  });

  it("reads the shapes of tool arguments and output", () => {
    const activities = buildActivities(
      [
        event(1, "agent.tool_call", "/root", {
          kind: "read",
          input: { path: "/x" },
          output: { text: "file body" },
        }),
        event(2, "agent.tool_call", "/root", {
          arguments: "plain",
          content: [{ text: "body" }],
        }),
      ],
      "/root",
    );
    expect(activities[0]).toMatchObject({
      label: "read",
      text: '{"path":"/x"}',
    });
    const unlabeled = buildActivities(
      [event(1, "agent.tool_call", "/root", {})],
      "/root",
    );
    expect(unlabeled[0].label).toBe("tool call");
    expect(activities[1]).toMatchObject({
      kind: "command_output",
      text: "file body",
    });
    expect(activities[2].text).toBe("plain");
    expect(activities[3]).toMatchObject({
      kind: "command_output",
      text: "body",
    });
  });

  it("filters by kind", () => {
    const activities = buildActivities(
      [
        event(1, "agent.message", "/root", { text: "a" }),
        event(2, "agent.usage", "/root", { used: 1, size: 2 }),
      ],
      "/root",
    );
    expect(filterActivities(activities, "all")).toHaveLength(2);
    expect(filterActivities(activities, "usage")).toHaveLength(1);
  });

  it("cuts long text and keeps the whole one", () => {
    expect(truncateActivity("short")).toEqual({
      text: "short",
      truncated: false,
    });
    const cut = truncateActivity("x".repeat(10), 4);
    expect(cut).toEqual({ text: "xxxx…", truncated: true });
  });

  it("describes plans and usage without their usual shapes", () => {
    expect(planText({ other: true })).toBe('{"other":true}');
    expect(planText({ entries: [{ content: "work" }] })).toBe("pending: work");
    expect(usageText({})).toBe("0 token(s) of 0 in context");
    expect(usageText({ used: 3, size: 4 })).toBe("3 token(s) of 4 in context");
  });

  it("marks a long thought as cut", () => {
    const thought = buildActivities(
      [
        event(1, "agent.thought", "/root", {
          text: "y".repeat(ACTIVITY_TEXT_LIMIT + 1),
        }),
      ],
      "/root",
    );
    expect(thought[0]).toMatchObject({ kind: "thought", truncated: true });
  });
});

describe("question fields", () => {
  it("reads a JSON schema", () => {
    const fields = questionFields({
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string", title: "Your name" },
        age: { type: "integer" },
        okay: { type: "boolean" },
        mode: { enum: ["a", "b"] },
      },
    });
    expect(fields.map((field) => [field.name, field.type])).toEqual([
      ["name", "string"],
      ["age", "number"],
      ["okay", "boolean"],
      ["mode", "enum"],
    ]);
    expect(fields[0]).toMatchObject({ label: "Your name", required: true });
    expect(fields[3].options).toEqual([
      { value: "a", label: "a" },
      { value: "b", label: "b" },
    ]);
  });

  it("yields no field for a schema that names none", () => {
    expect(questionFields(null)).toEqual([]);
    expect(questionFields({ type: "object" })).toEqual([]);
  });

  it("treats a required list that is not an array as empty", () => {
    const fields = questionFields({
      properties: { name: { type: "string" } },
      required: "name",
    });
    expect(fields[0].required).toBe(false);
  });
});

describe("the limits of the form", () => {
  it("converts the times to milliseconds and leaves empty inputs out", () => {
    const parsed = parseLimits({
      concurrency: "2",
      depth: "0",
      turnTimeoutMinutes: "5",
      activeTimeMinutes: "1.5",
      maxCost: "0.25",
      livingAgents: " ",
    });
    expect(parsed.invalid).toEqual([]);
    expect(parsed.limits).toEqual({
      concurrency: 2,
      depth: 0,
      turnTimeoutMs: 300_000,
      activeTimeMs: 90_000,
      maxCost: 0.25,
    });
  });

  it("names the inputs that are not valid", () => {
    const parsed = parseLimits({
      concurrency: "0",
      livingAgents: "many",
      depth: "-1",
      maxTokens: "0",
    });
    expect(parsed.invalid).toEqual([
      "concurrency",
      "livingAgents",
      "depth",
      "maxTokens",
    ]);
    expect(parsed.limits).toEqual({});
  });
});

describe("small helpers", () => {
  it("selects the root, then the first agent", () => {
    const root = { path: "/root" } as AgentView;
    const child = { path: "/root/a" } as AgentView;
    expect(defaultAgentPath([child, root])).toBe("/root");
    expect(defaultAgentPath([child])).toBe("/root/a");
    expect(defaultAgentPath([])).toBe("/root");
  });

  it("knows the unmanaged kinds", () => {
    expect(
      isUnmanagedKind([{ kind: "pi", title: "pi", unmanaged: true }], "pi"),
    ).toBe(true);
    expect(isUnmanagedKind([{ kind: "codex", title: "Codex" }], "codex")).toBe(
      false,
    );
    expect(isUnmanagedKind([], "pi")).toBe(false);
  });

  it("knows the closed states", () => {
    expect(isClosed("shutdown")).toBe(true);
    expect(isClosed("crashed")).toBe(true);
    expect(isClosed("running")).toBe(false);
  });

  it("formats durations", () => {
    expect(formatDuration(1_000)).toBe("1s");
    expect(formatDuration(90_000)).toBe("1m 30s");
    expect(formatDuration(3_600_000)).toBe("1h 0m");
  });
});
