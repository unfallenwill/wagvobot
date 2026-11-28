/**
 * A scripted ACP agent for the tests.
 *
 * It speaks enough of the protocol to exercise the client: the handshake, the
 * session, the settings, streamed updates, tool calls, permission requests,
 * questions, cancellation and the failure modes real agents show. It never
 * calls a model.
 *
 * The agent is built on the official SDK: it is an agent-side app of
 * `@agentclientprotocol/sdk`, so the framing, the schema and the error codes
 * are the protocol's own (NFR-7).
 *
 * The behaviour comes from the mode:
 *
 *   auth           the handshake reports that the agent is not signed in
 *   auth-new       the session fails with the code for "authentication required"
 *   bare           the session opens without modes and without options
 *   crash-on-start the agent dies right away
 *   prompt         the handshake advertises the system prompt as well as HTTP MCP
 *   stdio-only     the handshake advertises no HTTP MCP transport
 *   stubborn       the agent ignores the end of its input and SIGTERM
 *
 * Every prompt may start with directive lines, which are described below.
 *
 * @file A scripted ACP agent for the tests.
 */

// The directives a prompt may carry.
//
//   @permission <kind> <title>   ask for a permission and wait for the answer
//   @permission-correlated <cmd> send a tool call, then an empty permission
//                                request that only names its tool-call id
//   @permission-content <text>   ask for a permission whose input is content
//   @question                    ask a question and wait for the answer
//   @complete                    send a complete message, not only chunks
//   @delay <ms>                  wait before finishing the turn
//   @stall                       never finish, until the turn is cancelled
//   @crash                       die in the middle of the turn
//   @sloppy                      send the updates and requests of a careless agent
import { appendFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import {
  agent,
  ndJsonStream,
  RequestError,
  PROTOCOL_VERSION,
  type AgentApp,
  type InitializeResponse,
  type LoadSessionResponse,
  type NewSessionResponse,
  type CancelNotification,
  type PromptRequest,
  type PromptResponse,
  type SetSessionConfigOptionRequest,
  type SetSessionModeRequest,
  type SetSessionConfigOptionResponse,
} from "@agentclientprotocol/sdk";
import { isEntryModule } from "../../config.js";
import type {
  SessionConfigOption,
  SessionModeState,
} from "@agentclientprotocol/sdk";

/** The id of the session the fake agent opens. */
const DEFAULT_SESSION_ID = "fake-session-1";

/** One message the fake agent received. */
export interface FakeAgentTraceEntry {
  /** The method of the message. */
  readonly method: string;
  /** The parameters of the message. */
  readonly params: unknown;
}

/**
 * How the fake agent behaves and what it reports.
 */
export interface FakeAgentOptions {
  /** The behaviour of the agent. */
  readonly mode?: string;
  /** The id of the session the agent opens. */
  readonly sessionId?: string;
  /** Called for every message the agent receives. */
  readonly onTrace?: (entry: FakeAgentTraceEntry) => void;
  /** What the agent does when a turn asks it to die. */
  readonly onCrash?: () => void;
}

/**
 * The context of a request the client sent: its parameters and the way back.
 *
 * @template P - The type of the parameters of the request.
 */
interface ClientCall<P> {
  /** The parameters of the request. */
  readonly params: P;
  /** The client, as the agent may call it. */
  readonly client: {
    /** Sends a notification to the client. */
    notify: (method: string, params: unknown) => Promise<void>;
    /** Sends a request to the client. */
    request: (method: string, params: unknown) => Promise<unknown>;
  };
}

/**
 * The context of a turn.
 */
type TurnContext = ClientCall<PromptRequest>;

/**
 * The instructions a prompt may carry.
 */
interface PromptDirective {
  /** The name of the instruction. */
  readonly name: string;
  /** The argument of the instruction. */
  readonly arg: string;
}

/**
 * Reads the instructions out of a prompt.
 *
 * @param text - The text of the prompt.
 * @returns The instructions it carries, in the order they appear.
 */
export function parseDirectives(text: string): PromptDirective[] {
  const directives: PromptDirective[] = [];
  for (const line of text.split("\n")) {
    const match =
      /^@(permission|question|complete|delay|stall|crash|sloppy)\b\s*(.*)$/.exec(
        line.trim(),
      );
    if (!match) continue;
    directives.push({ name: match[1], arg: match[2].trim() });
  }
  return directives;
}

/**
 * A scripted ACP agent.
 */
export class FakeAgent {
  /** The behaviour of the agent. */
  readonly #mode: string;
  /** The id of the session the agent opens. */
  readonly #sessionId: string;
  /** Called for every message the agent receives. */
  readonly #onTrace: ((entry: FakeAgentTraceEntry) => void) | undefined;
  /** The mode the session is in. */
  #modeId = "default";
  /** The configuration options of the session, by their id. */
  readonly #config: Record<string, string> = {
    model: "model-small",
    thinkingEffort: "medium",
  };
  /** Releases the turn that is waiting, when there is one. */
  #releaseTurn: (() => void) | null = null;
  /** What the agent does when a turn asks it to die. */
  readonly #onCrash: () => void;

  /**
   * Builds the fake agent.
   *
   * @param options - How the agent behaves and what it reports.
   */
  constructor(options: FakeAgentOptions = {}) {
    this.#mode = options.mode ?? "";
    this.#sessionId = options.sessionId ?? DEFAULT_SESSION_ID;
    this.#onTrace = options.onTrace;
    this.#onCrash = options.onCrash ?? (() => process.exit(3));
  }

  /**
   * The id of the session the agent opens.
   *
   * @returns The id of the session the agent opens.
   */
  get sessionId(): string {
    return this.#sessionId;
  }

  /**
   * Builds the agent-side app of the protocol.
   *
   * @returns The app, ready to be connected to a stream.
   */
  createApp(): AgentApp {
    const app = agent({ name: "wagvobot-fake-agent" });
    app.onRequest("initialize", async (context) => {
      this.#record("initialize", context.params);
      return this.#initialize();
    });
    app.onRequest("session/new", async (context) => {
      this.#record("session/new", context.params);
      return this.#newSession();
    });
    app.onRequest("session/load", async (context) => {
      this.#record("session/load", context.params);
      return this.#loadSession(context.params);
    });
    app.onRequest("session/set_mode", async (context) => {
      this.#record("session/set_mode", context.params);
      return this.#setMode(context);
    });
    app.onRequest("session/set_config_option", async (context) => {
      this.#record("session/set_config_option", context.params);
      return this.#setConfigOption(context.params);
    });
    app.onRequest("session/prompt", async (context) => {
      this.#record("session/prompt", context.params);
      return this.#runTurn(context);
    });
    app.onRequest("session/close", async (context) => {
      this.#record("session/close", context.params);
      return {};
    });
    app.onNotification("session/cancel", async (context) => {
      this.#record("session/cancel", context.params);
      await this.#cancel(context.params);
    });
    app.onRequest("*", async (context) => {
      this.#record(context.method, context.params);
      if (this.#mode === "extensions" && context.method === "session/options") {
        return {
          modes: this.#modeState(),
          configOptions: this.#configOptions(),
        };
      }
      if (this.#mode === "extensions" && context.method === "auth/status") {
        return { authenticated: true };
      }
      throw RequestError.methodNotFound(context.method);
    });
    return app;
  }

  /**
   * The answer to the handshake.
   *
   * @returns What the agent says about itself.
   */
  async #initialize(): Promise<
    InitializeResponse & { authRequired?: boolean }
  > {
    if (this.#mode === "silent") {
      // The agent never answers: the client has to give up on its own.
      return new Promise<InitializeResponse>(() => {});
    }
    if (this.#mode === "sloppy") {
      return { protocolVersion: PROTOCOL_VERSION };
    }
    if (this.#mode === "auth") {
      return {
        protocolVersion: PROTOCOL_VERSION,
        authMethods: [{ id: "fake-login", name: "Sign in to the fake agent" }],
        // The field is not part of the schema; the client reads it defensively.
        authRequired: true,
        agentCapabilities: { loadSession: true },
      };
    }
    const http = this.#mode !== "stdio-only";
    const sessionCapabilities =
      this.#mode === "prompt" ? { close: {}, systemPrompt: {} } : { close: {} };
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: "fake-agent", title: "Fake Agent", version: "1.0.0" },
      agentCapabilities: {
        loadSession: true,
        mcpCapabilities: http ? { http: true, sse: true } : { sse: true },
        sessionCapabilities,
      },
    };
  }

  /**
   * The answer to a new session.
   *
   * @returns The session the agent opens.
   */
  async #newSession(): Promise<NewSessionResponse> {
    if (this.#mode === "auth-new") {
      throw RequestError.authRequired();
    }
    if (this.#mode === "bare" || this.#mode === "sloppy") {
      return { sessionId: this.#sessionId };
    }
    return {
      sessionId: this.#sessionId,
      modes: this.#modeState(),
      configOptions: this.#configOptions(),
    };
  }

  /**
   * The answer to a session that is loaded again.
   *
   * @param params - The parameters of the request.
   * @returns The session the agent opens.
   */
  async #loadSession(params: unknown): Promise<LoadSessionResponse> {
    const sessionId = (params as { sessionId?: unknown })?.sessionId;
    if (this.#mode === "no-load") {
      throw RequestError.resourceNotFound("This agent cannot load a session.");
    }
    if (sessionId !== this.#sessionId) {
      throw RequestError.resourceNotFound(
        `Unknown session: ${String(sessionId)}`,
      );
    }
    return {
      modes: this.#modeState(),
      configOptions: this.#configOptions(),
    };
  }

  /**
   * The answer to a change of the mode.
   *
   * A mode the agent does not offer is refused, and a mode it offers is
   * announced back, the way a real agent does it.
   *
   * @param context - The request of the client.
   * @returns Nothing; the answer of the protocol is empty.
   */
  async #setMode(context: ClientCall<SetSessionModeRequest>): Promise<void> {
    const modeId = context.params.modeId;
    const known = this.#modeState().availableModes.some(
      (mode) => mode.id === modeId,
    );
    if (!known) {
      throw RequestError.invalidParams(`Unknown mode: ${String(modeId)}`);
    }
    this.#modeId = String(modeId);
    if (this.#mode === "quiet") return;
    await context.client.notify("session/update", {
      sessionId: this.#sessionId,
      update: {
        sessionUpdate: "current_mode_update",
        currentModeId: this.#modeId,
      },
    });
  }

  /**
   * The answer to a change of a configuration option.
   *
   * @param params - The parameters of the request.
   * @returns Every option with the value it now holds.
   */
  async #setConfigOption(
    params: SetSessionConfigOptionRequest,
  ): Promise<SetSessionConfigOptionResponse> {
    const configId = params.configId;
    if (!(configId in this.#config)) {
      throw RequestError.invalidParams(`Unknown config id: ${configId}`);
    }
    const before = this.#configOptions();
    this.#config[configId] = String(params.value);
    // The quiet mode reports the values it had, so that the client cannot
    // read the change back.
    if (this.#mode === "quiet") return { configOptions: before };
    return { configOptions: this.#configOptions() };
  }

  /**
   * The answer to a cancellation.
   *
   * @param params - The parameters of the notification.
   */
  async #cancel(params: CancelNotification): Promise<void> {
    if (params.sessionId === this.#sessionId) this.#releaseTurn?.();
  }

  /**
   * Runs one turn: the updates, the instructions and the answer.
   *
   * @param context - The request of the client.
   * @returns Why the turn stopped.
   */
  async #runTurn(context: TurnContext): Promise<PromptResponse> {
    const text = context.params.prompt
      .map((block) => ("text" in block ? block.text : ""))
      .join("\n");
    await this.#update(context, {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Looking at the request." },
      messageId: "thought-1",
    });
    await this.#update(context, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `Working on: ${firstLine(text)}` },
      messageId: "msg-1",
    });
    await this.#update(context, {
      sessionUpdate: "tool_call",
      toolCallId: "tool-1",
      title: "Edit src/app.js",
      kind: "edit",
      status: "in_progress",
    });
    await this.#update(context, {
      sessionUpdate: "tool_call_update",
      toolCallId: "tool-1",
      status: "completed",
      locations: [{ path: "src/app.js", line: 3 }],
    });
    if (this.#mode !== "quiet") {
      await this.#update(context, {
        sessionUpdate: "usage_update",
        used: 42,
        size: 100000,
        cost: { amount: 0.01, currency: "USD" },
      });
    }
    // An update the protocol does not know: the runtime records it anyway.
    await this.#update(context, {
      sessionUpdate: "vendor_something",
      payload: { deep: true },
    });

    const directives = parseDirectives(text);
    // A complete message is sent before the directives run, so that it arrives
    // after the streamed chunks of the turn.
    if (directives.some((directive) => directive.name === "complete")) {
      await this.#sendComplete(context);
    }
    const outcome = await this.#runDirectives(context, directives);
    if (outcome.stalled) return { stopReason: "cancelled" };

    await this.#update(context, {
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: `Implemented.\n${outcome.lines.join("\n")}`,
      },
      messageId: "msg-2",
    });
    return { stopReason: "end_turn" };
  }

  /**
   * Runs the instructions of a prompt.
   *
   * @param context - The request of the client.
   * @param directives - The instructions to run.
   * @returns What the instructions did.
   */
  async #runDirectives(
    context: TurnContext,
    directives: readonly PromptDirective[],
  ): Promise<{ lines: string[]; stalled: boolean }> {
    const lines: string[] = [];
    for (const directive of directives) {
      const outcome = await this.#runDirective(context, directive);
      if (outcome.line !== undefined) lines.push(outcome.line);
      if (outcome.stalled) return { lines, stalled: true };
    }
    return { lines, stalled: false };
  }

  /**
   * Runs one directive of a prompt.
   *
   * @param context - The request of the client.
   * @param directive - The instruction to run.
   * @returns The line it produced, and whether the turn must stall.
   */
  async #runDirective(
    context: TurnContext,
    directive: PromptDirective,
  ): Promise<{ line?: string; stalled: boolean }> {
    switch (directive.name) {
      case "permission":
        return {
          line: await this.#askPermission(context, directive.arg),
          stalled: false,
        };
      case "permission-correlated":
        return {
          line: await this.#askCorrelatedPermission(context, directive.arg),
          stalled: false,
        };
      case "permission-content":
        return {
          line: await this.#askContentPermission(context, directive.arg),
          stalled: false,
        };
      case "question":
        return { line: await this.#askQuestion(context), stalled: false };
      case "sloppy":
        await this.#askSloppily(context);
        return { stalled: false };
      case "delay":
        await sleep(Number(directive.arg) || 0);
        return { stalled: false };
      case "stall":
        await this.#stall();
        return { stalled: true };
      case "crash":
        process.stderr.write(
          "fake agent: crashing in the middle of the turn\n",
        );
        this.#onCrash();
        return { stalled: false };
      default:
        return { stalled: false };
    }
  }

  /**
   * Sends a complete message, the way an agent that does not stream does.
   *
   * @param context - The request of the client.
   */
  async #sendComplete(context: TurnContext): Promise<void> {
    await this.#update(context, {
      sessionUpdate: "session_message",
      messageId: "msg-complete",
      content: [{ type: "text", text: "Complete reply." }],
    });
  }

  /**
   * Asks the client for a permission and waits for the answer.
   *
   * @param context - The request of the client.
   * @param argument - The kind and the title of the tool call.
   * @returns A line that tells what the answer was.
   */
  async #askPermission(
    context: TurnContext,
    argument: string,
  ): Promise<string> {
    const [kind = "execute", ...title] = argument.split(/\s+/).filter(Boolean);
    const titleText = title.join(" ") || `${kind} call`;
    const toolCallId = `tool-${kind}`;
    await context.client.notify("session/update", {
      sessionId: this.#sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId,
        title: titleText,
        kind,
        status: "pending",
      },
    });
    const answer = await context.client.request("session/request_permission", {
      sessionId: this.#sessionId,
      toolCall: {
        toolCallId,
        title: titleText,
        kind,
        rawInput: { command: titleText },
      },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "reject", name: "Reject", kind: "reject_once" },
      ],
    });
    const outcome = (
      answer as { outcome?: { outcome?: string; optionId?: string } }
    )?.outcome;
    const allowed =
      outcome?.outcome === "selected" && outcome.optionId === "allow";
    await context.client.notify("session/update", {
      sessionId: this.#sessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: allowed ? "completed" : "failed",
      },
    });
    return `${titleText} => ${outcome?.optionId ?? "no-answer"}`;
  }

  /**
   * Sends a tool call, then a permission request that only names its id.
   *
   * It is the shape Codex sends for some calls: the tool-call update carries
   * the title and the raw input, and the permission request carries neither.
   *
   * @param context - The request of the client.
   * @param argument - The command the tool call is about.
   * @returns A line that tells what the answer was.
   */
  async #askCorrelatedPermission(
    context: TurnContext,
    argument: string,
  ): Promise<string> {
    const command = argument.trim() || "git status";
    const toolCallId = "tool-correlated";
    await context.client.notify("session/update", {
      sessionId: this.#sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId,
        title: command,
        kind: "execute",
        status: "pending",
        rawInput: { command },
      },
    });
    const answer = await context.client.request("session/request_permission", {
      sessionId: this.#sessionId,
      toolCall: { toolCallId },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "reject", name: "Reject", kind: "reject_once" },
      ],
    });
    const outcome = (
      answer as { outcome?: { outcome?: string; optionId?: string } }
    )?.outcome;
    const allowed =
      outcome?.outcome === "selected" && outcome.optionId === "allow";
    await context.client.notify("session/update", {
      sessionId: this.#sessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: allowed ? "completed" : "failed",
      },
    });
    return `${command} => ${outcome?.optionId ?? "no-answer"}`;
  }

  /**
   * Sends a permission request whose input is readable content.
   *
   * @param context - The request of the client.
   * @param argument - The text the tool call carries.
   * @returns A line that tells what the answer was.
   */
  async #askContentPermission(
    context: TurnContext,
    argument: string,
  ): Promise<string> {
    const toolCallId = "tool-content";
    await context.client.notify("session/update", {
      sessionId: this.#sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId,
        kind: "execute",
        status: "pending",
      },
    });
    const answer = await context.client.request("session/request_permission", {
      sessionId: this.#sessionId,
      toolCall: {
        toolCallId,
        kind: "execute",
        content: [
          { type: "text", text: argument },
          {
            type: "content",
            content: { type: "text", text: "nested" },
          },
          { type: "image", data: "ignored" },
        ],
      },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "reject", name: "Reject", kind: "reject_once" },
      ],
    });
    const outcome = (
      answer as { outcome?: { outcome?: string; optionId?: string } }
    )?.outcome;
    return `${argument} => ${outcome?.optionId ?? "no-answer"}`;
  }

  /**
   * Asks the client a question and waits for the answer.
   *
   * @param context - The request of the client.
   * @returns A line that tells what the answer was.
   */
  async #askQuestion(context: TurnContext): Promise<string> {
    const answer = await context.client.request("elicitation/create", {
      mode: "form",
      sessionId: this.#sessionId,
      message: "Which cache should I use?",
      requestedSchema: {
        type: "object",
        properties: {
          cache: {
            type: "string",
            title: "Cache",
            oneOf: [
              { const: "redis", title: "Redis" },
              { const: "none", title: "None" },
            ],
          },
        },
        required: ["cache"],
      },
    });
    const action = (answer as { action?: string })?.action ?? "no-answer";
    return `question => ${action}`;
  }

  /**
   * Sends the updates and the requests an agent sends when it is careless.
   *
   * @param context - The request of the client.
   */
  async #askSloppily(context: TurnContext): Promise<void> {
    await context.client.notify("session/update", {
      sessionId: this.#sessionId,
      update: { sessionUpdate: "current_mode_update", currentModeId: 7 },
    });
    await context.client.notify("session/update", {
      sessionId: this.#sessionId,
      update: {
        sessionUpdate: "config_option_update",
        configOptions: [{ name: "no id" }, { id: "odd", currentValue: 42 }],
      },
    });
    await context.client.notify("session/update", {
      sessionId: this.#sessionId,
      update: { sessionUpdate: "usage_update", cost: { currency: "USD" } },
    });
    await context.client.request("session/request_permission", {
      toolCall: {},
      options: [{ optionId: 7, name: 8, kind: 9 }],
    });
    await context.client.request("elicitation/create", {});
    await context.client.notify("_vendor/ping", { sessionId: this.#sessionId });
    await context.client.notify("session/update", { update: "not an object" });
    await context.client.request("session/options", {}).catch(() => undefined);
  }

  /**
   * Waits until the turn is cancelled.
   *
   * @returns Nothing; the wait ends when the turn is cancelled.
   */
  #stall(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.#releaseTurn = () => {
        this.#releaseTurn = null;
        resolve();
      };
    });
  }

  /**
   * Sends one session update to the client.
   *
   * @param context - The request of the client.
   * @param update - The update to send.
   */
  async #update(
    context: TurnContext,
    update: Record<string, unknown>,
  ): Promise<void> {
    await context.client.notify("session/update", {
      sessionId: this.#sessionId,
      update,
    });
  }

  /**
   * The mode the session is in, with the modes the agent offers.
   *
   * @returns The mode state of the session.
   */
  #modeState(): SessionModeState {
    const started = process.env.WAGVOBOT_FAKE_AGENT_MODE_ID;
    return {
      currentModeId: started ?? this.#modeId,
      availableModes: [
        { id: "default", name: "Default" },
        { id: "plan", name: "Plan" },
      ],
    };
  }

  /**
   * Every configuration option of the session, with the value it holds.
   *
   * @returns The options of the session.
   */
  #configOptions(): SessionConfigOption[] {
    return [
      {
        type: "select",
        id: "model",
        name: "Model",
        category: "model",
        currentValue: this.#config.model,
        options: [
          { value: "model-small", name: "Small" },
          { value: "model-large", name: "Large" },
        ],
      },
      {
        type: "select",
        id: "thinkingEffort",
        name: "Thinking effort",
        category: "thought_level",
        currentValue: this.#config.thinkingEffort,
        options: ["low", "medium", "high"].map((value) => ({
          value,
          name: value,
        })),
      },
    ];
  }

  /**
   * Remembers a message the agent received.
   *
   * @param method - The method of the message.
   * @param params - The parameters of the message.
   */
  #record(method: string, params: unknown): void {
    this.#onTrace?.({ method, params });
  }
}

