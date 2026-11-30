/**
 * The data the interface works on, and the pure functions that derive it.
 *
 * The interface gets every value through the host bridge; this module holds
 * the shapes the server tools answer with and the derivations the panels need:
 * conversations from events, activities from events, question fields from a
 * question schema, limits from the form, and the small formatting helpers.
 *
 * Nothing here imports Node, the runtime or the server tier, so the bundle
 * stays free of Node polyfills and of server-only code (the dependency rules
 * enforce it).
 *
 * @file The data model and pure derivations of the interface.
 */

/** One value of a tool result, when it is an object. */
export type UnknownRecord = Record<string, unknown>;

/**
 * Reads a value as an object, or gives an empty one.
 *
 * @param value - The value to read.
 * @returns The value as a record, or an empty record.
 */
export function asRecord(value: unknown): UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as UnknownRecord)
    : {};
}

/**
 * The text inside a content block, a content array or a plain string.
 *
 * The ACP updates wrap their text in different shapes (`content`,
 * `content.text`, an array of blocks). This reads all of them.
 *
 * @param value - The value to read.
 * @returns The text, or an empty string when there is none.
 */
export function extractText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(extractText).join("");
  const record = asRecord(value);
  if (typeof record.text === "string") return record.text;
  if (record.content !== undefined) return extractText(record.content);
  return "";
}

/** The states a session is in (FR-S-2). */
export type SessionState =
  "starting" | "idle" | "running" | "paused" | "error" | "ended";

/** The states an agent is in (FR-T-2). */
export type AgentStatus =
  | "pending_init"
  | "running"
  | "completed"
  | "interrupted"
  | "errored"
  | "crashed"
  | "shutdown";

/** The limits a session runs with (FR-R-1). */
export interface LimitsView {
  /** How many agents may run a turn at once. */
  readonly concurrency: number;
  /** How many agents may be alive. */
  readonly livingAgents: number;
  /** How deep the tree may grow. */
  readonly depth: number;
  /** How long one turn may take, in milliseconds. */
  readonly turnTimeoutMs: number;
  /** How long the session may be active, in milliseconds. */
  readonly activeTimeMs: number;
  /** How many tokens the session may spend. */
  readonly maxTokens?: number;
  /** How much the session may spend. */
  readonly maxCost?: number;
  /** The shortest `wait_agent` timeout. */
  readonly waitAgentMinMs?: number;
  /** The longest `wait_agent` timeout. */
  readonly waitAgentMaxMs?: number;
  /** The `wait_agent` timeout used by default. */
  readonly waitAgentDefaultMs?: number;
  /** How long an idle agent may live before it is unloaded. */
  readonly idleUnloadMs?: number;
}

/** The reason a session is paused (FR-R-5). */
export interface PauseView {
  /** The limit that was reached. */
  readonly reason: "active_time" | "tokens" | "cost";
  /** When the session paused. */
  readonly since: string;
  /** The summary the runtime wrote. */
  readonly summary: string;
}

/** The metadata of a session, as the snapshot carries it (FR-L-3). */
export interface SessionView {
  /** The id of the session. */
  readonly id: string;
  /** The title the user gave it. */
  readonly title: string;
  /** The kind of agent the root runs. */
  readonly agentKind: string;
  /** The working directory. */
  readonly workspace: string;
  /** The state of the session. */
  readonly state: SessionState;
  /** When the session was created. */
  readonly createdAt: string;
  /** When the session last changed. */
  readonly updatedAt: string;
  /** How many items wait for the user. */
  readonly pendingCount: number;
  /** Why the session failed, when it did. */
  readonly error?: string;
  /** Whether the working directory is a git repository. */
  readonly gitRepository: boolean;
  /** The branch of the working directory. */
  readonly branch?: string;
  /** Whether the daemon stopped under the session. */
  readonly interrupted?: boolean;
  /** When the daemon stopped under the session. */
  readonly interruptedAt?: string;
  /** Whether the root cannot be governed. */
  readonly unmanaged?: boolean;
  /** Why the root cannot be governed. */
  readonly unmanagedReason?: string;
  /** Why the session is paused. */
  readonly paused?: PauseView;
  /** How the root was continued the last time. */
  readonly resumeMode?: "load" | "fresh";
  /** How long the session has been active. */
  readonly activeTimeMs?: number;
}

/** One agent as the snapshot shows it (FR-U-5). */
export interface AgentView {
  /** The canonical path. */
  readonly path: string;
  /** The task name. */
  readonly name: string;
  /** The parent path, or null for the root. */
  readonly parent: string | null;
  /** How deep the agent is. */
  readonly depth: number;
  /** The state of the agent. */
  readonly status: AgentStatus;
  /** The kind of agent. */
  readonly kind: string;
  /** Whether the agent works in a worktree. */
  readonly worktree: boolean;
  /** The branch of the worktree. */
  readonly worktreeBranch?: string;
  /** Where the worktree lives. */
  readonly worktreePath?: string;
  /** How many pending items came from the agent. */
  readonly pendingCount: number;
  /** When the agent last did something. */
  readonly lastActivityAt?: number;
}

