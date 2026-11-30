/**
 * The reducers of the kernel (FR-K-2, S-5).
 *
 * These tests fold hand-written logs and check the state they produce: the
 * tree, the board, the accounting, the mailboxes, the pending queue, the
 * metadata and the legacy records an older log wrote.
 *
 * @file The reducers of the kernel.
 */
import { describe, expect, it } from "vitest";
import {
  addChannel,
  addSubscription,
  applyBoardEvent,
  applyLegacySummary,
  emptyBoard,
  hasBody,
  hasSource,
  isValidChannelName,
  removeSubscription,
  runtimeSummaryOf,
  storePost,
  subscriptionOf,
  type BoardPost,
} from "./board.js";
import {
  addDecision,
  applyDecisionEvent,
  emptyDecisions,
  nextDecisionId,
  removeDecision,
} from "./decisions.js";
import { isRecord, timeOf, type KernelEvent } from "./event.js";
import {
  activeTimeAt,
  addUsage,
  applyUsageEvent,
  beginTurnAt,
  beginWaitAt,
  contextOf,
  emptyUsage,
  endAllTurns,
  endTurnAt,
  endWaitAt,
  KERNEL_DEFAULT_LIMITS,
  readReportedUsage,
  recordUsage,
  setLimits,
  totalsOf,
  usageOf,
} from "./limits.js";
import {
  applyLegacyUnread,
  applyMailEvent,
  applyMailboxEvent,
  deliverMail,
  emptyMailboxes,
  mailboxOf,
  receiveMail,
  takeDeliveredMail,
  type MailItem,
} from "./mailbox.js";
import { apply, emptyKernelState, reduce } from "./reduce.js";
import { applySessionEvent, emptySessionState } from "./session.js";
import {
  addChild,
  addRoot,
  AGENT_STATUSES,
  aliveCountOf,
  ALIVE_STATUSES,
  applyTreeEvent,
  clearWorktree,
  descendantsOf,
  emptyTree,
  isAgentStatus,
  isValidTaskName,
  listOf,
  nextChildPath,
  removeWorktree,
  ROOT_PATH,
  setStatus,
  setWorktree,
} from "./tree.js";

/**
 * One event of a hand-written log.
 *
 * @param seq - The number of the event.
 * @param type - A name from the event registry.
 * @param data - What the event carries.
 * @param agent - The agent the event is about.
 * @param ts - When the event happened.
 * @returns The event with the given number and time.
 */
function event(
  seq: number,
  type: string,
  data: Record<string, unknown> = {},
  agent?: string,
  ts = new Date(Date.UTC(2026, 10, 29, 0, 0, seq)).toISOString(),
): KernelEvent {
  return { seq, ts, type, ...(agent === undefined ? {} : { agent }), data };
}

/**
 * One post of the board.
 *
 * @param id - The number of the post.
 * @returns A post with the given number.
 */
function post(id: number): BoardPost {
  return {
    id,
    channel: "general",
    thread: id,
    author: "/root",
    time: "now",
    body: `body ${id}`,
    mentions: [],
  };
}

/**
 * One piece of mail.
 *
 * @param id - The number of the piece.
 * @returns The piece of mail.
 */
function mail(id: number): MailItem {
  return {
    id,
    kind: "message",
    payload: { text: `mail ${id}` },
    at: "",
    atBoundary: false,
    wakes: false,
    read: false,
  };
}

describe("the event shape", () => {
  it("reads a time and falls back on an unreadable one", () => {
    expect(timeOf(event(1, "x"))).toBe(Date.parse("2026-11-29T00:00:01.000Z"));
    expect(timeOf(event(2, "x", {}, undefined, "not a time"))).toBe(0);
    expect(isRecord({})).toBe(true);
    expect(isRecord([])).toBe(false);
    expect(isRecord(null)).toBe(false);
  });
});

