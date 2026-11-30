/**
 * Replay of a recorded run without an agent (design S-7, FR-K-6).
 *
 * A recording is the event log an evaluation run leaves behind (A-32). The
 * replay driver reads the agent-side inputs out of that log and feeds them
 * back, in the recorded order, through the runtime's driver seam. The
 * runtime and the kernel then derive the trace again, and the trace is
 * compared with the recording after the fields a replay cannot reproduce
 * (timestamps, process ids, tokens and machine paths) are normalised away.
 *
 * Nothing is re-executed: no agent is started, no verification command runs
 * and no git command runs. The prompt outcomes and the side-effect results
 * are the recorded ones.
 *
 * The limits of a replay are stated in {@link REPLAY_LIMITS}; they are part
 * of the command line output (design 4.6).
 *
 * @file Replay of a recorded run without an agent.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  AcpConnection,
  AcpConnectionOptions,
  InitializeOutcome,
} from "../runtime/acp/connection.js";
import type { AgentConnectionFactory } from "../runtime/agents.js";
import type { EventRecord } from "../runtime/events.js";
import { reduce, type KernelState } from "../runtime/kernel/reduce.js";
import type { Clock, TimerHandle } from "../runtime/ports/clock.js";
import type { RandomSource } from "../runtime/ports/random.js";
import type {
  CreateSessionInput,
  Session,
  WorkspaceGitState,
} from "../runtime/session.js";
import { createRuntimeState, type RuntimeState } from "../runtime/state.js";
import { WorktreeManager, type WorktreeInfo } from "../runtime/worktree.js";
import type {
  AcpEvent,
  AcpEventType,
  AgentKind,
  AskFirstOutcome,
  AskFirstSetting,
  ElicitationDecision,
  ElicitationRequest,
  Limits,
  PermissionDecision,
  PermissionOptionView,
  PermissionRequest,
  SessionSnapshot,
} from "../runtime/types.js";

/** The session id the fake connection answers with; the log never holds it. */
const REPLAY_SESSION_ID = "replay-session";

/** The canonical path of the root agent. */
const ROOT_PATH = "/root";

/**
 * The three limits of a replay, in the words of design 4.6.
 *
 * The command line prints them verbatim, so that a replay is never mistaken
 * for a real run.
 */
export const REPLAY_LIMITS: readonly string[] = [
  "它不能预测真实 agent 对改动的反应。提示词、工具或规则一变，agent 的下一步就不再是录制里的那一步。从第一处分歧起，重放的结果不对应任何真实的运行。行为上的改动必须重新跑真实运行。",
  "两次真实运行之间只能用统计来比较。真实 agent 每次的时序和用词都不同，所以判断的方式里有「同一个任务多次运行的统计」。",
  "重放用的是记录下来的结果。副作用没有重新执行，文档和工具的输出里都不把它说成「重跑之后结果一样」。",
];

/** The event types the agent sends as session updates. */
const UPDATE_EVENT_TYPES: ReadonlySet<string> = new Set([
  "agent.message",
  "agent.message.delta",
  "agent.thought",
  "agent.tool_call",
  "agent.plan",
  "agent.usage",
  "agent.inner_subagent",
  "agent.other",
]);

/**
 * The recorded results of effects the runtime did not re-execute.
 *
 * A collaboration tool runs outside the ACP connection, so its call and its
 * result are fed back from the recording, in their recorded places.
 */
const EFFECT_EVENT_TYPES: ReadonlySet<string> = new Set([
  "runtime.tool_called",
  "runtime.tool_returned",
]);

/** The events the agent triggers and the runtime answers. */
const TRIGGER_EVENT_TYPES: ReadonlySet<string> = new Set([
  "permission.requested",
  "question.requested",
]);

/**
 * The keys a replay cannot reproduce and the comparison drops.
 *
 * Timestamps, process ids, tokens and the recorded machine paths fall in
 * here. The profile hash is configuration, not behaviour: a recording made
 * before profiles existed does not carry one, and a replay records the hash
 * of the profile it happened to run under. Dropping it lets the comparison
 * stay exact about what the runtime did rather than which configuration it
 * did it with. Anything else stays, so that the comparison is exact where it
 * can be.
 */
const DROPPED_KEYS: ReadonlySet<string> = new Set([
  "ts",
  "time",
  "createdAt",
  "at",
  "pid",
  "pgid",
  "token",
  "tokens",
  "authorization",
  "secret",
  "apiKey",
  "startedAt",
  "endedAt",
  "lastActivityAt",
  "profileHash",
]);

/**
 * What a driver needs to open one agent.
 */
export interface OpenAgentRequest {
  /** The kind of agent to run. */
  readonly kind: string;
  /** The working directory of the agent. */
  readonly cwd: string;
}

/**
 * How one prompt of an agent ended.
 */
export interface PromptOutcome {
  /** The reason the agent gave for stopping. */
  readonly stopReason: string;
}

/**
 * The channel to one opened agent (design 4.5).
 */
export interface AgentChannel {
  /**
   * Gives the agent one input and waits for its turn to end.
   *
   * @param text - What the agent is to do.
   * @returns The outcome the recording holds for the turn.
   */
  prompt(text: string): Promise<PromptOutcome>;
  /** Cancels the turn the agent is running. */
  cancel(): Promise<void>;
  /** Asks the agent to leave. */
  close(): Promise<void>;
  /** Kills the agent at once. */
  kill(): void;
}

/**
 * The driver that opens agents through a channel (design 4.5).
 */
export interface AgentDriver {
  /**
   * Opens one agent.
   *
   * @param request - What to open.
   * @returns The channel to the agent.
   */
  open(request: OpenAgentRequest): Promise<AgentChannel>;
}

/**
 * One prompt of the recording and the inputs the agent sent for it.
 */
interface RecordedTurn {
  /** The text the runtime sent. */
  readonly prompt: string;
  /** The reason the runtime recorded for sending it. */
  readonly reason: string;
  /** The updates, effect results and triggers between sent and returned. */
  readonly steps: readonly EventRecord[];
  /** The reason the recorded prompt returned. */
  readonly stopReason: string;
}

/**
 * The recording of one agent of the run.
 */
interface AgentRecording {
  /** The canonical path of the agent. */
  readonly path: string;
  /** The recorded `agent.started` event, when there is one. */
  readonly started?: EventRecord;
  /** The recorded `agent.prompt.opening` event, when there is one. */
  readonly opening?: EventRecord;
  /** The recorded `agent.ask_first_applied` event, when there is one. */
  readonly askFirst?: EventRecord;
  /** The prompts of the agent, in order. */
  readonly turns: readonly RecordedTurn[];
}

/**
 * A recording split into the parts a replay feeds.
 */
export interface ReplayRecording {
  /** The recorded `session.created` event. */
  readonly session: EventRecord;
  /** The agents, in the order the run started them. */
  readonly agents: readonly AgentRecording[];
  /** Every recorded event, in order, for the comparison. */
  readonly events: readonly EventRecord[];
}

/**
 * What one replay needs.
 */
export interface ReplayOptions {
  /**
   * The directory the replay works in.
   *
   * When it is absent, the replay creates a private temporary directory of
   * its own and removes it when the replay ends, also when it throws. A
   * caller that passes one keeps ownership of it, so the replay never
   * removes it.
   */
  readonly workspace?: string;
  /**
   * The events the produced trace is compared with.
   *
   * It defaults to the replayed events. A test that alters the inputs passes
   * the original recording here to see the difference.
   */
  readonly expected?: readonly EventRecord[];
  /**
   * Called with the directory the replay works in, once it is known.
   *
   * A caller that passes `workspace` is told that path; otherwise the replay
   * tells it the temporary directory it created. The tests use it to watch
   * the directory that the replay must remove.
   */
  readonly onWorkspace?: (workspace: string) => void;
}

