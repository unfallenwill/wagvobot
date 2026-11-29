import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findAgentTool, type AgentToolContext } from "./agent-tools.js";
import {
  Board,
  BoardError,
  DEFAULT_CHANNELS,
  MAX_POST_BYTES,
  PREVIEW_LENGTH,
  composePost,
  notifiedOf,
  postEventData,
  previewOf,
} from "./board.js";
import {
  applyBoardEvent,
  emptyBoard,
  rebuildBoardState,
  type BoardState,
} from "./kernel/board.js";
import { matchPermissionOptions } from "./acp/adapter.js";
import { EventLog, type EventRecord } from "./events.js";
import { recoverState } from "./recovery.js";
import { SessionManager } from "./session.js";
import { createRuntimeState } from "./state.js";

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
  const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-board-"));
  directories.push(directory);
  return directory;
}

/**
 * A session whose root has one child.
 *
 * @returns The session and the tool context of its root.
 */
async function sessionWithChild(): Promise<{
  session: Awaited<ReturnType<SessionManager["create"]>>;
  context: AgentToolContext;
  child: string;
}> {
  const manager = new SessionManager({ configDir: scratch() });
  const session = await manager.create({
    agentKind: "codex",
    workspace: os.tmpdir(),
  });
  session.apply(
    session.log.append("agent.spawned", "/root/child", {
      kind: "codex",
      name: "child",
    }),
  );
  return {
    session,
    context: {
      identity: { sessionId: session.id, agentPath: "/root" },
      session,
      matchPermission: matchPermissionOptions,
    },
    child: "/root/child",
  };
}

/**
 * Calls one agent tool, which the table is known to hold.
 *
 * @param name - The name of the tool.
 * @param args - The arguments of the call.
 * @param context - The identity and the session of the caller.
 * @returns The answer of the tool.
 */
async function agentCall(
  name: string,
  args: Record<string, unknown>,
  context: AgentToolContext,
) {
  const tool = findAgentTool(name);
  if (!tool) throw new Error(`The tool ${name} is not there.`);
  return tool.call(args, context);
}

describe("the default channels", () => {
  it("gives every new session general and runtime and records them", async () => {
    const manager = new SessionManager({ configDir: scratch() });
    const session = await manager.create({
      agentKind: "codex",
      workspace: os.tmpdir(),
    });
    const names = session.board.listChannels().items.map((entry) => entry.name);
    expect(names).toEqual([...DEFAULT_CHANNELS]);
    const created = session.log
      .readAll()
      .filter((event) => event.type === "board.channel_created");
    expect(created).toHaveLength(DEFAULT_CHANNELS.length);
    expect(created.every((event) => event.data.default === true)).toBe(true);
  });
});

describe("creating a channel", () => {
  it("adds the channel and records an event", async () => {
    const { session } = await sessionWithChild();
    const created = session.createBoardChannel("design", "/root");
    expect(created.name).toBe("design");
    expect(
      session.board.listChannels().items.map((entry) => entry.name),
    ).toContain("design");
    const event = session.log
      .readAll()
      .find(
        (entry) =>
          entry.type === "board.channel_created" &&
          entry.data.name === "design",
      );
    expect(event?.agent).toBe("/root");
  });

  it("refuses a duplicate and an invalid name", async () => {
    const { session } = await sessionWithChild();
    session.createBoardChannel("design", "/root");
    expect(() => session.createBoardChannel("design", "/root")).toThrow(
      BoardError,
    );
    expect(() => session.createBoardChannel("Bad Name", "/root")).toThrow(
      BoardError,
    );
  });
});