describe("the tree reducer", () => {
  it("builds roots and children, and refuses bad names and parents", () => {
    const state = emptyTree();
    const root = addRoot(state, "codex", "t0");
    expect(root.status).toBe("pending_init");
    expect(addChild(state, ROOT_PATH, "work", "codex", "t1").path).toBe(
      "/root/work",
    );
    expect(addChild(state, ROOT_PATH, "work", "codex", "t2").path).toBe(
      "/root/work_2",
    );
    expect(() => nextChildPath(state, "/root", "Bad")).toThrow("task name");
    expect(() => nextChildPath(state, "/nope", "ok")).toThrow("Unknown");
    expect(() => addChild(state, "/nope", "ok", "codex", "t")).toThrow(
      "Unknown",
    );
    expect(isValidTaskName("a_b9")).toBe(true);
    expect(isValidTaskName("A")).toBe(false);
    expect(isAgentStatus("running")).toBe(true);
    expect(isAgentStatus("nope")).toBe(false);
    expect(AGENT_STATUSES).toContain("shutdown");
    expect(ALIVE_STATUSES).toContain("errored");
    expect(listOf(state)).toHaveLength(3);
    expect(descendantsOf(state, ROOT_PATH).map((node) => node.path)).toEqual([
      "/root/work",
      "/root/work_2",
    ]);
    expect(aliveCountOf(state)).toBe(3);
    expect(descendantsOf(emptyTree(), ROOT_PATH)).toEqual([]);
  });

  it("changes a status and a worktree only of an agent it holds", () => {
    const state = emptyTree();
    expect(setStatus(state, "/none", "running")).toBeNull();
    expect(setWorktree(state, "/none", "b", "/x")).toBeNull();
    expect(clearWorktree(state, "/none")).toBeNull();
    addRoot(state, "codex", "t");
    setStatus(state, ROOT_PATH, "running");
    setWorktree(state, ROOT_PATH, "b", "/x");
    expect(state.nodes.get(ROOT_PATH)?.worktree).toEqual({
      branch: "b",
      path: "/x",
    });
    applyTreeEvent(
      state,
      event(
        1,
        "agent.worktree_changed",
        { branch: "b", path: "/x" },
        ROOT_PATH,
      ),
    );
    expect(state.worktrees).toEqual([{ branch: "b", path: "/x" }]);
    setWorktree(state, ROOT_PATH, "b2", "/x");
    expect(state.worktrees).toEqual([{ branch: "b", path: "/x" }]);
    clearWorktree(state, ROOT_PATH);
    expect(state.nodes.get(ROOT_PATH)?.worktree).toBeUndefined();
    removeWorktree(state, "/x");
    expect(state.worktrees).toEqual([]);
    removeWorktree(state, "/x");
  });

  it("adds a root from a spawn event and names a child from its path", () => {
    const state = emptyTree();
    applyTreeEvent(
      state,
      event(1, "agent.spawned", { kind: "codex" }, ROOT_PATH),
    );
    expect(state.nodes.get(ROOT_PATH)?.kind).toBe("codex");
    applyTreeEvent(state, event(2, "agent.spawned", {}, "/root/anonymous"));
    expect(state.nodes.get("/root/anonymous")?.name).toBe("anonymous");
  });

  it("folds spawn, status, worktree and session events", () => {
    const state = emptyTree();
    applyTreeEvent(state, event(1, "session.created", {}));
    expect(state.nodes.get(ROOT_PATH)?.kind).toBe("custom");
    applyTreeEvent(state, event(2, "session.created", {}));
    applyTreeEvent(
      state,
      event(
        3,
        "agent.spawned",
        { kind: "codex", name: "child" },
        "/root/child",
      ),
    );
    applyTreeEvent(state, event(4, "agent.spawned", {}, "/root/child"));
    applyTreeEvent(
      state,
      event(5, "agent.spawned", { kind: "codex" }, "noslash"),
    );
    applyTreeEvent(
      state,
      event(6, "agent.spawned", { kind: "codex" }, "/orphan/child2"),
    );
    applyTreeEvent(
      state,
      event(7, "agent.spawned", { kind: "codex" }, "/root/Bad Name"),
    );
    expect(state.nodes.get("/root/child2")?.parent).toBe(ROOT_PATH);
    expect(state.nodes.get("/root/Bad Name")).toBeUndefined();
    applyTreeEvent(
      state,
      event(8, "agent.status_changed", { status: 7 }, "/root/child"),
    );
    applyTreeEvent(
      state,
      event(9, "agent.status_changed", { status: "completed" }, "/root/child"),
    );
    expect(state.nodes.get("/root/child")?.status).toBe("completed");
    applyTreeEvent(
      state,
      event(10, "agent.status_changed", { status: "running" }),
    );
    applyTreeEvent(
      state,
      event(
        11,
        "agent.worktree_changed",
        { branch: 5, path: "/x" },
        "/root/child",
      ),
    );
    applyTreeEvent(
      state,
      event(
        12,
        "agent.worktree_changed",
        { branch: "b", path: "/x" },
        "/root/child",
      ),
    );
    expect(state.worktrees).toHaveLength(1);
    applyTreeEvent(
      state,
      event(
        13,
        "agent.worktree_changed",
        { branch: "b", path: "/x" },
        "/root/child",
      ),
    );
    applyTreeEvent(
      state,
      event(
        14,
        "agent.worktree_changed",
        { action: "discard", path: "/x", removed: true },
        "/root/child",
      ),
    );
    expect(state.nodes.get("/root/child")?.worktree).toBeUndefined();
    expect(state.worktrees).toEqual([]);
    applyTreeEvent(
      state,
      event(15, "agent.worktree_changed", { action: "remove" }, "/root/child"),
    );
    applyTreeEvent(
      state,
      event(16, "agent.worktree_changed", {}, "/root/child"),
    );
    applyTreeEvent(state, event(17, "agent.spawned", { kind: "codex" }));
    applyTreeEvent(
      state,
      event(18, "agent.status_changed", { status: "running" }),
    );
    applyTreeEvent(
      state,
      event(19, "session.state_changed", { state: "error" }),
    );
    expect(state.nodes.get(ROOT_PATH)?.status).toBe("errored");
    const other = emptyTree();
    applyTreeEvent(other, event(1, "session.state_changed", { state: "idle" }));
    applyTreeEvent(other, event(2, "session.created", {}));
    applyTreeEvent(other, event(3, "session.state_changed", { state: "idle" }));
    expect(other.nodes.get(ROOT_PATH)?.status).toBe("completed");
    applyTreeEvent(
      other,
      event(4, "agent.status_changed", { status: "pending_init" }, ROOT_PATH),
    );
    applyTreeEvent(
      other,
      event(5, "session.state_changed", { state: "error" }),
    );
    expect(other.nodes.get(ROOT_PATH)?.status).toBe("errored");
    applyTreeEvent(
      other,
      event(6, "agent.status_changed", { status: "running" }, ROOT_PATH),
    );
    applyTreeEvent(other, event(7, "session.state_changed", { state: "idle" }));
    expect(other.nodes.get(ROOT_PATH)?.status).toBe("running");
  });

  it("keeps a worktree record when the discard did not remove it", () => {
    const state = emptyTree();
    applyTreeEvent(state, event(1, "session.created", {}));
    applyTreeEvent(
      state,
      event(2, "agent.spawned", { name: "child" }, "/root/child"),
    );
    applyTreeEvent(
      state,
      event(
        3,
        "agent.worktree_changed",
        { branch: "b", path: "/x" },
        "/root/child",
      ),
    );
    expect(state.nodes.get("/root/child")?.worktree).toEqual({
      branch: "b",
      path: "/x",
    });
    expect(state.worktrees).toEqual([{ branch: "b", path: "/x" }]);
    // A refused discard leaves the directory, branch and changes in place.
    applyTreeEvent(
      state,
      event(
        4,
        "agent.worktree_changed",
        { action: "discard", branch: "b", path: "/x", removed: false },
        "/root/child",
      ),
    );
    expect(state.nodes.get("/root/child")?.worktree).toEqual({
      branch: "b",
      path: "/x",
    });
    expect(state.worktrees).toEqual([{ branch: "b", path: "/x" }]);
    // The legacy path writes no `removed` field, and also keeps the record.
    applyTreeEvent(
      state,
      event(
        5,
        "agent.worktree_changed",
        { action: "discard", branch: "b", path: "/x" },
        "/root/child",
      ),
    );
    expect(state.nodes.get("/root/child")?.worktree).toEqual({
      branch: "b",
      path: "/x",
    });
    expect(state.worktrees).toEqual([{ branch: "b", path: "/x" }]);
    // A discard git confirmed clears the node and the list.
    applyTreeEvent(
      state,
      event(
        6,
        "agent.worktree_changed",
        { action: "discard", branch: "b", path: "/x", removed: true },
        "/root/child",
      ),
    );
    expect(state.nodes.get("/root/child")?.worktree).toBeUndefined();
    expect(state.worktrees).toEqual([]);
  });
});

