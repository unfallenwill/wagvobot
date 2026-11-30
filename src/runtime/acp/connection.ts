/**
 * One ACP connection to one agent process.
 *
 * The protocol itself is the official SDK's: the framing, the request and
 * response correlation, the error codes and the schema of every method come
 * from `@agentclientprotocol/sdk`. This module adds what the SDK leaves to
 * the host: spawning the process and owning its lifetime, the timeouts, and
 * a tolerant inbound path.
 *
 * The inbound path is deliberately raw. The SDK checks every session update
 * against its schema and drops the ones it does not recognise, with an error
 * on the console. Agents in the wild send variants ahead of the
 * specification, and the specification asks for the unknown updates to be
 * recorded anyway (FR-D-4). So the session updates travel under a private
 * method name, which reaches the raw handler of the SDK untouched, and the
 * caller interprets them.
 *
 * The connection is the object the next milestone works with: it opens a
 * session with an injected MCP server, sets a mode and reads it back, reports
 * the permission requests and the questions the agent sends, reports the
 * usage, cancels a turn, closes a session and can try to load an old session
 * back.
 *
 * @file One ACP connection to one agent process.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { systemClock } from "../port-defaults/index.js";
import type { Clock, TimerHandle } from "../ports/clock.js";
import {
  client,
  ndJsonStream,
  RequestError,
  PROTOCOL_VERSION,
  type AnyMessage,
  type ClientConnection,
  type ClientContext,
  type ContentBlock,
  type InitializeResponse,
  type LoadSessionRequest,
  type LoadSessionResponse,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptResponse,
  type SessionConfigOption,
} from "@agentclientprotocol/sdk";
import { DEFAULT_SHUTDOWN_PLAN } from "./adapter.js";
import { launchEnvironment } from "./agent-env.js";
import { toEvent } from "./events.js";
import type {
  AcpEvent,
  AskFirstOutcome,
  AskFirstSetting,
  ElicitationDecision,
  ElicitationRequest,
  PermissionDecision,
  PermissionOptionView,
  PermissionRequest,
  SessionConfigSnapshot,
  SessionSnapshot,
  ShutdownPlan,
  UsageSnapshot,
} from "../types.js";

/**
 * The private method name the session updates travel under.
 *
 * The SDK checks every notification with the name "session/update" against
 * its schema and drops the ones it does not recognise. Renaming the method on
 * the wire keeps the payload, and the loss, out of the way.
 */
export const RAW_SESSION_UPDATE = "_wagvobot/session_update";

/** The JSON-RPC error code the protocol reserves for "authentication required". */
export const AUTH_REQUIRED_CODE = -32000;

/** How many characters of the standard error of the agent are kept. */
const STDERR_TAIL_CHARS = 8192;

/** The name the client announces itself under. */
const CLIENT_NAME = "wagvobot";

/**
 * What the client tells the agent it can do.
 *
 * The runtime does not serve the files or the terminal of the agent; the
 * approvals go through the permission requests, not through a file system the
 * agent may write on its own.
 */
const CLIENT_CAPABILITIES = {
  fs: { readTextFile: false, writeTextFile: false },
  terminal: false,
  plan: {},
  elicitation: { form: {} },
};

/**
 * The options of one ACP connection.
 */
export interface AcpConnectionOptions {
  /** The argument vector that starts the agent. */
  readonly command: readonly string[];
  /** The working directory of the agent process. */
  readonly cwd: string;
  /** The environment of the agent process, on top of the one of the daemon. */
  readonly env?: NodeJS.ProcessEnv;
  /**
   * Whether `env` is the whole environment of the agent.
   *
   * The daemon leaves it false, so the agent inherits the daemon's
   * environment. An evaluation run sets it true, so that only the whitelisted
   * environment and the adapter's own variables reach the agent.
   */
  readonly envOnly?: boolean;
  /** How long a request may take before it is given up on. */
  readonly requestTimeoutMs?: number;
  /** How long the handshake may take; the adapter of Codex is downloaded on
   *    the first run, which is why it is longer than a request. */
  readonly initializeTimeoutMs?: number;
  /** The windows the agent is given to leave. */
  readonly shutdown?: ShutdownPlan;
  /** Called for every event the agent produces. */
  readonly onEvent?: (event: AcpEvent) => void;
  /** Called when the agent asks for the permission to do something. */
  readonly onPermissionRequest?: (
    request: PermissionRequest,
  ) => Promise<PermissionDecision>;
  /** Called when the agent asks the user a question. */
  readonly onElicitationRequest?: (
    request: ElicitationRequest,
  ) => Promise<ElicitationDecision>;
  /** Called with every piece of standard error the agent writes. */
  readonly onStderr?: (text: string) => void;
  /** The clock and timers of the connection (design S-3). */
  readonly clock?: Clock;
}

/**
 * The result of the handshake with the agent.
 */
export interface InitializeOutcome {
  /** The protocol version the agent settled on. */
  readonly protocolVersion: number;
  /** The capabilities the agent announced. */
  readonly agentCapabilities: Record<string, unknown>;
  /**
   * The MCP transports the agent accepts at session creation.
   *
   * The stable schema of the protocol makes stdio the baseline and lets an
   * agent opt in to HTTP; a runtime that sees `http` hands the agent the
   * endpoint itself instead of the stdio bridge (FR-G-1).
   */
  readonly mcpCapabilities: { readonly http: boolean; readonly sse: boolean };
  /**
   * The session lifecycle features the agent accepts.
   *
   * `systemPrompt` is true when the agent accepts a client-provided system
   * prompt in `session/new` and `session/load` (FR-G-6).
   */
  readonly sessionCapabilities: { readonly systemPrompt: boolean };
  /** The name and the version of the agent, when it announced them. */
  readonly agentInfo?: { name: string; version: string };
  /** The sign-in methods the agent offers. */
  readonly authMethods: readonly { id: string; name: string }[];
  /**
   * Whether the agent says it is not signed in.
   *
   * The field is not part of the schema of the protocol; it is read from the
   * raw answer of the agent, which is the only way to learn it.
   */
  readonly authRequired: boolean;
}

