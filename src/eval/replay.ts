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
  WorkspaceGitState,
} from "../runtime/session.js";
import { createRuntimeState } from "../runtime/state.js";
import type {
  AcpEvent,
  AcpEventType,
  AgentKind,
  AskFirstOutcome,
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
  "tool.called",
  "tool.returned",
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
 * here. Anything else stays, so that the comparison is exact where it can be.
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
  /** The recorded `agent.ask_first` event, when there is one. */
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
  /** The workspace the runtime works in; the recorded one when absent. */
  readonly workspace?: string;
  /**
   * The events the produced trace is compared with.
   *
   * It defaults to the replayed events. A test that alters the inputs passes
   * the original recording here to see the difference.
   */
  readonly expected?: readonly EventRecord[];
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
  if (event.type === "agent.ask_first") agent.askFirst = event;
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
    askFirst: agent.askFirst,
    turns: agent.turns,
  }));
}

/**
 * Normalises one event for the comparison.
 *
 * @param event - The event to normalise.
 * @param workspace - The workspace path the replay used.
 * @returns The event as a canonical JSON line.
 */
export function normaliseEvent(event: EventRecord, workspace: string): string {
  return JSON.stringify(normaliseValue(event, workspace));
}

/**
 * Normalises a value, dropping what a replay cannot reproduce.
 *
 * @param value - The value to normalise.
 * @param workspace - The workspace path the replay used.
 * @returns The normalised value.
 */
function normaliseValue(value: unknown, workspace: string): unknown {
  if (typeof value === "string") return normalisePath(value, workspace);
  if (Array.isArray(value)) {
    return value.map((item) => normaliseValue(item, workspace));
  }
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    if (DROPPED_KEYS.has(key)) continue;
    out[key] = normaliseValue(value[key], workspace);
  }
  return out;
}

/**
 * Rewrites the workspace path inside a string.
 *
 * The recorded opening prompt and the tool titles carry the workspace, so
 * every string is rewritten, not only the field that names it.
 *
 * @param value - The string to rewrite.
 * @param workspace - The workspace path the replay used.
 * @returns The string with `<workspace>` in place of the path.
 */
function normalisePath(value: string, workspace: string): string {
  if (workspace.length === 0) return value;
  return value.split(workspace).join("<workspace>");
}

/**
 * Compares the replayed trace with the recording, line by line.
 *
 * @param expected - The recorded events.
 * @param actual - The events the replay produced.
 * @param workspace - The workspace path the replay used.
 * @returns The comparison and the first place it differs.
 */
export function compareTraces(
  expected: readonly EventRecord[],
  actual: readonly EventRecord[],
  workspace: string,
): ReplayComparison {
  const expectedLines = expected.map((event) =>
    normaliseEvent(event, workspace),
  );
  const actualLines = actual.map((event) => normaliseEvent(event, workspace));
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
 * The channel of one recorded agent.
 *
 * It also answers the handshake calls of the runtime's connection seam, so
 * that the replay runs the ordinary runtime path instead of a second
 * implementation of it.
 */
export class RecordedAgentChannel implements AgentChannel {
  /** The recording of the agent this channel drives. */
  readonly #agent: AgentRecording;
  /** The clock every fed event moves to its recorded time. */
  readonly #clock: ReplayClock;
  /** The options the runtime's connection seam handed over. */
  #options: AcpConnectionOptions | undefined;
  /** The position of the next prompt. */
  #turn = 0;

  /**
   * Builds the channel of one agent.
   *
   * @param agent - The recording of the agent.
   * @param clock - The clock the fed events advance.
   */
  constructor(agent: AgentRecording, clock: ReplayClock) {
    this.#agent = agent;
    this.#clock = clock;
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
      sessionCapabilities: { systemPrompt: true },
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
   * @returns What the recorded `agent.ask_first` event holds.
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
    for (const step of turn.steps) {
      this.#clock.advanceTo(Date.parse(step.ts));
      await this.#feed(step);
    }
    return { stopReason: turn.stopReason };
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
  /** The position of the next agent to open. */
  #next = 0;

  /**
   * Builds the driver of a replay.
   *
   * @param recording - The recording to replay.
   * @param clock - The clock the fed events advance.
   */
  constructor(recording: ReplayRecording, clock: ReplayClock) {
    this.#recording = recording;
    this.#clock = clock;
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
    return new RecordedAgentChannel(agent, this.#clock);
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
 * Builds the driver and the factory of one replay.
 *
 * @param recording - The recording to replay.
 * @param clock - The clock the fed events advance.
 * @returns The driver, the factory and the clock.
 */
export function createReplayHandle(
  recording: ReplayRecording,
  clock: ReplayClock,
): ReplayHandle {
  const driver = new RecordedAgentDriver(recording, clock);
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
  const workspace =
    options.workspace ?? path.join(os.tmpdir(), "wagvobot-replay", "workspace");
  const configDir = mkdtempSync(path.join(os.tmpdir(), "wagvobot-replay-"));
  const clock = new ReplayClock(Date.parse(recording.session.ts));
  const handle = createReplayHandle(recording, clock);
  const startedMs = Date.now();
  try {
    const state = createRuntimeState({
      configDir,
      withAgents: true,
      permissionPolicy: "unattended",
      clock,
      random: fixedRandom(),
      cleanEnvironment: true,
      driverFactory: handle.factory,
    });
    const session = await state.sessions.create(
      sessionInput(recording, workspace),
    );
    const root = session.handles.get(ROOT_PATH);
    if (!root) {
      throw new Error("The replay did not start the root agent.");
    }
    const rootRecording = recording.agents.find(
      (agent) => agent.path === ROOT_PATH,
    );
    if (!rootRecording) {
      throw new Error("The recording has no turn for the root agent.");
    }
    for (const turn of rootRecording.turns) {
      await root.send(turn.prompt, turn.reason);
    }
    const produced = session.log.readAll();
    const durationMs = Date.now() - startedMs;
    return {
      produced,
      comparison: compareTraces(
        options.expected ?? recording.events,
        produced,
        workspace,
      ),
      stateAt: (seq) => reduce(produced.filter((event) => event.seq <= seq)),
      durationMs,
    };
  } finally {
    rmSync(configDir, { recursive: true, force: true });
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