describe("the board reducer", () => {
  it("folds channels, posts, threads and subscriptions", () => {
    const state = emptyBoard();
    expect(isValidChannelName("team-1_x")).toBe(true);
    expect(isValidChannelName("Bad")).toBe(false);
    addChannel(state, "Bad", "t");
    expect(state.channels.size).toBe(0);
    addChannel(state, "general", "t");
    addChannel(state, "general", "t2");
    expect(state.channels.get("general")).toEqual({
      name: "general",
      createdAt: "t",
    });
    applyBoardEvent(state, event(1, "board.channel_created", { name: "Bad" }));
    applyBoardEvent(
      state,
      event(2, "board.channel_created", { name: "general", createdAt: "t" }),
    );
    applyBoardEvent(
      state,
      event(3, "board.channel_created", { name: "general", createdAt: "t2" }),
    );
    applyBoardEvent(
      state,
      event(4, "board.post_created", {
        post: 1,
        thread: 1,
        channel: "general",
        author: "/root",
        body: "hello",
        time: "t",
        mentions: ["/root/x", 7],
        system: false,
        sourceSeq: 4,
      }),
    );
    applyBoardEvent(
      state,
      event(5, "board.post_created", {
        post: 1,
        thread: 1,
        channel: "general",
        author: "/root",
        body: "again",
      }),
    );
    applyBoardEvent(
      state,
      event(6, "board.post_created", {
        post: 2,
        thread: 2,
        channel: "general",
      }),
    );
    applyBoardEvent(
      state,
      event(7, "board.post_created", {
        post: "x",
        thread: "y",
        channel: "new",
        author: "/root",
        body: "b",
      }),
    );
    applyBoardEvent(
      state,
      event(8, "board.post_created", {
        post: 3,
        thread: 3,
        channel: "other",
        author: "/root/agent",
        body: "b",
        system: true,
      }),
    );
    expect(state.posts.get(1)?.mentions).toEqual(["/root/x"]);
    expect(state.posts.get(1)?.sourceSeq).toBe(4);
    expect(state.posts.get(3)?.system).toBe(true);
    expect(state.posts.get(3)?.time).toBe("2026-11-29T00:00:08.000Z");
    expect(state.channels.get("other")?.createdAt).toBe(
      "2026-11-29T00:00:08.000Z",
    );
    expect(state.threads.get(1)?.posts).toEqual([1]);
    expect(state.counter).toBe(3);
    expect(subscriptionOf(state, "/root").threads.has(1)).toBe(true);
    expect(subscriptionOf(state, "/root/agent").threads.size).toBe(0);
    applyBoardEvent(
      state,
      event(9, "board.subscribed", { channel: "general", thread: 1 }, "/root"),
    );
    applyBoardEvent(
      state,
      event(10, "board.subscribed", { channel: "general" }),
    );
    applyBoardEvent(
      state,
      event(11, "board.unsubscribed", { channel: "general" }, "/root"),
    );
    applyBoardEvent(
      state,
      event(12, "board.unsubscribed", { thread: 9 }, "/root"),
    );
    applyBoardEvent(
      state,
      event(13, "board.unsubscribed", { channel: "general" }, "/ghost"),
    );
    expect(state.subscriptions.get("/root")?.channels.size).toBe(0);
    addSubscription(state, "/root", "general", 2);
    removeSubscription(state, "/ghost", "general", 2);
    expect(state.subscriptions.get("/root")?.threads.has(2)).toBe(true);
    storePost(state, post(4));
    expect(hasSource(state, 4)).toBe(true);
    expect(hasBody(state, "body 4")).toBe(true);
    expect(hasSource(state, 99)).toBe(false);
    expect(hasBody(state, "nothing")).toBe(false);
    applyBoardEvent(state, event(14, "agent.status_changed", {}, "/root"));
    applyBoardEvent(state, event(15, "board.post_created", {}));
  });

  it("folds the runtime summaries an older log recorded as events", () => {
    const state = emptyBoard();
    expect(runtimeSummaryOf(event(1, "x", { summary: "s" }))).toBe("s");
    expect(runtimeSummaryOf(event(1, "x", { text: "t" }))).toBe("t");
    expect(runtimeSummaryOf(event(1, "x", { message: "m" }))).toBe("m");
    expect(runtimeSummaryOf(event(1, "x", { summary: " " }))).toBeUndefined();
    applyLegacySummary(
      state,
      event(1, "board.post_created", { channel: "runtime" }),
    );
    applyLegacySummary(state, event(2, "agent.status_changed", {}));
    applyLegacySummary(
      state,
      event(3, "agent.status_changed", { channel: "runtime" }),
    );
    applyLegacySummary(
      state,
      event(4, "agent.status_changed", { channel: "runtime", summary: "done" }),
    );
    expect(state.posts.get(1)?.body).toBe("done");
    expect(state.counter).toBe(1);
    applyLegacySummary(
      state,
      event(5, "agent.status_changed", { channel: "runtime", summary: "done" }),
    );
    expect(state.posts.size).toBe(1);
    const again = emptyBoard();
    applyLegacySummary(
      again,
      event(
        1,
        "agent.status_changed",
        { channel: "runtime", summary: "x" },
        "/root",
        "t",
      ),
    );
    expect(again.channels.get("runtime")?.createdAt).toBe("t");
    applyLegacySummary(
      again,
      event(2, "agent.status_changed", {
        channel: "runtime",
        summary: "y",
        sourceSeq: 1,
      }),
    );
    expect(again.posts.size).toBe(2);
  });
});