/**
 * The first place two normalised traces differ.
 */
export interface ReplayDifference {
  /** The zero-based position in the trace. */
  readonly index: number;
  /** The sequence number of the expected event at that position. */
  readonly seq: number;
  /** The normalised line of the recording. */
  readonly expected: string;
  /** The normalised line of the replay. */
  readonly actual: string;
}

/**
 * The result of comparing two traces.
 */
export interface ReplayComparison {
  /** Whether every normalised line is the same. */
  readonly equal: boolean;
  /** The first difference, when there is one. */
  readonly first?: ReplayDifference;
  /** The normalised lines of the recording. */
  readonly expectedLines: readonly string[];
  /** The normalised lines of the replay. */
  readonly actualLines: readonly string[];
}

/**
 * What one replay produced.
 */
export interface ReplayResult {
  /** The events the replay produced. */
  readonly produced: readonly EventRecord[];
  /** The comparison with the recording. */
  readonly comparison: ReplayComparison;
  /** The kernel state after the event with the given sequence number. */
  readonly stateAt: (seq: number) => KernelState;
  /** How long the replay took, in milliseconds of wall-clock time. */
  readonly durationMs: number;
}

/**
 * The clock of a replay.
 *
 * It starts at the timestamp of the first recorded event and moves to the
 * timestamp of every event the driver feeds. The runtime's timers are kept
 * but never fire: the recorded prompt outcome decides how a turn ended, and
 * a replay must not time a turn out on its own.
 */
export class ReplayClock implements Clock {
  /** The current time, in milliseconds since the epoch. */
  #now: number;
  /** The number that tells the timers apart. */
  #next = 0;
  /** The timers the runtime has scheduled and not cancelled. */
  readonly #timers = new Map<number, () => void>();

  /**
   * Builds the clock of a replay.
   *
   * @param startMs - The time the first recorded event was written at.
   */
  constructor(startMs: number) {
    this.#now = Number.isFinite(startMs) ? startMs : 0;
  }

  /**
   * The current time of the replay.
   *
   * @returns The time, in milliseconds since the epoch.
   */
  now(): number {
    return this.#now;
  }