/** The usage of one agent (FR-R-3). */
export interface AgentUsageView {
  /** The canonical path. */
  readonly path: string;
  /** The tokens spent. */
  readonly tokens: number;
  /** The money spent. */
  readonly cost: number;
  /** Whether the agent reported its usage. */
  readonly reported: boolean;
  /** The context window, when it was reported. */
  readonly context?: { used: number; size: number };
}

/** The usage of a whole session (FR-R-3). */
export interface UsageView {
  /** The tokens spent. */
  readonly tokens: number;
  /** The money spent. */
  readonly cost: number;
  /** Whether any agent reported its usage. */
  readonly reported: boolean;
  /** The usage per agent. */
  readonly agents: readonly AgentUsageView[];
}

/** One option of a permission request. */
export interface PermissionOptionView {
  /** The identifier the agent uses. */
  readonly optionId: string;
  /** The label the agent gave. */
  readonly name: string;
  /** The kind the protocol names. */
  readonly kind: string;
}

/** The choices a permission request offers (A-11, FR-P-6). */
export interface PendingOptionsView {
  /** The option that allows the action once. */
  readonly allowOnce?: PermissionOptionView;
  /** The option that rejects the action. */
  readonly reject?: PermissionOptionView;
  /** The options verbatim, when they cannot be recognised. */
  readonly verbatim: readonly PermissionOptionView[];
}

/** One item that waits for the user (FR-U-8). */
export interface PendingItemView {
  /** The number of the item. */
  readonly id: number;
  /** The session it belongs to. */
  readonly sessionId: string;
  /** The agent it came from. */
  readonly agentPath: string;
  /** Whether it is a permission request or a question. */
  readonly kind: "permission" | "question";
  /** The title the user sees. */
  readonly title: string;
  /** What the item is about. */
  readonly description: string;
  /** The context the agent attached. */
  readonly context: unknown;
  /** The choices of a permission request. */
  readonly options?: PendingOptionsView;
  /** The fields of a question. */
  readonly fields?: unknown;
  /** When the item arrived. */
  readonly at: string;
  /** The rule that matched, and why the item was not auto-approved. */
  readonly rule?: string;
}

/** One channel of the board (FR-U-9). */
export interface ChannelView {
  /** The name of the channel. */
  readonly name: string;
  /** When it was created. */
  readonly createdAt: string;
  /** How many threads it holds. */
  readonly threadCount: number;
  /** How many posts it holds. */
  readonly postCount: number;
}

/** One thread as a channel listing shows it (FR-U-9, A-22). */
export interface BoardThreadSummaryView {
  /** The number of the root post. */
  readonly id: number;
  /** The channel the thread lives in. */
  readonly channel: string;
  /** Who started the thread. */
  readonly author: string;
  /** When the root post was written. */
  readonly time: string;
  /** The preview of the root post. */
  readonly preview: string;
  /** How many replies the thread holds. */
  readonly replyCount: number;
  /** When the last post was written. */
  readonly lastPostAt: string;
}

/** One post of a listing, with a preview only (A-22). */
export interface BoardPostPreviewView {
  /** The number of the post. */
  readonly id: number;
  /** The channel the post lives in. */
  readonly channel: string;
  /** The thread the post belongs to. */
  readonly thread: number;
  /** Who wrote the post. */
  readonly author: string;
  /** When the post was written. */
  readonly time: string;
  /** The preview of the body. */
  readonly preview: string;
  /** The agents the post mentions. */
  readonly mentions: readonly string[];
}

/** One post with its whole body, from a `post_id` read (FR-B-5). */
export interface BoardPostView extends BoardPostPreviewView {
  /** The whole body. */
  readonly body: string;
  /** Whether the runtime wrote the post. */
  readonly system?: boolean;
}

/** One thread as a `thread_id` read shows it (FR-B-5). */
export interface BoardThreadView {
  /** The number of the root post. */
  readonly id: number;
  /** The channel the thread lives in. */
  readonly channel: string;
  /** How many replies the thread holds. */
  readonly replyCount: number;
  /** The posts of the page, with previews only. */
  readonly posts: readonly BoardPostPreviewView[];
  /** The cursor of the next page of posts. */
  readonly nextCursor?: string;
}

/**
 * One page of a board listing (A-22).
 *
 * @template T - The type of one item.
 */
export interface BoardPageView<T> {
  /** The items of the page. */
  readonly items: readonly T[];
  /** The cursor of the next page, when there is one. */
  readonly nextCursor?: string;
}