/**
 * What is known about the process of an agent when it is gone.
 */
export interface ExitInfo {
  /** The exit code of the process, when it left by itself. */
  readonly code: number | null;
  /** The signal that killed the process, when it was killed. */
  readonly signal: NodeJS.Signals | null;
  /** The error the process failed with, when it could not be started. */
  readonly error?: Error;
  /** The last of the standard error of the agent. */
  readonly stderrTail: string;
}

/**
 * The streams one ACP connection talks over.
 *
 * The connection needs bytes, not messages: the framing is the SDK's.
 */
export interface AcpConnectionStreams {
  /** The stream the client writes to. */
  readonly output: WritableStream<Uint8Array>;
  /** The stream the client reads from. */
  readonly input: ReadableStream<Uint8Array>;
  /** The stream the agent writes its errors to, when it has one. */
  readonly errors?: ReadableStream<Uint8Array>;
}

/**
 * What the connection needs to know about the process of an agent.
 *
 * A connection may run without a process of its own, when the agent lives in
 * the same process; then most of these answer nothing.
 */
export interface AgentProcess {
  /** The process id of the agent. */
  readonly pid: number | undefined;
  /** Whether the process is gone. */
  readonly exited: boolean;
  /** What is known about the process, when it is gone. */
  readonly exitInfo: ExitInfo | undefined;
  /** The last of the standard error of the agent. */
  readonly stderrTail: string;
  /** Ends the input of the agent, so that it may leave by itself. */
  endInput(): void;
  /** Signals the process group of the agent. */
  signal(signal: NodeJS.Signals): void;
  /** Waits for the process to be gone. */
  waitForExit(timeoutMs: number): Promise<boolean>;
  /** Settles when the process is gone. */
  readonly exitSeen: Promise<ExitInfo>;
}

/**
 * A request that came in from the agent.
 */
interface InboundRequest {
  /** The method of the request. */
  readonly method: string;
  /** The parameters of the request. */
  readonly params: unknown;
}

/**
 * The state the runtime keeps for one session of an agent.
 */
interface SessionState {
  /** The id of the session. */
  readonly sessionId: string;
  /** The mode the session is in. */
  currentModeId?: string;
  /** The modes the agent offers. */
  availableModes: { id: string; name: string }[];
  /** The configuration options of the session, by their id. */
  readonly configOptions: Map<string, SessionConfigSnapshot>;
  /** The usage the agent last reported. */
  usage?: UsageSnapshot;
}

/**
 * A waiter for a session state to reach a value.
 */
interface StateWaiter {
  /** The session the waiter belongs to. */
  readonly sessionId: string;
  /** Whether the state has reached the wanted value. */
  readonly test: (state: SessionState) => boolean;
  /** Called with the outcome when the waiter is settled. */
  readonly settle: (met: boolean) => void;
}

/**
 * The process of an agent, spawned by the runtime.
 *
 * The agent leads a process group of its own, so that one signal reaches the
 * launcher, the adapter and the agent itself (FR-L-7).
 */
export class SpawnedAgentProcess implements AgentProcess {
  /** The spawned process that runs the agent. */
  readonly #child: ChildProcess;
  /** The last of the standard error of the agent. */
  #stderrTail = "";
  /** Whether the process is gone. */
  #exited = false;
  /** What is known about the process when it is gone. */
  #exitInfo: ExitInfo | undefined;
  /** Settles when the process is gone. */
  readonly #exit: Promise<ExitInfo>;
  /** Resolves the exit promise. */
  #resolveExit!: (info: ExitInfo) => void;
  /** The clock the exit window is measured on. */
  readonly #clock: Clock;

