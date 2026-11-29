import { describe, expect, it } from "vitest";
import { matchPermissionOptions } from "./acp/adapter.js";
import { DecisionQueue, pendingOptions } from "./decisions.js";

const CODEX_OPTIONS = [
  { optionId: "allow_once", name: "Allow", kind: "allow_once" },
  {
    optionId: "allow_session",
    name: "Allow for this session",
    kind: "allow_always",
  },
  { optionId: "allow_always", name: "Always allow", kind: "allow_always" },
  { optionId: "cancel", name: "Cancel", kind: "reject_once" },
];

describe("the pending items", () => {
  it("carries every field the specification lists", () => {
    const queue = new DecisionQueue();
    const item = queue.add(
      {
        sessionId: "s-1",
        agentPath: "/root",
        kind: "permission",
        title: "Run a command",
        description: "The agent wants to run ls",
        context: { command: "ls" },
        options: pendingOptions(CODEX_OPTIONS, matchPermissionOptions),
      },
      () => undefined,
    );
    expect(item.id).toBe(1);
    expect(item.sessionId).toBe("s-1");
    expect(item.agentPath).toBe("/root");
    expect(item.kind).toBe("permission");
    expect(item.title).toBe("Run a command");
    expect(item.description).toBe("The agent wants to run ls");
    expect(item.context).toEqual({ command: "ls" });
    expect(item.at).toBeTruthy();
  });

  it("offers only allow once and reject", () => {
    const options = pendingOptions(CODEX_OPTIONS, matchPermissionOptions);
    expect(options.allowOnce?.optionId).toBe("allow_once");
    expect(options.reject?.optionId).toBe("cancel");
    expect(options.verbatim).toEqual([]);
  });

  it("lists the agent's own options when it cannot recognise them", () => {
    const options = pendingOptions(
      [{ optionId: "x", name: "X", kind: "unknown" }],
      matchPermissionOptions,
    );
    expect(options.verbatim).toHaveLength(1);
    expect(options.allowOnce).toBeUndefined();
  });

  it("carries the fields of a question", () => {
    const queue = new DecisionQueue();
    const item = queue.add(
      {
        sessionId: "s-1",
        agentPath: "/root",
        kind: "question",
        title: "Which cache?",
        description: "The agent asks",
        context: null,
        fields: { cache: "string" },
      },
      () => undefined,
    );
    expect(item.kind).toBe("question");
    expect(item.fields).toEqual({ cache: "string" });
  });

  it("has no timeout", () => {
    const queue = new DecisionQueue();
    queue.add(
      {
        sessionId: "s-1",
        agentPath: "/root",
        kind: "question",
        title: "t",
        description: "d",
        context: null,
      },
      () => undefined,
    );
    expect(queue.size).toBe(1);
  });

  it("answers an item and takes it out of the queue", () => {
    const queue = new DecisionQueue();
    const item = queue.add(
      {
        sessionId: "s-1",
        agentPath: "/root",
        kind: "question",
        title: "t",
        description: "d",
        context: null,
      },
      () => undefined,
    );
    expect(queue.answer(item.id)?.id).toBe(item.id);
    expect(queue.size).toBe(0);
    expect(queue.answer(item.id)).toBeNull();
  });

  it("takes every item of an agent out of the queue", () => {
    const queue = new DecisionQueue();
    queue.add(
      {
        sessionId: "s-1",
        agentPath: "/root/child",
        kind: "question",
        title: "t",
        description: "d",
        context: null,
      },
      () => undefined,
    );
    queue.add(
      {
        sessionId: "s-1",
        agentPath: "/root",
        kind: "question",
        title: "t",
        description: "d",
        context: null,
      },
      () => undefined,
    );
    expect(queue.answerAllOf("/root/child")).toHaveLength(1);
    expect(queue.size).toBe(1);
  });

  it("looks an item up", () => {
    const queue = new DecisionQueue();
    queue.add(
      {
        sessionId: "s-1",
        agentPath: "/root",
        kind: "question",
        title: "t",
        description: "d",
        context: null,
      },
      () => undefined,
    );
    expect(queue.get(1)?.title).toBe("t");
    expect(queue.get(9)).toBeNull();
    expect(queue.list()).toHaveLength(1);
  });
});

describe("the edges of the pending options", () => {
  it("leaves out an option the request does not carry", () => {
    const options = pendingOptions(
      [{ optionId: "x", name: "X", kind: "allow_once" }],
      () => ({ allowOnce: "missing-allow", reject: "missing-reject" }),
    );
    expect(options).toEqual({ verbatim: [] });
  });

  it("settles every item when the session stops", () => {
    const queue = new DecisionQueue();
    const settled: string[] = [];
    queue.add(
      {
        sessionId: "s-1",
        agentPath: "/root",
        kind: "question",
        title: "t",
        description: "d",
        context: null,
      },
      (answer) => settled.push(answer.option ?? "cancelled"),
    );
    queue.add(
      {
        sessionId: "s-1",
        agentPath: "/root/child",
        kind: "permission",
        title: "t",
        description: "d",
        context: null,
      },
      (answer) => settled.push(answer.option ?? "cancelled"),
    );
    expect(queue.answerAll({})).toHaveLength(2);
    expect(queue.size).toBe(0);
    expect(settled).toEqual(["cancelled", "cancelled"]);
  });
});

describe("a folded item without a callback", () => {
  it("settles with a no-op so the caller can still answer it", () => {
    const item = {
      id: 4,
      sessionId: "s-1",
      agentPath: "/root",
      kind: "permission" as const,
      title: "t",
      description: "d",
      context: null,
      at: "now",
    };
    const queue = new DecisionQueue(undefined, {
      items: new Map([[4, item]]),
      counter: 4,
    });
    const listed = queue.list()[0];
    expect(listed?.id).toBe(4);
    expect(() => listed?.settle({})).not.toThrow();
    expect(() => queue.get(4)?.settle({})).not.toThrow();
  });
});