  /**
   * The current time, formatted for an event.
   *
   * @returns The time as an ISO 8601 string.
   */
  timestamp(): string {
    return new Date(this.#now).toISOString();
  }

  /**
   * Schedules a timer that a replay never fires.
   *
   * @param callback - What the timer would run.
   * @returns The handle that cancels it.
   */
  schedule(callback: () => void): TimerHandle {
    this.#next += 1;
    this.#timers.set(this.#next, callback);
    return { id: this.#next };
  }

  /**
   * Cancels a timer.
   *
   * @param handle - The handle {@link schedule} returned.
   */
  cancel(handle: TimerHandle): void {
    this.#timers.delete(handle.id as number);
  }

  /**
   * Moves the clock to the timestamp of the next recorded event.
   *
   * @param timeMs - The recorded time, in milliseconds since the epoch.
   */
  advanceTo(timeMs: number): void {
    if (Number.isFinite(timeMs) && timeMs > this.#now) this.#now = timeMs;
  }
}

/**
 * Whether a value is a plain record.
 *
 * @param value - The value to check.
 * @returns Whether it is a non-null object that is not an array.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The sequence number of an event, for an error message.
 *
 * @param event - The event to name.
 * @returns Its sequence number, or zero when it has none.
 */
function seqOf(event: EventRecord): number {
  return typeof event.seq === "number" ? event.seq : 0;
}

/**
 * Splits a recording into the parts a replay feeds.
 *
 * @param events - The recorded events, in order.
 * @returns The session, the agents and the whole log.
 * @throws Error when the log has no session or an agent turn does not end.
 */
export function parseReplayRecording(
  events: readonly EventRecord[],
): ReplayRecording {
  const session = events.find((event) => event.type === "session.created");
  if (!session) {
    throw new Error("The recording has no session.created event.");
  }
  const agents = new Map<
    string,
    { turns: RecordedTurn[]; record: MutableAgent }
  >();
  const order: MutableAgent[] = [];
  const open = new Map<string, { turn: MutableTurn }>();
  for (const event of events) {
    const path = event.agent;
    if (path === undefined) continue;
    const entry = agentEntry(path, agents, order);
    collectAgentPart(entry.record, event);
    if (event.type === "agent.prompt.sent") {
      open.set(path, { turn: startTurn(event) });
      continue;
    }
    if (event.type === "agent.prompt.returned") {
      finishTurn(open, agents, path, event);
      continue;
    }
    const turn = open.get(path)?.turn;
    if (turn && isFedEvent(event)) turn.steps.push(event);
  }
  if (open.size > 0) {
    throw new Error("The recording has a prompt that never returned.");
  }
  return { session, agents: freezeAgents(order), events };
}

/** An agent while the recording is being split. */
interface MutableAgent {
  /** The canonical path of the agent. */
  readonly path: string;
  /** The recorded start event. */
  started?: EventRecord;
  /** The recorded opening prompt event. */
  opening?: EventRecord;
  /** The recorded ask-first event. */
  askFirst?: EventRecord;
  /** The turns of the agent. */
  readonly turns: RecordedTurn[];
}

/** A turn while the recording is being split. */
interface MutableTurn {
  /** The text the runtime sent. */
  readonly prompt: string;
  /** Why the runtime sent it. */
  readonly reason: string;
  /** The fed events of the turn. */
  readonly steps: EventRecord[];
}

/**
 * Finds or creates the mutable entry of an agent.
 *
 * @param path - The canonical path of the agent.
 * @param byPath - The entries built so far.
 * @param order - The entries in the order they appeared.
 * @returns The agent and its turn list.
 */
function agentEntry(
  path: string,
  byPath: Map<string, { turns: RecordedTurn[]; record: MutableAgent }>,
  order: MutableAgent[],
): { turns: RecordedTurn[]; record: MutableAgent } {
  const known = byPath.get(path);
  if (known) return known;
  const record: MutableAgent = { path, turns: [] };
  const entry = { turns: record.turns, record };
  byPath.set(path, entry);
  order.push(record);
  return entry;
}

/**
 * Records the start of an agent from its recorded events.
 *
 * @param agent - The entry that collects this agent's recorded parts.
 * @param event - The recorded event that belongs to it.
 */
function collectAgentPart(agent: MutableAgent, event: EventRecord): void {
  if (event.type === "agent.started") agent.started = event;
  if (event.type === "agent.prompt.opening") agent.opening = event;
  if (event.type === "agent.ask_first_applied") agent.askFirst = event;
}

/**
 * Opens a turn from its recorded prompt.
 *
 * @param event - The `agent.prompt.sent` event.
 * @returns The turn being built.
 */
function startTurn(event: EventRecord): MutableTurn {
  const prompt = typeof event.data.text === "string" ? event.data.text : "";
  const reason =
    typeof event.data.reason === "string" ? event.data.reason : "direct";
  return { prompt, reason, steps: [] };
}

/**
 * Closes a turn from its recorded return.
 *
 * @param open - The turns being built, by agent.
 * @param agents - The agents being built, by agent.
 * @param path - The agent the turn belongs to.
 * @param event - The `agent.prompt.returned` event.
 * @throws Error when the turn did not end normally or no turn is open.
 */
function finishTurn(
  open: Map<string, { turn: MutableTurn }>,
  agents: Map<string, { turns: RecordedTurn[]; record: MutableAgent }>,
  path: string,
  event: EventRecord,
): void {
  const current = open.get(path);
  if (!current) {
    throw new Error(
      `The recording returns the prompt of ${path} at seq ${seqOf(event)} without sending it.`,
    );
  }
  open.delete(path);
  if (event.data.status !== "completed") {
    throw new Error(
      `The replay supports completed turns only; the turn of ${path} at seq ${seqOf(event)} ended as ${String(event.data.status)}.`,
    );
  }
  const stopReason =
    typeof event.data.reason === "string" ? event.data.reason : "end_turn";
  const agent = agents.get(path) as { turns: RecordedTurn[] };
  agent.turns.push({ ...current.turn, stopReason });
}

/**
 * Whether an event between a prompt and its return is fed back.
 *
 * @param event - The event to check.
 * @returns Whether a replay supplies it instead of the runtime producing it.
 */
function isFedEvent(event: EventRecord): boolean {
  return (
    UPDATE_EVENT_TYPES.has(event.type) ||
    EFFECT_EVENT_TYPES.has(event.type) ||
    TRIGGER_EVENT_TYPES.has(event.type)
  );
}

/**
 * Freezes the mutable agents into the recording shape.
 *
 * @param order - The agents in the order they appeared.
 * @returns The frozen agents.
 */
function freezeAgents(
  order: readonly MutableAgent[],
): readonly AgentRecording[] {
  return order.map((agent) => ({
    path: agent.path,
    started: agent.started,
    opening: agent.opening,
    askFirst: agent.askFirst,
    turns: agent.turns,
  }));
}

/**
 * Normalises one event for the comparison.
 *
 * @param event - The event to normalise.
 * @param workspace - The workspace path to rewrite.
 * @returns The event as a canonical JSON line.
 */
export function normaliseEvent(event: EventRecord, workspace: string): string {
  return normaliseEventWith(event, orderedWorkspaces([workspace]));
}

/**
 * Normalises one event with every path that becomes `<workspace>`.
 *
 * @param event - The event to normalise.
 * @param workspaces - The paths to rewrite, longest first.
 * @returns The event as a canonical JSON line.
 */
function normaliseEventWith(
  event: EventRecord,
  workspaces: readonly string[],
): string {
  return JSON.stringify(normaliseValue(event, workspaces));
}

/**
 * Orders the workspace paths so that a longer path is replaced first.
 *
 * A replay's produced trace holds the recorded path in the events it feeds
 * back and its own path in the events the runtime derives, so both are
 * rewritten. A shorter path that is a prefix of a longer one is replaced
 * second, so it cannot cut the longer one short.
 *
 * @param workspaces - The paths to rewrite.
 * @returns The non-empty paths, without duplicates, longest first.
 */
function orderedWorkspaces(workspaces: readonly string[]): readonly string[] {
  return [...new Set(workspaces)]
    .filter((workspace) => workspace.length > 0)
    .sort((left, right) => right.length - left.length);
}

/**
 * Normalises a value, dropping what a replay cannot reproduce.
 *
 * @param value - The value to normalise.
 * @param workspaces - The paths to rewrite, longest first.
 * @returns The normalised value.
 */
function normaliseValue(
  value: unknown,
  workspaces: readonly string[],
): unknown {
  if (typeof value === "string") return normalisePath(value, workspaces);
  if (Array.isArray(value)) {
    return value.map((item) => normaliseValue(item, workspaces));
  }
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    if (DROPPED_KEYS.has(key)) continue;
    out[key] = normaliseValue(value[key], workspaces);
  }
  return out;
}

/**
 * Rewrites the workspace paths inside a string.
 *
 * The recorded opening prompt and the tool titles carry the workspace, so
 * every string is rewritten, not only the field that names it.
 *
 * @param value - The string to rewrite.
 * @param workspaces - The paths to rewrite, longest first.
 * @returns The string with `<workspace>` in place of each path.
 */
function normalisePath(value: string, workspaces: readonly string[]): string {
  let out = value;
  for (const workspace of workspaces) {
    out = out.split(workspace).join("<workspace>");
  }
  return out;
}

/**
 * Compares the replayed trace with the recording, line by line.
 *
 * The recording and the replay worked in different directories, so each
 * trace is normalised with the directory it holds. Both become
 * `<workspace>`, which is what makes the comparison independent of the
 * machine the recording was made on.
 *
 * @param expected - The recorded events.
 * @param actual - The events the replay produced.
 * @param workspace - The directory the replay worked in.
 * @param expectedWorkspace - The directory the recording worked in; the
 *   replay's directory when the recording does not name one.
 * @returns The comparison and the first place it differs.
 */
export function compareTraces(
  expected: readonly EventRecord[],
  actual: readonly EventRecord[],
  workspace: string,
  expectedWorkspace = workspace,
): ReplayComparison {
  const expectedPaths = orderedWorkspaces([expectedWorkspace]);
  // The produced trace holds the recorded path in the events a replay feeds
  // back and the replay's own path in the events the runtime derives, so
  // both are rewritten on that side.
  const actualPaths = orderedWorkspaces([workspace, expectedWorkspace]);
  const expectedLines = expected.map((event) =>
    normaliseEventWith(event, expectedPaths),
  );
  const actualLines = actual.map((event) =>
    normaliseEventWith(event, actualPaths),
  );
  const first = firstDifference(expected, expectedLines, actual, actualLines);
  return {
    equal: first === undefined,
    ...(first === undefined ? {} : { first }),
    expectedLines,
    actualLines,
  };
}

/**
 * Finds the first position where two normalised traces differ.
 *
 * @param expected - The recorded events.
 * @param expectedLines - Their normalised lines.
 * @param actual - The replayed events.
 * @param actualLines - Their normalised lines.
 * @returns The first difference, or undefined when the traces are equal.
 */
function firstDifference(
  expected: readonly EventRecord[],
  expectedLines: readonly string[],
  actual: readonly EventRecord[],
  actualLines: readonly string[],
): ReplayDifference | undefined {
  const shared = Math.min(expectedLines.length, actualLines.length);
  for (let index = 0; index < shared; index += 1) {
    if (expectedLines[index] === actualLines[index]) continue;
    return differenceAt(expected, expectedLines, actualLines, index);
  }
  if (expectedLines.length === actualLines.length) return undefined;
  const index = shared;
  const event = (expected[index] ?? actual[index]) as EventRecord;
  return {
    index,
    seq: seqOf(event),
    expected: expectedLines[index] ?? "(no event)",
    actual: actualLines[index] ?? "(no event)",
  };
}

/**
 * Builds the difference at one position.
 *
 * @param expected - The recorded events.
 * @param expectedLines - Their normalised lines.
 * @param actualLines - The replayed lines.
 * @param index - The position that differs.
 * @returns The position and the two normalised lines.
 */
function differenceAt(
  expected: readonly EventRecord[],
  expectedLines: readonly string[],
  actualLines: readonly string[],
  index: number,
): ReplayDifference {
  return {
    index,
    seq: seqOf(expected[index] as EventRecord),
    expected: expectedLines[index] as string,
    actual: actualLines[index] as string,
  };
}

/**
 * Builds the permission request a recorded event stands for.
 *
 * @param event - The recorded `permission.requested` event.
 * @returns The request the runtime asked the agent side for.
 */
function permissionRequestOf(event: EventRecord): PermissionRequest {
  const data = event.data;
  const options = Array.isArray(data.options)
    ? (data.options as PermissionOptionView[])
    : [];
  return {
    sessionId:
      typeof data.sessionId === "string" ? data.sessionId : REPLAY_SESSION_ID,
    ...(typeof data.toolCallId === "string"
      ? { toolCallId: data.toolCallId }
      : {}),
    ...(typeof data.name === "string" ? { name: data.name } : {}),
    title: typeof data.title === "string" ? data.title : "",
    kind: typeof data.kind === "string" ? data.kind : "",
    ...(data.rawInput === undefined ? {} : { rawInput: data.rawInput }),
    options,
  };
}

/**
 * Builds the question a recorded event stands for.
 *
 * @param event - The recorded `question.requested` event.
 * @returns The question the runtime asked the agent side for.
 */
function elicitationRequestOf(event: EventRecord): ElicitationRequest {
  const data = event.data;
  return {
    sessionId:
      typeof data.sessionId === "string" ? data.sessionId : REPLAY_SESSION_ID,
    message: typeof data.message === "string" ? data.message : "",
    mode: typeof data.mode === "string" ? data.mode : "",
    ...(data.requestedSchema === undefined
      ? {}
      : { requestedSchema: data.requestedSchema }),
  };
}

/**
 * The turn a controlled channel is driving.
 *
 * The conductor of a replay feeds the recorded steps of the turn and then
 * finishes it; the channel only waits and returns the recorded outcome.
 */
interface ActiveTurn {
  /** The recorded turn being driven. */
  readonly turn: RecordedTurn;
  /** Settles once the channel is ready for the first step. */
  readonly ready: Promise<void>;
  /** Settles when the conductor finishes the turn. */
  readonly done: Promise<void>;
  /** Finishes the turn. */
  readonly finish: () => void;
}

/**
 * The channel of one recorded agent.
 *
 * It also answers the handshake calls of the runtime's connection seam, so
 * that the replay runs the ordinary runtime path instead of a second
 * implementation of it.
 *
 * In its default mode the channel feeds a recorded turn by itself. The
 * controlled mode is what {@link replayRecording} uses: the conductor feeds
 * each recorded step in the recorded global order, so that the turns of
 * several agents can interleave the way they did in the recording, and then
 * finishes the turn.
 */
export class RecordedAgentChannel implements AgentChannel {
  /** The recording of the agent this channel drives. */
  readonly #agent: AgentRecording;
  /** The clock every fed event moves to its recorded time. */
  readonly #clock: ReplayClock;
  /** Whether the conductor feeds the steps instead of the channel. */
  readonly #controlled: boolean;
  /** The options the runtime's connection seam handed over. */
  #options: AcpConnectionOptions | undefined;
  /** The position of the next prompt. */
  #turn = 0;
  /** The turn the conductor is driving, in controlled mode. */
  #active: ActiveTurn | undefined;

  /**
   * Builds the channel of one agent.
   *
   * @param agent - The recording of the agent.
   * @param clock - The clock the fed events advance.
   * @param controlled - Whether the conductor feeds the steps.
   */
  constructor(agent: AgentRecording, clock: ReplayClock, controlled = false) {
    this.#agent = agent;
    this.#clock = clock;
    this.#controlled = controlled;
  }

  /**
   * Remembers the callbacks the runtime handed to the connection seam.
   *
   * @param options - The options of the connection.
   * @returns This channel, for the factory.
   */
  attach(options: AcpConnectionOptions): RecordedAgentChannel {
    this.#options = options;
    return this;
  }

  /**
   * The canonical path of the recorded agent.
   *
   * @returns The path the recording holds.
   */
  get agentPath(): string {
    return this.#agent.path;
  }

  /**
   * Whether a turn is waiting for the conductor.
   *
   * @returns Whether a turn is active.
   */
  get hasActiveTurn(): boolean {
    return this.#active !== undefined;
  }

  /**
   * The process id of a replayed agent.
   *
   * @returns It is always undefined: no process runs.
   */
  get pid(): number | undefined {
    return undefined;
  }

  /**
   * Whether the replayed agent has exited.
   *
   * @returns It never has: the recording decides how the turn ended.
   */
  get exited(): boolean {
    return false;
  }

  /**
   * What is known about the exit of the replayed agent.
   *
   * @returns Undefined: it never exits.
   */
  get exitInfo(): undefined {
    return undefined;
  }

  /**
   * Reports the exit of the replayed agent.
   *
   * No process runs, so the promise settles at once. A failed prompt must not
   * wait on an exit that will never come.
   *
   * @returns The exit information of a process that never ran.
   */
  get exitSeen(): Promise<{
    readonly code: null;
    readonly signal: null;
    readonly stderrTail: string;
  }> {
    return Promise.resolve({ code: null, signal: null, stderrTail: "" });
  }

  /**
   * The standard error of the replayed agent.
   *
   * @returns Nothing: no process writes any.
   */
  get stderrTail(): string {
    return "";
  }

  /**
   * Answers the handshake from the recording.
   *
   * @returns What the recorded `agent.started` event holds.
   */
  initialize(): Promise<InitializeOutcome> {
    const data = this.#agent.started?.data ?? {};
    const agentInfo = isRecord(data.agentInfo)
      ? {
          name: String(data.agentInfo.name ?? "replayed-agent"),
          version: String(data.agentInfo.version ?? "replayed"),
        }
      : undefined;
    return Promise.resolve({
      protocolVersion:
        typeof data.protocolVersion === "number" ? data.protocolVersion : 1,
      agentCapabilities: {},
      mcpCapabilities: { http: false, sse: false },
      // The recording has an opening prompt exactly when the agent accepted
      // one, so that is what the replay reports the agent can take.
      sessionCapabilities: { systemPrompt: this.#agent.opening !== undefined },
      ...(agentInfo === undefined ? {} : { agentInfo }),
      authMethods: [],
      authRequired: data.authRequired === true,
    });
  }

  /**
   * Opens the recorded session.
   *
   * @returns A snapshot with the fixed replay session id.
   */
  newSession(): Promise<SessionSnapshot> {
    return Promise.resolve({
      sessionId: REPLAY_SESSION_ID,
      availableModes: [],
      configOptions: [],
    });
  }

  /**
   * Answers the ask-first read-back from the recording.
   *
   * @returns What the recorded `agent.ask_first_applied` event holds.
   */
  applyAskFirst(): Promise<AskFirstOutcome> {
    const data = this.#agent.askFirst?.data ?? {};
    return Promise.resolve({
      applied: data.applied !== false,
      verified: data.verified !== false,
      ...(typeof data.reason === "string" ? { reason: data.reason } : {}),
    });
  }

  /**
   * Feeds one recorded turn and returns its recorded outcome.
   *
   * The runtime's connection seam calls this with the session id and the
   * text; a direct channel user may pass the text alone.
   *
   * In controlled mode the channel waits for {@link feedStep} and
   * {@link finishTurn}; the conductor drives the steps in the recorded order.
   *
   * @param sessionIdOrText - The session id, or the input when no id is given.
   * @param text - The input the runtime sent.
   * @returns The recorded outcome.
   * @throws Error when the recording has no matching turn or the text differs.
   */
  async prompt(sessionIdOrText: string, text?: string): Promise<PromptOutcome> {
    const input = text ?? sessionIdOrText;
    const turn = this.#agent.turns[this.#turn];
    if (!turn) {
      throw new Error(
        `The replay driver has no recorded prompt left for ${this.#agent.path}.`,
      );
    }
    if (turn.prompt !== input) {
      throw new Error(
        `The replayed prompt differs from the recording for ${this.#agent.path}.`,
      );
    }
    this.#turn += 1;
    if (this.#controlled) return this.#holdTurn(turn);
    for (const step of turn.steps) {
      this.#clock.advanceTo(Date.parse(step.ts));
      await this.#feed(step);
    }
    return { stopReason: turn.stopReason };
  }

  /**
   * Waits for the conductor to drive and finish a turn.
   *
   * @param turn - The turn the conductor is about to drive.
   * @returns The outcome the recording holds for it.
   */
  async #holdTurn(turn: RecordedTurn): Promise<PromptOutcome> {
    let ready!: () => void;
    let finish!: () => void;
    const readyPromise = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const donePromise = new Promise<void>((resolve) => {
      finish = resolve;
    });
    this.#active = { turn, ready: readyPromise, done: donePromise, finish };
    ready();
    await donePromise;
    this.#active = undefined;
    return { stopReason: turn.stopReason };
  }

  /**
   * Feeds one recorded step of the active turn.
   *
   * @param step - The step to feed.
   * @throws Error when no turn is active.
   */
  async feedStep(step: EventRecord): Promise<void> {
    const active = this.#active;
    if (!active) {
      throw new Error(
        `The replay conductor fed a step to ${this.#agent.path} with no turn active.`,
      );
    }
    await active.ready;
    this.#clock.advanceTo(Date.parse(step.ts));
    await this.#feed(step);
  }

  /**
   * Feeds a recorded event that stands for an effect of the runtime.
   *
   * The event is written as it was recorded; it is not a step of a turn.
   *
   * @param event - The event to write through the runtime's connection seam.
   * @throws Error when the runtime is not attached.
   */
  async feedRecorded(event: EventRecord): Promise<void> {
    await this.#feed(event);
  }

  /**
   * Finishes the active turn with its recorded outcome.
   *
   * @throws Error when no turn is active.
   */
  finishTurn(): void {
    const active = this.#active;
    if (!active) {
      throw new Error(
        `The replay conductor finished a turn of ${this.#agent.path} that was not active.`,
      );
    }
    active.finish();
  }

  /**
   * Cancels nothing.
   *
   * The recorded outcome is authoritative, so a replay never interrupts it.
   *
   * @returns Nothing.
   */
  async cancel(): Promise<void> {
    return undefined;
  }

  /**
   * Closes nothing.
   *
   * The replayed agent has no process to close.
   *
   * @returns Nothing.
   */
  async close(): Promise<void> {
    return undefined;
  }

  /**
   * Closes nothing.
   *
   * The replayed agent has no ACP session to close.
   *
   * @returns Nothing.
   */
  async closeSession(): Promise<void> {
    return undefined;
  }

  /**
   * Kills nothing.
   *
   * The replayed agent has no process to signal.
   *
   * @returns Nothing.
   */
  kill(): void {
    return undefined;
  }

  /**
   * Hands one recorded event to the runtime or its request callbacks.
   *
   * @param step - The event to feed.
   * @throws Error when a request has no callback or a result has no sink.
   */
  async #feed(step: EventRecord): Promise<void> {
    if (step.type === "permission.requested") {
      await this.#permission(permissionRequestOf(step));
      return;
    }
    if (step.type === "question.requested") {
      await this.#question(elicitationRequestOf(step));
      return;
    }
    const onEvent = this.#options?.onEvent;
    if (!onEvent) {
      throw new Error("The replay channel is not attached to a runtime.");
    }
    onEvent(acpEventOf(step));
  }

  /**
   * Answers one permission request with the runtime's decision.
   *
   * @param request - What the agent asked the runtime for.
   * @returns Nothing.
   * @throws Error when the runtime left no permission callback.
   */
  async #permission(request: PermissionRequest): Promise<void> {
    const answer = this.#options?.onPermissionRequest;
    if (!answer) {
      throw new Error(
        "The recording holds a permission request but the runtime left no callback.",
      );
    }
    const decision: PermissionDecision = await answer(request);
    void decision;
  }

  /**
   * Answers one question with the runtime's decision.
   *
   * @param request - What the agent asked the runtime to answer.
   * @returns Nothing.
   * @throws Error when the runtime left no elicitation callback.
   */
  async #question(request: ElicitationRequest): Promise<void> {
    const answer = this.#options?.onElicitationRequest;
    if (!answer) {
      throw new Error(
        "The recording holds a question but the runtime left no callback.",
      );
    }
    const decision: ElicitationDecision = await answer(request);
    void decision;
  }
}