describe("posting and reading", () => {
  it("writes a thread with the fields of FR-B-1", async () => {
    const { session } = await sessionWithChild();
    const outcome = session.postToBoard({
      author: "/root",
      channel: "general",
      body: "the first thread",
    });
    const post = outcome.post;
    expect(post.id).toBeGreaterThan(0);
    expect(post.channel).toBe("general");
    expect(post.thread).toBe(post.id);
    expect(post.author).toBe("/root");
    expect(post.time).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(post.body).toBe("the first thread");
    const event = session.log
      .readAll()
      .find(
        (entry) =>
          entry.type === "board.post_created" &&
          entry.data.body === "the first thread",
      );
    expect(event?.data.body).toBe("the first thread");
  });

  it("turns a reply into a post of the same thread", async () => {
    const { session } = await sessionWithChild();
    const root = session.postToBoard({
      author: "/root",
      channel: "general",
      body: "the root",
    }).post;
    const reply = session.postToBoard({
      author: "/root/child",
      thread: root.id,
      body: "the reply",
    }).post;
    expect(reply.thread).toBe(root.id);
    expect(reply.channel).toBe("general");
    const thread = session.board.readThread(root.id);
    expect(thread.replyCount).toBe(1);
    expect(thread.posts.map((post) => post.id)).toEqual([root.id, reply.id]);
  });

  it("refuses an unknown channel, an unknown thread and an empty body", async () => {
    const { session } = await sessionWithChild();
    expect(() =>
      session.postToBoard({ author: "/root", channel: "nowhere", body: "x" }),
    ).toThrow(BoardError);
    expect(() =>
      session.postToBoard({ author: "/root", thread: 99, body: "x" }),
    ).toThrow(BoardError);
    expect(() =>
      session.postToBoard({ author: "/root", channel: "general", body: "  " }),
    ).toThrow(BoardError);
  });

  it("keeps the whole body for a single read and a preview for the lists", async () => {
    const { session } = await sessionWithChild();
    const body = "x".repeat(PREVIEW_LENGTH + 50);
    const post = session.postToBoard({
      author: "user",
      channel: "general",
      body,
    }).post;
    const summary = session.board.listThreads("general").items[0];
    expect(summary.preview).toBe(previewOf(body));
    expect(summary.preview.length).toBe(PREVIEW_LENGTH + 1);
    expect(session.board.readPost(post.id).body).toBe(body);
  });

  it("lists threads with their reply count and last post", async () => {
    const { session } = await sessionWithChild();
    const root = session.postToBoard({
      author: "/root",
      channel: "general",
      body: "root",
    }).post;
    session.postToBoard({ author: "/root/child", thread: root.id, body: "a" });
    session.postToBoard({ author: "/root/child", thread: root.id, body: "b" });
    const summary = session.board.listThreads("general").items[0];
    expect(summary.id).toBe(root.id);
    expect(summary.author).toBe("/root");
    expect(summary.replyCount).toBe(2);
    expect(summary.preview).toBe("root");
  });
});

describe("pagination and search", () => {
  it("returns 20 items by default and a cursor for the rest", async () => {
    const { session } = await sessionWithChild();
    for (let index = 0; index < 25; index += 1) {
      session.postToBoard({
        author: "user",
        channel: "general",
        body: `thread ${index}`,
      });
    }
    const first = session.board.listThreads("general");
    expect(first.items).toHaveLength(20);
    expect(first.nextCursor).toBe("20");
    const second = session.board.listThreads("general", first.nextCursor);
    expect(second.items).toHaveLength(5);
    expect(second.nextCursor).toBeUndefined();
  });

  it("pages a thread's posts", async () => {
    const { session } = await sessionWithChild();
    const root = session.postToBoard({
      author: "/root",
      channel: "general",
      body: "root",
    }).post;
    for (let index = 0; index < 4; index += 1) {
      session.postToBoard({
        author: "/root/child",
        thread: root.id,
        body: `reply ${index}`,
      });
    }
    const first = session.board.readThread(root.id, undefined, 3);
    expect(first.posts).toHaveLength(3);
    expect(first.nextCursor).toBe("3");
    const rest = session.board.readThread(root.id, first.nextCursor, 3);
    expect(rest.posts).toHaveLength(2);
    expect(first.replyCount).toBe(4);
  });

  it("refuses a cursor and a page size it did not hand out", async () => {
    const { session } = await sessionWithChild();
    expect(() => session.board.listChannels("nonsense")).toThrow(BoardError);
    expect(() => session.board.listChannels(undefined, 0)).toThrow(BoardError);
    expect(() => session.board.listChannels(undefined, 101)).toThrow(
      BoardError,
    );
  });

  it("searches the bodies without case, the newest first", async () => {
    const { session } = await sessionWithChild();
    const first = session.postToBoard({
      author: "user",
      channel: "general",
      body: "The Release Notes",
    }).post;
    session.postToBoard({
      author: "user",
      channel: "general",
      body: "something else",
    });
    const found = session.board.search("release");
    expect(found.items.map((post) => post.id)).toEqual([first.id]);
    expect(found.items[0]?.preview).toBe("The Release Notes");
    expect(() => session.board.search("  ")).toThrow(BoardError);
  });
});

