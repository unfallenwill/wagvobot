/**
 * The message board of a session (FR-B-1..FR-B-7).
 *
 * A session has one board. A board has channels, a channel has threads, and a
 * thread is one root post plus its replies. Every post carries a number, its
 * channel, its thread, its author, its time and its body (FR-B-1). Every
 * session starts with the two channels `general` and `runtime` (FR-B-3, A-5).
 *
 * Channels and posts are append-only events of the session log (FR-B-7). The
 * board that a running daemon holds is built from those events when the
 * daemon starts again, so a restart keeps both the channels and the posts.
 *
 * Reads are paginated by a cursor and only ever carry previews; the whole body
 * of a post comes from reading that one post (FR-B-5, A-22). Writes notify the
 * subscribers of the channel or the thread and the agents a post names, and a
 * notification is `board` mail that never wakes an idle agent (FR-B-4,
 * FR-C-2).
 *
 * @file The message board of a session.
 */
import type { EventRecord } from "./events.js";
import type { EventData, EventKey } from "./kernel/events/registry.js";
import { systemClock } from "./port-defaults/index.js";
import type { Clock } from "./ports/clock.js";

/** The channels every session starts with (FR-B-3, A-5). */
export const DEFAULT_CHANNELS: readonly string[] = ["general", "runtime"];

/** How many items a list returns when the caller names no page size (A-22). */
export const DEFAULT_PAGE_SIZE = 20;

/** The largest page size a caller may ask for. */
export const MAX_PAGE_SIZE = 100;

/** How many characters of a body a preview carries. */
export const PREVIEW_LENGTH = 200;

/** The largest body a post may carry, in bytes. */
export const MAX_POST_BYTES = 64 * 1024;

/** The author the runtime posts under when a summary names no agent. */
export const RUNTIME_AUTHOR = "/root";

/** The shape of a channel name. */
const CHANNEL_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/**
 * One post of the board (FR-B-1).
 */
export interface BoardPost {
  /** The number of the post within the session; it never repeats. */
  readonly id: number;
  /** The channel the post lives in. */
  readonly channel: string;
  /** The number of the root post of the thread the post belongs to. */
  readonly thread: number;
  /** The canonical path of the author, or `user`. */
  readonly author: string;
  /** When the post was written. */
  readonly time: string;
  /** The whole body of the post. */
  readonly body: string;
  /** The agents the post names for a one-off notification. */
  readonly mentions: readonly string[];
  /** Whether the runtime wrote the post for the runtime channel (FR-B-3). */
  readonly system?: boolean;
  /** The event the post was derived from, for the legacy summaries. */
  readonly sourceSeq?: number;
}

/**
 * One post as a list shows it: the metadata and a preview, never the body.
 */
export interface BoardPostPreview {
  /** The number of the post. */
  readonly id: number;
  /** The channel the post lives in. */
  readonly channel: string;
  /** The number of the root post of the thread. */
  readonly thread: number;
  /** The canonical path of the author, or `user`. */
  readonly author: string;
  /** When the post was written. */
  readonly time: string;
  /** The beginning of the body, cut and marked when it is too long. */
  readonly preview: string;
  /** The agents the post names. */
  readonly mentions: readonly string[];
}

/**
 * One thread as a channel list shows it (FR-B-5).
 */
export interface BoardThreadSummary {
  /** The number of the root post, which is the number of the thread. */
  readonly id: number;
  /** The channel the thread lives in. */
  readonly channel: string;
  /** The canonical path of the author of the root post, or `user`. */
  readonly author: string;
  /** When the root post was written. */
  readonly time: string;
  /** The beginning of the body of the root post. */
  readonly preview: string;
  /** How many replies the thread holds. */
  readonly replyCount: number;
  /** When the newest post of the thread was written. */
  readonly lastPostAt: string;
}

/**
 * One thread as reading it returns it (FR-B-5).
 */
export interface BoardThreadView {
  /** The number of the root post, which is the number of the thread. */
  readonly id: number;
  /** The channel the thread lives in. */
  readonly channel: string;
  /** How many replies the thread holds in all. */
  readonly replyCount: number;
  /** The page of posts, oldest first, with previews only. */
  readonly posts: readonly BoardPostPreview[];
  /** The cursor of the next page, when there is one. */
  readonly nextCursor?: string;
}

/**
 * One channel as the channel list shows it (FR-B-5).
 */
export interface BoardChannelView {
  /** The name of the channel. */
  readonly name: string;
  /** When the channel was created. */
  readonly createdAt: string;
  /** How many threads the channel holds. */
  readonly threadCount: number;
  /** How many posts the channel holds, the replies included. */
  readonly postCount: number;
}