describe("the accounting reducer", () => {
  it("counts usage, turns, waits and active time", () => {
    const state = emptyUsage();
    expect(usageOf(state, "/none")).toEqual({
      tokens: 0,
      cost: 0,
      reported: false,
    });
    expect(totalsOf(state)).toEqual({ tokens: 0, cost: 0, reported: false });
    setLimits(state, { concurrency: 1 });
    expect(state.limits.concurrency).toBe(1);
    expect(beginTurnAt(state, "/root", 100)).toBe(true);
    expect(beginTurnAt(state, "/child", 100)).toBe(false);
    endTurnAt(state, "/none", 100);
    expect(activeTimeAt(state, 250)).toBe(150);
    beginWaitAt(state, "/root", 250);
    expect(activeTimeAt(state, 300)).toBe(150);
    beginWaitAt(state, "/root", 300);
    endWaitAt(state, "/none", 300);
    endTurnAt(state, "/root", 400);
    expect(activeTimeAt(state, 500)).toBe(150);
    endWaitAt(state, "/root", 500);
    beginWaitAt(state, "/root", 500);
    endWaitAt(state, "/root", 600);
    state.running.add("/root");
    state.runningSince = null;
    beginWaitAt(state, "/root", 700);
    endWaitAt(state, "/root", 800);
    expect(state.runningSince).toBe(800);
    endTurnAt(state, "/root", 850);
    state.activeTimeMs = 100;
    state.running.add("/root");
    state.runningSince = 0;
    state.waiting.add("/x");
    expect(activeTimeAt(state, 1000)).toBe(100);
    state.waiting.clear();
    state.runningSince = null;
    expect(activeTimeAt(state, 1000)).toBe(100);
    state.running.add("/root");
    state.runningSince = 900;
    endAllTurns(state, 1000);
    expect(state.running.size).toBe(0);
    expect(state.activeTimeMs).toBe(200);
  });

  it("records cumulative usage defensively", () => {
    const state = emptyUsage();
    addUsage(state, "/root", 5, 0.1);
    expect(usageOf(state, "/root")).toEqual({
      tokens: 5,
      cost: 0.1,
      reported: true,
    });
    recordUsage(state, "/root", { used: 10, size: 100, cost: 0.3 });
    recordUsage(state, "/root", { used: 4, size: 10 });
    expect(usageOf(state, "/root")).toEqual({
      tokens: 19,
      cost: 0.4,
      reported: true,
    });
    expect(contextOf(state, "/root")).toEqual({ used: 4, size: 10 });
    expect(contextOf(state, "/none")).toBeNull();
    expect(readReportedUsage({ used: 1, size: 2 })).toEqual({
      used: 1,
      size: 2,
    });
    expect(readReportedUsage({})).toEqual({ used: 0, size: 0 });
    expect(KERNEL_DEFAULT_LIMITS.concurrency).toBe(4);
  });

  it("folds the accounting events", () => {
    const state = emptyUsage();
    expect(
      applyUsageEvent(
        state,
        event(1, "agent.usage", { used: 5, size: 10 }, "/root"),
      ),
    ).toBe(true);
    expect(applyUsageEvent(state, event(2, "agent.usage", {}, undefined))).toBe(
      true,
    );
    applyUsageEvent(state, event(3, "agent.turn_started", {}, "/root"));
    applyUsageEvent(state, event(4, "agent.turn_started", {}, undefined));
    applyUsageEvent(
      state,
      event(5, "permission.requested", { pending: true }, "/root"),
    );
    applyUsageEvent(
      state,
      event(6, "permission.requested", { pending: false }, "/root"),
    );
    applyUsageEvent(state, event(7, "permission.decided", {}, "/root"));
    applyUsageEvent(state, event(8, "permission.decided", {}, undefined));
    applyUsageEvent(
      state,
      event(9, "question.requested", { pending: true }, "/root"),
    );
    applyUsageEvent(state, event(10, "question.decided", {}, "/root"));
    applyUsageEvent(state, event(11, "agent.turn_ended", {}, "/root"));
    applyUsageEvent(state, event(12, "agent.turn_ended", {}, undefined));
    applyUsageEvent(
      state,
      event(13, "session.limits_changed", { limits: { depth: 3 } }),
    );
    applyUsageEvent(
      state,
      event(14, "session.limits_changed", { limits: null }),
    );
    applyUsageEvent(state, event(15, "daemon.started", {}));
    applyUsageEvent(state, event(16, "daemon.stopped", {}));
    applyUsageEvent(state, event(17, "agent.status_changed", {}));
    expect(state.limits.depth).toBe(3);
    expect(state.usage.has("/root")).toBe(true);
    expect(state.running.size).toBe(0);
    expect(state.waiting.size).toBe(0);
  });
});