/**
 * Builds the event the runtime's observer expects for a fed record.
 *
 * @param event - The recorded event.
 * @returns The event in the shape of a session update.
 */
function acpEventOf(event: EventRecord): AcpEvent {
  const kind =
    typeof event.data.sessionUpdate === "string"
      ? event.data.sessionUpdate
      : "";
  return {
    type: event.type as AcpEventType,
    sessionId: REPLAY_SESSION_ID,
    updateKind: kind,
    update: event.data,
  };
}

/**
 * The driver of a replay.
 *
 * It opens one channel per agent, in the order the recording started them.
 */
export class RecordedAgentDriver implements AgentDriver {
  /** The recording to replay. */
  readonly #recording: ReplayRecording;
  /** The clock every fed event moves. */
  readonly #clock: ReplayClock;
  /** Whether the conductor feeds the steps of each turn. */
  readonly #controlled: boolean;
  /** The channels opened so far, in the order the runtime opened them. */
  readonly #channels: RecordedAgentChannel[] = [];
  /** The position of the next agent to open. */
  #next = 0;

  /**
   * Builds the driver of a replay.
   *
   * @param recording - The recording to replay.
   * @param clock - The clock the fed events advance.
   * @param controlled - Whether the conductor feeds the steps.
   */
  constructor(
    recording: ReplayRecording,
    clock: ReplayClock,
    controlled = false,
  ) {
    this.#recording = recording;
    this.#clock = clock;
    this.#controlled = controlled;
  }