/**
 * One page of a list (FR-B-5, A-22).
 *
 * @template T - The kind of item the page holds.
 */
export interface BoardPage<T> {
  /** The items of the page. */
  readonly items: readonly T[];
  /** The cursor of the next page, when there is one. */
  readonly nextCursor?: string;
}

/**
 * What a write to the board produced.
 */
export interface BoardPostOutcome {
  /** The post that was written. */
  readonly post: BoardPost;
  /**
   * The agents that are to be told about the post, already deduplicated and
   * without its author. The caller turns each of them into `board` mail.
   */
  readonly notified: readonly string[];
}

/**
 * What creating or reading a channel returns.
 */
export interface BoardChannelState {
  /** The name of the channel. */
  readonly name: string;
  /** When the channel was created. */
  readonly createdAt: string;
}

/**
 * The subscriptions of one agent.
 */
export interface BoardSubscriptions {
  /** The channels the agent subscribed to. */
  readonly channels: readonly string[];
  /** The threads the agent subscribed to. */
  readonly threads: readonly number[];
}

/**
 * What a post is: either a new thread in a channel or a reply in a thread.
 */
export interface BoardPostInput {
  /** The canonical path of the author, or `user`. */
  readonly author: string;
  /** The body of the post. */
  readonly body: string;
  /** The channel of a new thread; leave it out for a reply. */
  readonly channel?: string;
  /** The thread of a reply; leave it out for a new thread. */
  readonly thread?: number;
  /** The agents to notify once (FR-B-4). */
  readonly mentions?: readonly string[];
  /** Whether the runtime wrote the post for the runtime channel. */
  readonly system?: boolean;
  /** The event the post is derived from, when it is a runtime summary. */
  readonly sourceSeq?: number;
}

/**
 * Where the board writes its events.
 *
 * The session log is the real sink; a replay passes none, so that rebuilding
 * the board from the log never writes to the log again.
 */
export interface BoardEventSink {
  /**
   * Appends one event.
   *
   * The name has to be one of the event registry (FR-K-9).
   *
   * @param type - The kind of the event, one of the registry.
   * @param agent - The agent the event is about, when it is about one.
   * @param data - What the event carries; its type comes from the schema.
   * @returns The event that was written.
   */
  append<K extends EventKey>(
    type: K,
    agent: string | undefined,
    data: EventData<K>,
  ): EventRecord;
}

/**
 * How a board is built.
 */
export interface BoardOptions {
  /** Where the events go; leave it out for a replay or a unit test. */
  readonly sink?: BoardEventSink;
  /** The clock the time of a post comes from. */
  readonly clock?: Clock;
}

/**
 * An error the board raises on an operation it cannot do.
 */
export class BoardError extends Error {
  /** The stable code of the error, for the tools and the tests. */
  readonly code: string;

  /**
   * Builds the error.
   *
   * @param code - The stable code of the error.
   * @param message - What went wrong, in a sentence the caller can show.
   */
  constructor(code: string, message: string) {
    super(message);
    this.name = "BoardError";
    this.code = code;
  }
}

/** One channel of the board. */
interface ChannelState {
  /** The name of the channel. */
  readonly name: string;
  /** When the channel was created. */
  readonly createdAt: string;
}

/** One thread of the board. */
interface ThreadState {
  /** The number of the root post. */
  readonly root: number;
  /** The numbers of the posts, oldest first. */
  readonly posts: number[];
}

/**
 * The channel or the thread a subscription names.
 */
interface BoardTarget {
  /** The channel to follow, when one is named. */
  readonly channel?: string;
  /** The thread to follow, when one is named. */
  readonly thread?: number;
}

/**
 * Where a post goes.
 */
interface PostTarget {
  /** The channel of the post. */
  readonly channel: string;
  /** The thread of the post, or 0 when the post starts a new one. */
  readonly thread: number;
}

/**
 * The fields of a post an event carries, already checked.
 */
interface PostFields {
  /** The number of the post. */
  readonly id: number;
  /** The number of the root post of its thread. */
  readonly thread: number;
  /** The channel the post lives in. */
  readonly channel: string;
  /** The canonical path of the author, or `user`. */
  readonly author: string;
  /** The body of the post. */
  readonly body: string;
}

/**
 * Something that owns a board, as a rebuild needs it.
 */
interface BoardOwner {
  /** The board to rebuild. */
  readonly board: Board;
}

/** The subscriptions of one agent. */
interface SubscriptionState {
  /** The channels the agent follows. */
  readonly channels: Set<string>;
  /** The threads the agent follows. */
  readonly threads: Set<number>;
}