  /**
   * Watches the process of an agent.
   *
   * @param child - The spawned process that runs the agent.
   * @param onStderr - Called with every piece of standard error.
   * @param clock - The clock the exit window is measured on.
   */
  constructor(
    child: ChildProcess,
    onStderr?: (text: string) => void,
    clock: Clock = systemClock,
  ) {
    this.#child = child;
    this.#clock = clock;
    this.#exit = new Promise<ExitInfo>((resolve) => {
      this.#resolveExit = resolve;
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      this.#stderrTail = (this.#stderrTail + text).slice(-STDERR_TAIL_CHARS);
      onStderr?.(text);
    });
    child.stdin?.on("error", () => {
      // A torn pipe after the agent left is not an error of its own.
    });
    child.on("error", (error: Error) => {
      this.#settleExit({ code: -1, signal: null, error });
    });
    child.on("exit", (code, signal) => {
      this.#settleExit({ code, signal });
    });
  }

  /**
   * The process id of the agent.
   *
   * @returns The process id of the agent.
   */
  get pid(): number | undefined {
    return this.#child.pid;
  }

  /**
   * Whether the process is gone.
   *
   * @returns Whether the process is gone.
   */
  get exited(): boolean {
    return this.#exited;
  }

  /**
   * What is known about the process, when it is gone.
   *
   * @returns What is known about the process.
   */
  get exitInfo(): ExitInfo | undefined {
    return this.#exitInfo;
  }

  /**
   * The last of the standard error of the agent.
   *
   * @returns The last of the standard error.
   */
  get stderrTail(): string {
    return this.#stderrTail;
  }

  /**
   * Settles when the process is gone.
   *
   * @returns The promise that settles when the process is gone.
   */
  get exitSeen(): Promise<ExitInfo> {
    return this.#exit;
  }

  /**
   * Ends the input of the agent.
   */
  endInput(): void {
    this.#child.stdin?.end();
  }

  /**
   * Signals the process group of the agent.
   *
   * @param signal - The signal to send.
   */
  signal(signal: NodeJS.Signals): void {
    const pid = this.#child.pid;
    if (pid === undefined) return;
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // No such process group: fall back to the single process.
    }
    try {
      process.kill(pid, signal);
    } catch {
      // The process is already gone.
    }
  }

  /**
   * Waits for the process to be gone.
   *
   * @param timeoutMs - How long to wait, in milliseconds.
   * @returns Whether the process left in time.
   */
  async waitForExit(timeoutMs: number): Promise<boolean> {
    let timer!: TimerHandle;
    const timeout = new Promise<boolean>((resolve) => {
      timer = this.#clock.schedule(() => resolve(false), timeoutMs);
    });
    try {
      return await Promise.race([this.#exit.then(() => true), timeout]);
    } finally {
      this.#clock.cancel(timer);
    }
  }

  /**
   * Remembers that the process of the agent is gone.
   *
   * @param info - What is known about the process.
   */
  #settleExit(info: Omit<ExitInfo, "stderrTail">): void {
    if (this.#exited) return;
    this.#exited = true;
    const exitInfo: ExitInfo = { ...info, stderrTail: this.#stderrTail };
    this.#exitInfo = exitInfo;
    this.#resolveExit(exitInfo);
  }
}

/**
 * The message of an error, whatever it is.
 *
 * @param error - The error to describe.
 * @returns The message of the error.
 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Rejects a promise that takes too long.
 *
 * @param promise - The promise to wait for.
 * @param timeoutMs - How long to wait, in milliseconds.
 * @param message - The message of the rejection.
 * @param clock - The clock the timeout is measured on.
 * @returns The promise, or a rejection when the time is up.
 * @template T - The type the promise settles with.
 */
function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
  clock: Clock,
): Promise<T> {
  let timer!: TimerHandle;
  const timeout = new Promise<never>((_, reject) => {
    timer = clock.schedule(() => reject(new Error(message)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    clock.cancel(timer);
  });
}

/**
 * Reads the options of a permission request the agent sent.
 *
 * @param params - The raw parameters of the request.
 * @returns The options, in the shape the runtime uses.
 */
function readPermissionOptions(params: unknown): PermissionOptionView[] {
  const raw = (params as { options?: unknown })?.options;
  if (!Array.isArray(raw)) return [];
  return raw.map((option) => {
    const entry = option as {
      optionId?: unknown;
      name?: unknown;
      kind?: unknown;
    };
    return {
      optionId: typeof entry.optionId === "string" ? entry.optionId : "",
      name: typeof entry.name === "string" ? entry.name : "",
      kind: typeof entry.kind === "string" ? entry.kind : "",
    };
  });
}

/** The tool-call fields of a raw permission request. */
interface RawPermissionToolCall {
  readonly toolCallId?: unknown;
  readonly name?: unknown;
  readonly title?: unknown;
  readonly kind?: unknown;
  readonly rawInput?: unknown;
  readonly content?: unknown;
}

/** The permission fields the connection reads from a tool call. */
interface PermissionToolCallFields {
  readonly toolCallId?: string;
  readonly name?: string;
  readonly title: string;
  readonly kind: string;
  readonly rawInput?: unknown;
}

/**
 * A string field, or undefined when the value is not a string.
 *
 * @param value - Any runtime value; a string is returned when it is one.
 * @returns The input when it is a string, otherwise undefined.
 */
function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * Reads the permission fields of a tool-call request.
 *
 * @param toolCall - The tool-call object as the agent sent it.
 * @returns The fields the permission engine needs.
 */
function readToolCallFields(
  toolCall: RawPermissionToolCall | undefined,
): PermissionToolCallFields {
  const rawInput = readRawInput(toolCall);
  return {
    ...readIdentityFields(toolCall),
    title:
      stringOrUndefined(toolCall?.title) ||
      stringOrUndefined(toolCall?.name) ||
      "",
    kind: stringOrUndefined(toolCall?.kind) ?? "",
    ...(rawInput === undefined ? {} : { rawInput }),
  };
}

/**
 * The identifier fields of a tool call.
 *
 * @param toolCall - The raw tool call.
 * @returns The fields that are present.
 */
function readIdentityFields(toolCall: RawPermissionToolCall | undefined): {
  toolCallId?: string;
  name?: string;
} {
  const toolCallId = stringOrUndefined(toolCall?.toolCallId);
  const name = stringOrUndefined(toolCall?.name);
  return {
    ...(toolCallId === undefined ? {} : { toolCallId }),
    ...(name === undefined ? {} : { name }),
  };
}

/**
 * The raw input of a tool call, or its readable content.
 *
 * @param toolCall - The tool call whose input is read.
 * @returns The input, or undefined.
 */
function readRawInput(toolCall: RawPermissionToolCall | undefined): unknown {
  if (toolCall?.rawInput !== undefined) return toolCall.rawInput;
  return readablePermissionContent(toolCall?.content);
}

/**
 * Reads a permission request from the raw parameters.
 *
 * @param params - The raw parameters of the request.
 * @returns The request, without its options.
 */
export function readPermissionRequest(
  params: unknown,
): Omit<PermissionRequest, "options"> {
  const raw = params as {
    sessionId?: unknown;
    toolCall?: RawPermissionToolCall;
  };
  return {
    sessionId: stringOrUndefined(raw.sessionId) ?? "",
    ...readToolCallFields(raw.toolCall),
  };
}

/**
 * The readable text a permission request carries, when it has no raw input.
 *
 * Codex puts the readable input of some tool calls into `content` as MCP
 * content blocks, and leaves `rawInput` out. The engine needs the text to
 * judge the request, so it is read here rather than lost.
 *
 * @param content - The content of the tool call, as the agent sent it.
 * @returns The text, or undefined when there is none.
 */
export function readablePermissionContent(content: unknown): unknown {
  if (!Array.isArray(content)) return undefined;
  const texts: string[] = [];
  for (const block of content) {
    const entry = block as {
      type?: unknown;
      text?: unknown;
      content?: { type?: unknown; text?: unknown };
    };
    if (entry.type === "text" && typeof entry.text === "string") {
      texts.push(entry.text);
    } else if (
      entry.type === "content" &&
      entry.content?.type === "text" &&
      typeof entry.content.text === "string"
    ) {
      texts.push(entry.content.text);
    }
  }
  return texts.length === 0 ? undefined : texts.join("\n");
}

/**
 * One ACP connection to one agent process.
 */
export class AcpConnection {
  /** The process of the agent, when the connection runs one. */
  readonly #process: AgentProcess | undefined;
  /** The context the agent is called through. */
  readonly #context: ClientContext;
  /** The connection to the agent, so that it can be closed. */
  readonly #connection: ClientConnection;
  /** The options the connection was built with. */
  readonly #options: AcpConnectionOptions;
  /** The state of every session of this agent. */
  readonly #sessions = new Map<string, SessionState>();
  /** The waiters for a session state to reach a value. */
  readonly #waiters = new Set<StateWaiter>();
  /** The clock and timers of the connection (design S-3). */
  readonly #clock: Clock;
  /** Whether the connection was closed. */
  #closed = false;
  /** Settles when the connection is closed. */
  readonly #closedSeen: Promise<ExitInfo>;
  /** Resolves the closed promise. */
  #resolveClosed!: (info: ExitInfo) => void;

  /**
   * Starts an agent and connects to it.
   *
   * @param options - How the connection is built and what it reports.
   * @returns The connection to the agent.
   * @throws Error when the launch command is empty.
   */
  static async launch(options: AcpConnectionOptions): Promise<AcpConnection> {
    const command = options.command[0];
    if (command === undefined) {
      throw new Error("The agent has no launch command.");
    }
    const child = spawn(command, options.command.slice(1), {
      cwd: options.cwd,
      env: launchEnvironment(options.env, options.envOnly),
      stdio: ["pipe", "pipe", "pipe"],
      // The agent leads its own process group, so that one signal reaches the
      // launcher, the adapter and the agent itself (FR-L-7).
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    const agent = new SpawnedAgentProcess(
      child,
      options.onStderr,
      options.clock,
    );
    const streams: AcpConnectionStreams = {
      output: Writable.toWeb(
        child.stdin as Writable,
      ) as WritableStream<Uint8Array>,
      input: Readable.toWeb(
        child.stdout as Readable,
      ) as ReadableStream<Uint8Array>,
      errors: Readable.toWeb(child.stderr) as ReadableStream<Uint8Array>,
    };
    return new AcpConnection(streams, options, agent);
  }

  /**
   * Builds a connection over a pair of streams.
   *
   * The agent may live in another process or in this one; the connection only
   * needs the bytes that go between the two sides.
   *
   * @param streams - The byte streams between the client and the agent.
   * @param options - How the connection is built and what it reports.
   * @param agent - The spawned agent, when the connection runs one.
   */
  constructor(
    streams: AcpConnectionStreams,
    options: AcpConnectionOptions,
    agent?: AgentProcess,
  ) {
    this.#process = agent;
    this.#options = options;
    this.#clock = options.clock ?? systemClock;
    this.#closedSeen = new Promise<ExitInfo>((resolve) => {
      this.#resolveClosed = resolve;
    });

    const app = client({ name: CLIENT_NAME });
    app.onRequest("*", async (context) => this.#onRequest(context));
    app.onNotification("*", async (context) => {
      this.#onNotification(context.method, context.params);
    });

    const wire = ndJsonStream(streams.output, streams.input);
    const readable = wire.readable.pipeThrough(
      new TransformStream<AnyMessage, AnyMessage>({
        transform: (message, controller) => {
          controller.enqueue(renameSessionUpdate(message));
        },
      }),
    );
    this.#connection = app.connect({ writable: wire.writable, readable });
    this.#context = this.#connection.agent;
  }

  /**
   * The process id of the agent, when it is running.
   *
   * @returns The process id of the agent.
   */
  get pid(): number | undefined {
    return this.#process?.pid;
  }

  /**
   * Whether the connection is still usable.
   *
   * @returns Whether the connection is still usable.
   */
  get open(): boolean {
    return !this.#closed && !(this.#process?.exited ?? false);
  }

  /**
   * Whether the process of the agent is gone.
   *
   * @returns Whether the process of the agent is gone.
   */
  get exited(): boolean {
    return this.#process?.exited ?? this.#closed;
  }

  /**
   * What is known about the process of the agent, when it is gone.
   *
   * @returns What is known about the process.
   */
  get exitInfo(): ExitInfo | undefined {
    return this.#process?.exitInfo;
  }

  /**
   * The last of the standard error of the agent.
   *
   * @returns The last of the standard error.
   */
  get stderrTail(): string {
    return this.#process?.stderrTail ?? "";
  }

  /**
   * Settles when the connection or the process of the agent is gone.
   *
   * @returns The promise that settles when the agent is gone.
   */
  get exitSeen(): Promise<ExitInfo> {
    return this.#process ? this.#process.exitSeen : this.#closedSeen;
  }

  /**
   * Runs the handshake with the agent.
   *
   * @returns What the agent said about itself.
   * @throws Error when the agent does not answer in time, or when it refuses
   *   the handshake.
   */
  async initialize(): Promise<InitializeOutcome> {
    const timeout = this.#options.initializeTimeoutMs ?? 180_000;
    const response = (await this.#request(
      "initialize",
      {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: CLIENT_CAPABILITIES,
        clientInfo: { name: CLIENT_NAME, version: "1.0.0" },
      },
      timeout,
    )) as InitializeResponse & { authRequired?: boolean };
    return readInitializeOutcome(response);
  }

  /**
   * Opens a session with the agent.
   *
   * @param request - The session to open: the working directory and the MCP
   *   servers the agent is given.
   * @returns What the session looks like.
   * @throws Error when the agent refuses the session, for instance because it
   *   is not signed in.
   */
  async newSession(request: NewSessionRequest): Promise<SessionSnapshot> {
    const response = (await this.#request(
      "session/new",
      request,
    )) as NewSessionResponse;
    return this.#rememberSession(response);
  }

  /**
   * Opens a session that was closed before, with its old identifier.
   *
   * @param request - The session to load.
   * @returns What the session looks like.
   * @throws Error when the agent does not know the session any more.
   */
  async loadSession(request: LoadSessionRequest): Promise<SessionSnapshot> {
    const response = (await this.#request(
      "session/load",
      request,
    )) as LoadSessionResponse;
    // The answer of a loaded session carries no id of its own.
    return this.#rememberSession(response, request.sessionId);
  }

  /**
   * Puts a session into another mode.
   *
   * @param sessionId - The session to change.
   * @param modeId - The mode to switch to.
   * @returns The state of the session after the switch.
   * @throws Error when the agent refuses the mode.
   */
  async setMode(sessionId: string, modeId: string): Promise<SessionSnapshot> {
    const response = (await this.#request("session/set_mode", {
      sessionId,
      modeId,
    })) as Record<string, unknown>;
    void response;
    return this.#snapshotOf(this.#stateOf(sessionId));
  }

  /**
   * Changes one configuration option of a session.
   *
   * @param sessionId - The session to change.
   * @param configId - The option to change.
   * @param value - The value to set.
   * @returns The state of the session after the change.
   * @throws Error when the agent does not offer the option.
   */
  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string | boolean,
  ): Promise<SessionSnapshot> {
    const response = (await this.#request("session/set_config_option", {
      sessionId,
      configId,
      value,
    })) as { configOptions?: SessionConfigOption[] };
    this.#mergeConfigOptions(sessionId, response.configOptions);
    return this.#snapshotOf(this.#stateOf(sessionId));
  }

  /**
   * Sets the "ask before executing" mode of a session and reads it back
   * (FR-P-1).
   *
   * @param sessionId - The session to change.
   * @param setting - The setting of the agent kind.
   * @param waitMs - How long to wait for the agent to report the setting back.
   * @returns Whether the setting was applied and whether it was confirmed.
   */
  async applyAskFirst(
    sessionId: string,
    setting: AskFirstSetting,
    waitMs?: number,
  ): Promise<AskFirstOutcome> {
    if (setting.source === "none") {
      return {
        applied: false,
        verified: false,
        reason:
          setting.reason ?? "This agent has no ask-before-executing mode.",
      };
    }
    if (setting.source === "launch_env") {
      // The mode was set before the agent started; the read-back is the
      // only thing that is left to do.
      return this.#verifyMode(sessionId, setting.modeId ?? "", waitMs);
    }
    if (setting.source === "mode") {
      return this.#applyMode(sessionId, setting.modeId ?? "", waitMs);
    }
    return this.#applyConfig(
      sessionId,
      setting.configId ?? "",
      setting.value,
      waitMs,
    );
  }

  /**
   * Reads the mode of a session back and waits for the agent to report it.
   *
   * @param sessionId - The session to look at.
   * @param modeId - The mode the agent should be in.
   * @param waitMs - How long to wait for the agent to report it back.
   * @returns Whether the agent is in the mode.
   */
  async #verifyMode(
    sessionId: string,
    modeId: string,
    waitMs?: number,
  ): Promise<AskFirstOutcome> {
    const verified = await this.waitForState(
      sessionId,
      (state) => state.currentModeId === modeId,
      waitMs ?? this.#options.requestTimeoutMs ?? 30_000,
    );
    const reported = this.sessionState(sessionId)?.currentModeId ?? "";
    return verified
      ? { applied: true, verified: true }
      : {
          applied: true,
          verified: false,
          reason: `The agent is in the mode ${reported || "(unknown)"}, not in ${modeId}.`,
        };
  }

  /**
   * Switches the mode of a session and waits for the agent to report it back.
   *
   * @param sessionId - The session to change.
   * @param modeId - The mode to switch to.
   * @param waitMs - How long to wait for the agent to report it back.
   * @returns Whether the setting was applied and whether it was confirmed.
   */
  async #applyMode(
    sessionId: string,
    modeId: string,
    waitMs?: number,
  ): Promise<AskFirstOutcome> {
    try {
      await this.setMode(sessionId, modeId);
    } catch (error) {
      return { applied: false, verified: false, reason: messageOf(error) };
    }
    const verified = await this.waitForState(
      sessionId,
      (state) => state.currentModeId === modeId,
      waitMs ?? this.#options.requestTimeoutMs ?? 30_000,
    );
    return verified
      ? { applied: true, verified: true }
      : {
          applied: true,
          verified: false,
          reason: "The agent did not report the mode back.",
        };
  }

  /**
   * Changes a configuration option and waits for the agent to report it back.
   *
   * @param sessionId - The session to change.
   * @param configId - The option to change.
   * @param value - The value to set.
   * @param waitMs - How long to wait for the agent to report the setting back.
   * @returns Whether the setting was applied and whether it was confirmed.
   */
  async #applyConfig(
    sessionId: string,
    configId: string,
    value: string | boolean | undefined,
    waitMs?: number,
  ): Promise<AskFirstOutcome> {
    try {
      await this.setConfigOption(sessionId, configId, value ?? "");
    } catch (error) {
      return { applied: false, verified: false, reason: messageOf(error) };
    }
    const met = (state: SessionState): boolean => {
      const current = state.configOptions.get(configId)?.currentValue;
      return String(current) === String(value);
    };
    const verified = met(this.#stateOf(sessionId))
      ? true
      : await this.waitForState(
          sessionId,
          met,
          waitMs ?? this.#options.requestTimeoutMs ?? 30_000,
        );
    return verified
      ? { applied: true, verified: true }
      : {
          applied: true,
          verified: false,
          reason: "The agent did not report the setting back.",
        };
  }

  /**
   * Sends a prompt to the agent.
   *
   * @param sessionId - The session to write to.
   * @param prompt - The prompt, as text or as content blocks.
   * @returns Why the agent stopped.
   * @throws Error when the agent refuses the prompt.
   */
  async prompt(
    sessionId: string,
    prompt: string | ContentBlock | ContentBlock[],
  ): Promise<PromptResponse> {
    const blocks = promptBlocks(prompt);
    return (await this.#request("session/prompt", {
      sessionId,
      prompt: blocks,
    })) as PromptResponse;
  }

  /**
   * Asks the agent to stop the turn it is running.
   *
   * @param sessionId - The session to interrupt.
   */
  async cancel(sessionId: string): Promise<void> {
    await this.#context.notify("session/cancel", { sessionId });
  }

  /**
   * Asks the agent to close a session.
   *
   * @param sessionId - The session to close.
   */
  async closeSession(sessionId: string): Promise<void> {
    await this.#request("session/close", { sessionId });
    this.#sessions.delete(sessionId);
  }

  /**
   * The state the runtime keeps for a session.
   *
   * @param sessionId - The session to look at.
   * @returns The state of the session, or null when there is none.
   */
  sessionState(sessionId: string): SessionSnapshot | null {
    const state = this.#sessions.get(sessionId);
    return state ? this.#snapshotOf(state) : null;
  }

  /**
   * The usage the agent last reported for a session.
   *
   * @param sessionId - The session to look at.
   * @returns The usage, or null when the agent reported none.
   */
  usage(sessionId: string): UsageSnapshot | null {
    return this.#sessions.get(sessionId)?.usage ?? null;
  }

  /**
   * Waits until the state of a session reaches a value.
   *
   * @param sessionId - The session to watch.
   * @param test - What the state has to look like.
   * @param timeoutMs - How long to wait, in milliseconds.
   * @returns Whether the state reached the wanted value in time.
   */
  async waitForState(
    sessionId: string,
    test: (state: SessionState) => boolean,
    timeoutMs: number,
  ): Promise<boolean> {
    const state = this.#sessions.get(sessionId);
    if (state && test(state)) return true;
    return new Promise<boolean>((resolve) => {
      const waiter: StateWaiter = {
        sessionId,
        test,
        settle: (met) => {
          this.#clock.cancel(timer);
          this.#waiters.delete(waiter);
          resolve(met);
        },
      };
      const timer = this.#clock.schedule(() => {
        this.#waiters.delete(waiter);
        resolve(false);
      }, timeoutMs);
      this.#waiters.add(waiter);
    });
  }

  /**
   * Ends the connection: the agent is asked to leave, then the process group
   * is signalled (FR-L-7).
   *
   * @returns Nothing; the agent is gone when the call returns.
   */
  async close(): Promise<void> {
    if (!this.open) return;
    const plan = this.#options.shutdown ?? DEFAULT_SHUTDOWN_PLAN;
    const agent = this.#process;
    if (!agent) {
      this.#closeProtocol();
      this.#closed = true;
      this.#resolveClosed({ code: null, signal: null, stderrTail: "" });
      return;
    }
    // The polite way out: the agent reads the end of its input and leaves.
    agent.endInput();
    if (await agent.waitForExit(plan.eofGraceMs)) {
      this.#closeProtocol();
      return;
    }
    this.#closeProtocol();
    agent.signal("SIGTERM");
    if (await agent.waitForExit(plan.termGraceMs)) return;
    agent.signal("SIGKILL");
    await agent.waitForExit(plan.killGraceMs);
  }

  /**
   * Ends the connection at once, without asking the agent.
   *
   * @param signal - The signal to send.
   */
  kill(signal: NodeJS.Signals = "SIGKILL"): void {
    this.#process?.signal(signal);
  }

  /**
   * Sends a request to the agent by name.
   *
   * The connection has a named operation for everything the runtime uses;
   * this one is for the methods that are not part of the stable protocol, so
   * that the probe can find out whether an agent answers them.
   *
   * @param method - The method to call.
   * @param params - The parameters of the call.
   * @param timeoutMs - How long to wait, in milliseconds.
   * @returns The answer of the agent.
   * @throws Error when the agent does not answer in time.
   */
  async request(
    method: string,
    params: unknown,
    timeoutMs?: number,
  ): Promise<unknown> {
    return this.#request(method, params, timeoutMs);
  }

  /**
   * Sends a request to the agent and waits for its answer.
   *
   * @param method - The method to call.
   * @param params - The parameters of the call.
   * @param timeoutMs - How long to wait, in milliseconds.
   * @returns The answer of the agent.
   * @throws Error when the agent does not answer in time.
   */
  async #request(
    method: string,
    params: unknown,
    timeoutMs?: number,
  ): Promise<unknown> {
    if (!this.open) {
      throw new Error(`Cannot send ${method}: the agent is gone.`);
    }
    const limit = timeoutMs ?? this.#options.requestTimeoutMs ?? 30_000;
    const pending = Promise.resolve().then(() =>
      this.#context.request(method, params),
    );
    return withTimeout(
      pending,
      limit,
      `The agent did not answer ${method} within ${limit} ms.`,
      this.#clock,
    );
  }

  /**
   * Answers a request the agent sent.
   *
   * @param context - The request that came in.
   * @returns The answer to send back.
   * @throws RequestError when the agent asked for something the client does
   *   not do.
   */
  async #onRequest(context: InboundRequest): Promise<unknown> {
    if (context.method === "session/request_permission") {
      return this.#answerPermission(context.params);
    }
    if (context.method === "elicitation/create") {
      return this.#answerElicitation(context.params);
    }
    throw RequestError.methodNotFound(context.method);
  }

  /**
   * Answers a permission request the agent sent.
   *
   * @param params - The raw parameters of the request.
   * @returns The outcome of the request.
   */
  async #answerPermission(params: unknown): Promise<unknown> {
    const request: PermissionRequest = {
      ...readPermissionRequest(params),
      options: readPermissionOptions(params),
    };
    const handler = this.#options.onPermissionRequest;
    if (!handler) return { outcome: { outcome: "cancelled" } };
    const decision = await handler(request);
    if (decision.outcome === "cancelled") {
      return { outcome: { outcome: "cancelled" } };
    }
    return { outcome: { outcome: "selected", optionId: decision.optionId } };
  }

  /**
   * Answers a question the agent asked.
   *
   * @param params - The raw parameters of the request.
   * @returns The answer to send back.
   */
  async #answerElicitation(params: unknown): Promise<unknown> {
    const raw = params as {
      sessionId?: unknown;
      message?: unknown;
      mode?: unknown;
      requestedSchema?: unknown;
    };
    const request: ElicitationRequest = {
      sessionId: typeof raw.sessionId === "string" ? raw.sessionId : "",
      message: typeof raw.message === "string" ? raw.message : "",
      mode: typeof raw.mode === "string" ? raw.mode : "",
      ...(raw.requestedSchema !== undefined
        ? { requestedSchema: raw.requestedSchema }
        : {}),
    };
    const handler = this.#options.onElicitationRequest;
    if (!handler) return { action: "decline" };
    const decision = await handler(request);
    if (decision.action !== "accept") return { action: decision.action };
    return { action: "accept", content: decision.content };
  }

  /**
   * Handles a notification the agent sent.
   *
   * @param method - The method of the notification.
   * @param params - The parameters of the notification.
   */
  #onNotification(method: string, params: unknown): void {
    if (method !== RAW_SESSION_UPDATE && method !== "session/update") return;
    const raw = params as {
      sessionId?: unknown;
      update?: unknown;
    };
    const sessionId = typeof raw.sessionId === "string" ? raw.sessionId : "";
    const update =
      raw.update && typeof raw.update === "object"
        ? (raw.update as Record<string, unknown>)
        : {};
    this.#applyUpdate(sessionId, update);
    const event = toEvent(sessionId, update);
    this.#options.onEvent?.(event);
  }

  /**
   * Folds one update into the state of its session.
   *
   * @param sessionId - The session the update belongs to.
   * @param update - The update as the agent sent it.
   */
  #applyUpdate(sessionId: string, update: Record<string, unknown>): void {
    const state = this.#stateOf(sessionId);
    const kind = update.sessionUpdate;
    if (
      kind === "current_mode_update" &&
      typeof update.currentModeId === "string"
    ) {
      state.currentModeId = update.currentModeId;
    }
    if (kind === "config_option_update") {
      this.#mergeConfigOptions(
        sessionId,
        update.configOptions as SessionConfigOption[] | undefined,
      );
    }
    if (kind === "usage_update") {
      state.usage = readUsage(update);
    }
    this.#settleWaiters(sessionId, state);
  }

  /**
   * The state of a session, created when it is not known yet.
   *
   * @param sessionId - The session to look at.
   * @returns The state of the session.
   */
  #stateOf(sessionId: string): SessionState {
    const known = this.#sessions.get(sessionId);
    if (known) return known;
    const created: SessionState = {
      sessionId,
      availableModes: [],
      configOptions: new Map(),
    };
    this.#sessions.set(sessionId, created);
    return created;
  }

  /**
   * Remembers the answer of a session the agent opened.
   *
   * @param response - The answer of the agent.
   * @param knownId - The id of the session, when the answer carries none.
   * @returns The state of the session.
   */
  #rememberSession(
    response: NewSessionResponse | LoadSessionResponse,
    knownId?: string,
  ): SessionSnapshot {
    const sessionId =
      (response as NewSessionResponse).sessionId ?? knownId ?? "";
    const state = this.#stateOf(sessionId);
    const modes = response.modes ?? undefined;
    if (modes) {
      state.currentModeId = modes.currentModeId;
      state.availableModes = modes.availableModes.map((mode) => ({
        id: mode.id,
        name: mode.name,
      }));
    }
    this.#mergeConfigOptions(sessionId, response.configOptions ?? undefined);
    this.#settleWaiters(sessionId, state);
    return this.#snapshotOf(state);
  }

  /**
   * Folds the configuration options of an answer into the state of a session.
   *
   * @param sessionId - The session the options belong to.
   * @param options - The options, as the agent sent them.
   */
  #mergeConfigOptions(
    sessionId: string,
    options: SessionConfigOption[] | undefined,
  ): void {
    if (!options) return;
    const state = this.#stateOf(sessionId);
    for (const option of options) {
      state.configOptions.set(option.id, {
        id: option.id,
        name: option.name,
        currentValue: readConfigValue(option),
      });
    }
  }

  /**
   * Settles the waiters of a session whose state changed.
   *
   * @param sessionId - The session whose state changed.
   * @param state - The state the session is in now.
   */
  #settleWaiters(sessionId: string, state: SessionState): void {
    for (const waiter of this.#waiters) {
      if (waiter.sessionId === sessionId && waiter.test(state)) {
        waiter.settle(true);
      }
    }
  }

  /**
   * The snapshot of the state of a session.
   *
   * @param state - The state to look at.
   * @returns The state of the session.
   */
  #snapshotOf(state: SessionState): SessionSnapshot {
    return {
      sessionId: state.sessionId,
      ...(state.currentModeId ? { currentModeId: state.currentModeId } : {}),
      availableModes: [...state.availableModes],
      configOptions: [...state.configOptions.values()],
    };
  }

  /**
   * Closes the protocol connection to the agent.
   */
  #closeProtocol(): void {
    try {
      this.#connection.close();
    } catch {
      // The connection is closed already.
    }
  }
}