/** The commands the tabs of the inspector run against one session. */
export interface SessionActions {
  /** The session the commands belong to. */
  readonly sessionId: string;
  /** Calls one host tool with the session id already filled in. */
  readonly run: (
    tool: string,
    args?: Record<string, unknown>,
  ) => Promise<ToolAnswer>;
  /** Reloads the snapshot and the session list. */
  readonly refresh: () => void | Promise<void>;
  /** Hands a Markdown export to the host, when it can download one. */
  readonly download?: (markdown: string) => Promise<boolean>;
}

/** The whole snapshot `session_get` answers with (FR-U-1). */
export interface SessionSnapshotView {
  /** The metadata of the session. */
  readonly session: SessionView;
  /** The agent tree, the root first. */
  readonly agents: readonly AgentView[];
  /** The usage of the session. */
  readonly usage: UsageView;
  /** How long the session has been active. */
  readonly activeTimeMs: number;
  /** The pending items. */
  readonly pending: {
    readonly count: number;
    readonly items: readonly PendingItemView[];
  };
  /** The limits in force. */
  readonly limits: LimitsView;
  /** The banners of the session. */
  readonly markers: {
    readonly unmanaged: boolean;
    readonly unmanagedReason?: string;
    readonly interrupted: boolean;
    readonly interruptedAt?: string;
    readonly resumeMode?: "load" | "fresh";
    readonly paused?: PauseView;
  };
  /** The board summary. */
  readonly board: { readonly channels: readonly ChannelView[] };
  /** The interface settings of the user (FR-X-1, FR-U-14). */
  readonly ui?: { readonly locale?: string };
}

/** One agent kind as `agents_list` shows it (FR-S-9). */
export interface AgentKindView {
  /** The kind. */
  readonly kind: string;
  /** The name shown to the user. */
  readonly title: string;
  /** The launch command. */
  readonly command?: string;
  /** Whether the command was found. */
  readonly installed?: boolean;
  /** What the last probe found. */
  readonly probed?: string;
  /** Whether the kind cannot be governed by the permission rules. */
  readonly unmanaged?: boolean;
  /** Why it cannot be governed. */
  readonly unmanagedReason?: string;
}

/** One event of a session (FR-L-2). */
export interface EventView {
  /** The number of the event. */
  readonly seq: number;
  /** When it was written. */
  readonly ts: string;
  /** The type of the event. */
  readonly type: string;
  /** The agent the event is about, when it is about one. */
  readonly agent?: string;
  /** What the event carries. */
  readonly data: UnknownRecord;
}

/** The reply of a tool, as the interface reads it. */
export interface ToolAnswer {
  /** The structured answer. */
  readonly structured: UnknownRecord;
  /** The human-readable text fallback. */
  readonly text: string;
  /** Whether the call failed. */
  readonly isError: boolean;
}

/**
 * The type of an event, with the doubled prefix normalized.
 *
 * The ACP client layer records some events under `agent.agent.*`; the
 * interface treats them as their `agent.*` type.
 *
 * @param event - The event to read.
 * @returns The normalized type.
 */
export function eventTypeOf(event: EventView): string {
  return event.type.startsWith("agent.agent.")
    ? event.type.slice("agent.".length)
    : event.type;
}

/**
 * The text of an event, from the shapes the ACP updates use.
 *
 * @param event - The event to read.
 * @returns The text, or an empty string.
 */
export function eventText(event: EventView): string {
  return extractText(event.data.content ?? event.data.text ?? event.data);
}

/**
 * One item of the conversation (FR-U-4).
 */
export interface ConversationItem {
  /** A key that is stable within the conversation. */
  readonly key: string;
  /** Who said it. */
  readonly role: "user" | "agent" | "system";
  /** The agent that said it, for an agent message. */
  readonly agent?: string;
  /** The text. */
  readonly text: string;
  /** Whether the message is still being streamed. */
  readonly streaming?: boolean;
}

/** A message the user sent in this page, before the runtime logs one. */
export interface SentMessage {
  /** The agent the message went to. */
  readonly agentPath: string;
  /** What the user said. */
  readonly text: string;
}

/**
 * The text of a system note, when the event is one.
 *
 * @param event - The event to read.
 * @returns The note, or undefined when the event is not a note.
 */
export function systemNoteOf(event: EventView): string | undefined {
  const make = NOTE_MAKERS[eventTypeOf(event)];
  return make?.(event);
}

/**
 * The note of every event type that the conversation shows as a system note.
 *
 * A permission request is not a note by itself, and a decision the runtime
 * made by a rule or by a collaboration tool is not shown either: the old
 * conversation showed one note only when the user answered (A-27).
 */
const NOTE_MAKERS: Readonly<
  Record<string, (event: EventView) => string | undefined>