  /**
   * The channels the runtime has opened, in order.
   *
   * @returns The channels opened so far.
   */
  get channels(): readonly RecordedAgentChannel[] {
    return [...this.#channels];
  }

  /**
   * Opens the next agent of the recording.
   *
   * @param _request - What the runtime asked for.
   * @returns The channel of the agent.
   * @throws Error when the recording has fewer agents than the runtime starts.
   */
  async open(_request: OpenAgentRequest): Promise<RecordedAgentChannel> {
    const agent = this.#recording.agents[this.#next];
    if (!agent) {
      throw new Error(
        "The replay recording has no agent left for the runtime to start.",
      );
    }
    this.#next += 1;
    const channel = new RecordedAgentChannel(
      agent,
      this.#clock,
      this.#controlled,
    );
    this.#channels.push(channel);
    return channel;
  }
}

/**
 * The driver and the connection factory of one replay.
 */
export interface ReplayHandle {
  /** The driver that opens the recorded agents. */
  readonly driver: RecordedAgentDriver;
  /** The factory the runtime's driver seam calls. */
  readonly factory: AgentConnectionFactory;
  /** The clock of the replay. */
  readonly clock: ReplayClock;
}

/**
 * How a replay handle drives the recorded agents.
 */
export interface ReplayHandleOptions {
  /**
   * Whether the conductor feeds the steps of each turn.
   *
   * When it is false, a channel feeds its recorded turn by itself, which is
   * what the channel tests use.
   */
  readonly controlled?: boolean;
}

/**
 * Builds the driver and the factory of one replay.
 *
 * @param recording - The recording to replay.
 * @param clock - The clock the fed events advance.
 * @param options - How the channels are driven.
 * @returns The driver, the factory and the clock.
 */
export function createReplayHandle(
  recording: ReplayRecording,
  clock: ReplayClock,
  options: ReplayHandleOptions = {},
): ReplayHandle {
  const driver = new RecordedAgentDriver(
    recording,
    clock,
    options.controlled === true,
  );
  const factory: AgentConnectionFactory = async (options) => {
    const channel = await driver.open({ kind: "codex", cwd: options.cwd });
    channel.attach(options);
    return channel as unknown as AcpConnection;
  };
  return { driver, factory, clock };
}

/**
 * A random source that answers the same sequence every replay.
 *
 * @returns The fixed source.
 */
function fixedRandom(): RandomSource {
  let calls = 0;
  return {
    bytes: (size) => {
      calls += 1;
      return new Uint8Array(size).fill(calls);
    },
    uuid: () => {
      calls += 1;
      return `00000000-0000-4000-8000-${String(calls).padStart(12, "0")}`;
    },
  };
}

/**
 * Reads the workspace state the recording holds.
 *
 * @param data - The data of the recorded `session.created`.
 * @returns The git state the replay creates the session with.
 */
function recordedGitState(data: Record<string, unknown>): WorkspaceGitState {
  if (data.gitRepository !== true) return { gitRepository: false };
  return {
    gitRepository: true,
    ...(typeof data.branch === "string" ? { branch: data.branch } : {}),
  };
}

/**
 * Reads the directory the recording worked in.
 *
 * A recording that was scrubbed holds the placeholder `<workspace>`, which
 * replaces nothing and is therefore harmless. A recording that carries no
 * workspace at all yields undefined, so the caller can fall back to the
 * directory its own replay used.
 *
 * @param recording - The recording to read.
 * @returns The recorded workspace, or undefined when it holds none.
 */
function recordedWorkspaceOf(recording: ReplayRecording): string | undefined {
  const workspace = recording.session.data.workspace;
  return typeof workspace === "string" && workspace.length > 0
    ? workspace
    : undefined;
}

/**
 * A worktree the recording holds, for the replay to hand to the runtime.
 */
interface RecordedWorktree {
  /** Where the worktree lived in the recorded run. */
  readonly path: string;
  /** The branch the worktree was on. */
  readonly branch: string;
  /** The commit the worktree started from, when the recording holds one. */
  readonly startCommit?: string;
  /** The files the worktree handed over, as recorded. */
  readonly files: readonly string[];
}

/** A recorded worktree while its handoff is being attached. */
interface MutableRecordedWorktree {
  /** Where the worktree lived in the recorded run. */
  readonly path: string;
  /** The branch the worktree was on. */
  readonly branch: string;
  /** The commit the worktree started from, when it is known. */
  readonly startCommit?: string;
  /** The files the worktree handed over. */
  files: readonly string[];
}

/**
 * Reads the worktrees a recording holds.
 *
 * A worktree is a side effect. A replay does not create it again: design 4.6
 * says the recorded effect results are the ones a replay uses. The events
 * `agent.worktree_changed` and `agent.worktree_handoff` are the recording of
 * that effect, so the replay hands them to the runtime in place of creating
 * the worktree with git.
 *
 * @param events - The events of the recording, in order.
 * @returns The worktrees, in the order the recording created them.
 */
function recordedWorktreesOf(
  events: readonly EventRecord[],
): RecordedWorktree[] {
  const order: MutableRecordedWorktree[] = [];
  const byPath = new Map<string, MutableRecordedWorktree>();
  for (const event of events) {
    if (event.type === "agent.worktree_changed") {
      const entry = recordedWorktreeOf(event);
      if (entry === undefined) continue;
      order.push(entry);
      byPath.set(entry.path, entry);
      continue;
    }
    if (event.type !== "agent.worktree_handoff") continue;
    const path = event.data.path;
    const entry = typeof path === "string" ? byPath.get(path) : undefined;
    if (entry) entry.files = recordedFilesOf(event.data.files);
  }
  return order;
}

/**
 * Builds one worktree from a recorded change event.
 *
 * @param event - The recorded `agent.worktree_changed` event.
 * @returns The worktree, or undefined when the event names no path or branch.
 */
function recordedWorktreeOf(
  event: EventRecord,
): MutableRecordedWorktree | undefined {
  const data = event.data;
  if (typeof data.path !== "string" || typeof data.branch !== "string") {
    return undefined;
  }
  return {
    path: data.path,
    branch: data.branch,
    ...(typeof data.startCommit === "string"
      ? { startCommit: data.startCommit }
      : {}),
    files: [],
  };
}

/**
 * Reads the file list a recorded handoff holds.
 *
 * @param files - The recorded `files` value.
 * @returns The file names, dropping anything that is not a string.
 */
function recordedFilesOf(files: unknown): readonly string[] {
  if (!Array.isArray(files)) return [];
  return files.filter((file): file is string => typeof file === "string");
}

/**
 * The manager of the worktrees of a replay.
 *
 * The runtime asks its worktree manager for the worktree of a task. The
 * replay answers from the recording instead of running git, so a recording
 * made in a worktree replays without a repository, and the events it derives
 * carry the paths the recording holds.
 */
class RecordedWorktreeManager extends WorktreeManager {
  /** The worktrees the recording holds, in creation order. */
  readonly #recorded: readonly RecordedWorktree[];
  /** The position of the next worktree the runtime asks for. */
  #next = 0;