/**
 * Renames the session updates, so that the SDK does not drop them.
 *
 * @param message - The message that came in.
 * @returns The message with the renamed method.
 */
function renameSessionUpdate(message: AnyMessage): AnyMessage {
  const record = message as { method?: unknown };
  if (record.method !== "session/update") return message;
  return { ...record, method: RAW_SESSION_UPDATE } as AnyMessage;
}

/**
 * Turns a prompt into the content blocks the protocol expects.
 *
 * @param prompt - The prompt, as text or as content blocks.
 * @returns The content blocks of the prompt.
 */
function promptBlocks(
  prompt: string | ContentBlock | ContentBlock[],
): ContentBlock[] {
  if (typeof prompt === "string") return [{ type: "text", text: prompt }];
  return Array.isArray(prompt) ? prompt : [prompt];
}

/**
 * Reads the MCP transports out of the handshake.
 *
 * @param capabilities - The agent capabilities of the handshake.
 * @returns Which transports the agent accepts.
 */
function readMcpCapabilities(
  capabilities: InitializeResponse["agentCapabilities"],
): InitializeOutcome["mcpCapabilities"] {
  const mcp = capabilities?.mcpCapabilities;
  return { http: mcp?.http === true, sse: mcp?.sse === true };
}

/**
 * Reads the session features out of the handshake.
 *
 * @param capabilities - The agent capabilities of the handshake.
 * @returns Which session features the agent accepts.
 */