> = {
  "agent.status_changed": (event) =>
    `${event.agent ?? "The agent"} is ${String(event.data.status ?? "unknown")}.`,
  "agent.turn_ended": (event) =>
    `${event.agent ?? "The agent"} ended its turn (${String(event.data.status ?? "unknown")}).`,
  "session.state_changed": (event) =>
    `The session is ${String(event.data.state ?? "unknown")}.`,
  "session.paused": (event) =>
    String(event.data.summary ?? "The session was paused."),
  "agent.unmanaged": (event) =>
    `The agent is unmanaged: ${String(event.data.reason ?? "no reason given")}.`,
  // A request is not a note by itself: the old conversation showed one only
  // when the user answered (A-27).
  "permission.requested": () => undefined,
  "permission.decided": (event) => {
    const decidedBy = event.data.decidedBy;
    // A legacy event carries no `decidedBy`; it is the user's answer.
    if (decidedBy !== undefined && decidedBy !== "user") return undefined;
    return `A permission request of ${event.agent ?? "an agent"} was answered.`;
  },
};

/**
 * Builds the conversation of one agent (FR-U-4).
 *
 * Streamed fragments of one reply are merged, a complete reply replaces the
 * fragment it completes, and the session notes are shown among the messages.
 * Messages the user sent in this page are appended, so that a just-sent line
 * is visible before the runtime's event arrives.
 *
 * @param events - The events read so far.
 * @param agentPath - The agent whose conversation is shown.
 * @param sent - The messages this page sent.
 * @returns The conversation, oldest first.
 */
export function buildConversation(
  events: readonly EventView[],
  agentPath: string,
  sent: readonly SentMessage[] = [],
): ConversationItem[] {
  const items: ConversationItem[] = [];
  for (const event of events) appendEvent(items, event, agentPath);
  sent.forEach((message, index) => {
    if (message.agentPath !== agentPath) return;
    items.push({ key: `sent-${index}`, role: "user", text: message.text });
  });
  return items;
}

/**
 * Appends one event to a conversation, when it belongs to it.
 *
 * @param items - The conversation built so far.
 * @param event - The event to add.
 * @param agentPath - The agent whose conversation is shown.
 */
function appendEvent(
  items: ConversationItem[],
  event: EventView,
  agentPath: string,
): void {
  const type = eventTypeOf(event);
  if (type === "message.user") {
    appendUser(items, event, agentPath);
    return;
  }
  if (event.agent !== agentPath) {
    if (event.agent === undefined) appendNote(items, event);
    return;
  }
  if (type === "agent.message" || type === "agent.message.delta") {
    appendMessage(items, event, agentPath, type === "agent.message.delta");
    return;
  }
  appendNote(items, event);
}

/**
 * Appends a user message, unless it was sent to another agent.
 *
 * @param items - The conversation built so far.
 * @param event - The user-message event.
 * @param agentPath - The agent whose conversation is shown.
 */
function appendUser(
  items: ConversationItem[],
  event: EventView,
  agentPath: string,
): void {
  if (
    typeof event.data.target === "string" &&
    event.data.target !== agentPath
  ) {
    return;
  }
  items.push({
    key: `e${event.seq}`,
    role: "user",
    text: extractText(event.data.text ?? event.data.message),
  });
}

/**
 * Appends the system note of an event, when it has one.
 *
 * @param items - The conversation built so far.
 * @param event - The event to read.
 */
function appendNote(items: ConversationItem[], event: EventView): void {
  const note = systemNoteOf(event);
  if (note === undefined) return;
  items.push({ key: `e${event.seq}`, role: "system", text: note });
}

/**
 * Appends a reply fragment, merging it with the reply it continues.
 *
 * @param items - The conversation built so far.
 * @param event - What happened in the reply.
 * @param agentPath - The agent that replied.
 * @param delta - Whether the event is a fragment or a complete reply.
 */
function appendMessage(
  items: ConversationItem[],
  event: EventView,
  agentPath: string,
  delta: boolean,
): void {
  const text = eventText(event);
  const last = items[items.length - 1];
  const continues =
    last !== undefined &&
    last.role === "agent" &&
    last.agent === agentPath &&
    last.streaming === true;
  if (continues) {
    items[items.length - 1] = {
      ...last,
      text: delta ? last.text + text : text,
      streaming: delta,
    };
    return;
  }
  items.push({
    key: `e${event.seq}`,
    role: "agent",
    agent: agentPath,
    text,
    ...(delta ? { streaming: true } : {}),
  });
}

/** The kinds of activity the activity stream filters by (FR-U-6). */
export type ActivityFilter =
  "all" | "message" | "tool_call" | "command_output" | "plan" | "usage";

/** The kind of one activity. */
export type ActivityKind =
  | "message"
  | "tool_call"
  | "command_output"
  | "plan"
  | "usage"
  | "thought"
  | "other";