describe("subscriptions and mentions", () => {
  it("notifies a channel subscriber about a new thread, without waking it", async () => {
    const { session, child } = await sessionWithChild();
    session.subscribeBoard(child, { channel: "general" });
    const created = session.postToBoard({
      author: "user",
      channel: "general",
      body: "a new thread",
    }).post;
    const mail = session.mailbox(child).peek();
    expect(mail).toHaveLength(1);
    expect(mail[0]?.kind).toBe("board");
    expect(mail[0]?.wakes).toBe(false);
    expect((mail[0]?.payload as { thread?: number } | undefined)?.thread).toBe(
      created.id,
    );
  });

  it("notifies a thread subscriber about a reply and not about another thread", async () => {
    const { session, child } = await sessionWithChild();
    const root = session.postToBoard({
      author: "/root",
      channel: "general",
      body: "root",
    }).post;
    session.subscribeBoard(child, { thread: root.id });
    session.postToBoard({
      author: "/root",
      channel: "general",
      body: "another thread",
    });
    expect(session.mailbox(child).unreadCount).toBe(0);
    session.postToBoard({
      author: "/root",
      thread: root.id,
      body: "the reply",
    });
    const mail = session.mailbox(child).peek();
    expect(mail).toHaveLength(1);
    expect(mail[0]?.kind).toBe("board");
    expect(
      (mail[0]?.payload as { post?: number } | undefined)?.post,
    ).toBeGreaterThan(root.id);
  });

  it("subscribes the author of a post to its thread", async () => {
    const { session } = await sessionWithChild();
    const root = session.postToBoard({
      author: "/root/child",
      channel: "general",
      body: "mine",
    }).post;
    expect(session.board.subscriptionsOf("/root/child").threads).toContain(
      root.id,
    );
  });

  it("notifies a mentioned agent once and never the author", async () => {
    const { session, child } = await sessionWithChild();
    const root = session.postToBoard({
      author: "/root",
      channel: "general",
      body: "root",
    }).post;
    const outcome = session.postToBoard({
      author: "/root",
      thread: root.id,
      body: "look here",
      mentions: [child, child],
    });
    expect(outcome.notified).toEqual([child]);
    expect(session.mailbox(child).unreadCount).toBe(1);
    expect(session.mailbox("/root").unreadCount).toBe(0);
  });

  it("refuses a mention of an agent that is not in the tree", async () => {
    const { session } = await sessionWithChild();
    expect(() =>
      session.postToBoard({
        author: "/root",
        channel: "general",
        body: "hello",
        mentions: ["/root/ghost"],
      }),
    ).toThrow(BoardError);
  });

  it("refuses a subscription to a target it does not have", async () => {
    const { session, child } = await sessionWithChild();
    expect(() => session.subscribeBoard(child, { channel: "nowhere" })).toThrow(
      BoardError,
    );
    expect(() => session.subscribeBoard(child, { thread: 999 })).toThrow(
      BoardError,
    );
    expect(() => session.subscribeBoard(child, {})).toThrow(BoardError);
    expect(() => session.unsubscribeBoard(child, {})).toThrow(BoardError);
  });

  it("unsubscribes again", async () => {
    const { session, child } = await sessionWithChild();
    const root = session.postToBoard({
      author: "/root",
      channel: "general",
      body: "root",
    }).post;
    session.subscribeBoard(child, { channel: "general", thread: root.id });
    const left = session.unsubscribeBoard(child, {
      channel: "general",
      thread: root.id,
    });
    expect(left.channels).toEqual([]);
    expect(left.threads).toEqual([]);
  });
});