describe("the mailbox reducer", () => {
  it("adds, delivers and restores mail", () => {
    const state = emptyMailboxes();
    receiveMail(state, "/root", mail(1));
    expect(mailboxOf(state, "/root").unread).toHaveLength(1);
    expect(mailboxOf(state, "/root").counter).toBe(1);
    deliverMail(state, "/none", [1]);
    deliverMail(state, "/root", [9]);
    expect(mailboxOf(state, "/root").unread).toHaveLength(1);
    deliverMail(state, "/root", [1]);
    expect(mailboxOf(state, "/root").unread).toHaveLength(0);
    expect(applyMailEvent(state, event(1, "agent.status_changed"))).toBe(false);
    expect(applyMailEvent(state, event(2, "mail.posted", {}))).toBe(true);
    expect(applyMailEvent(state, event(3, "mail.delivered", {}))).toBe(true);
  });

  it("folds posted and delivered events", () => {
    const state = emptyMailboxes();
    applyMailEvent(
      state,
      event(1, "mail.posted", {
        recipient: "/root",
        kind: "message",
        id: 2,
        payload: { text: "a" },
        atBoundary: true,
        wakes: true,
      }),
    );
    applyMailEvent(
      state,
      event(
        2,
        "mail.posted",
        {
          recipient: "/root",
          kind: "message",
        },
        "/root",
      ),
    );
    applyMailEvent(
      state,
      event(3, "mail.posted", { recipient: "/root", kind: "bogus" }),
    );
    applyMailEvent(state, event(4, "mail.posted", { kind: "message" }));
    const box = state.get("/root");
    expect(box?.counter).toBe(3);
    expect(box?.unread).toHaveLength(2);
    expect(box?.unread[0]).toMatchObject({
      id: 2,
      atBoundary: true,
      wakes: true,
    });
    expect(box?.unread[1]?.id).toBe(3);
    expect(box?.unread[1]?.at).toBe("2026-11-29T00:00:02.000Z");
    applyMailEvent(
      state,
      event(5, "mail.delivered", { recipient: "/root", mail: [{ id: 2 }, 7] }),
    );
    expect(state.get("/root")?.unread).toHaveLength(1);
    applyMailEvent(
      state,
      event(6, "mail.delivered", { recipient: "/ghost", mail: [{ id: 1 }] }),
    );
    applyMailEvent(
      state,
      event(7, "mail.delivered", { recipient: "/root", mail: "no" }),
    );
    applyMailEvent(state, event(8, "mail.delivered", {}));
    takeDeliveredMail(
      { unread: [], counter: 0 },
      event(9, "mail.delivered", {}),
    );
    expect(
      applyMailboxEvent(box as never, event(10, "agent.status_changed")),
    ).toBe(false);
    expect(
      applyMailboxEvent(
        box as never,
        event(11, "mail.posted", { kind: "task", id: 5, recipient: "/root" }),
      ),
    ).toBe(true);
    expect(
      applyMailboxEvent(
        box as never,
        event(12, "mail.delivered", { mail: [{ id: 5 }] }),
      ),
    ).toBe(true);
    expect(box?.unread.map((item) => item.id)).toEqual([3]);
  });

  it("folds a legacy unread record", () => {
    const state = emptyMailboxes();
    applyLegacyUnread(state, event(1, "agent.status_changed", {}, "/root"));
    applyLegacyUnread(state, event(2, "mailbox.unread", { kind: 7 }, "/root"));
    applyLegacyUnread(
      state,
      event(3, "mailbox.unread", { kind: "message" }, "/root"),
    );
    applyLegacyUnread(
      state,
      event(
        4,
        "mailbox.unread",
        {
          kind: "message",
          id: 3,
          payload: { text: "kept" },
          at: "then",
        },
        "/root",
      ),
    );
    const box = state.get("/root");
    expect(box?.unread.map((item) => item.id)).toEqual([0, 3]);
    expect(box?.unread[0]?.at).toBe("");
    expect(box?.unread[1]?.payload).toEqual({ text: "kept" });
    expect(box?.counter).toBe(3);
  });
});