/** One item of the activity stream (FR-U-6). */
export interface Activity {
  /** A key that is stable within the stream. */
  readonly key: string;
  /** The number of the event it came from. */
  readonly seq: number;
  /** What kind of activity it is. */
  readonly kind: ActivityKind;
  /** The agent it belongs to. */
  readonly agent?: string;
  /** The short label: the tool name, the agent, or the kind. */
  readonly label: string;
  /** The visible text, cut short when it is long. */
  readonly text: string;
  /** The whole text, when it was cut. */
  readonly full?: string;
  /** Whether the text was cut. */
  readonly truncated?: boolean;
}

/** How many characters of an activity are shown before it is cut. */
export const ACTIVITY_TEXT_LIMIT = 300;

/**
 * Cuts a text short and says that it was cut.
 *
 * @param text - The text to cut.
 * @param limit - How many characters stay visible.
 * @returns The visible text and whether it was cut.
 */
export function truncateActivity(
  text: string,
  limit: number = ACTIVITY_TEXT_LIMIT,
): { text: string; truncated: boolean } {
  return text.length <= limit
    ? { text, truncated: false }
    : { text: `${text.slice(0, limit)}…`, truncated: true };
}

/**
 * The command output inside a tool-call update, when it carries one.
 *
 * @param data - The data of the event.
 * @returns The output, or an empty string.
 */
function commandOutputOf(data: UnknownRecord): string {
  const raw = data.rawOutput ?? data.output ?? data.content;
  if (raw === undefined) return "";
  return typeof raw === "string" ? raw : extractText(raw);
}

/**
 * A short description of the arguments of a tool call.
 *
 * @param data - The data of the event.
 * @returns The arguments as compact JSON, cut short.
 */
function briefArguments(data: UnknownRecord): string {
  const raw = data.rawInput ?? data.input ?? data.arguments;
  if (raw === undefined) return "";
  const text = typeof raw === "string" ? raw : JSON.stringify(raw);
  return truncateActivity(text, 160).text;
}

/**
 * Builds the activity stream of one agent (FR-U-6).
 *
 * @param events - The events read so far.
 * @param agentPath - The agent whose activity is shown.
 * @returns The activities, oldest first.
 */
export function buildActivities(
  events: readonly EventView[],
  agentPath: string,
): Activity[] {
  const activities: Activity[] = [];
  for (const event of events) {
    if (event.agent !== agentPath) continue;
    const type = eventTypeOf(event);
    const activity = activityOf(event, type);
    if (activity !== undefined) activities.push(activity);
    if (type === "agent.tool_call") {
      const output = commandOutputOf(event.data);
      if (output.length > 0) {
        const cut = truncateActivity(output);
        activities.push({
          key: `e${event.seq}-output`,
          seq: event.seq,
          kind: "command_output",
          ...(event.agent === undefined ? {} : { agent: event.agent }),
          label: "Command output",
          text: cut.text,
          full: output,
          truncated: cut.truncated,
        });
      }
    }
  }
  return activities;
}

/**
 * The main activity of one event, when it has one.
 *
 * @param event - What happened.
 * @param type - Its normalized type.
 * @returns The activity, or undefined when the event is not shown.
 */
function activityOf(event: EventView, type: string): Activity | undefined {
  return ACTIVITY_MAKERS[type]?.(event);
}

/** The makers of the activity of the event types the stream shows. */
const ACTIVITY_MAKERS: Readonly<
  Record<string, (event: EventView) => Activity>
> = {
  "agent.message": messageActivity,
  "agent.message.delta": messageActivity,
  "agent.tool_call": toolActivity,
  "agent.plan": planActivity,
  "agent.usage": usageActivity,
  "agent.thought": thoughtActivity,
};

/**
 * The key, the number and the agent every activity carries.
 *
 * @param event - The event the activity comes from.
 * @returns The shared part of the activity.
 */
function activityBase(
  event: EventView,
): Pick<Activity, "key" | "seq" | "agent"> {
  return {
    key: `e${event.seq}`,
    seq: event.seq,
    ...(event.agent === undefined ? {} : { agent: event.agent }),
  };
}

function textActivity(
  event: EventView,
  kind: ActivityKind,
  label: string,
): Activity {
  const full = eventText(event);
  const cut = truncateActivity(full);
  return {
    ...activityBase(event),
    kind,
    label,
    text: cut.text,
    ...(cut.truncated ? { full, truncated: true } : {}),
  };
}

function messageActivity(event: EventView): Activity {
  return textActivity(event, "message", event.agent ?? "agent");
}

function thoughtActivity(event: EventView): Activity {
  return textActivity(event, "thought", "Thought");
}

function toolActivity(event: EventView): Activity {
  return {
    ...activityBase(event),
    kind: "tool_call",
    label:
      extractText(event.data.title) ||
      extractText(event.data.kind) ||
      "tool call",
    text: briefArguments(event.data),
  };
}