/**
 * Whether a string is a channel name the board accepts.
 *
 * @param name - The string to check.
 * @returns Whether it is a channel name.
 */
export function isValidChannelName(name: string): boolean {
  return CHANNEL_NAME.test(name);
}

/**
 * The beginning of a body, cut and marked when it is too long (A-22).
 *
 * @param body - The body of a post.
 * @returns The preview of the body.
 */
export function previewOf(body: string): string {
  if (body.length <= PREVIEW_LENGTH) return body;
  return `${body.slice(0, PREVIEW_LENGTH)}…`;
}

/**
 * One text field of a post, or the empty string when the post is not there.
 *
 * @param post - The post to read.
 * @param key - The field to read.
 * @returns The field, or the empty string.
 */
function fieldOf(
  post: BoardPost | undefined,
  key: "channel" | "author" | "time" | "body",
): string {
  return post === undefined ? "" : post[key];
}

/**
 * Reads a post number out of an event.
 *
 * @param value - What the event carries.
 * @returns The number, or null when it is not a positive integer.
 */
function numberField(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : null;
}

/**
 * Reads a text field out of an event.
 *
 * @param value - What the event carries.
 * @returns The text, or null when the value is not a string.
 */
function textField(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/**
 * The author field of an event: an agent path, or nothing for the user.
 *
 * @param author - The author of a post.
 * @returns The agent the event is about, or undefined for the user.
 */
function eventAgent(author: string): string | undefined {
  return author === "user" ? undefined : author;
}

/**
 * One page of a list, cut at a cursor (FR-B-5, A-22).
 *
 * @template T - The kind of item the page holds.
 * @param items - Every item of the list, in the order the list uses.
 * @param cursor - Where the page starts, as returned by the last call.
 * @param limit - How many items the page holds at most.
 * @returns The page and the cursor of the next one.
 */
function pageOf<T>(
  items: readonly T[],
  cursor: string | undefined,
  limit: number | undefined,
): BoardPage<T> {
  const start = readCursor(cursor);
  const size = readLimit(limit);
  const slice = items.slice(start, start + size);
  const next = start + size < items.length ? String(start + size) : undefined;
  return {
    items: slice,
    ...(next === undefined ? {} : { nextCursor: next }),
  };
}

/**
 * Reads the cursor of a page.
 *
 * @param cursor - The cursor the caller handed in.
 * @returns The offset the page starts at.
 * @throws BoardError when the cursor is not one this board returned.
 */
function readCursor(cursor: string | undefined): number {
  if (cursor === undefined || cursor === "") return 0;
  if (!/^\d+$/.test(cursor)) {
    throw new BoardError(
      "invalid_cursor",
      `The cursor "${cursor}" is not one of the cursors of this board.`,
    );
  }
  return Number(cursor);
}

/**
 * Reads the page size of a list.
 *
 * @param limit - The page size the caller handed in.
 * @returns The page size in force.
 * @throws BoardError when the size is not a positive integer in range.
 */
function readLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_PAGE_SIZE;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
    throw new BoardError(
      "invalid_limit",
      `The page size must be an integer between 1 and ${MAX_PAGE_SIZE}.`,
    );
  }
  return limit;
}

/**
 * The message board of one session (FR-B-1..FR-B-7).
 */
export class Board {
  /** The channels, by their name. */
  readonly #channels = new Map<string, ChannelState>();
  /** The posts, by their number. */
  readonly #posts = new Map<number, BoardPost>();
  /** The threads, by the number of the root post. */
  readonly #threads = new Map<number, ThreadState>();
  /** The subscriptions, by the canonical path of the agent. */
  readonly #subscriptions = new Map<string, SubscriptionState>();
  /** Where the events go, when the board writes them. */
  readonly #sink: BoardEventSink | undefined;
  /** The clock the time of a post comes from. */
  readonly #clock: Clock;
  /** The number of the last post. */
  #counter = 0;

  /**
   * Builds an empty board.
   *
   * The two default channels are not created here: a session creates them
   * when it is created, and a replay creates them from the log. That keeps a
   * rebuilt board from writing events of its own.
   *
   * @param options - Where the events go and what time it is.
   */
  constructor(options: BoardOptions = {}) {
    this.#sink = options.sink;
    this.#clock = options.clock ?? systemClock;
  }

  /**
   * How many channels the board holds.
   *
   * @returns The number of channels.
   */
  get channelCount(): number {
    return this.#channels.size;
  }

  /**
   * How many posts the board holds.
   *
   * @returns The number of posts.
   */
  get postCount(): number {
    return this.#posts.size;
  }

