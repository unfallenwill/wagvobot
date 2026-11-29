/**
 * The pure fold of the message board (FR-B-7, FR-K-2, S-5).
 *
 * Channels, posts, threads and subscriptions are all rebuilt from the board
 * events of the session log. The live board and the recovery fold share these
 * functions, so a restart shows exactly the board the running daemon held.
 *
 * A post subscribes its author to the thread it wrote, unless it is a runtime
 * summary or the user wrote it; the fold applies the same rule, so the
 * subscriptions do not need an event of their own.
 *
 * @file The pure fold of the message board.
 */
import type { KernelEvent } from "./event.js";

/** The channels every session starts with (FR-B-3, A-5). */
export const DEFAULT_CHANNELS: readonly string[] = ["general", "runtime"];

/** The author the runtime posts under when a summary names no agent. */
export const RUNTIME_AUTHOR = "/root";

/** The shape of a channel name. */
const CHANNEL_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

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
 * One post of the board.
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
  /** Whether the runtime wrote the post for the runtime channel. */
  readonly system?: boolean;
  /** The event the post was derived from, for the legacy summaries. */
  readonly sourceSeq?: number;
}

/** One channel of the board. */
export interface BoardChannelState {
  /** The name of the channel. */
  readonly name: string;
  /** When the channel was created. */
  readonly createdAt: string;
}

/** One thread of the board. */
export interface BoardThreadState {
  /** The number of the root post. */
  readonly root: number;
  /** The numbers of the posts, oldest first. */
  readonly posts: number[];
}

/** The subscriptions of one agent. */
export interface BoardSubscriptionState {
  /** The channels the agent follows. */
  readonly channels: Set<string>;
  /** The threads the agent follows. */
  readonly threads: Set<number>;
}

/**
 * The state of a board.
 */
export interface BoardState {
  /** The channels, by their name. */
  readonly channels: Map<string, BoardChannelState>;
  /** The posts, by their number. */
  readonly posts: Map<number, BoardPost>;
  /** The threads, by the number of the root post. */
  readonly threads: Map<number, BoardThreadState>;
  /** The subscriptions, by the canonical path of the agent. */
  readonly subscriptions: Map<string, BoardSubscriptionState>;
  /** The number of the last post. */
  counter: number;
}

/**
 * Builds an empty board.
 *
 * @returns The state of an empty board.
 */
