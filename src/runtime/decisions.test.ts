import { describe, expect, it } from "vitest";
import { matchPermissionOptions } from "./acp/adapter.js";
import {
  applyDecisionEvent,
  emptyDecisions,
  type DecisionsState,
} from "./kernel/decisions.js";
import type { KernelEvent } from "./kernel/event.js";
import {
  DecisionQueue,
  pendingOptions,
  type PendingAnswer,
} from "./decisions.js";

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

/** The time of every event in this file. */
const TS = "2026-01-01T00:00:00.000Z";

/**
 * A request event that waited.
 *
 * @param seq - The number of the event, which is also its queue number.
 * @param agentPath - The agent that asked.
 * @param type - The kind of request.
 * @param data - The fields the request carries.
 * @returns The event.
 */
function request(
  seq: number,
  agentPath: string,
  type: "permission.requested" | "question.requested",
  data: Record<string, unknown>,
): KernelEvent {
  return {
    seq,
    ts: TS,
    type,
    agent: agentPath,
    data: { sessionId: "s-1", pending: true, pendingId: seq, ...data },
  };
}

/**
 * A queue whose state is the fold of the given request events.
 *
 * @param events - The requests to fold.
 * @returns The queue and the state it reads.
 */
function queueOf(events: readonly KernelEvent[]): {
  queue: DecisionQueue;
  state: DecisionsState;
} {
  const state = emptyDecisions();
  for (const event of events) applyDecisionEvent(state, event);
  return { queue: new DecisionQueue(undefined, state), state };
}

/**
 * A decision event for an item.
 *
 * @param seq - The number of the event.
 * @param agentPath - The agent that asked.
 * @param id - The number of the item.
 * @param type - The kind of decision.
 * @returns The event.
 */
function decision(
  seq: number,
  agentPath: string,
  id: number,
  type: "permission.decided" | "question.decided",
): KernelEvent {
  return {
    seq,
    ts: TS,
    type,
    agent: agentPath,
    data:
      type === "permission.decided"
        ? { requestId: id, option: "allow_once", decidedBy: "user" }
        : { requestId: id, action: "accept", decidedBy: "user" },
  };
}

describe("the pending items", () => {
  it("carries every field the specification lists", () => {
    const { queue } = queueOf([
      request(1, "/root", "permission.requested", {
        title: "Run a command",
        kind: "execute",
        description: "The agent wants to run ls",
        context: { command: "ls" },
        options: pendingOptions(CODEX_OPTIONS, matchPermissionOptions),
      }),
    ]);
    const item = queue.get(1);
    expect(item?.id).toBe(1);
    expect(item?.sessionId).toBe("s-1");
    expect(item?.agentPath).toBe("/root");
    expect(item?.kind).toBe("permission");
    expect(item?.title).toBe("Run a command");
    expect(item?.description).toBe("The agent wants to run ls");
    expect(item?.context).toEqual({ command: "ls" });
    expect(item?.at).toBeTruthy();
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
    const { queue } = queueOf([
      request(1, "/root", "question.requested", {
        message: "Which cache?",
        mode: "form",
        title: "Which cache?",
        description: "The agent asks",
        fields: { cache: "string" },
      }),
    ]);
    const item = queue.get(1);
    expect(item?.kind).toBe("question");
    expect(item?.fields).toEqual({ cache: "string" });
  });

  it("has no timeout", () => {
    const { queue } = queueOf([
      request(1, "/root", "question.requested", {
        message: "t",
        mode: "form",
        title: "t",
        description: "d",
      }),
    ]);
    expect(queue.size).toBe(1);
  });

  it("answers an item and takes it out of the queue", () => {
    const { queue, state } = queueOf([
      request(1, "/root", "question.requested", {
        message: "t",
        mode: "form",
        title: "t",
        description: "d",
      }),
    ]);
    queue.hold(1, () =>
      applyDecisionEvent(state, decision(2, "/root", 1, "question.decided")),
    );
    expect(queue.get(1)?.id).toBe(1);
    queue.takeSettler(1)?.({});
    expect(queue.size).toBe(0);
    expect(queue.get(1)).toBeNull();
  });

  it("takes every item of an agent out of the queue", () => {
    const { queue, state } = queueOf([
      request(1, "/root/child", "question.requested", {
        message: "t",
        mode: "form",
        title: "t",
        description: "d",
      }),
      request(2, "/root", "question.requested", {
        message: "t",
        mode: "form",
        title: "t",
        description: "d",
      }),
    ]);
    applyDecisionEvent(
      state,
      decision(3, "/root/child", 1, "question.decided"),
    );
    expect(queue.size).toBe(1);
    expect(queue.get(2)?.agentPath).toBe("/root");
  });

  it("looks an item up", () => {
    const { queue } = queueOf([
      request(1, "/root", "question.requested", {
        message: "t",
        mode: "form",
        title: "t",
        description: "d",
      }),
    ]);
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
    const { queue, state } = queueOf([
      request(1, "/root", "question.requested", {
        message: "t",
        mode: "form",
        title: "t",
        description: "d",
      }),
      request(2, "/root/child", "permission.requested", {
        title: "t",
        kind: "execute",
        description: "d",
      }),
    ]);
    const settled: string[] = [];
    const settle = (answer: PendingAnswer): void => {
      settled.push(answer.option ?? "cancelled");
    };
    queue.hold(1, (answer) => {
      settle(answer);
      applyDecisionEvent(state, decision(3, "/root", 1, "question.decided"));
    });
    queue.hold(2, (answer) => {
      settle(answer);
      applyDecisionEvent(
        state,
        decision(4, "/root/child", 2, "permission.decided"),
      );
    });
    for (const item of queue.list()) queue.takeSettler(item.id)?.({});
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