  /**
   * Creates the channels every session starts with (FR-B-3, A-5).
   *
   * @param record - Whether the creation goes into the event log. A replay
   *   passes false, because the default channels are implicit.
   */
  ensureDefaults(record = false): void {
    for (const name of DEFAULT_CHANNELS) {
      if (this.#channels.has(name)) continue;
      if (record) {
        this.#writeChannel(name, undefined, true);
      } else {
        this.#channels.set(name, { name, createdAt: this.#timestamp() });
      }
    }
  }

  /**
   * Creates a channel.
   *
   * @param name - The name a channel is known by: lowercase letters, digits,
   *   underscores and dashes, at most 64 of them.
   * @param author - The canonical path of the creator, or `user`.
   * @returns The channel that was created.
   * @throws BoardError when the name is not valid or the channel exists.
   */
  createChannel(name: string, author: string): BoardChannelState {
    if (!isValidChannelName(name)) {
      throw new BoardError(
        "invalid_channel_name",
        `A channel name may only hold lowercase letters, digits, underscores and dashes, at most 64 of them: ${name}`,
      );
    }
    if (this.#channels.has(name)) {
      throw new BoardError(
        "channel_exists",
        `There already is a channel called ${name}.`,
      );
    }
    return this.#writeChannel(name, eventAgent(author), false);
  }

  /**
   * Writes a post or a reply (FR-B-1, FR-B-4).
   *
   * The author of a post subscribes to its thread, unless the post is one of
   * the runtime summaries. The subscribers of the channel of a new thread and
   * the subscribers of the thread of a reply are told about it, and so are
   * the agents the post names.
   *
   * @param input - What to post.
   * @returns The post and the agents to tell about it.
   * @throws BoardError when the body or the target is not valid.
   */
  post(input: BoardPostInput): BoardPostOutcome {
    const body = this.#validBody(input.body);
    const target = this.#resolveTarget(input);
    const post = this.#buildPost(input, body, target);
    const isRoot = post.thread === post.id;
    this.#storePost(post);
    if (!post.system && post.author !== "user") {
      this.subscribeToThread(post.author, post.thread);
    }
    const notified = this.#recipients(post, isRoot);
    this.#recordPost(post);
    return { post, notified };
  }

  /**
   * Adds a post that a replay derived from an event of the runtime channel.
   *
   * The post is stored without writing an event, because the event it came
   * from is already in the log. It starts a thread and notifies nobody.
   *
   * @param text - The body of the post.
   * @param sourceSeq - The event the post was derived from.
   * @param time - When the event happened.
   * @param author - The canonical path the post is attributed to.
   * @returns The post that was added.
   */
  restoreRuntimePost(
    text: string,
    sourceSeq: number,
    time: string,
    author: string = RUNTIME_AUTHOR,
  ): BoardPost {
    const channel = this.#channels.get("runtime");
    if (!channel) {
      this.#channels.set("runtime", { name: "runtime", createdAt: time });
    }
    const id = this.#nextNumber();
    const post: BoardPost = {
      id,
      channel: "runtime",
      thread: id,
      author,
      time,
      body: text,
      mentions: [],
      system: true,
      sourceSeq,
    };
    this.#storePost(post);
    return post;
  }

  /**
   * Folds one board event of the log into the board (FR-B-7).
   *
   * A replay uses this; the events that are not board events are ignored.
   *
   * @param event - The event to read.
   */
  apply(event: EventRecord): void {
    if (event.type === "board.channel_created") {
      this.#applyChannel(event);
      return;
    }
    if (event.type === "board.post_created") this.#applyPost(event);
  }

  /**
   * Whether the board already holds the post derived from an event.
   *
   * @param sourceSeq - The number of the event.
   * @returns Whether a post names it.
   */
  hasSource(sourceSeq: number): boolean {
    for (const post of this.#posts.values()) {
      if (post.sourceSeq === sourceSeq) return true;
    }
    return false;
  }

  /**
   * Whether the board already holds a body.
   *
   * @param body - The body to look for.
   * @returns Whether a post has exactly that body.
   */
  hasBody(body: string): boolean {
    for (const post of this.#posts.values()) {
      if (post.body === body) return true;
    }
    return false;
  }

  /**
   * Lists the channels (FR-B-5).
   *
   * @param cursor - Where the page starts.
   * @param limit - How many channels the page holds at most.
   * @returns The page of channels.
   */
  listChannels(cursor?: string, limit?: number): BoardPage<BoardChannelView> {
    const items = [...this.#channels.values()].map((channel) =>
      this.#channelView(channel),
    );
    return pageOf(items, cursor, limit);
  }

  /**
   * Lists the threads of a channel, the most recently active first (FR-B-5).
   *
   * @param channelName - The channel to list.
   * @param cursor - Where the page starts.
   * @param limit - How many threads the page holds at most.
   * @returns The page of thread summaries.
   * @throws BoardError when the channel does not exist.
   */
  listThreads(
    channelName: string,
    cursor?: string,
    limit?: number,
  ): BoardPage<BoardThreadSummary> {
    const channel = this.#requireChannel(channelName);
    const threads = [...this.#threads.values()]
      .filter(
        (thread) => this.#posts.get(thread.root)?.channel === channel.name,
      )
      .map((thread) => this.#threadSummary(thread))
      .sort((left, right) =>
        left.lastPostAt === right.lastPostAt
          ? right.id - left.id
          : right.lastPostAt.localeCompare(left.lastPostAt),
      );
    return pageOf(threads, cursor, limit);
  }

  /**
   * Reads one thread (FR-B-5).
   *
   * @param threadId - The number of the root post.
   * @param cursor - Where the page of posts starts.
   * @param limit - How many posts the page holds at most.
   * @returns The thread and the page of its posts, oldest first.
   * @throws BoardError when the thread does not exist.
   */
  readThread(
    threadId: number,
    cursor?: string,
    limit?: number,
  ): BoardThreadView {
    const thread = this.#requireThread(threadId);
    const posts = thread.posts
      .map((id) => this.#posts.get(id))
      .filter((post): post is BoardPost => post !== undefined)
      .map((post) => this.#preview(post));
    const page = pageOf(posts, cursor, limit);
    return {
      id: thread.root,
      channel: this.#posts.get(thread.root)?.channel ?? "",
      replyCount: Math.max(0, thread.posts.length - 1),
      posts: page.items,
      ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
    };
  }

  /**
   * Reads one post with its whole body (FR-B-5, A-22).
   *
   * @param postId - The number of the post.
   * @returns The post with its whole body and its mentions.
   * @throws BoardError when the post does not exist.
   */
  readPost(postId: number): BoardPost {
    const post = this.#posts.get(postId);
    if (!post) {
      throw new BoardError(
        "no_post",
        `There is no post with the number ${postId}.`,
      );
    }
    return post;
  }

  /**
   * Searches the bodies of the posts, the newest first (FR-B-5).
   *
   * @param query - The text to look for, without case.
   * @param cursor - Where the page starts.
   * @param limit - How many matches the page holds at most.
   * @returns The page of matching posts, with previews only.
   * @throws BoardError when the query is empty.
   */
  search(
    query: string,
    cursor?: string,
    limit?: number,
  ): BoardPage<BoardPostPreview> {
    const needle = query.trim().toLowerCase();
    if (needle.length === 0) {
      throw new BoardError(
        "empty_query",
        "A search needs a word or phrase to look for.",
      );
    }
    const matches = [...this.#posts.values()]
      .filter((post) => post.body.toLowerCase().includes(needle))
      .sort((left, right) => right.id - left.id)
      .map((post) => this.#preview(post));
    return pageOf(matches, cursor, limit);
  }

  /**
   * Subscribes an agent to a channel or a thread (FR-B-4).
   *
   * @param agentPath - The canonical path of the agent.
   * @param target - The channel to follow, the thread to follow, or both.
   * @returns The subscriptions of the agent after the change.
   * @throws BoardError when the target does not exist.
   */
  subscribe(agentPath: string, target: BoardTarget): BoardSubscriptions {
    const subscription = this.#subscriptionOf(agentPath);
    if (target.channel !== undefined) {
      this.#requireChannel(target.channel);
      subscription.channels.add(target.channel);
    }
    if (target.thread !== undefined) {
      this.#requireThread(target.thread);
      subscription.threads.add(target.thread);
    }
    if (target.channel === undefined && target.thread === undefined) {
      throw new BoardError(
        "no_target",
        "Name a channel or a thread to subscribe to.",
      );
    }
    this.#sink?.append("board.subscribed", agentPath, {
      ...(target.channel === undefined ? {} : { channel: target.channel }),
      ...(target.thread === undefined ? {} : { thread: target.thread }),
    });
    return this.#subscriptionsOf(agentPath);
  }

  /**
   * Unsubscribes an agent from a channel or a thread (FR-B-4).
   *
   * @param agentPath - The canonical path of the agent.
   * @param target - The channel to stop following, the thread to stop
   *   following, or both.
   * @returns The subscriptions of the agent after the change.
   * @throws BoardError when neither a channel nor a thread is named.
   */
  unsubscribe(agentPath: string, target: BoardTarget): BoardSubscriptions {
    if (target.channel === undefined && target.thread === undefined) {
      throw new BoardError(
        "no_target",
        "Name a channel or a thread to unsubscribe from.",
      );
    }
    const subscription = this.#subscriptions.get(agentPath);
    if (!subscription) return this.#subscriptionsOf(agentPath);
    if (target.channel !== undefined) {
      subscription.channels.delete(target.channel);
    }
    if (target.thread !== undefined) {
      subscription.threads.delete(target.thread);
    }
    this.#sink?.append("board.unsubscribed", agentPath, {
      ...(target.channel === undefined ? {} : { channel: target.channel }),
      ...(target.thread === undefined ? {} : { thread: target.thread }),
    });
    return this.#subscriptionsOf(agentPath);
  }

  /**
   * Subscribes an agent to a thread; a post does this for its author
   * (FR-B-4).
   *
   * @param agentPath - The canonical path of the agent.
   * @param threadId - The number of the root post.
   */
  subscribeToThread(agentPath: string, threadId: number): void {
    this.#subscriptionOf(agentPath).threads.add(threadId);
  }

  /**
   * The subscriptions of an agent.
   *
   * @param agentPath - The canonical path of the agent.
   * @returns The channels and the threads the agent follows.
   */
  subscriptionsOf(agentPath: string): BoardSubscriptions {
    return this.#subscriptionsOf(agentPath);
  }

  /**
   * Creates a channel and records it (FR-B-7).
   *
   * @param name - The name of the channel.
   * @param agent - The agent the event is about, when there is one.
   * @param isDefault - Whether the channel is one every session starts with.
   * @returns The channel that was created.
   */
  #writeChannel(
    name: string,
    agent: string | undefined,
    isDefault: boolean,
  ): BoardChannelState {
    const createdAt = this.#timestamp();
    const channel: ChannelState = { name, createdAt };
    this.#channels.set(name, channel);
    this.#sink?.append("board.channel_created", agent, {
      name,
      createdAt,
      ...(isDefault ? { default: true } : {}),
    });
    return { name, createdAt };
  }