/**
 * The first line of a text.
 *
 * @param text - The text to take the first line of.
 * @returns Its first line, cut short.
 */
function firstLine(text: string): string {
  return text.split("\n")[0].slice(0, 40);
}

/**
 * Waits for a while.
 *
 * @param ms - How long the wait lasts.
 * @returns Nothing; the wait ends after the time.
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * The byte streams between the client and the fake agent.
 */
export interface FakeAgentStreams {
  /** The stream the client writes to. */
  readonly input: Readable;
  /** The stream the client reads from. */
  readonly output: Writable;
}

/**
 * Serves the fake agent over a pair of streams.
 *
 * @param streams - The byte streams between the client and the agent.
 * @param options - How the agent behaves and what it reports.
 * @returns Nothing; the agent serves until the client closes the input.
 */
export async function serveFakeAgent(
  streams: FakeAgentStreams,
  options: FakeAgentOptions = {},
): Promise<void> {
  const fake = new FakeAgent(options);
  const wire = ndJsonStream(
    Writable.toWeb(streams.output) as WritableStream<Uint8Array>,
    Readable.toWeb(streams.input) as ReadableStream<Uint8Array>,
  );
  const connection = fake.createApp().connect(wire);
  await connection.closed;
}

/**
 * What the fake agent reads at its start.
 */