function planActivity(event: EventView): Activity {
  const full = planText(event.data);
  const cut = truncateActivity(full);
  return {
    ...activityBase(event),
    kind: "plan",
    label: "Plan",
    text: cut.text,
    ...(cut.truncated ? { full, truncated: true } : {}),
  };
}

function usageActivity(event: EventView): Activity {
  return {
    ...activityBase(event),
    kind: "usage",
    label: "Usage",
    text: usageText(event.data),
  };
}

/**
 * Describes the entries of a plan.
 *
 * @param data - The data of the event.
 * @returns One line per entry, or the whole data as JSON.
 */
export function planText(data: UnknownRecord): string {
  const entries = data.entries;
  if (!Array.isArray(entries)) return JSON.stringify(data);
  return entries
    .map((entry) => {
      const item = asRecord(entry);
      const status = typeof item.status === "string" ? item.status : "pending";
      return `${status}: ${extractText(item.content)}`;
    })
    .join("\n");
}

/**
 * Describes a usage update.
 *
 * @param data - The data of the event.
 * @returns The tokens, the context and the cost.
 */
export function usageText(data: UnknownRecord): string {
  const used = typeof data.used === "number" ? data.used : 0;
  const size = typeof data.size === "number" ? data.size : 0;
  const cost = typeof data.cost === "number" ? `, cost ${data.cost}` : "";
  return `${used} token(s) of ${size} in context${cost}`;
}

/**
 * The activities that match a filter.
 *
 * @param activities - The whole stream.
 * @param filter - The kind to keep, or `all`.
 * @returns The matching activities.
 */
export function filterActivities(
  activities: readonly Activity[],
  filter: ActivityFilter,
): Activity[] {
  return filter === "all"
    ? [...activities]
    : activities.filter((activity) => activity.kind === filter);
}

/** The type of one field of a question. */
export type QuestionFieldType = "string" | "number" | "boolean" | "enum";

/** One field of a question (FR-U-8). */
export interface QuestionField {
  /** The name the answer is sent under. */
  readonly name: string;
  /** The label the user sees. */
  readonly label: string;
  /** The kind of value. */
  readonly type: QuestionFieldType;
  /** Whether a value is required. */
  readonly required: boolean;
  /** The choices, for an enum field. */
  readonly options?: readonly { value: string; label: string }[];
}

/**
 * Reads the fields of a question schema.
 *
 * The agent sends a JSON schema of the form the user fills in; a schema that
 * names no property yields no field.
 *
 * @param fields - The schema the agent sent.
 * @returns The fields, in the order the schema lists them.
 */
export function questionFields(fields: unknown): QuestionField[] {
  const schema = asRecord(fields);
  const properties = asRecord(schema.properties);
  const required = Array.isArray(schema.required)
    ? schema.required.filter((name): name is string => typeof name === "string")
    : [];
  return Object.entries(properties).map(([name, raw]) =>
    questionField(name, asRecord(raw), required.includes(name)),
  );
}

/**
 * Reads one field of a question schema.
 *
 * @param name - The property name.
 * @param definition - The schema of the property.
 * @param required - Whether the schema requires it.
 * @returns The form field.
 */
function questionField(
  name: string,
  definition: UnknownRecord,
  required: boolean,
): QuestionField {
  const type: QuestionFieldType =
    definition.type === "number" || definition.type === "integer"
      ? "number"
      : definition.type === "boolean"
        ? "boolean"
        : Array.isArray(definition.enum)
          ? "enum"
          : "string";
  const label = typeof definition.title === "string" ? definition.title : name;
  const options = Array.isArray(definition.enum)
    ? definition.enum.map((value) => ({
        value: String(value),
        label: String(value),
      }))
    : undefined;
  return {
    name,
    label,
    type,
    required,
    ...(options ? { options } : {}),
  };
}

/** The values of the limit inputs of the new-session form. */
export interface LimitFormValues {
  /** The concurrency slots. */
  readonly concurrency?: string;
  /** The living agents. */
  readonly livingAgents?: string;
  /** The tree depth. */
  readonly depth?: string;
  /** The turn timeout, in minutes. */
  readonly turnTimeoutMinutes?: string;
  /** The active time, in minutes. */
  readonly activeTimeMinutes?: string;
  /** The token budget. */
  readonly maxTokens?: string;
  /** The cost budget. */
  readonly maxCost?: string;
}

/**
 * Reads the limits of the form.
 *
 * An empty input is left out; a value that is not a positive number is named
 * in `invalid`. The depths of zero is valid. The two times are given in
 * minutes and become milliseconds.
 *
 * @param values - What the form holds.
 * @returns The limits and the names of the invalid inputs.
 */