  /**
   * Checks and trims the body of a post.
   *
   * @param body - The body the caller handed in.
   * @returns The body in force.
   * @throws BoardError when the body is empty or too long.
   */
  #validBody(body: string): string {
    const trimmed = body.trim();
    if (trimmed.length === 0) {
      throw new BoardError("empty_body", "A post needs a body.");
    }
    if (Buffer.byteLength(trimmed, "utf-8") > MAX_POST_BYTES) {
      throw new BoardError(
        "post_too_long",
        `A post may hold at most ${MAX_POST_BYTES} bytes.`,
      );
    }
    return trimmed;
  }

  /**
   * The channel and the thread a post goes to.
   *
   * @param input - What to post.
   * @returns The channel and the thread of the post.
   * @throws BoardError when the target is missing or does not exist.
   */
  #resolveTarget(input: BoardPostInput): PostTarget {
    if (input.thread !== undefined) {
      const root = this.#posts.get(input.thread);
      const thread = this.#threads.get(input.thread);
      if (!root || !thread) {
        throw new BoardError(
          "no_thread",
          `There is no thread with the number ${input.thread}.`,
        );
      }
      return { channel: root.channel, thread: thread.root };
    }
    if (input.channel === undefined) {
      throw new BoardError(
        "no_target",
        "Name a channel for a new thread or a thread to reply in.",
      );
    }
    this.#requireChannel(input.channel);
    return { channel: input.channel, thread: 0 };
  }

  /**
   * Builds the post, giving a new thread its own number.
   *
   * @param input - What to post.
   * @param body - The body in force.
   * @param target - Where the post goes: its channel and, for a reply, the
   *   thread it belongs to.
   * @returns The post with its number and its time.
   */
  #buildPost(
    input: BoardPostInput,
    body: string,
    target: PostTarget,
  ): BoardPost {
    const id = this.#nextNumber();
    const thread = target.thread === 0 ? id : target.thread;
    return {
      id,
      channel: target.channel,
      thread,
      author: input.author,
      time: this.#timestamp(),
      body,
      mentions: this.#validMentions(input.mentions, input.author),
      ...(input.system === true ? { system: true } : {}),
      ...(input.sourceSeq === undefined ? {} : { sourceSeq: input.sourceSeq }),
    };
  }

  /**
   * Cleans the list of agents a post names.
   *
   * @param mentions - The agents the caller named.
   * @param author - The author of the post, which is never notified of it.
   * @returns The agents to notify once, in the order they were named.
   */
  #validMentions(
    mentions: readonly string[] | undefined,
    author: string,
  ): readonly string[] {
    const unique = new Set<string>();
    for (const mention of mentions ?? []) {
      const path = mention.trim();
      if (path.length === 0 || path === author) continue;
      unique.add(path);
    }
    return [...unique];
  }

  /**
   * Stores a post and its place in its thread.
   *
   * @param post - The post to store.
   */
  #storePost(post: BoardPost): void {
    this.#posts.set(post.id, post);
    this.#counter = Math.max(this.#counter, post.id);
    if (post.thread === post.id) {
      this.#threads.set(post.id, { root: post.id, posts: [post.id] });
      return;
    }
    this.#threads.get(post.thread)?.posts.push(post.id);
  }

  /**
   * Records a post in the event log (FR-B-7).
   *
   * @param post - The post to record.
   */
  #recordPost(post: BoardPost): void {
    this.#sink?.append("board.post_created", eventAgent(post.author), {
      post: post.id,
      channel: post.channel,
      thread: post.thread,
      author: post.author,
      time: post.time,
      body: post.body,
      mentions: post.mentions,
      ...(post.system === true ? { system: true } : {}),
      ...(post.sourceSeq === undefined ? {} : { sourceSeq: post.sourceSeq }),
    });
  }

  /**
   * The agents a post is to be told to (FR-B-4).
   *
   * @param post - The post that was written.
   * @param isRoot - Whether the post starts a thread.
   * @returns The canonical paths of the agents, without the author.
   */
  #recipients(post: BoardPost, isRoot: boolean): readonly string[] {
    if (post.system) return [];
    const recipient = new Set<string>();
    for (const [agentPath, subscription] of this.#subscriptions) {
      const follows = isRoot
        ? subscription.channels.has(post.channel)
        : subscription.threads.has(post.thread);
      if (follows) recipient.add(agentPath);
    }
    for (const mention of post.mentions) recipient.add(mention);
    recipient.delete(post.author);
    recipient.delete("user");
    return [...recipient];
  }

  /**
   * Folds a channel event into the board.
   *
   * @param event - The event to read.
   */
  #applyChannel(event: EventRecord): void {
    const name = event.data.name;
    if (typeof name !== "string" || !isValidChannelName(name)) return;
    if (this.#channels.has(name)) return;
    const createdAt =
      typeof event.data.createdAt === "string"
        ? event.data.createdAt
        : event.ts;
    this.#channels.set(name, { name, createdAt });
  }

  /**
   * Folds a post event into the board.
   *
   * @param event - The event to read.
   */
  #applyPost(event: EventRecord): void {
    const id = numberField(event.data.post);
    const thread = numberField(event.data.thread);
    const channel = textField(event.data.channel);
    const author = textField(event.data.author);
    const body = textField(event.data.body);
    if (id === null || thread === null || this.#posts.has(id)) return;
    if (channel === null || author === null || body === null) return;
    if (!this.#channels.has(channel)) {
      this.#channels.set(channel, { name: channel, createdAt: event.ts });
    }
    this.#storePost(
      this.#postFromEvent(event, { id, thread, channel, author, body }),
    );
  }

  /**
   * Builds the post an event carries.
   *
   * @param event - The event to read.
   * @param fields - The fields that were already validated.
   * @returns The post.
   */
  #postFromEvent(event: EventRecord, fields: PostFields): BoardPost {
    return {
      ...fields,
      time: textField(event.data.time) ?? event.ts,
      mentions: this.#readMentions(event.data.mentions),
      ...(event.data.system === true ? { system: true } : {}),
      ...(typeof event.data.sourceSeq === "number"
        ? { sourceSeq: event.data.sourceSeq }
        : {}),
    };
  }

  /**
   * Reads the mentions of a post event.
   *
   * @param value - What the event carries.
   * @returns The mentions, without the entries that are not strings.
   */
  #readMentions(value: unknown): readonly string[] {
    if (!Array.isArray(value)) return [];
    return value.filter((entry): entry is string => typeof entry === "string");
  }

  /**
   * The view of one channel.
   *
   * @param channel - The channel to describe.
   * @returns The channel with its thread and post counts.
   */
  #channelView(channel: ChannelState): BoardChannelView {
    let threadCount = 0;
    let postCount = 0;
    for (const post of this.#posts.values()) {
      if (post.channel !== channel.name) continue;
      postCount += 1;
      if (post.thread === post.id) threadCount += 1;
    }
    return {
      name: channel.name,
      createdAt: channel.createdAt,
      threadCount,
      postCount,
    };
  }

  /**
   * The summary of one thread.
   *
   * @param thread - The thread to describe.
   * @returns The summary a channel list shows.
   */
  #threadSummary(thread: ThreadState): BoardThreadSummary {
    const root = this.#posts.get(thread.root);
    const last = this.#posts.get(thread.posts.at(-1) ?? thread.root);
    return {
      id: thread.root,
      channel: fieldOf(root, "channel"),
      author: fieldOf(root, "author"),
      time: fieldOf(root, "time"),
      preview: previewOf(fieldOf(root, "body")),
      replyCount: Math.max(0, thread.posts.length - 1),
      lastPostAt: fieldOf(last, "time") || fieldOf(root, "time"),
    };
  }

  /**
   * The view of one post, with a preview instead of the body.
   *
   * @param post - The post to describe.
   * @returns The post as a list shows it.
   */
  #preview(post: BoardPost): BoardPostPreview {
    return {
      id: post.id,
      channel: post.channel,
      thread: post.thread,
      author: post.author,
      time: post.time,
      preview: previewOf(post.body),
      mentions: post.mentions,
    };
  }

  /**
   * The subscriptions of an agent, created when there are none.
   *
   * @param agentPath - The canonical path of the agent.
   * @returns The subscriptions of the agent.
   */
  #subscriptionOf(agentPath: string): SubscriptionState {
    const known = this.#subscriptions.get(agentPath);
    if (known) return known;
    const created: SubscriptionState = {
      channels: new Set<string>(),
      threads: new Set<number>(),
    };
    this.#subscriptions.set(agentPath, created);
    return created;
  }

  /**
   * The subscriptions of an agent as the tools show them.
   *
   * @param agentPath - The canonical path of the agent.
   * @returns The channels and threads the agent follows.
   */
  #subscriptionsOf(agentPath: string): BoardSubscriptions {
    const subscription = this.#subscriptions.get(agentPath);
    if (!subscription) return { channels: [], threads: [] };
    return {
      channels: [...subscription.channels],
      threads: [...subscription.threads],
    };
  }

  /**
   * The channel of a name.
   *
   * @param name - The name of the channel.
   * @returns The channel.
   * @throws BoardError when the channel does not exist.
   */
  #requireChannel(name: string): ChannelState {
    const channel = this.#channels.get(name);
    if (!channel) {
      throw new BoardError("no_channel", `There is no channel called ${name}.`);
    }
    return channel;
  }

  /**
   * The thread of a number.
   *
   * @param threadId - The number of the root post.
   * @returns The thread.
   * @throws BoardError when the thread does not exist.
   */
  #requireThread(threadId: number): ThreadState {
    const thread = this.#threads.get(threadId);
    if (!thread) {
      throw new BoardError(
        "no_thread",
        `There is no thread with the number ${threadId}.`,
      );
    }
    return thread;
  }

  /**
   * The next post number.
   *
   * @returns The number the next post gets.
   */
  #nextNumber(): number {
    this.#counter += 1;
    return this.#counter;
  }

  /**
   * The current time, as an ISO string.
   *
   * @returns The time.
   */
  #timestamp(): string {
    return this.#clock.timestamp();
  }
}