export interface FakeAgentStart {
  /** The behaviour of the agent. */
  readonly mode: string;
  /** The file the received messages are written into, when one was named. */
  readonly tracePath: string;
  /** Whether the agent dies before it serves anything. */
  readonly diesOnStart: boolean;
}

/**
 * Reads the start-up instructions of the agent.
 *
 * @param argv - The arguments of the process, without the executable.
 * @param env - The environment of the process.
 * @returns What the agent is told to do.
 */
export function readStartInstructions(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
): FakeAgentStart {
  const mode = argv[0] ?? env.WAGVOBOT_FAKE_AGENT_MODE ?? "";
  return {
    mode,
    tracePath: env.WAGVOBOT_FAKE_AGENT_TRACE ?? "",
    diesOnStart: mode === "crash-on-start",
  };
}

/**
 * Makes the agent ignore the end of its input and the signals.
 *
 * @param mode - The behaviour of the agent.
 * @returns The function that takes the behaviour back.
 */
export function prepareStubbornAgent(mode: string): () => void {
  if (mode !== "stubborn") return () => {};
  const ignore = (): void => {};
  process.on("SIGTERM", ignore);
  process.on("SIGINT", ignore);
  process.stdin.on("error", ignore);
  // Something to live for: without an open handle the process would leave.
  const timer = setInterval(() => {}, 1000);
  return () => {
    process.off("SIGTERM", ignore);
    process.off("SIGINT", ignore);
    clearInterval(timer);
  };
}