  /**
   * Builds the manager of one replay.
   *
   * @param configDir - The configuration directory the replay works in.
   * @param recorded - The worktrees the recording holds.
   */
  constructor(configDir: string, recorded: readonly RecordedWorktree[]) {
    super(configDir);
    this.#recorded = recorded;
  }

  /**
   * Answers the worktree of a task from the recording.
   *
   * @param sessionId - The identifier of the replay session.
   * @param taskName - The task the worktree belongs to.
   * @param workspace - The directory the worktree was made from.
   * @returns The recorded worktree, or a private stand-in when the recording
   *   holds none.
   */
  override async create(
    sessionId: string,
    taskName: string,
    workspace: string,
  ): Promise<WorktreeInfo> {
    const recorded = this.#recorded[this.#next];
    if (recorded === undefined) {
      return privateWorktree(sessionId, taskName, workspace);
    }
    this.#next += 1;
    return {
      branch: recorded.branch,
      path: recorded.path,
      taskName,
      sessionId,
      workspace,
      ...(recorded.startCommit === undefined
        ? {}
        : { startCommit: recorded.startCommit }),
    };
  }

  /**
   * Answers the files a worktree handed over from the recording.
   *
   * @param worktree - The worktree whose handoff is asked for.
   * @returns The recorded file names, or none when the recording holds none.
   */
  override async changedSinceStart(worktree: WorktreeInfo): Promise<string[]> {
    const recorded = this.#recorded.find(
      (entry) => entry.path === worktree.path,
    );
    return [...(recorded?.files ?? [])];
  }
}

/**
 * A worktree for a recording that names none.
 *
 * The directory stays inside the replay's own workspace and is never
 * created: the replayed agents run no process, so nothing needs it. The
 * event the runtime then records differs from the recording, which is what
 * the comparison reports; the replay itself does not fail.
 *
 * @param sessionId - The identifier of the replay session.
 * @param taskName - The task the worktree belongs to.
 * @param workspace - The directory the replay works in.
 * @returns A worktree of the replay alone.
 */
function privateWorktree(
  sessionId: string,
  taskName: string,
  workspace: string,
): WorktreeInfo {
  return {
    branch: `wagvobot/${sessionId}/${taskName}`,
    path: path.join(workspace, ".wagvobot-replay", taskName),
    taskName,
    sessionId,
    workspace,
  };
}

/**
 * Reads the limits the recording holds.
 *
 * @param data - The data of the recorded `session.created`.
 * @returns The limits the replay creates the session with.
 */
function recordedLimits(
  data: Record<string, unknown>,
): Partial<Limits> | undefined {
  return isRecord(data.limits) ? (data.limits as Partial<Limits>) : undefined;
}

/**
 * The parts of a recording the session creation needs.
 *
 * @param recording - The trajectory being replayed.
 * @param workspace - The workspace the replay uses.
 * @returns What {@link createRuntimeState} and the session creation need.
 */
function sessionInput(
  recording: ReplayRecording,
  workspace: string,
): CreateSessionInput {
  const data = recording.session.data;
  const limits = recordedLimits(data);
  return {
    agentKind:
      typeof data.agentKind === "string"
        ? (data.agentKind as AgentKind)
        : "custom",
    workspace,
    ...(typeof data.title === "string" ? { title: data.title } : {}),
    ...(limits === undefined ? {} : { limits }),
    gitState: recordedGitState(data),
  };
}