export function emptyBoard(): BoardState {
  return {
    channels: new Map(),
    posts: new Map(),
    threads: new Map(),
    subscriptions: new Map(),
    counter: 0,
  };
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
 * The subscriptions of an agent, created when there are none.
 *
 * @param state - The board to read.
 * @param agentPath - The canonical path of the agent.
 * @returns The subscriptions of the agent.
 */
export function subscriptionOf(
  state: BoardState,
  agentPath: string,
): BoardSubscriptionState {
  const known = state.subscriptions.get(agentPath);
  if (known) return known;
  const created: BoardSubscriptionState = {
    channels: new Set<string>(),
    threads: new Set<number>(),
  };
  state.subscriptions.set(agentPath, created);
  return created;
}

/**
 * Stores a post and its place in its thread.
 *
 * @param state - The board to change.
 * @param post - The post to store.
 */
export function storePost(state: BoardState, post: BoardPost): void {
  state.posts.set(post.id, post);
  state.counter = Math.max(state.counter, post.id);
  if (post.thread === post.id) {
    state.threads.set(post.id, { root: post.id, posts: [post.id] });
    return;
  }
  state.threads.get(post.thread)?.posts.push(post.id);
}

/**
 * Adds a channel the log carries.
 *
 * @param state - The board to change.
 * @param name - A channel name; a name the board does not accept is ignored.
 * @param createdAt - When the channel was created.
 */
export function addChannel(
  state: BoardState,
  name: string,
  createdAt: string,
): void {
  if (!isValidChannelName(name)) return;
  if (state.channels.has(name)) return;
  state.channels.set(name, { name, createdAt });
}

/**
 * Subscribes an agent to a channel or a thread.
 *
 * @param state - The board to change.
 * @param agentPath - The canonical path of the agent.
 * @param channel - The channel to follow, when one is named.
 * @param thread - The thread to follow, when one is named.
 */
export function addSubscription(
  state: BoardState,
  agentPath: string,
  channel: string | undefined,
  thread: number | undefined,
): void {
  const subscription = subscriptionOf(state, agentPath);
  if (channel !== undefined) subscription.channels.add(channel);
  if (thread !== undefined) subscription.threads.add(thread);
}

/**
 * Unsubscribes an agent from a channel or a thread.
 *
 * @param state - The board to change.
 * @param agentPath - The canonical path of the agent.
 * @param channel - The channel to stop following, when one is named.
 * @param thread - The thread to stop following, when one is named.
 */
export function removeSubscription(
  state: BoardState,
  agentPath: string,
  channel: string | undefined,
  thread: number | undefined,
): void {
  const subscription = state.subscriptions.get(agentPath);
  if (!subscription) return;
  if (channel !== undefined) subscription.channels.delete(channel);
  if (thread !== undefined) subscription.threads.delete(thread);
}

/**
 * Folds one board event into the state.
 *
 * @param state - The board to change.
 * @param event - The event to read.
 */
export function applyBoardEvent(state: BoardState, event: KernelEvent): void {
  switch (event.type) {
    case "board.channel_created":
      applyChannel(state, event);
      return;
    case "board.post_created":
      applyPost(state, event);
      return;
    case "board.subscribed":
      applySubscription(state, event, true);
      return;
    case "board.unsubscribed":
      applySubscription(state, event, false);
      return;
    default:
      return;
  }
}

/**
 * Folds a channel event into the board.
 *
 * @param state - The board to change.
 * @param event - The event to read.
 */
function applyChannel(state: BoardState, event: KernelEvent): void {
  const name = event.data.name;
  if (typeof name !== "string" || !isValidChannelName(name)) return;
  if (state.channels.has(name)) return;
  const createdAt =
    typeof event.data.createdAt === "string" ? event.data.createdAt : event.ts;
  state.channels.set(name, { name, createdAt });
}

/**
 * Folds a post event into the board.
 *
 * @param state - The board to change.
 * @param event - The event to read.
 */
function applyPost(state: BoardState, event: KernelEvent): void {
  const post = postFromEvent(event);
  if (post === null || state.posts.has(post.id)) return;
  ensureChannel(state, post.channel, event.ts);
  storePost(state, post);
  subscribeAuthor(state, post);
}

/**
 * Builds the post an event carries, when its fields are usable.
 *
 * @param event - What the event carries for the post.
 * @returns The post, or null when a field is missing or malformed.
 */
function postFromEvent(event: KernelEvent): BoardPost | null {
  const id = numberField(event.data.post);
  const thread = numberField(event.data.thread);
  const channel = textField(event.data.channel);
  const author = textField(event.data.author);
  const body = textField(event.data.body);
  if (id === null || thread === null) return null;
  if (channel === null || author === null || body === null) return null;
  return {
    id,
    thread,
    channel,
    author,
    body,
    time: textField(event.data.time) ?? event.ts,
    mentions: readMentions(event.data.mentions),
    ...(event.data.system === true ? { system: true } : {}),
    ...(typeof event.data.sourceSeq === "number"
      ? { sourceSeq: event.data.sourceSeq }
      : {}),
  };
}

/**
 * Makes sure the board holds the channel of a post.
 *
 * @param state - The board to change.
 * @param channel - The channel the post lives in.
 * @param createdAt - When the channel is dated when it is new.
 */
function ensureChannel(
  state: BoardState,
  channel: string,
  createdAt: string,
): void {
  if (state.channels.has(channel)) return;
  state.channels.set(channel, { name: channel, createdAt });
}

/**
 * Subscribes the author of a post to its thread.
 *
 * @param state - The board to change.
 * @param post - The post that was stored.
 */
function subscribeAuthor(state: BoardState, post: BoardPost): void {
  if (post.system === true || post.author === "user") return;
  subscriptionOf(state, post.author).threads.add(post.thread);
}

/**
 * Reads the mentions of a post event.
 *
 * @param value - What the event carries.
 * @returns The mentions, without the entries that are not strings.
 */
function readMentions(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

/**
 * Folds a subscription event into the board.
 *
 * @param state - The board to change.
 * @param event - The event to read.
 * @param subscribe - Whether the agent subscribed or unsubscribed.
 */
function applySubscription(
  state: BoardState,
  event: KernelEvent,
  subscribe: boolean,
): void {
  if (event.agent === undefined) return;
  const channel =
    typeof event.data.channel === "string" ? event.data.channel : undefined;
  const thread = numberField(event.data.thread) ?? undefined;
  if (subscribe) addSubscription(state, event.agent, channel, thread);
  else removeSubscription(state, event.agent, channel, thread);
}

/**
 * Whether the board already holds the post derived from an event.
 *
 * @param state - The board to read.
 * @param sourceSeq - The number of the event.
 * @returns Whether a post names it.
 */
export function hasSource(state: BoardState, sourceSeq: number): boolean {
  for (const post of state.posts.values()) {
    if (post.sourceSeq === sourceSeq) return true;
  }
  return false;
}

/**
 * Whether the board already holds a body.
 *
 * @param state - The board to read.
 * @param body - The body to look for.
 * @returns Whether a post has exactly that body.
 */
export function hasBody(state: BoardState, body: string): boolean {
  for (const post of state.posts.values()) {
    if (post.body === body) return true;
  }
  return false;
}

/**
 * The summary an event of the runtime channel carries.
 *
 * @param event - The event to read.
 * @returns The text, or undefined when the event carries none.
 */
export function runtimeSummaryOf(event: KernelEvent): string | undefined {
  for (const key of ["summary", "text", "message"]) {
    const value = event.data[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return undefined;
}

/**
 * Adds a runtime summary an older log recorded as an ordinary event.
 *
 * Before the board recorded its own posts, a runtime summary was an event with
 * `channel: "runtime"`. The fold turns such an event into a system post,
 * unless the log already holds a post for the same event or the same text, so
 * that it never duplicates one.
 *
 * @param state - The board to change.
 * @param event - The event to read.
 * @param author - The canonical path the post is attributed to.
 */
export function applyLegacySummary(
  state: BoardState,
  event: KernelEvent,
  author: string = RUNTIME_AUTHOR,
): void {
  if (event.type.startsWith("board.")) return;
  if (event.data.channel !== "runtime") return;
  const text = runtimeSummaryOf(event);
  if (text === undefined) return;
  if (hasSource(state, event.seq) || hasBody(state, text)) return;
  if (!state.channels.has("runtime")) {
    state.channels.set("runtime", { name: "runtime", createdAt: event.ts });
  }
  state.counter += 1;
  const id = state.counter;
  storePost(state, {
    id,
    channel: "runtime",
    thread: id,
    author,
    time: event.ts,
    body: text,
    mentions: [],
    system: true,
    sourceSeq: event.seq,
  });
}

/**
 * Rebuilds a board from its event log (FR-B-7, FR-L-8).
 *
 * The default channels come first, then the board events, then the legacy
 * runtime summaries an older daemon recorded as ordinary events. This is the
 * one rebuild both the live fold and the recovery use.
 *
 * @param state - The board to change.
 * @param events - The events of the session, in order.
 * @param createdAt - When a default channel is dated when it is new.
 */
export function rebuildBoardState(
  state: BoardState,
  events: readonly KernelEvent[],
  createdAt: string,
): void {
  for (const name of DEFAULT_CHANNELS) {
    if (state.channels.has(name)) continue;
    state.channels.set(name, { name, createdAt });
  }
  for (const event of events) applyBoardEvent(state, event);
  for (const event of events) applyLegacySummary(state, event);
}