describe("the pending reducer", () => {
  it("queues only the requests that waited and takes them out", () => {
    const state = emptyDecisions();
    expect(nextDecisionId(state)).toBe(1);
    addDecision(state, {
      id: 1,
      sessionId: "s",
      agentPath: "/root",
      kind: "permission",
      title: "t",
      description: "d",
      context: null,
      at: "now",
    });
    expect(nextDecisionId(state)).toBe(2);
    expect(removeDecision(state, 9)).toBeNull();
    expect(removeDecision(state, 1)?.id).toBe(1);
    expect(applyDecisionEvent(state, event(1, "agent.status_changed"))).toBe(
      false,
    );
    expect(
      applyDecisionEvent(
        state,
        event(2, "permission.requested", { pending: false }, "/root"),
      ),
    ).toBe(true);
    applyDecisionEvent(
      state,
      event(
        3,
        "permission.requested",
        { pending: true, pendingId: 2 },
        "/root",
      ),
    );
    expect(state.items.size).toBe(1);
    applyDecisionEvent(
      state,
      event(
        4,
        "permission.requested",
        {
          pending: true,
          pendingId: 2,
          title: "run",
          description: "d",
          context: { command: "ls" },
          options: { verbatim: [] },
          rule: "ask",
        },
        "/root",
      ),
    );
    expect(state.items.get(2)).toMatchObject({
      kind: "permission",
      rule: "ask",
    });
    applyDecisionEvent(
      state,
      event(
        5,
        "question.requested",
        {
          pending: true,
          pendingId: 3,
          fields: { a: 1 },
        },
        "/root",
      ),
    );
    expect(state.items.get(3)).toMatchObject({ kind: "question" });
    applyDecisionEvent(
      state,
      event(6, "permission.requested", { pending: true, pendingId: 4 }),
    );
    applyDecisionEvent(
      state,
      event(7, "question.requested", { pending: true, pendingId: 5 }, "/root"),
    );
    expect(state.items.get(5)?.description).toBe(
      "The agent /root asks: The agent asked a question.",
    );
    expect(state.items.get(5)?.title).toBe("The agent asked a question.");
    applyDecisionEvent(state, event(8, "permission.decided", {}, "/root"));
    applyDecisionEvent(
      state,
      event(9, "permission.decided", { requestId: 2 }, "/root"),
    );
    applyDecisionEvent(
      state,
      event(10, "question.decided", { requestId: 3 }, "/root"),
    );
    expect(state.items.has(2)).toBe(false);
    expect(state.items.has(3)).toBe(false);
    expect(state.items.has(5)).toBe(true);
  });
});