/**
 * The ask-before-executing setting the recording holds.
 *
 * The runtime records the setting of the adapter it started; the replay
 * registers the same one, so that the `agent.ask_first_applied` event it derives
 * carries what the recorded run carried.
 *
 * @param recording - The recording to read.
 * @returns The recorded setting, or undefined when it holds none.
 */
function recordedAskFirst(
  recording: ReplayRecording,
): AskFirstSetting | undefined {
  for (const agent of recording.agents) {
    const asked = agent.askFirst?.data.asked;
    if (isRecord(asked) && typeof asked.source === "string") {
      return asked as unknown as AskFirstSetting;
    }
  }
  return undefined;
}

/**
 * Starts a child from the arguments of a recorded `spawn_agent` call.
 *
 * The runtime's own spawn path is used, so the child, its events and its
 * first turn are what the runtime would have produced; only the inputs come
 * from the recording.
 *
 * @param session - The session the child belongs to.
 * @param parent - The canonical path of the recorded caller.
 * @param args - The arguments of the recorded call.
 * @returns The canonical path of the new child.
 * @throws Error when the runtime refuses the spawn.
 */
async function spawnFromRecording(
  session: Session,
  parent: string,
  args: unknown,
): Promise<string> {
  const input = isRecord(args) ? args : {};
  const taskName = typeof input.task_name === "string" ? input.task_name : "";
  const message = typeof input.message === "string" ? input.message : "";
  const worktree = input.worktree === true;
  const result = await session.spawn(parent, taskName, message, worktree);
  if ("code" in result) {
    throw new Error(
      `The recorded spawn of ${taskName} under ${parent} was refused: ${result.reason}`,
    );
  }
  return result.path;
}

/**
 * Counts the turns of an agent that have ended.
 *
 * @param session - The session to read.
 * @param path - The canonical path of the agent.
 * @returns The number of `agent.turn_ended` events for it.
 */
function endedTurnCount(session: Session, path: string): number {
  return session.log
    .readAll()
    .filter(
      (event) => event.type === "agent.turn_ended" && event.agent === path,
    ).length;
}

/**
 * Waits until the runtime has recorded everything a finished turn writes.
 *
 * The runtime writes the end of a turn and the notification of the parent
 * after the agent's prompt returns, so the conductor lets the event loop run
 * until the log holds the end and has stopped growing.
 *
 * @param session - The session to watch.
 * @param path - The canonical path of the agent whose turn ended.
 * @throws Error when the turn does not end within the bounded wait.
 */
async function settleTurn(session: Session, path: string): Promise<void> {
  const endedBefore = endedTurnCount(session, path);
  let length = session.log.readAll().length;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    const events = session.log.readAll();
    const ended = endedTurnCount(session, path) > endedBefore;
    if (ended && events.length === length) return;
    length = events.length;
  }
  throw new Error(`The replayed turn of ${path} did not finish.`);
}

/**
 * Drives the recorded agents in the order the recording holds.
 *
 * The conductor walks the recording once. A recorded step of an agent is fed
 * to that agent's channel, a recorded `spawn_agent` call starts its child
 * through the runtime's spawn path, a recorded prompt is sent to the agent,
 * and a recorded return finishes the turn. Every other event is one the
 * runtime derives from those operations.
 *
 * The turn of an agent is held until the recording reaches its steps, so the
 * turns of several agents interleave exactly as they were recorded.
 *
 * @param session - The session the replay created.
 * @param recording - The recording to drive.
 * @param handle - The driver and the clock of the replay.
 */
async function driveRecordedAgents(
  session: Session,
  recording: ReplayRecording,
  handle: ReplayHandle,
): Promise<void> {
  const channels = new Map<string, RecordedAgentChannel>();
  const rootChannel = handle.driver.channels[0];
  if (!rootChannel) {
    throw new Error("The replay did not start the root agent.");
  }
  channels.set(ROOT_PATH, rootChannel);
  const sends: Promise<void>[] = [];
  for (const event of recording.events) {
    await driveRecordedEvent(session, event, channels, handle, sends);
  }
  await Promise.all(sends);
}

/**
 * Drives the operation one recorded event stands for.
 *
 * @param session - The session the replay created.
 * @param event - The event whose operation is driven.
 * @param channels - The channels, by the canonical path of the agent.
 * @param handle - The driver and the clock of the replay.
 * @param sends - The promises of the prompts the conductor started.
 */
async function driveRecordedEvent(
  session: Session,
  event: EventRecord,
  channels: Map<string, RecordedAgentChannel>,
  handle: ReplayHandle,
  sends: Promise<void>[],
): Promise<void> {
  const path = event.agent;
  if (path === undefined) return;
  if (event.type === "runtime.tool_called") {
    await driveToolCalled(session, event, path, channels, handle);
    return;
  }
  if (event.type === "runtime.tool_returned") {
    await channels.get(path)?.feedRecorded(event);
    return;
  }
  if (isFedEvent(event)) {
    await driveRecordedStep(event, path, channels);
    return;
  }
  if (event.type === "agent.prompt.sent") {
    drivePromptSent(session, event, path, channels, sends);
    return;
  }
  if (event.type === "agent.prompt.returned") {
    await drivePromptReturned(session, path, channels);
  }
}

/**
 * Writes a recorded collaboration call and starts the child it spawns.
 *
 * @param session - The session the replay created.
 * @param event - The recorded `runtime.tool_called` event.
 * @param path - The canonical path of the caller.
 * @param channels - The channels, by the canonical path of the agent.
 * @param handle - The driver and the clock of the replay.
 */
async function driveToolCalled(
  session: Session,
  event: EventRecord,
  path: string,
  channels: Map<string, RecordedAgentChannel>,
  handle: ReplayHandle,
): Promise<void> {
  await channels.get(path)?.feedRecorded(event);
  if (event.data.tool !== "spawn_agent") return;
  const child = await spawnFromRecording(session, path, event.data.arguments);
  const childChannel = handle.driver.channels.at(-1);
  if (childChannel) channels.set(child, childChannel);
}

/**
 * Feeds one recorded step of an active turn.
 *
 * An update outside a turn is one the runtime derives, such as the
 * authoritative message it writes once a turn ends; only a step that belongs
 * to an active turn is fed.
 *
 * @param event - The step to feed to the active turn.
 * @param path - The canonical path of the agent.
 * @param channels - The channels, by the canonical path of the agent.
 */
async function driveRecordedStep(
  event: EventRecord,
  path: string,
  channels: Map<string, RecordedAgentChannel>,
): Promise<void> {
  const channel = channels.get(path);
  if (channel?.hasActiveTurn) await channel.feedStep(event);
}

/**
 * Sends a recorded prompt to an agent that has no turn active.
 *
 * A root turn is started here. A child was started by its spawn, so its turn
 * is already active and is not sent again.
 *
 * @param session - The session the replay created.
 * @param event - The recorded `agent.prompt.sent` event.
 * @param path - The canonical path of the agent.
 * @param channels - The channels, by the canonical path of the agent.
 * @param sends - The promises of the prompts the conductor started.
 */
function drivePromptSent(
  session: Session,
  event: EventRecord,
  path: string,
  channels: Map<string, RecordedAgentChannel>,
  sends: Promise<void>[],
): void {
  const channel = channels.get(path);
  if (!channel || channel.hasActiveTurn) return;
  const send = session.handles
    .get(path)
    ?.send(
      typeof event.data.text === "string" ? event.data.text : "",
      typeof event.data.reason === "string" ? event.data.reason : "direct",
    );
  if (!send) return;
  sends.push(send);
}

/**
 * Finishes the active turn of an agent and waits for what its end writes.
 *
 * @param session - The session the replay created.
 * @param path - The canonical path of the agent.
 * @param channels - The channels, by the canonical path of the agent.
 */