describe("the runtime channel", () => {
  it("posts a spawn summary", async () => {
    const { session, child } = await sessionWithChild();
    const spawned = await session.spawn("/root", "worker", "do it");
    expect("path" in spawned).toBe(true);
    const threads = session.board.listThreads("runtime").items;
    expect(
      threads.some(
        (thread) =>
          thread.preview.includes("spawned") &&
          thread.preview.includes("/root/worker"),
      ),
    ).toBe(true);
    void child;
  });

  it("posts the pause of the budget", async () => {
    const { session } = await sessionWithChild();
    const manager = new SessionManager({ configDir: scratch() });
    const limited = await manager.create({
      agentKind: "codex",
      workspace: os.tmpdir(),
      limits: { maxTokens: 1 },
    });
    limited.recordUsage("/root", { used: 10, size: 100 });
    expect(limited.metadata.state).toBe("paused");
    const threads = limited.board.listThreads("runtime").items;
    expect(
      threads.some((thread) =>
        thread.preview.includes("reached its tokens limit"),
      ),
    ).toBe(true);
    void session;
  });

  it("posts a close summary from the close tool", async () => {
    const { session, child, context } = await sessionWithChild();
    const answer = await findAgentTool("close_agent")?.call(
      { target: child },
      context,
    );
    expect(answer?.isError).toBeUndefined();
    const threads = session.board.listThreads("runtime").items;
    expect(
      threads.some(
        (thread) =>
          thread.preview.includes("closed") && thread.preview.includes(child),
      ),
    ).toBe(true);
  });
});

describe("the board across a restart", () => {
  it("restores the channels and the posts from the event log", async () => {
    const directory = scratch();
    const first = createRuntimeState({ configDir: directory });
    const session = await first.sessions.create({
      agentKind: "codex",
      workspace: os.tmpdir(),
    });
    session.createBoardChannel("design", "/root");
    const root = session.postToBoard({
      author: "user",
      channel: "design",
      body: "a design thread",
    }).post;
    session.postToBoard({
      author: "/root",
      thread: root.id,
      body: "a reply",
    });

    const second = createRuntimeState({ configDir: directory });
    const report = recoverState(second);
    expect(report.restored).toBe(1);
    const restored = second.sessions.get(session.id);
    expect(restored).not.toBeNull();
    const channels = restored?.board
      .listChannels()
      .items.map((entry) => entry.name);
    expect(channels).toContain("design");
    const threads = restored?.board.listThreads("design").items ?? [];
    expect(threads).toHaveLength(1);
    const thread = restored?.board.readThread(root.id);
    expect(thread?.replyCount).toBe(1);
    expect(thread?.posts.map((post) => post.preview)).toEqual([
      "a design thread",
      "a reply",
    ]);
  });

  it("turns a legacy runtime-channel event into a post", async () => {
    const directory = scratch();
    const first = createRuntimeState({ configDir: directory });
    const session = await first.sessions.create({
      agentKind: "codex",
      workspace: os.tmpdir(),
    });
    session.log.append("session.paused", undefined, {
      channel: "runtime",
      summary: "the legacy summary",
    });

    const second = createRuntimeState({ configDir: directory });
    recoverState(second);
    const restored = second.sessions.get(session.id);
    const threads =
      restored?.board.listThreads("runtime", undefined, 100).items ?? [];
    expect(
      threads.filter((thread) => thread.preview === "the legacy summary"),
    ).toHaveLength(1);
  });

  it("does not duplicate a summary that is both a post and a legacy event", async () => {
    const directory = scratch();
    const first = createRuntimeState({ configDir: directory });
    const session = await first.sessions.create({
      agentKind: "codex",
      workspace: os.tmpdir(),
    });
    const paused = session.log.append("session.paused", undefined, {
      channel: "runtime",
      summary: "the same summary",
    });
    session.postRuntimeSummary("the same summary", paused.seq);

    const second = createRuntimeState({ configDir: directory });
    recoverState(second);
    const restored = second.sessions.get(session.id);
    const threads =
      restored?.board.listThreads("runtime", undefined, 100).items ?? [];
    expect(
      threads.filter((thread) => thread.preview === "the same summary"),
    ).toHaveLength(1);
  });
});