describe("the metadata reducer", () => {
  it("folds creation, state, limits, pause, marks and the daemon", () => {
    const state = emptySessionState();
    applySessionEvent(state, event(1, "agent.status_changed"));
    applySessionEvent(
      state,
      event(2, "session.created", {
        title: "T",
        agentKind: "codex",
        workspace: "/w",
        gitRepository: true,
        branch: "main",
        limits: { depth: 2 },
        unmanaged: true,
        unmanagedReason: "why",
      }),
    );
    expect(state).toMatchObject({
      title: "T",
      agentKind: "codex",
      workspace: "/w",
      gitRepository: true,
      branch: "main",
      unmanaged: true,
      unmanagedReason: "why",
    });
    expect(state.limits.depth).toBe(2);
    const bare = emptySessionState();
    applySessionEvent(
      bare,
      event(1, "session.created", { title: "x", branch: "b" }),
    );
    expect(bare.title).toBe("x");
    applySessionEvent(bare, event(2, "session.created", {}));
    expect(bare.title).toBe("");
    expect(bare.branch).toBeUndefined();
    applySessionEvent(bare, event(3, "session.created", { branch: "b" }));
    applySessionEvent(bare, event(4, "session.created", { limits: "no" }));
    applySessionEvent(bare, event(5, "session.created", { unmanaged: true }));
    expect(bare.unmanaged).toBe(true);
    applySessionEvent(
      bare,
      event(6, "session.created", { unmanaged: true, unmanagedReason: 7 }),
    );
    applySessionEvent(
      bare,
      event(7, "session.state_changed", { state: "idle" }),
    );
    expect(bare.state).toBe("idle");
    applySessionEvent(
      bare,
      event(8, "session.state_changed", { state: "error", error: "bad" }),
    );
    expect(bare.error).toBe("bad");
    applySessionEvent(bare, event(9, "session.state_changed", {}));
    applySessionEvent(
      bare,
      event(10, "session.limits_changed", { limits: { depth: 4 } }),
    );
    expect(bare.limits.depth).toBe(4);
    applySessionEvent(bare, event(11, "session.limits_changed", { limits: 7 }));
    applySessionEvent(
      bare,
      event(12, "session.paused", { reason: "tokens", summary: "s" }),
    );
    expect(bare.paused?.reason).toBe("tokens");
    applySessionEvent(bare, event(13, "session.paused", {}));
    expect(bare.paused?.reason).toBe("unknown");
    applySessionEvent(bare, event(14, "session.resumed", {}));
    expect(bare.paused).toBeUndefined();
    applySessionEvent(bare, event(15, "agent.unmanaged", { reason: "r" }));
    expect(bare.unmanagedReason).toBe("r");
    applySessionEvent(bare, event(16, "agent.unmanaged", {}));
    applySessionEvent(bare, event(17, "agent.resumed", { mode: "fresh" }));
    expect(bare.resumeMode).toBe("fresh");
    expect(bare.interrupted).toBe(false);
    applySessionEvent(bare, event(18, "agent.resumed", {}));
    applySessionEvent(bare, event(19, "daemon.started", {}));
    expect(bare.interrupted).toBe(false);
    applySessionEvent(bare, event(20, "daemon.started", { recovered: true }));
    expect(bare.interrupted).toBe(true);
    applySessionEvent(bare, event(21, "daemon.stopped", {}));
    expect(bare.interruptedAt).toBe("2026-11-29T00:00:21.000Z");
  });
});