function readSessionCapabilities(
  capabilities: InitializeResponse["agentCapabilities"],
): InitializeOutcome["sessionCapabilities"] {
  const prompt = capabilities?.sessionCapabilities?.systemPrompt;
  return { systemPrompt: prompt !== undefined && prompt !== null };
}

/**
 * Reads the answer of the handshake.
 *
 * @param response - The raw answer of the agent.
 * @returns What the agent said about itself.
 */
function readInitializeOutcome(
  response: InitializeResponse & { authRequired?: boolean },
): InitializeOutcome {
  const info = response.agentInfo;
  return {
    protocolVersion: response.protocolVersion ?? PROTOCOL_VERSION,
    agentCapabilities: (response.agentCapabilities ?? {}) as Record<
      string,
      unknown
    >,
    mcpCapabilities: readMcpCapabilities(response.agentCapabilities),
    sessionCapabilities: readSessionCapabilities(response.agentCapabilities),
    ...(info ? { agentInfo: { name: info.name, version: info.version } } : {}),
    authMethods: (response.authMethods ?? []).map((method) => ({
      id: method.id,
      name: method.name,
    })),
    // The field is not part of the schema; it is read from the raw answer.
    authRequired: response.authRequired === true,
  };
}

/**
 * Reads the value of a configuration option.
 *
 * @param option - The option the agent sent.
 * @returns The value it currently holds.
 */
function readConfigValue(
  option: SessionConfigOption,
): string | boolean | undefined {
  const value = (option as { currentValue?: unknown }).currentValue;
  if (typeof value === "string" || typeof value === "boolean") return value;
  return undefined;
}

/**
 * Reads the usage an agent reported.
 *
 * @param update - The update the agent sent.
 * @returns The usage it carries.
 */
function readUsage(update: Record<string, unknown>): UsageSnapshot {
  const cost = update.cost as { amount?: unknown } | undefined;
  return {
    used: typeof update.used === "number" ? update.used : 0,
    size: typeof update.size === "number" ? update.size : 0,
    ...(typeof cost?.amount === "number" ? { cost: cost.amount } : {}),
  };
}