/**
 * Rebuilds the board of a session from its event log (FR-B-7, FR-L-8).
 *
 * The board events restore the channels and the posts as they were. The
 * runtime summaries of an earlier daemon were recorded as ordinary events
 * with `channel: "runtime"` rather than as board posts; they become posts
 * here, unless the log already holds a post for the same event or the same
 * text, so that the rebuild never duplicates them (FR-B-3).
 *
 * @param session - The session whose board is rebuilt.
 * @param events - The events of the session.
 */
export function rebuildBoard(
  session: BoardOwner,
  events: readonly EventRecord[],
): void {
  const board = session.board;
  board.ensureDefaults(false);
  for (const event of events) board.apply(event);
  for (const event of events) {
    if (event.type.startsWith("board.")) continue;
    if (event.data.channel !== "runtime") continue;
    const text = runtimeSummaryOf(event);
    if (text === undefined) continue;
    if (board.hasSource(event.seq) || board.hasBody(text)) continue;
    board.restoreRuntimePost(text, event.seq, event.ts);
  }
}

/**
 * The summary an event of the runtime channel carries.
 *
 * @param event - The event to read.
 * @returns The text, or undefined when the event carries none.
 */
export function runtimeSummaryOf(event: EventRecord): string | undefined {
  for (const key of ["summary", "text", "message"]) {
    const value = event.data[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return undefined;
}