export function parseLimits(values: LimitFormValues): {
  limits: Record<string, number>;
  invalid: string[];
} {
  const limits: Record<string, number> = {};
  const invalid: string[] = [];
  const simple: readonly [keyof LimitFormValues, string, boolean][] = [
    ["concurrency", "concurrency", false],
    ["livingAgents", "livingAgents", false],
    ["depth", "depth", true],
    ["maxTokens", "maxTokens", false],
    ["maxCost", "maxCost", false],
  ];
  for (const [input, key, allowZero] of simple) {
    readLimit(values[input], key, limits, invalid, allowZero);
  }
  readLimit(
    values.turnTimeoutMinutes,
    "turnTimeoutMs",
    limits,
    invalid,
    false,
    60_000,
  );
  readLimit(
    values.activeTimeMinutes,
    "activeTimeMs",
    limits,
    invalid,
    false,
    60_000,
  );
  return { limits, invalid };
}

/**
 * Reads one limit input into the result.
 *
 * @param raw - What the input holds.
 * @param key - Where the value is stored in the result.
 * @param limits - Where the valid value is written.
 * @param invalid - Where an invalid input is named.
 * @param allowZero - Whether zero is a valid value.
 * @param factor - What the value is multiplied by.
 */
function readLimit(
  raw: string | undefined,
  key: string,
  limits: Record<string, number>,
  invalid: string[],
  allowZero: boolean,
  factor = 1,
): void {
  const text = raw?.trim() ?? "";
  if (text.length === 0) return;
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0 || (!allowZero && value === 0)) {
    invalid.push(key);
    return;
  }
  limits[key] = value * factor;
}

/**
 * The agent the interface selects when none is chosen (FR-U-4).
 *
 * @param agents - The agents of the snapshot.
 * @returns The root when it is there, otherwise the first agent, otherwise the
 *   root path.
 */
export function defaultAgentPath(agents: readonly AgentView[]): string {
  const root = agents.find((agent) => agent.path === "/root");
  return root?.path ?? agents[0]?.path ?? "/root";
}

/**
 * Whether a kind must be confirmed before it is used (FR-P-2, A-10).
 *
 * @param kinds - The kinds `agents_list` answered with.
 * @param kind - The kind the form selected.
 * @returns Whether the kind is unmanaged.
 */
export function isUnmanagedKind(
  kinds: readonly AgentKindView[],
  kind: string,
): boolean {
  return kinds.find((entry) => entry.kind === kind)?.unmanaged === true;
}

/**
 * Whether an agent can no longer do anything (FR-T-2).
 *
 * @param status - The state of the agent.
 * @returns Whether the agent is closed or shut down.
 */
export function isClosed(status: AgentStatus): boolean {
  return status === "shutdown" || status === "crashed";
}

/**
 * Formats a duration for the interface.
 *
 * @param milliseconds - How long something lasted.
 * @returns A short human-readable duration.
 */