describe("the reducer of a whole log", () => {
  it("folds every subdomain and the legacy records", () => {
    const state = emptyKernelState();
    apply(
      state,
      event(1, "session.created", { agentKind: "codex", limits: {} }),
    );
    for (const type of [
      "agent.spawned",
      "agent.status_changed",
      "agent.worktree_changed",
      "board.channel_created",
      "board.post_created",
      "board.subscribed",
      "board.unsubscribed",
      "agent.usage",
      "agent.turn_started",
      "agent.turn_ended",
      "permission.requested",
      "permission.decided",
      "question.requested",
      "question.decided",
      "mail.posted",
      "mail.delivered",
      "session.created",
      "session.state_changed",
      "session.limits_changed",
      "session.paused",
      "session.resumed",
      "agent.unmanaged",
      "agent.resumed",
      "daemon.started",
      "daemon.stopped",
      "mailbox.unread",
      "runtime.effect_failed",
    ]) {
      apply(state, event(2, type));
    }
    const folded = reduce([
      event(1, "session.created", { agentKind: "codex" }),
      event(2, "agent.spawned", { kind: "codex" }, "/root"),
      event(3, "mail.posted", { recipient: "/root", kind: "message" }, "/root"),
      event(4, "mailbox.unread", { kind: "message", id: 9 }, "/root"),
      event(5, "agent.status_changed", {
        channel: "runtime",
        summary: "summary",
      }),
      event(6, "mailbox.unread", { kind: "message", id: 4 }, "/other"),
    ]);
    expect(folded.mailboxes.get("/root")?.unread).toHaveLength(1);
    expect(folded.mailboxes.get("/root")?.unread[0]?.id).toBe(1);
    expect(folded.mailboxes.get("/other")?.unread[0]?.id).toBe(4);
    expect(folded.board.posts.size).toBe(1);
    expect(folded.tree.nodes.has(ROOT_PATH)).toBe(true);
    const fallback = reduce([
      event(1, "mail.posted", { kind: "message" }, "/root"),
    ]);
    expect(fallback.mailboxes.get("/root")?.unread).toHaveLength(1);
  });
});

describe("the reducer of a failed effect", () => {
  it("ignores runtime.effect_failed without changing the state", () => {
    const before = reduce([
      event(1, "session.created", { agentKind: "codex" }),
    ]);
    const after = reduce([
      event(1, "session.created", { agentKind: "codex" }),
      event(
        2,
        "runtime.effect_failed",
        { effect: "cancel", target: "/root", reason: "refused" },
        "/root",
      ),
    ]);
    expect(after).toEqual(before);
  });
});