/**
 * Writes a message the agent received into the trace file.
 *
 * @param tracePath - The file to write into.
 * @param entry - The message the agent received.
 */
export function writeTrace(
  tracePath: string,
  entry: FakeAgentTraceEntry,
): void {
  appendFileSync(
    tracePath,
    `${JSON.stringify({ method: entry.method, params: entry.params })}\n`,
  );
}

/**
 * What the agent did when it was started.
 */
export type FakeAgentOutcome = "served" | "cannot-start";

/**
 * Runs the fake agent over a pair of streams.
 *
 * @param argv - The arguments of the process, without the executable.
 * @param env - The environment of the process.
 * @param streams - The streams the agent talks over.
 * @returns What the agent did.
 */
export async function main(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  streams: FakeAgentStreams,
): Promise<FakeAgentOutcome> {
  const start = readStartInstructions(argv, env);
  if (start.diesOnStart) {
    process.stderr.write("fake agent: cannot start\n");
    return "cannot-start";
  }
  prepareStubbornAgent(start.mode);
  await serveFakeAgent(streams, {
    mode: start.mode,
    ...(start.tracePath
      ? { onTrace: (entry) => writeTrace(start.tracePath, entry) }
      : {}),
  });
  return "served";
}

if (isEntryModule(import.meta.url)) {
  void main(process.argv.slice(2), process.env, {
    input: process.stdin,
    output: process.stdout,
  }).then((outcome) => {
    if (outcome === "cannot-start") process.exit(3);
  });
}