export function formatDuration(milliseconds: number): string {
  const seconds = Math.max(0, Math.round(milliseconds / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/**
 * Reads one entry of a board listing as a thread summary.
 *
 * @param value - The value the tool answered with.
 * @returns The summary, with safe defaults.
 */
function toThreadSummary(value: unknown): BoardThreadSummaryView {
  const record = asRecord(value);
  return {
    id: typeof record.id === "number" ? record.id : 0,
    channel: typeof record.channel === "string" ? record.channel : "",
    author: typeof record.author === "string" ? record.author : "",
    time: typeof record.time === "string" ? record.time : "",
    preview: typeof record.preview === "string" ? record.preview : "",
    replyCount: typeof record.replyCount === "number" ? record.replyCount : 0,
    lastPostAt: typeof record.lastPostAt === "string" ? record.lastPostAt : "",
  };
}

/**
 * Reads one entry of a board listing as a post preview.
 *
 * @param value - The value the tool answered with.
 * @returns The preview, with safe defaults.
 */
function toPostPreview(value: unknown): BoardPostPreviewView {
  const record = asRecord(value);
  return {
    id: typeof record.id === "number" ? record.id : 0,
    channel: typeof record.channel === "string" ? record.channel : "",
    thread: typeof record.thread === "number" ? record.thread : 0,
    author: typeof record.author === "string" ? record.author : "",
    time: typeof record.time === "string" ? record.time : "",
    preview: typeof record.preview === "string" ? record.preview : "",
    mentions: Array.isArray(record.mentions)
      ? record.mentions.filter(
          (entry): entry is string => typeof entry === "string",
        )
      : [],
  };
}

/**
 * Reads one post with its whole body.
 *
 * @param value - The value the tool answered with.
 * @returns The post, or null when the value is not an object.
 */
function toPost(value: unknown): BoardPostView | null {
  const record = asRecord(value);
  if (Object.keys(record).length === 0) return null;
  return {
    ...toPostPreview(value),
    body: typeof record.body === "string" ? record.body : "",
    ...(record.system === true ? { system: true } : {}),
  };
}

/**
 * Reads the channels of a `board_read` answer.
 *
 * @param answer - The answer of the tool.
 * @returns The channels, or an empty list.
 */
export function channelsOf(answer: ToolAnswer): ChannelView[] {
  return arrayOf(answer, "channels").map((value) => {
    const record = asRecord(value);
    return {
      name: typeof record.name === "string" ? record.name : "",
      createdAt: typeof record.createdAt === "string" ? record.createdAt : "",
      threadCount:
        typeof record.threadCount === "number" ? record.threadCount : 0,
      postCount: typeof record.postCount === "number" ? record.postCount : 0,
    };
  });
}

/**
 * Reads one page of threads from a `board_read` answer.
 *
 * @param answer - The answer of the tool.
 * @returns The threads and the cursor of the next page.
 */
export function threadsOf(
  answer: ToolAnswer,
): BoardPageView<BoardThreadSummaryView> {
  return pageOf(answer, "threads", toThreadSummary);
}

/**
 * Reads one page of posts from a `board_read` answer.
 *
 * @param answer - The answer of the tool.
 * @returns The posts and the cursor of the next page.
 */
export function postsOf(
  answer: ToolAnswer,
): BoardPageView<BoardPostPreviewView> {
  return pageOf(answer, "posts", toPostPreview);
}

/**
 * Reads the thread of a `board_read` answer.
 *
 * @param answer - The answer of the tool.
 * @returns The thread, or null when the answer carries none.
 */
export function threadOf(answer: ToolAnswer): BoardThreadView | null {
  const thread = asRecord(answer.structured.thread);
  if (Object.keys(thread).length === 0) return null;
  return {
    id: typeof thread.id === "number" ? thread.id : 0,
    channel: typeof thread.channel === "string" ? thread.channel : "",
    replyCount: typeof thread.replyCount === "number" ? thread.replyCount : 0,
    posts: Array.isArray(thread.posts) ? thread.posts.map(toPostPreview) : [],
    ...(typeof thread.nextCursor === "string"
      ? { nextCursor: thread.nextCursor }
      : {}),
  };
}

/**
 * Reads one post of a `board_read` answer.
 *
 * @param answer - The answer of the tool.
 * @returns The post, or null when the answer carries none.
 */
export function postOf(answer: ToolAnswer): BoardPostView | null {
  return toPost(answer.structured.post);
}

/**
 * Reads the array of a name out of an answer.
 *
 * @param answer - The answer of the tool.
 * @param key - The key the items are carried under.
 * @returns The values, or an empty list.
 */
function arrayOf(answer: ToolAnswer, key: string): unknown[] {
  const value = answer.structured[key];
  return Array.isArray(value) ? value : [];
}

/**
 * Reads one page of a name out of an answer.
 *
 * @param answer - The answer of the tool.
 * @param key - The key the items are carried under.
 * @param read - How one item is read.
 * @returns The items and the cursor of the next page.
 * @template T - The type of one item.
 */
function pageOf<T>(
  answer: ToolAnswer,
  key: string,
  read: (value: unknown) => T,
): BoardPageView<T> {
  return {
    items: arrayOf(answer, key).map(read),
    ...(typeof answer.structured.nextCursor === "string"
      ? { nextCursor: answer.structured.nextCursor }
      : {}),
  };
}

/**
 * The limits that raising an exhausted budget sends (FR-R-5, FR-U-10).
 *
 * The exhausted limit is doubled. Active time is raised by at least one
 * minute, so that a zero limit can still be lifted.
 *
 * @param limits - The limits in force.
 * @param reason - The limit that was reached.
 * @returns The limits to send to `session_set_limits`.
 */
export function raisedLimits(
  limits: LimitsView,
  reason: PauseView["reason"],
): Record<string, number> {
  if (reason === "tokens") {
    return { maxTokens: Math.max(1, Math.round((limits.maxTokens ?? 0) * 2)) };
  }
  if (reason === "cost") {
    return { maxCost: Math.max(1, (limits.maxCost ?? 0) * 2) };
  }
  return {
    activeTimeMs: Math.max(60_000, Math.round(limits.activeTimeMs * 2)),
  };
}

/**
 * The entries of a limit form that differ from the limits in force.
 *
 * Sending only the changed entries keeps an adjustment from silently
 * rewriting the other limits.
 *
 * @param current - The limits in force.
 * @param next - The limits the form produced.
 * @returns The entries that changed.
 */
export function changedLimits(
  current: LimitsView,
  next: Readonly<Record<string, number>>,
): Record<string, number> {
  const before = current as unknown as Readonly<Record<string, unknown>>;
  const changed: Record<string, number> = {};
  for (const [key, value] of Object.entries(next)) {
    if (before[key] !== value) changed[key] = value;
  }
  return changed;
}