describe("the board tools of the agents", () => {
  it("posts under the identity of the token, never under an argument", async () => {
    const { session, child } = await sessionWithChild();
    const context: AgentToolContext = {
      identity: { sessionId: session.id, agentPath: child },
      session,
      matchPermission: matchPermissionOptions,
    };
    const answer = await agentCall(
      "board_post",
      { text: "hello", channel: "general", author: "/root" },
      context,
    );
    expect(answer.isError).toBeUndefined();
    const post = session.board.listThreads("general").items[0];
    expect(post?.author).toBe(child);
  });

  it("creates a channel and lists the channels", async () => {
    const { context } = await sessionWithChild();
    const channel = await agentCall(
      "board_create_channel",
      { name: "design" },
      context,
    );
    expect(channel.isError).toBeUndefined();
    const listed = await agentCall("board_list_channels", {}, context);
    const channels = listed.structured as { channels: { name: string }[] };
    expect(channels.channels.map((entry) => entry.name)).toContain("design");
  });

  it("posts, reads the thread and reads the whole post", async () => {
    const { context } = await sessionWithChild();
    await agentCall("board_create_channel", { name: "design" }, context);
    const posted = await agentCall(
      "board_post",
      { text: "a design note", channel: "design" },
      context,
    );
    expect(posted.isError).toBeUndefined();
    const post = (posted.structured as { post: { id: number } }).post;
    const threads = await agentCall(
      "board_list_threads",
      { channel: "design" },
      context,
    );
    expect(threads.isError).toBeUndefined();
    const thread = await agentCall(
      "board_read_thread",
      { thread_id: post.id },
      context,
    );
    expect(thread.isError).toBeUndefined();
    const full = await agentCall(
      "board_read_post",
      { post_id: post.id },
      context,
    );
    const body = (full.structured as { post: { body: string } }).post.body;
    expect(body).toBe("a design note");
  });

  it("searches and follows a channel", async () => {
    const { context } = await sessionWithChild();
    await agentCall("board_create_channel", { name: "design" }, context);
    await agentCall(
      "board_post",
      { text: "a design note", channel: "design" },
      context,
    );
    const search = await agentCall(
      "board_search",
      { query: "design" },
      context,
    );
    expect(search.isError).toBeUndefined();
    const subscribed = await agentCall(
      "board_subscribe",
      { channel: "design" },
      context,
    );
    expect(subscribed.isError).toBeUndefined();
    const unsubscribed = await agentCall(
      "board_unsubscribe",
      { channel: "design" },
      context,
    );
    expect(unsubscribed.isError).toBeUndefined();
  });

  it("refuses a board call with impossible input", async () => {
    const { context } = await sessionWithChild();
    const cases = [
      ["board_read_thread", { thread_id: 0 }],
      ["board_read_post", {}],
      ["board_search", { query: "  " }],
      ["board_search", {}],
      ["board_subscribe", {}],
      ["board_subscribe", { thread_id: 0 }],
      ["board_unsubscribe", {}],
      ["board_list_threads", { channel: "nowhere" }],
      ["board_create_channel", { name: "Upper Case" }],
    ] as const;
    for (const [name, args] of cases) {
      const answer = await agentCall(name, args, context);
      expect(answer.isError, name).toBe(true);
    }
  });
});