async function drivePromptReturned(
  session: Session,
  path: string,
  channels: Map<string, RecordedAgentChannel>,
): Promise<void> {
  const channel = channels.get(path);
  if (!channel?.hasActiveTurn) return;
  channel.finishTurn();
  await settleTurn(session, path);
}

/**
 * The directories one replay works in.
 */
interface ReplayEnvironment {
  /** The configuration directory of the replay. */
  readonly configDir: string;
  /** The directory the runtime works in. */
  readonly workspace: string;
  /** Whether the workspace belongs to the replay and is removed with it. */
  readonly temporaryWorkspace: boolean;
}

/**
 * Creates the directories of one replay.
 *
 * The configuration directory is always the replay's own and is removed when
 * the replay ends. The workspace is the caller's when it passed one; a
 * caller that did not gets a fresh directory that is removed too.
 *
 * @param options - What the replay was given.
 * @returns The configuration directory, the workspace and who owns it.
 * @throws Error when the temporary workspace cannot be created; the
 *   configuration directory is removed first.
 */
function prepareReplay(options: ReplayOptions): ReplayEnvironment {
  const configDir = mkdtempSync(path.join(os.tmpdir(), "wagvobot-replay-"));
  if (options.workspace !== undefined) {
    return {
      configDir,
      workspace: options.workspace,
      temporaryWorkspace: false,
    };
  }
  try {
    return {
      configDir,
      workspace: mkdtempSync(
        path.join(os.tmpdir(), "wagvobot-replay-workspace-"),
      ),
      temporaryWorkspace: true,
    };
  } catch (error) {
    rmSync(configDir, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Removes the directories of one replay.
 *
 * @param environment - The directories to remove.
 */
function removeReplay(environment: ReplayEnvironment): void {
  rmSync(environment.configDir, { recursive: true, force: true });
  if (environment.temporaryWorkspace) {
    rmSync(environment.workspace, { recursive: true, force: true });
  }
}

/**
 * Builds the runtime state of one replay.
 *
 * The runtime is assembled by `createRuntimeState` as for a live run; only
 * the manager of the worktrees is the replay's own, because the worktrees of
 * a replay are the recorded ones and no git command may run.
 *
 * @param recording - The recording to replay.
 * @param configDir - The configuration directory of the replay.
 * @param handle - The driver and the clock of the replay.
 * @returns The state the replay works on.
 */
function createReplayState(
  recording: ReplayRecording,
  configDir: string,
  handle: ReplayHandle,
): RuntimeState {
  return createRuntimeState({
    configDir,
    withAgents: true,
    worktrees: new RecordedWorktreeManager(
      configDir,
      recordedWorktreesOf(recording.events),
    ),
    driverFactory: handle.factory,
    permissionPolicy: "unattended",
    clock: handle.clock,
    random: fixedRandom(),
    cleanEnvironment: true,
  });
}

/**
 * Registers the ask-first setting the recording holds.
 *
 * @param state - The state the replay works on.
 * @param recording - The recording to read.
 * @param input - What the session is created with.
 */
function applyRecordedAskFirst(
  state: RuntimeState,
  recording: ReplayRecording,
  input: CreateSessionInput,
): void {
  const asked = recordedAskFirst(recording);
  if (asked === undefined) return;
  const base = state.registry.get(input.agentKind);
  if (!base) return;
  state.registry.addCustom(input.agentKind, { ...base, askFirst: asked });
}

/**
 * Checks that the recording and the replay started the root.
 *
 * @param session - The session the replay created.
 * @param recording - The recording to replay.
 * @throws Error when the root did not start or the recording has no turn for
 *   it.
 */
function assertRootRecording(
  session: Session,
  recording: ReplayRecording,
): void {
  if (!session.handles.get(ROOT_PATH)) {
    throw new Error("The replay did not start the root agent.");
  }
  if (!recording.agents.some((agent) => agent.path === ROOT_PATH)) {
    throw new Error("The recording has no turn for the root agent.");
  }
}

/**
 * What one drive of the recorded agents produced.
 */
interface ReplayedTrace {
  /** The events the runtime derived. */
  readonly produced: readonly EventRecord[];
  /** How long the drive took, in milliseconds of wall-clock time. */
  readonly durationMs: number;
}

/**
 * Drives the recorded agents in one workspace.
 *
 * @param recording - The recording to replay.
 * @param workspace - The directory the replay works in.
 * @param configDir - The configuration directory of the replay.
 * @returns The produced trace and how long it took.
 * @throws Error when the recording cannot be replayed.
 */
async function replayInWorkspace(
  recording: ReplayRecording,
  workspace: string,
  configDir: string,
): Promise<ReplayedTrace> {
  const clock = new ReplayClock(Date.parse(recording.session.ts));
  const handle = createReplayHandle(recording, clock, { controlled: true });
  const startedMs = Date.now();
  const state = createReplayState(recording, configDir, handle);
  const input = sessionInput(recording, workspace);
  applyRecordedAskFirst(state, recording, input);
  const session = await state.sessions.create(input);
  assertRootRecording(session, recording);
  await driveRecordedAgents(session, recording, handle);
  return {
    produced: session.log.readAll(),
    durationMs: Date.now() - startedMs,
  };
}

/**
 * Replays a recording and compares the trace it produces.
 *
 * @param events - The recorded events to feed.
 * @param options - Where to work and what to compare against.
 * @returns The produced trace, the comparison and the state lookup.
 * @throws Error when the recording cannot be replayed.
 */
export async function replayRecording(
  events: readonly EventRecord[],
  options: ReplayOptions = {},
): Promise<ReplayResult> {
  const recording = parseReplayRecording(events);
  const environment = prepareReplay(options);
  try {
    options.onWorkspace?.(environment.workspace);
    const { produced, durationMs } = await replayInWorkspace(
      recording,
      environment.workspace,
      environment.configDir,
    );
    const recordedWorkspace =
      recordedWorkspaceOf(recording) ?? environment.workspace;
    return {
      produced,
      comparison: compareTraces(
        options.expected ?? recording.events,
        produced,
        environment.workspace,
        recordedWorkspace,
      ),
      stateAt: (seq) => reduce(produced.filter((event) => event.seq <= seq)),
      durationMs,
    };
  } finally {
    removeReplay(environment);
  }
}

/**
 * Reads a recorded trajectory from a JSON Lines file.
 *
 * @param file - The fixture to read.
 * @returns The events it holds.
 * @throws Error when a line is not a recorded event.
 */
export function readReplayFixture(file: string): readonly EventRecord[] {
  const text = readFileSync(file, "utf-8");
  const lines = text.split("\n").filter((line) => line.trim().length > 0);
  return lines.map((line, index) => {
    try {
      return toEventRecord(JSON.parse(line) as unknown, index + 1);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("line ")) {
        throw error;
      }
      throw new Error(
        `The fixture ${file} is not valid JSON on line ${String(index + 1)}.`,
      );
    }
  });
}

/**
 * Validates one parsed line of a fixture.
 *
 * @param value - The parsed line.
 * @param line - The line number, for the error message.
 * @returns The validated record.
 * @throws Error when the value is not an event.
 */
function toEventRecord(value: unknown, line: number): EventRecord {
  if (
    !isRecord(value) ||
    typeof value.type !== "string" ||
    !isRecord(value.data)
  ) {
    throw new Error(`line ${String(line)} is not a recorded event.`);
  }
  const seq = typeof value.seq === "number" ? value.seq : line;
  return {
    seq,
    ts: typeof value.ts === "string" ? value.ts : "",
    type: value.type,
    ...(typeof value.agent === "string" ? { agent: value.agent } : {}),
    data: value.data,
  };
}