describe("the edges of the board", () => {
  /** The time every applied event carries in this block. */
  const TS = "2026-01-01T00:00:00.000Z";
  let sequence = 0;

  /**
   * A board and the state its events fold into.
   *
   * @returns The board view and the mutable state the kernel folds.
   */
  function boardWithState(): { board: Board; state: BoardState } {
    const state = emptyBoard();
    return { board: new Board({ state }), state };
  }

  /**
   * Folds a channel-creation event into a board state.
   *
   * @param state - The board state the event changes.
   * @param name - The channel the event creates.
   */
  function addChannel(state: BoardState, name: string): void {
    sequence += 1;
    applyBoardEvent(state, {
      seq: sequence,
      ts: TS,
      type: "board.channel_created",
      data: { name, createdAt: TS },
    });
  }

  /**
   * Composes a post and folds its event into a board state.
   *
   * @param state - The state to fold into.
   * @param input - What to post.
   * @returns The post that was written.
   */
  function addPost(
    state: BoardState,
    input: Parameters<typeof composePost>[1],
  ) {
    const post = composePost(state, input, TS);
    sequence += 1;
    applyBoardEvent(state, {
      seq: sequence,
      ts: TS,
      type: "board.post_created",
      agent: post.author === "user" ? undefined : post.author,
      data: postEventData(post),
    });
    return post;
  }

  it("keeps the defaults and notifies nobody of a system post", () => {
    const { board, state } = boardWithState();
    addChannel(state, "general");
    addChannel(state, "runtime");
    addChannel(state, "general");
    expect(board.channelCount).toBe(DEFAULT_CHANNELS.length);
    const post = addPost(state, {
      author: "/root",
      channel: "general",
      body: "runtime note",
      system: true,
    });
    expect(notifiedOf(state, post)).toEqual([]);
  });

  it("restores a runtime post without a default channel", () => {
    const { board, state } = boardWithState();
    applyBoardEvent(state, {
      seq: 1,
      ts: TS,
      type: "board.post_created",
      agent: "user",
      data: {
        post: 1,
        thread: 1,
        channel: "runtime",
        author: "user",
        body: "boot",
        time: TS,
      },
    });
    expect(board.listThreads("runtime").items[0]?.preview).toBe("boot");
  });

  it("refuses a post without a target and a body that is too long", () => {
    const { state } = boardWithState();
    addChannel(state, "general");
    expect(() => composePost(state, { author: "user", body: "x" }, TS)).toThrow(
      BoardError,
    );
    expect(() =>
      composePost(
        state,
        {
          author: "/root",
          channel: "general",
          body: "x".repeat(MAX_POST_BYTES + 1),
        },
        TS,
      ),
    ).toThrow(BoardError);
  });

  it("drops empty mentions and mentions of the author", () => {
    const { state } = boardWithState();
    addChannel(state, "general");
    const post = addPost(state, {
      author: "/root",
      channel: "general",
      body: "hello",
      mentions: ["", "/root", "/root/child"],
    });
    expect(post.mentions).toEqual(["/root/child"]);
  });

  it("lets an agent that never subscribed unsubscribe from nothing", () => {
    const { board } = boardWithState();
    expect(board.subscriptionsOf("/nobody")).toEqual({
      channels: [],
      threads: [],
    });
    expect(() => board.readThread(999)).toThrow(BoardError);
    expect(() => board.readPost(999)).toThrow(BoardError);
  });

  it("ignores malformed post events and creates a missing channel", () => {
    const { board, state } = boardWithState();
    addChannel(state, "general");
    addChannel(state, "runtime");
    const event = (seq: number, data: Record<string, unknown>) =>
      ({
        seq,
        ts: TS,
        type: "board.post_created",
        data,
      }) as EventRecord;
    applyBoardEvent(
      state,
      event(1, { post: "1", thread: 1, channel: "a", author: "u", body: "b" }),
    );
    applyBoardEvent(
      state,
      event(2, { post: 3, thread: 0, channel: "a", author: "u", body: "b" }),
    );
    applyBoardEvent(
      state,
      event(3, { post: 4, thread: 4, channel: 7, author: "u", body: "b" }),
    );
    applyBoardEvent(
      state,
      event(4, { post: 5, thread: 5, channel: "a", author: 7, body: "b" }),
    );
    applyBoardEvent(
      state,
      event(5, { post: 6, thread: 6, channel: "a", author: "u", body: 7 }),
    );
    applyBoardEvent(
      state,
      event(7, { post: 8, thread: 8, channel: "auto", author: "u", body: "b" }),
    );
    expect(board.postCount).toBe(1);
    expect(board.readPost(8).channel).toBe("auto");
  });

  it("reads every shape of a legacy runtime summary", () => {
    const { board, state } = boardWithState();
    addChannel(state, "general");
    addChannel(state, "runtime");
    const legacy = (seq: number, data: Record<string, unknown>) =>
      ({
        seq,
        ts: TS,
        type: "session.paused",
        data: { channel: "runtime", ...data },
      }) as EventRecord;
    addPost(state, {
      author: "user",
      channel: "runtime",
      body: "already here",
    });
    rebuildBoardState(
      state,
      [
        legacy(1, { text: "the text summary" }),
        legacy(2, { message: "the message summary" }),
        legacy(3, {}),
        legacy(4, { summary: "already here" }),
      ],
      TS,
    );
    const previews = board
      .listThreads("runtime", undefined, 100)
      .items.map((thread) => thread.preview);
    expect(previews).toContain("the text summary");
    expect(previews).toContain("the message summary");
    expect(
      previews.filter((preview) => preview === "already here"),
    ).toHaveLength(1);
  });

  it("pages the tools with the cursor they return", async () => {
    const { context } = await sessionWithChild();
    for (let index = 0; index < 3; index += 1) {
      await agentCall(
        "board_post",
        { text: `note ${index}`, channel: "general" },
        context,
      );
    }
    const first = await agentCall(
      "board_list_threads",
      { channel: "general", limit: 2 },
      context,
    );
    expect((first.structured as { nextCursor?: string }).nextCursor).toBe("2");
    const second = await agentCall(
      "board_list_threads",
      { channel: "general", limit: 2, cursor: "2" },
      context,
    );
    expect(second.isError).toBeUndefined();
    const search = await agentCall(
      "board_search",
      { query: "note", limit: 1 },
      context,
    );
    expect((search.structured as { nextCursor?: string }).nextCursor).toBe("1");
    const channels = await agentCall(
      "board_list_channels",
      { limit: 1 },
      context,
    );
    expect(
      (channels.structured as { nextCursor?: string }).nextCursor,
    ).toBeDefined();
  });
});

describe("rebuilding a board directly", () => {
  it("ignores malformed events and duplicate posts", () => {
    const state = emptyBoard();
    const board = new Board({ state });
    const ts = "2026-01-01T00:00:00.000Z";
    applyBoardEvent(state, {
      seq: 1,
      ts,
      type: "board.channel_created",
      data: { name: "general" },
    });
    applyBoardEvent(state, {
      seq: 2,
      ts,
      type: "board.channel_created",
      data: { name: "runtime" },
    });
    applyBoardEvent(state, {
      seq: 3,
      ts,
      type: "board.channel_created",
      data: { name: "Bad Name" },
    });
    applyBoardEvent(state, {
      seq: 4,
      ts,
      type: "board.channel_created",
      data: { name: "design" },
    });
    applyBoardEvent(state, {
      seq: 5,
      ts,
      type: "board.post_created",
      data: {
        post: 1,
        thread: 1,
        channel: "design",
        author: "user",
        body: "hello",
      },
    });
    applyBoardEvent(state, {
      seq: 6,
      ts,
      type: "board.post_created",
      data: {
        post: 1,
        thread: 1,
        channel: "design",
        author: "user",
        body: "duplicate",
      },
    });
    expect(board.channelCount).toBe(3);
    expect(board.postCount).toBe(1);
    expect(board.readPost(1).body).toBe("hello");
  });

  it("rebuilds from a log without a board of its own", async () => {
    const directory = scratch();
    const log = new EventLog(directory);
    log.append("board.channel_created", undefined, { name: "general" });
    log.append("board.channel_created", undefined, { name: "runtime" });
    log.append("board.channel_created", undefined, { name: "design" });
    log.append("board.post_created", "user", {
      post: 1,
      thread: 1,
      channel: "design",
      author: "user",
      body: "restored",
    });
    log.append("session.paused", undefined, {
      channel: "runtime",
      summary: "legacy",
    });
    const state = emptyBoard();
    const board = new Board({ state });
    rebuildBoardState(state, log.readAll(), "2026-01-01T00:00:00.000Z");
    expect(board.listChannels().items.map((entry) => entry.name)).toContain(
      "design",
    );
    expect(board.readPost(1).body).toBe("restored");
    expect(board.listThreads("runtime", undefined, 100).items[0]?.preview).toBe(
      "legacy",
    );
    log.close();
  });
});
