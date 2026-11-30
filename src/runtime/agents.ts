/**
 * The wiring of the ACP connection into the agent tree (FR-S-1, FR-T-3).
 *
 * The runtime core holds the tree, the mailboxes and the limits; this module
 * is where an agent PROCESS meets them. It implements the `AgentStarter` seam
 * of the session manager: the session manager asks it to start an agent, and
 * it answers with a handle the tree can use.
 *
 * The spawn sequence is the one of FR-S-1: the admission checks, the
 * worktree, the process and the handshake, the "ask before executing" mode
 * and its read-back, the collaboration tools, and the first input.
 *
 * @file The wiring of the ACP connection into the agent tree.
 */
import {
  patchAgentRecord,
  putAgentRecord,
  type AgentProcessRecord,
} from "./agent-record.js";
import type { McpServer, SystemPrompt } from "@agentclientprotocol/sdk";
import {
  AcpConnection,
  type AcpConnectionOptions,
  type InitializeOutcome,
} from "./acp/connection.js";
import { messageTextOf } from "./acp/events.js";
import { whitelistedAgentEnvironment } from "./acp/agent-env.js";
import { AGENT_TOOLS, agentToolsForAgent } from "./agent-tools.js";
import { postTurnEnded } from "./coordination.js";
import type { CoordinationPolicy } from "./kernel/policy.js";
import type { EventData, EventKey } from "./kernel/events/registry.js";
import {
  AGENT_TOKEN_VARIABLE,
  agentEnvironmentText,
  collaborationMcpServer,
  parentPathOf,
} from "./agent-environment.js";
import {
  DEFAULT_LIMITS,
  type AcpEvent,
  type AgentAdapter,
  type AgentStatus,
  type ElicitationDecision,
  type ElicitationRequest,
  type PermissionDecision,
  type PermissionRequest,
} from "./types.js";
import type {
  AgentHandle,
  AgentSendOptions,
  AgentStartIntent,
  AgentStarter,
  Session,
} from "./session.js";
import { appendPendingMail, notificationMessage } from "./mail-delivery.js";
import {
  judgePermission,
  judgeUnattendedPermission,
  type PermissionContext,
  type PermissionOutcome,
  type PermissionRequestInput,
} from "./permissions.js";
import type { TimerHandle } from "./ports/clock.js";
import { openingParagraph, toolEnabled } from "./profile.js";
import {
  pendingOptions,
  type PendingAnswer,
  type PendingKind,
} from "./decisions.js";
import { nextDecisionId } from "./kernel/decisions.js";
import type { RuntimeState } from "./state.js";
import type { WorktreeInfo, WorktreeManager } from "./worktree.js";

/**
 * The environment variable the token of an agent is handed over in.
 *
 * The token is never written to the command line (FR-G-2).
 */
export { AGENT_TOKEN_VARIABLE };

/**
 * The paragraph the opening of an agent appends.
 *
 * A paragraph the profile names wins. When the profile names none, the root
 * keeps the legacy user-level paragraph and a child gets none, which is what
 * the runtime did before the profile existed (S-8).
 *
 * @param state - The resident state.
 * @param root - Whether the agent is the root.
 * @returns The paragraph, or undefined when there is none.
 */
function openingExtra(state: RuntimeState, root: boolean): string | undefined {
  return (
    openingParagraph(state.profile, root) ??
    (root ? state.config.team.instructions : undefined)
  );
}

/**
 * Builds the connection to one agent (FR-K-5).
 *
 * The default builds an ACP connection over the process the adapter's launch
 * command starts. A scripted run passes a factory that answers with a
 * connection over in-process streams instead, so that the whole runtime can
 * be driven without a child process.
 */
export type AgentConnectionFactory = (
  options: AcpConnectionOptions,
) => Promise<AcpConnection>;

/**
 * What the wiring needs to know.
 */
export interface AgentRuntimeOptions {
  /** The resident state of the runtime. */
  readonly state: RuntimeState;
  /** The manager of the worktrees. */
  readonly worktrees: WorktreeManager;
  /** How long a turn may take before it is interrupted. */
  readonly turnTimeoutMs?: number;
  /**
   * Builds the connection to an agent.
   *
   * When it is absent the connection is the ACP one over a spawned process,
   * exactly as before.
   */
  readonly driverFactory?: AgentConnectionFactory;
  /**
   * The coordination policy the wiring consults.
   *
   * It decides the turn-end notice and the tool set; when it is absent the
   * v1 rules are used.
   */
  readonly policy?: CoordinationPolicy;
}

/**
 * What a spawn of an agent ended in.
 */
export interface SpawnOutcome {
  /** The final canonical path of the agent. */
  readonly path: string;
  /** The state the agent is in. */
  readonly status: string;
  /** Whether the agent asks before it acts. */
  readonly managed: boolean;
  /** Why the agent is unmanaged, when it is. */
  readonly reason?: string;
}

/**
 * How long a failed turn waits for the exit of its process, in milliseconds.
 *
 * It is the window the five ten-millisecond probes used to cover.
 */
const EXIT_OBSERVE_MS = 50;

/**
 * What one turn has streamed so far, for its authoritative final message.
 *
 * A turn may stream several messages, each with an id of its own; the record
 * the export uses is the whole text of the turn, in the order it arrived.
 */
interface ReplyBuffer {
  /** The fragments of the reply, in the order they arrived. */
  readonly fragments: string[];
  /** The message ids the fragments carried. */
  readonly messageIds: Set<string>;
  /** Whether the protocol already sent a complete message for this turn. */
  complete: boolean;
}

/**
 * The `agent.turn_ended` event that was written.
 */
interface EndedTurn {
  /** The sequence number of the event. */
  readonly seq: number;
}

/**
 * What a worktree agent hands over when its turn ends normally (FR-W-3).
 */
interface WorktreeHandoff {
  /** The branch the worktree is on. */
  readonly branch: string;
  /** Where the worktree lives. */
  readonly path: string;
  /** The files that changed relative to the start commit. */
  readonly files: readonly string[];
}

/**
 * A tool the runtime owns, as the permission of that tool is approved.
 */
interface OwnTool {
  /** The name of the tool. */
  readonly name: string;
  /** The option that allows the call once. */
  readonly optionId: string;
}

/**
 * What a permission request ended up being: the settled rules, the enriched
 * request and whether it has to wait for the user.
 */
interface PreparedPermission {
  /** The adapter of the kind of agent. */
  readonly adapter: AgentAdapter | undefined;
  /** The tool the runtime owns, when the request is one of its tools. */
  readonly own: OwnTool | null;
  /** The request with the fields of its tool-call update. */
  readonly enriched: PermissionRequest;
  /** What the rules decided. */
  readonly decision: PermissionOutcome;
  /** Whether the request waits for the user. */
  readonly queued: boolean;
  /** The number the queue gives the request, when it waits. */
  readonly pendingId?: number;
}

/**
 * The names of the collaboration tools the runtime injects.
 */
const COLLABORATION_TOOL_NAMES: ReadonlySet<string> = new Set(
  AGENT_TOOLS.map((tool) => tool.name),
);

/**
 * The tool call a permission request is about.
 *
 * Codex sends a tool-call update before it asks for the permission, but the
 * permission request itself can carry an empty title and no raw input. The
 * update is the record that has both, so the request is matched to it by its
 * tool-call id.
 *
 * @param session - The session the request belongs to.
 * @param agentPath - The agent that sent the request.
 * @param toolCallId - The tool-call id of the request, when it has one.
 * @returns The tool-call data, or undefined when no update is found.
 */
export function permissionToolCall(
  session: Session,
  agentPath: string,
  toolCallId?: string,
): Record<string, unknown> | undefined {
  const events = session.log.readAll();
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event.type !== "agent.tool_call" || event.agent !== agentPath) continue;
    const data = event.data as Record<string, unknown>;
    if (
      toolCallId !== undefined &&
      typeof data.toolCallId === "string" &&
      data.toolCallId !== toolCallId
    ) {
      continue;
    }
    if (data.status === "in_progress" || data.status === "pending") return data;
    if (toolCallId === undefined) return data;
  }
  return undefined;
}

/**
 * The name of a collaboration tool, when the tool call is one of them.
 *
 * The runtime injected the server, so its tools do not need the user's
 * approval: asking for every spawn and every wait would make the root
 * unusable, and the tool arguments are already bound to the caller's token.
 *
 * @param toolCall - The tool-call data of a permission request.
 * @returns The tool name, or null when the call is not a collaboration tool.
 */
export function collaborationToolName(
  toolCall: Record<string, unknown>,
): string | null {
  const input = toolCall.rawInput as
    { server?: unknown; tool?: unknown } | undefined;
  if (
    input?.server === "wagvobot" &&
    typeof input.tool === "string" &&
    COLLABORATION_TOOL_NAMES.has(input.tool)
  ) {
    return input.tool;
  }
  const title = typeof toolCall.title === "string" ? toolCall.title : "";
  const prefix = "mcp.wagvobot.";
  if (title.startsWith(prefix)) {
    const name = title.slice(prefix.length);
    if (COLLABORATION_TOOL_NAMES.has(name)) return name;
  }
  return null;
}

/**
 * The automatic answer to a request for one of the runtime's own tools.
 *
 * @param request - The request the agent sent.
 * @param toolCall - The tool-call update it belongs to.
 * @param adapter - The adapter of the agent kind.
 * @returns The tool name and the option to choose, or null.
 */
export function ownCollaborationDecision(
  request: PermissionRequest,
  toolCall: Record<string, unknown> | undefined,
  adapter: AgentAdapter | undefined,
): { name: string; optionId: string } | null {
  if (!toolCall || !adapter) return null;
  const name = collaborationToolName(toolCall);
  if (name === null) return null;
  const mapping = adapter.mapPermission(request.options);
  return mapping === "unrecognised"
    ? null
    : { name, optionId: mapping.allowOnce };
}

/**
 * Fills a permission request with what its tool-call update carries.
 *
 * @param request - The permission request of the agent.
 * @param toolCall - The tool-call update it belongs to.
 * @returns The request, with a title and a raw input when it had none.
 */
export function withToolCall(
  request: PermissionRequest,
  toolCall: Record<string, unknown> | undefined,
): PermissionRequest {
  if (!toolCall) return request;
  const title =
    request.title.length > 0
      ? request.title
      : typeof toolCall.title === "string"
        ? toolCall.title
        : "";
  const name =
    request.name ??
    (typeof toolCall.name === "string" ? toolCall.name : undefined);
  const rawInput =
    request.rawInput !== undefined ? request.rawInput : toolCall.rawInput;
  return {
    ...request,
    title,
    ...(name === undefined ? {} : { name }),
    ...(rawInput === undefined ? {} : { rawInput }),
  };
}

/**
 * The tool call a permission request is about, when there is a session.
 *
 * @param session - The session the request belongs to.
 * @param agentPath - The agent that sent the request.
 * @param toolCallId - The tool-call id of the request, when it has one.
 * @returns The tool-call data, or undefined.
 */
function toolCallOf(
  session: Session | undefined,
  agentPath: string,
  toolCallId?: string,
): Record<string, unknown> | undefined {
  return session
    ? permissionToolCall(session, agentPath, toolCallId)
    : undefined;
}

/**
 * How the prompt of a turn came back.
 */
interface PromptOutcome {
  /** Why the agent stopped the prompt, when it said. */
  readonly stopReason?: string;
  /** Whether the turn outlived its limit. */
  readonly timedOut: boolean;
  /** Whether the prompt itself failed. */
  readonly failed: boolean;
}

/**
 * What a turn sends before the connection is asked.
 */
interface PreparedTurn {
  /** The text the agent receives. */
  readonly input: string;
  /** The data of the `agent.turn_started` event. */
  readonly started: EventData<"agent.turn_started">;
  /** The data of the `agent.prompt.sent` event. */
  readonly sent: EventData<"agent.prompt.sent">;
}

/**
 * Gathers the input of a turn and the events that record it (FR-K-10.2).
 *
 * The mail that is not the text of the input rides on it; the mail the input
 * itself carries is marked so that it never wakes the agent again.
 *
 * @param session - The session the agent belongs to.
 * @param path - The canonical path of the agent.
 * @param text - What the agent is to do.
 * @param reason - Why the input is sent.
 * @param policy - The coordination policy, which says whether mail content is
 *   delivered with the input (FR-K-10.2).
 * @param options - The cause of the input and how it carries mail.
 * @returns The input and the data of the two events.
 */
function prepareTurn(
  session: Session,
  path: string,
  text: string,
  reason: string,
  policy: CoordinationPolicy,
  options?: AgentSendOptions,
): PreparedTurn {
  const carried = options?.omitMail ?? [];
  const attach = options?.attachMail !== false && policy.deliversMailContent();
  const pending = attach ? session.takeTurnMail(path, carried) : [];
  const input = appendPendingMail(text, pending);
  const cause = options?.cause;
  return {
    input,
    started: {
      reason,
      ...(cause === undefined ? {} : { cause }),
    },
    sent: {
      text: input,
      reason,
      ...(carried.length === 0 ? {} : { mail: [...carried] }),
      ...(cause === undefined ? {} : { cause }),
    },
  };
}

/**
 * The wiring between the agent processes and the tree of a session.
 */
export class AgentRuntime {
  /** The resident state of the runtime. */
  readonly #state: RuntimeState;
  /** The manager of the worktrees. */
  readonly #worktrees: WorktreeManager;
  /** How long a turn may take. */
  readonly #turnTimeoutMs: number;
  /** Builds the connection to an agent. */
  readonly #driverFactory: AgentConnectionFactory;
  /** The coordination policy of the wiring. */
  readonly #policy: CoordinationPolicy;
  /** What each agent has streamed in its current turn, by session and path. */
  readonly #replies = new Map<string, ReplyBuffer>();

  /**
   * Builds the wiring.
   *
   * @param options - What the wiring needs to know.
   */
  constructor(options: AgentRuntimeOptions) {
    this.#state = options.state;
    this.#worktrees = options.worktrees;
    this.#turnTimeoutMs = options.turnTimeoutMs ?? 30 * 60 * 1000;
    this.#driverFactory = options.driverFactory ?? AcpConnection.launch;
    this.#policy = options.policy ?? this.#state.coordination;
  }

  /**
   * The starter the session manager calls to start the root of a session.
   *
   * @returns The starter the session manager calls.
   */
  starter(): AgentStarter {
    return {
      start: (intent, log) => this.#start(intent, log),
      resume: (intent, acpSessionId, log) =>
        this.#resume(intent, acpSessionId, log),
    };
  }

  /**
   * Starts one agent and hands back its handle.
   *
   * @param intent - What to start.
   * @param log - The log of the session, so that every step is recorded.
   * @returns The handle of the agent.
   */
  async #start(
    intent: AgentStartIntent,
    log: EventLogLike,
  ): Promise<AgentHandle> {
    const adapter = this.#adapterOf(intent.kind);
    const session = this.#state.sessions.get(intent.sessionId) ?? undefined;
    const { connection, worktree, token } = await this.#connect(
      intent,
      adapter,
      session,
      log,
    );
    let sessionId: string;
    try {
      sessionId = await this.#prepare(
        connection,
        intent,
        adapter,
        session,
        worktree,
        token,
        log,
      );
    } catch (error) {
      await connection.close().catch(() => undefined);
      this.#state.tokens.revokeAgent(intent.path);
      throw error;
    }
    this.#record(session, intent, adapter, connection, sessionId);
    return this.#handleOf(connection, sessionId, session, intent.path);
  }

  /**
   * Starts a new process for a root whose ACP session is loaded again
   * (FR-L-8).
   *
   * @param intent - What to start.
   * @param acpSessionId - The ACP session id to load.
   * @param log - The log of the session, so that every step is recorded.
   * @returns The handle of the root.
   * @throws Error when the agent refuses to load the session.
   */
  async #resume(
    intent: AgentStartIntent,
    acpSessionId: string,
    log: EventLogLike,
  ): Promise<AgentHandle> {
    const adapter = this.#adapterOf(intent.kind);
    const session = this.#state.sessions.get(intent.sessionId) ?? undefined;
    const token = this.#state.tokens.issue(intent.sessionId, intent.path);
    const connection = await this.#driverFactory({
      command: adapter.launch.argv,
      cwd: intent.cwd,
      env: this.#agentEnvironment(adapter, token),
      envOnly: this.#state.cleanEnvironment,
      shutdown: adapter.shutdown,
      requestTimeoutMs: this.#turnTimeoutMs,
      initializeTimeoutMs: 180_000,
      clock: this.#state.clock,
      onEvent: (event) => this.#observeEvent(event, intent.path, session, log),
      onPermissionRequest: async (request) =>
        this.#answerPermission(request, session, intent.path),
      onElicitationRequest: async (request) =>
        this.#answerElicitation(request, session, intent.path),
    });
    try {
      const outcome = await connection.initialize();
      log.append("agent.started", intent.path, {
        protocolVersion: outcome.protocolVersion,
        agentInfo: outcome.agentInfo ?? null,
        authRequired: outcome.authRequired,
        resumed: true,
      });
      if (outcome.authRequired) {
        throw Object.assign(new Error("The agent is not signed in."), {
          code: -32000,
        });
      }
      const opening = this.#openingOption(intent, session, undefined, outcome);
      this.#recordOpening(log, intent.path, opening);
      const acpSession = await connection.loadSession({
        sessionId: acpSessionId,
        cwd: intent.cwd,
        mcpServers: this.#collaborationServers(outcome, adapter, token),
        ...opening,
      });
      await this.#applyAskFirst(
        connection,
        acpSession.sessionId,
        intent.path,
        adapter,
        session,
        log,
      );
      this.#record(session, intent, adapter, connection, acpSession.sessionId);
      log.append("agent.session_loaded", intent.path, {
        acpSessionId: acpSession.sessionId,
      });
      return this.#handleOf(
        connection,
        acpSession.sessionId,
        session,
        intent.path,
      );
    } catch (error) {
      await connection.close().catch(() => undefined);
      this.#state.tokens.revokeAgent(intent.path);
      throw error;
    }
  }

  /**
   * Starts the process of an agent and connects to it.
   *
   * @param intent - What to start.
   * @param adapter - The adapter of the kind of agent.
   * @param session - The session the agent belongs to.
   * @param log - The log of the session, so that every step is recorded.
   * @returns The connection and the worktree, when the agent has one.
   */
  async #connect(
    intent: AgentStartIntent,
    adapter: AgentAdapter,
    session: Session | undefined,
    log: EventLogLike,
  ): Promise<{
    connection: AcpConnection;
    worktree: WorktreeInfo | undefined;
    token: string;
  }> {
    const token = this.#state.tokens.issue(intent.sessionId, intent.path);
    const worktree = intent.worktree
      ? await this.#createWorktree(intent)
      : undefined;
    const connection = await this.#driverFactory({
      command: adapter.launch.argv,
      cwd: worktree?.path ?? intent.cwd,
      env: this.#agentEnvironment(adapter, token),
      envOnly: this.#state.cleanEnvironment,
      shutdown: adapter.shutdown,
      requestTimeoutMs: this.#turnTimeoutMs,
      initializeTimeoutMs: 180_000,
      clock: this.#state.clock,
      onEvent: (event) => this.#observeEvent(event, intent.path, session, log),
      onPermissionRequest: async (request) =>
        this.#answerPermission(request, session, intent.path),
      onElicitationRequest: async (request) =>
        this.#answerElicitation(request, session, intent.path),
    });
    return { connection, worktree, token };
  }

  /**
   * The collaboration server an agent is given (FR-G-1).
   *
   * The server is described only when the runtime knows its `/agent`
   * endpoint. A state built without one (the tests that do not start an
   * endpoint) keeps the old behaviour and hands the agent no server.
   *
   * @param outcome - What the handshake said the agent accepts.
   * @param adapter - The adapter of the agent kind.
   * @param token - The token issued to the agent.
   * @returns The servers for `session/new` or `session/load`.
   */
  #collaborationServers(
    outcome: InitializeOutcome,
    adapter: AgentAdapter,
    token: string,
  ): McpServer[] {
    const endpoint = this.#state.agentEndpoint;
    if (!endpoint) return [];
    // The adapter decides, not the advertisement alone: Codex advertises HTTP
    // but cancels the calls over it (probe run 3), while the stdio bridge is
    // proven to carry a call (V-1).
    const http =
      adapter.mcpTransport === "http" && outcome.mcpCapabilities.http;
    return [collaborationMcpServer({ endpoint, token, http })];
  }

  /**
   * The opening prompt for the agent, when it accepts one (FR-G-6).
   *
   * The text says where the agent is, where it works, what tools it has and
   * what the limits are. It is sent only when the handshake advertised
   * `sessionCapabilities.systemPrompt`; an agent that did not advertise the
   * capability must not receive the field.
   *
   * @param intent - What is being started.
   * @param session - The session the agent belongs to.
   * @param worktree - The worktree of the agent, when it has one.
   * @param outcome - What the handshake said the agent accepts.
   * @returns The `systemPrompt` option, or an empty object.
   */
  #openingOption(
    intent: AgentStartIntent,
    session: Session | undefined,
    worktree: WorktreeInfo | undefined,
    outcome: InitializeOutcome,
  ): OpeningOption {
    if (!outcome.sessionCapabilities.systemPrompt) return {};
    return {
      systemPrompt: this.#openingPrompt(intent, session, worktree),
    };
  }

  /**
   * Records the opening prompt when the agent accepts one (FR-G-6, FR-K-9).
   *
   * @param log - The log of the session, so that the opening is recorded.
   * @param path - The canonical path of the agent.
   * @param opening - The option the handshake produced.
   */
  #recordOpening(
    log: EventLogLike,
    path: string,
    opening: OpeningOption,
  ): void {
    if (!opening.systemPrompt) return;
    log.append("agent.prompt.opening", path, {
      text: systemPromptText(opening.systemPrompt),
    });
  }

  /**
   * Builds the opening prompt of an agent (FR-G-6).
   *
   * @param intent - What is being started.
   * @param session - The session the agent belongs to.
   * @param worktree - The worktree of the agent, when it has one.
   * @returns The system prompt, in append mode.
   */
  #openingPrompt(
    intent: AgentStartIntent,
    session: Session | undefined,
    worktree: WorktreeInfo | undefined,
  ): SystemPrompt {
    const node = session?.tree.get(intent.path);
    const limits = session?.tracker.limits ?? DEFAULT_LIMITS;
    const tools = agentToolsForAgent(session, intent.path, this.#policy)
      .filter((tool) => toolEnabled(this.#state.profile, tool.name))
      .map((tool) => tool.name);
    const root = intent.path === "/root";
    const extra = openingExtra(this.#state, root);
    const text = agentEnvironmentText({
      path: intent.path,
      parent: node?.parent ?? parentPathOf(intent.path),
      workspace: worktree?.path ?? intent.cwd,
      tools,
      concurrency: limits.concurrency,
      depthLimit: limits.depth,
      ...(extra ? { extra } : {}),
    });
    return { mode: "append", content: [{ type: "text", text }] };
  }

  /**
   * Records one event of an agent and folds its usage into the accounting.
   *
   * The type already carries its `agent.` prefix (FR-D-4), so it is written
   * verbatim: prefixing it again produced `agent.agent.message.delta`.
   *
   * The fragments of a reply are collected here and kept until the turn ends,
   * so that a normal turn can record one authoritative message (FR-L-2). A
   * complete message the protocol delivers itself is recorded as it comes and
   * stops the turn from recording a second one.
   *
   * @param event - The event the agent produced.
   * @param path - The canonical path of the agent.
   * @param session - The session the agent belongs to.
   * @param log - The log of the session.
   */
  #observeEvent(
    event: AcpEvent,
    path: string,
    session: Session | undefined,
    log: EventLogLike,
  ): void {
    const recorded = log.append(event.type, path, event.update);
    if (session) {
      if (event.type === "agent.message.delta") {
        this.#collectReply(session, path, event.update);
      }
      if (event.type === "agent.message") {
        this.#replyBuffer(session, path).complete = true;
      }
    }
    if (event.type !== "agent.usage" || !session) return;
    session.apply(recorded as never);
    session.touch(path);
    session.checkBudget();
  }

  /**
   * The reply buffer of an agent in its current turn, built on first use.
   *
   * @param session - The session the agent belongs to.
   * @param path - The canonical path of the agent.
   * @returns The buffer the turn's fragments are collected in.
   */
  #replyBuffer(session: Session, path: string): ReplyBuffer {
    const key = `${session.id}\u0000${path}`;
    const known = this.#replies.get(key);
    if (known) return known;
    const created: ReplyBuffer = {
      fragments: [],
      messageIds: new Set(),
      complete: false,
    };
    this.#replies.set(key, created);
    return created;
  }

  /**
   * Collects one fragment of a reply.
   *
   * @param session - The session the agent belongs to.
   * @param path - The canonical path of the agent.
   * @param update - The update the fragment came in.
   */
  #collectReply(
    session: Session,
    path: string,
    update: Record<string, unknown>,
  ): void {
    const buffer = this.#replyBuffer(session, path);
    buffer.fragments.push(messageTextOf(update));
    const messageId = messageIdOf(update);
    if (messageId !== undefined) buffer.messageIds.add(messageId);
  }

  /**
   * Starts the reply of a new turn with an empty buffer.
   *
   * @param session - The session the agent belongs to.
   * @param path - The canonical path of the agent.
   */
  #resetReply(session: Session, path: string): void {
    this.#replies.set(`${session.id}\u0000${path}`, {
      fragments: [],
      messageIds: new Set(),
      complete: false,
    });
  }

  /**
   * Records the authoritative message of a turn that ended normally.
   *
   * A turn that the protocol already described with a complete message is not
   * recorded a second time.
   *
   * @param session - The session the agent belongs to.
   * @param path - The canonical path of the agent.
   * @returns The message the turn ended with, or null when there was none.
   */
  #flushReply(session: Session, path: string): string | null {
    const key = `${session.id}\u0000${path}`;
    const buffer = this.#replies.get(key);
    this.#replies.delete(key);
    if (!buffer || buffer.complete) return null;
    const text = buffer.fragments.join("");
    if (text.length === 0) return null;
    const messageIds = [...buffer.messageIds];
    session.log.append("agent.message", path, {
      text,
      ...(messageIds.length === 1 ? { messageId: messageIds[0] } : {}),
    });
    return text;
  }

  /**
   * Completes the handshake, opens the ACP session and applies the asking
   * mode (FR-S-1, FR-P-1).
   *
   * @param connection - The connection to the agent.
   * @param intent - What to start.
   * @param adapter - The adapter of the kind of agent.
   * @param session - The session the agent belongs to.
   * @param worktree - The worktree of the agent, when it has one.
   * @param token - The token the agent presents on `/agent`.
   * @param log - The log of the session, so that every step is recorded.
   * @returns The identifier of the ACP session.
   * @throws Error when the agent is not signed in.
   */
  async #prepare(
    connection: AcpConnection,
    intent: AgentStartIntent,
    adapter: AgentAdapter,
    session: Session | undefined,
    worktree: WorktreeInfo | undefined,
    token: string,
    log: EventLogLike,
  ): Promise<string> {
    const outcome = await connection.initialize();
    log.append("agent.started", intent.path, {
      protocolVersion: outcome.protocolVersion,
      agentInfo: outcome.agentInfo ?? null,
      authRequired: outcome.authRequired,
    });
    if (outcome.authRequired) {
      await connection.close();
      throw Object.assign(new Error("The agent is not signed in."), {
        code: -32000,
      });
    }
    const opening = this.#openingOption(intent, session, worktree, outcome);
    this.#recordOpening(log, intent.path, opening);
    const acpSession = await connection.newSession({
      cwd: worktree?.path ?? intent.cwd,
      mcpServers: this.#collaborationServers(outcome, adapter, token),
      ...opening,
    });
    if (worktree && session) {
      const worktreeEvent = log.append("agent.worktree_changed", intent.path, {
        branch: worktree.branch,
        path: worktree.path,
        ...(worktree.startCommit === undefined
          ? {}
          : { startCommit: worktree.startCommit }),
      });
      session.apply(worktreeEvent as never);
    }
    await this.#applyAskFirst(
      connection,
      acpSession.sessionId,
      intent.path,
      adapter,
      session,
      log,
    );
    return acpSession.sessionId;
  }

  /**
   * Sets the "ask before executing" mode and records the read-back (FR-P-1).
   *
   * @param connection - The connection to the agent.
   * @param sessionId - The ACP session to configure.
   * @param path - The canonical path of the agent.
   * @param adapter - The adapter of the kind of agent.
   * @param session - The session the agent belongs to.
   * @param log - The log of the session, so that every step is recorded.
   */
  async #applyAskFirst(
    connection: AcpConnection,
    sessionId: string,
    path: string,
    adapter: AgentAdapter,
    session: Session | undefined,
    log: EventLogLike,
  ): Promise<void> {
    const ask = await connection.applyAskFirst(
      sessionId,
      adapter.askFirst,
      5000,
    );
    log.append("agent.ask_first_applied", path, {
      asked: adapter.askFirst,
      applied: ask.applied,
      verified: ask.verified,
      reason: ask.reason ?? null,
    });
    if (!ask.verified) {
      const reason =
        ask.reason ?? "The ask-before-executing mode was not confirmed.";
      log.append("agent.unmanaged", path, { reason });
      if (path === "/root") session?.markUnmanaged(reason);
    }
  }

  /**
   * Writes the process record of a newly started agent (FR-L-8).
   *
   * @param session - The session the agent belongs to.
   * @param intent - What was started.
   * @param adapter - The adapter of the kind of agent.
   * @param connection - The connection to the agent.
   * @param acpSessionId - The ACP session id, for a later load.
   */
  #record(
    session: Session | undefined,
    intent: AgentStartIntent,
    adapter: AgentAdapter,
    connection: AcpConnection,
    acpSessionId: string,
  ): void {
    if (!session) return;
    const pid = connection.pid;
    const at = this.#state.clock.timestamp();
    const record: AgentProcessRecord = {
      path: intent.path,
      kind: String(intent.kind),
      argv: [...adapter.launch.argv],
      startedAt: at,
      acpSessionId,
      status: "pending_init",
      lastActivityAt: at,
      ...(pid !== undefined ? { pid, pgid: pid } : {}),
      ...(intent.path === "/root" ? { root: true } : {}),
    };
    putAgentRecord(session.directory, intent.path, record);
    session.touch(intent.path);
  }

  /**
   * Builds the handle the session manager uses to drive an agent.
   *
   * @param connection - The connection to the agent.
   * @param sessionId - The ACP session of the agent.
   * @param session - The session the agent belongs to.
   * @param path - The canonical path of the agent.
   * @returns The handle of the agent.
   */
  #handleOf(
    connection: AcpConnection,
    sessionId: string,
    session: Session | undefined,
    path: string,
  ): AgentHandle {
    return {
      path,
      send: (text, reason, options) =>
        this.#turn(connection, sessionId, text, session, path, reason, options),
      interrupt: async () => {
        await connection.cancel(sessionId);
      },
      close: async () => {
        await connection.closeSession(sessionId).catch(() => undefined);
        await connection.close();
        this.#state.tokens.revokeAgent(path);
        if (session) {
          patchAgentRecord(session.directory, path, {
            status: "shutdown",
            pid: undefined,
            pgid: undefined,
            lastActivityAt: this.#state.clock.timestamp(),
          });
        }
      },
      kill: () => connection.kill("SIGKILL"),
    };
  }

  /**
   * Creates the worktree of a task (FR-W-2).
   *
   * @param intent - What is to be started.
   * @returns The worktree that was created.
   * @throws Error when the working directory is not a git repository.
   */
  async #createWorktree(intent: AgentStartIntent): Promise<WorktreeInfo> {
    const taskName = intent.path.split("/").pop() ?? "agent";
    try {
      return await this.#worktrees.create(
        intent.sessionId,
        taskName,
        intent.cwd,
      );
    } catch (error) {
      throw Object.assign(
        new Error(
          `The worktree could not be created: ${error instanceof Error ? error.message : String(error)}`,
        ),
        { code: "worktree_unavailable" },
      );
    }
  }

  /**
   * Runs one turn of an agent and records what came back.
   *
   * The agent goes from `pending_init` to `running` and ends in one of
   * `completed`, `interrupted`, `errored` or `crashed`; every transition
   * writes an event, the concurrency slot is held for the whole turn, and the
   * parent is notified when the turn ends (FR-T-11).
   *
   * @param connection - The connection to the agent.
   * @param sessionId - The ACP session of the agent.
   * @param text - What the agent is to do.
   * @param session - The session the agent belongs to.
   * @param path - The canonical path of the agent.
   * @param reason - Why the input is sent, for the event log.
   * @param options - The cause of the input and how it carries mail.
   * @returns Nothing; the turn is over when it returns.
   */
  async #turn(
    connection: AcpConnection,
    sessionId: string,
    text: string,
    session: Session | undefined,
    path: string,
    reason?: string,
    options?: AgentSendOptions,
  ): Promise<void> {
    if (!session) return;
    const turnReason = reason ?? "direct";
    // The mail that has not been handed over yet rides on this input
    // (FR-K-10.5); what the input itself carries is marked so that it never
    // wakes the agent again (FR-K-10.1).
    const prepared = prepareTurn(
      session,
      path,
      text,
      turnReason,
      this.#policy,
      options,
    );
    // The reply of the new turn starts empty; whatever the last turn left is
    // dropped rather than attributed to this one (FR-L-2).
    this.#resetReply(session, path);
    this.#setStatus(session, path, "running");
    const started = session.log.append(
      "agent.turn_started",
      path,
      prepared.started,
    );
    session.apply(started);
    const sent = session.log.append("agent.prompt.sent", path, prepared.sent);
    // The fold marks the mail the input carried, so the live state and a
    // restart agree that it must not wake the agent again (FR-K-10.1).
    session.apply(sent);
    session.touch(path);
    const outcome = await this.#promptTurn(
      connection,
      sessionId,
      session,
      path,
      prepared.input,
    );
    if (outcome.failed) await this.#observeExit(connection);
    const crashed = recordPromptEnd(
      session,
      path,
      connection,
      outcome.timedOut,
      outcome.failed,
      outcome.stopReason,
      sent.seq,
    );
    const status = turnStatus(outcome.timedOut, crashed, outcome.failed);
    const normal = status === "completed" && outcome.stopReason !== "cancelled";
    this.#setStatus(session, path, status);
    // Only a turn that resolved normally has an authoritative reply. A turn
    // that was interrupted, timed out, failed or crashed records none (FR-L-2).
    let lastMessage: string | null = null;
    if (normal) {
      lastMessage = this.#flushReply(session, path);
    } else {
      this.#replies.delete(`${session.id}\u0000${path}`);
    }
    session.touch(path);
    const ended = session.log.append("agent.turn_ended", path, {
      status,
      reason: outcome.timedOut
        ? "the turn outlived its limit"
        : (outcome.stopReason ?? null),
    });
    session.apply(ended);
    await this.#finishTurn(
      session,
      path,
      status,
      normal,
      ended,
      lastMessage ?? undefined,
    );
    session.checkBudget();
    // The usage and the active time are part of the snapshot, so a turn
    // boundary is where they become durable (FR-R-3, FR-R-4, FR-L-8).
    session.writeSnapshot();
    session.settlePendingWakes();
    session.announceSettled();
  }

  /**
   * Asks the agent for one turn and cancels it when it outlives its limit.
   *
   * @param connection - The connection to the agent.
   * @param sessionId - The ACP session of the agent.
   * @param session - The session the agent belongs to.
   * @param path - The canonical path of the agent.
   * @param input - What the agent is given.
   * @returns Why the prompt ended and what went wrong, if anything.
   */
  async #promptTurn(
    connection: AcpConnection,
    sessionId: string,
    session: Session,
    path: string,
    input: string,
  ): Promise<PromptOutcome> {
    let timedOut = false;
    let timer: TimerHandle | undefined;
    timer = this.#state.clock.schedule(() => {
      timedOut = true;
      void connection.cancel(sessionId).catch((error: unknown) => {
        session.recordEffectFailure("cancel", path, error, path);
      });
    }, session.tracker.limits.turnTimeoutMs);
    let stopReason: string | undefined;
    let failed = false;
    try {
      const response = await connection.prompt(sessionId, input);
      stopReason = response.stopReason;
    } catch {
      failed = true;
    } finally {
      if (timer !== undefined) this.#state.clock.cancel(timer);
    }
    return { stopReason, timedOut, failed };
  }

  /**
   * Records the end of a turn and tells the parent (FR-T-11, FR-W-3).
   *
   * A turn that ended normally is the handoff point of a worktree agent:
   * what it changed is recorded, posted and told to its parent.
   *
   * @param session - The session the agent belongs to.
   * @param path - The canonical path of the agent.
   * @param status - The state the turn ended in.
   * @param normal - Whether the turn resolved normally rather than cancelling.
   * @param ended - The `agent.turn_ended` event that was written.
   * @param lastMessage - The last message, when the turn ended normally.
   */
  async #finishTurn(
    session: Session,
    path: string,
    status: AgentStatus,
    normal: boolean,
    ended: EndedTurn,
    lastMessage?: string,
  ): Promise<void> {
    if (status === "crashed") {
      session.postRuntimeSummary(
        `The agent ${path} crashed; it was not restarted automatically.`,
        ended.seq,
        path,
      );
    }
    const handoff = normal ? await this.#handoff(session, path) : undefined;
    this.#notifyParent(session, path, status, handoff, ended.seq, lastMessage);
  }

  /**
   * Records what a worktree agent changed in a turn that ended normally
   * (FR-W-3).
   *
   * The event, the runtime-channel post and the notification of the parent
   * all carry the same file list, so a root can review the work without
   * reading the worktree itself.
   *
   * @param session - The session the agent belongs to.
   * @param path - The canonical path of the agent.
   * @returns What was handed over, or undefined when the agent has no worktree.
   */
  async #handoff(
    session: Session,
    path: string,
  ): Promise<WorktreeHandoff | undefined> {
    const attached = session.tree.get(path)?.worktree;
    if (!attached) return undefined;
    const known = session.findWorktree(attached.path);
    const worktree: WorktreeInfo = known ?? {
      branch: attached.branch,
      path: attached.path,
      taskName: path.split("/").pop() ?? "agent",
      sessionId: session.id,
      workspace: session.metadata.workspace,
    };
    const files = await this.#worktrees.changedSinceStart(worktree);
    const event = session.log.append("agent.worktree_handoff", path, {
      branch: worktree.branch,
      path: worktree.path,
      files,
    });
    session.postRuntimeSummary(
      files.length === 0
        ? `The worktree of ${path} ended with no changed files (branch \`${worktree.branch}\`).`
        : `The worktree of ${path} changed ${files.length} file(s) on branch \`${worktree.branch}\`: ${files.join(", ")}.`,
      event.seq,
      path,
    );
    return { branch: worktree.branch, path: worktree.path, files };
  }

  /**
   * Gives a failed connection a moment to report the exit of its process.
   *
   * The stream of an agent can fail a turn before the exit of the process is
   * seen. The state of the turn must not depend on that ordering (FR-T-15).
   * The wait ends as soon as the connection reports the exit, and is bounded
   * by the same overall window the probes used to cover.
   *
   * @param connection - The connection whose turn failed.
   */
  async #observeExit(connection: AcpConnection): Promise<void> {
    if (connection.exited) return;
    await new Promise<void>((resolve) => {
      // Both events are harmless to repeat: cancelling a timer that has
      // already run and resolving the promise a second time do nothing.
      const finish = (): void => {
        this.#state.clock.cancel(timer);
        resolve();
      };
      const timer = this.#state.clock.schedule(finish, EXIT_OBSERVE_MS);
      void connection.exitSeen.then(finish);
    });
  }

  /**
   * Moves an agent to another state and records it.
   *
   * @param session - The session the agent belongs to.
   * @param path - The canonical path of the agent.
   * @param status - The state the agent is in.
   */
  #setStatus(session: Session, path: string, status: AgentStatus): void {
    session.setAgentStatus(path, status);
  }

  /**
   * Tells the parent of an agent that its turn ended (FR-T-11).
   *
   * The parent is woken when it is idle (A-3).
   *
   * @param session - The session the agent belongs to.
   * @param path - The canonical path of the agent.
   * @param status - The state the turn ended in.
   * @param handoff - What a worktree agent changed, when it has a worktree.
   * @param cause - The sequence number of the `agent.turn_ended` event (A-39).
   * @param lastMessage - The last message, when the turn ended normally.
   */
  #notifyParent(
    session: Session,
    path: string,
    status: string,
    handoff?: WorktreeHandoff,
    cause?: number,
    lastMessage?: string,
  ): void {
    const notification =
      lastMessage === undefined ? undefined : notificationMessage(lastMessage);
    postTurnEnded(
      session,
      {
        agent: path,
        status,
        ...(handoff === undefined ? {} : { worktree: handoff }),
        ...(notification === undefined
          ? {}
          : {
              lastMessage: notification.lastMessage,
              truncated: notification.truncated,
            }),
        ...(cause === undefined ? {} : { cause }),
      },
      this.#policy,
    );
  }

  /**
   * Answers a permission request of an agent.
   *
   * The engine decides; when it asks, the request becomes a pending item and
   * the agent waits for the user (FR-P-9).
   *
   * @param request - The permission request the agent sent.
   * @param session - The session the agent belongs to.
   * @param agentPath - The canonical path of the agent.
   * @returns What the agent is told.
   */
  async #answerPermission(
    request: PermissionRequest,
    session: Session | undefined,
    agentPath: string,
  ): Promise<PermissionDecision> {
    const prepared = this.#preparePermission(request, session, agentPath);
    const requestSeq = recordPermissionRequested(
      session,
      agentPath,
      request,
      prepared.queued
        ? this.#pendingFields(prepared, session, agentPath, request)
        : {},
    );
    if (prepared.own) {
      return this.#approveOwn(session, agentPath, prepared.own, requestSeq);
    }
    if (prepared.decision.optionId !== undefined) {
      return this.#approveRule(
        session,
        agentPath,
        prepared.enriched.title,
        prepared.decision,
        requestSeq,
      );
    }
    if (!prepared.queued) {
      return this.#settleUnresolved(
        session,
        prepared.enriched,
        agentPath,
        prepared.decision,
        requestSeq,
      );
    }
    return this.#awaitDecision(
      session as Session,
      agentPath,
      prepared.decision,
      requestSeq,
      prepared.pendingId,
    );
  }

  /**
   * Runs the rules on one request and says whether it waits.
   *
   * @param request - The permission request the agent sent.
   * @param session - The session the agent belongs to.
   * @param agentPath - The canonical path of the agent.
   * @returns What the rules decided and how the request is handled.
   */
  #preparePermission(
    request: PermissionRequest,
    session: Session | undefined,
    agentPath: string,
  ): PreparedPermission {
    const adapter = this.#adapterFor(session);
    // The permission request of an agent can carry an empty title and no raw
    // input; the tool-call update it belongs to carries both. Matching by the
    // tool-call id lets the engine judge the real call.
    const toolCall = toolCallOf(session, agentPath, request.toolCallId);
    const own = ownCollaborationDecision(request, toolCall, adapter);
    const enriched = withToolCall(request, toolCall);
    const decision = own
      ? { rule: "collaboration tool", optionId: own.optionId }
      : this.#judge(enriched, session, agentPath, adapter);
    const queued =
      own === null &&
      session !== undefined &&
      decision.optionId === undefined &&
      this.#state.permissionPolicy !== "unattended";
    return {
      adapter,
      own,
      enriched,
      decision: decision as PermissionOutcome,
      queued,
      ...(queued && session !== undefined
        ? { pendingId: nextDecisionId(session.decisions.state) }
        : {}),
    };
  }

  /**
   * The fields a queued request records so the fold can rebuild it.
   *
   * @param prepared - What the rules decided.
   * @param session - The session the agent belongs to.
   * @param agentPath - The canonical path of the agent.
   * @param request - The permission request the agent sent.
   * @returns The fields of the `permission.requested` event.
   */
  #pendingFields(
    prepared: PreparedPermission,
    session: Session | undefined,
    agentPath: string,
    request: PermissionRequest,
  ): Record<string, unknown> {
    return {
      pending: true,
      pendingId: prepared.pendingId,
      sessionId: session?.id,
      description: `The agent ${agentPath} asks: ${prepared.enriched.title}`,
      context: prepared.enriched.rawInput ?? null,
      options: pendingOptions(
        request.options,
        prepared.adapter?.mapPermission ?? (() => "unrecognised"),
      ),
      ...(prepared.decision.rule === undefined
        ? {}
        : { rule: prepared.decision.rule }),
    };
  }

  /**
   * Records the automatic approval of one of the runtime's own tools.
   *
   * @param session - The session the agent belongs to.
   * @param agentPath - The canonical path of the agent.
   * @param own - The tool the runtime owns.
   * @param cause - The number of the request event.
   * @returns What the agent is told.
   */
  #approveOwn(
    session: Session | undefined,
    agentPath: string,
    own: OwnTool,
    cause: number | undefined,
  ): PermissionDecision {
    session?.log.append("permission.decided", agentPath, {
      requestId: null,
      rule: "collaboration tool",
      option: own.optionId,
      answer: null,
      decidedBy: "collaboration tool",
      cause,
    });
    session?.postRuntimeSummary(
      `The permission request for the collaboration tool ${own.name} of ${agentPath} was approved automatically.`,
      undefined,
      agentPath,
    );
    return { outcome: "selected", optionId: own.optionId };
  }

  /**
   * Records an automatic approval of the rules.
   *
   * @param session - The session the agent belongs to.
   * @param agentPath - The canonical path of the agent.
   * @param title - The title of the request.
   * @param decision - What the rules decided.
   * @param cause - The number of the request event.
   * @returns What the agent is told.
   */
  #approveRule(
    session: Session | undefined,
    agentPath: string,
    title: string,
    decision: PermissionOutcome,
    cause: number | undefined,
  ): PermissionDecision {
    session?.log.append("permission.decided", agentPath, {
      requestId: null,
      rule: decision.rule,
      option: decision.optionId,
      answer: null,
      decidedBy: this.#decider(),
      cause,
    });
    session?.postRuntimeSummary(
      `The permission request "${title}" of ${agentPath} was approved automatically by the rule "${decision.rule}".`,
      undefined,
      agentPath,
    );
    return decision.optionId === undefined
      ? { outcome: "cancelled" }
      : { outcome: "selected", optionId: decision.optionId };
  }

  /**
   * Who decided a request that the engine approved.
   *
   * The interactive runtime credits the rule; an unattended run credits the
   * policy, because the rule is only the part of the policy that matched.
   *
   * @returns The decider for the event log.
   */
  #decider(): "rule" | "unattended policy" {
    return this.#state.permissionPolicy === "unattended"
      ? "unattended policy"
      : "rule";
  }

  /**
   * Settles a request the engine did not approve.
   *
   * In an unattended run the request is refused at once, because nobody is
   * watching it (design section 6, FR-E-3). In an interactive run it waits
   * for the user, unless there is no session to queue it on.
   *
   * @param session - The session the agent belongs to.
   * @param request - The permission request of the agent.
   * @param agentPath - The canonical path of the agent.
   * @param decision - What the engine decided.
   * @param requestSeq - The sequence number of the request event.
   * @returns What the agent is told.
   */
  #settleUnresolved(
    session: Session | undefined,
    request: PermissionRequest,
    agentPath: string,
    decision: PermissionOutcome,
    requestSeq: number | undefined,
  ): PermissionDecision | Promise<PermissionDecision> {
    if (this.#state.permissionPolicy === "unattended") {
      session?.log.append("permission.decided", agentPath, {
        requestId: null,
        rule: decision.rule,
        option: null,
        answer: null,
        decidedBy: "unattended policy",
        cause: requestSeq,
      });
      session?.postRuntimeSummary(
        `The permission request "${request.title}" of ${agentPath} was denied by the unattended policy: ${decision.reason}.`,
        requestSeq,
        agentPath,
      );
      return { outcome: "cancelled" };
    }
    if (!session) return { outcome: "cancelled" };
    return this.#awaitDecision(session, agentPath, decision, requestSeq);
  }

  /**
   * The adapter of the kind of a session.
   *
   * @param session - The session, when there is one.
   * @returns The adapter, or undefined.
   */
  #adapterFor(session: Session | undefined): AgentAdapter | undefined {
    if (!session) return undefined;
    return this.#state.registry.get(session.metadata.agentKind) ?? undefined;
  }

  /**
   * The environment an agent process is started with.
   *
   * The daemon hands the agent the daemon's environment with the adapter's
   * variables on top. An evaluation run hands it only the whitelisted
   * variables, the adapter's own variables and the token (A-42).
   *
   * @param adapter - The adapter of the kind of agent.
   * @param token - The token the agent reaches the collaboration server with.
   * @returns The environment of the process.
   */
  #agentEnvironment(adapter: AgentAdapter, token: string): NodeJS.ProcessEnv {
    const base = this.#state.cleanEnvironment
      ? {
          ...whitelistedAgentEnvironment(process.env),
          ...adapter.launch.env,
        }
      : { ...adapter.launch.env };
    return { ...base, [AGENT_TOKEN_VARIABLE]: token };
  }

  /**
   * Runs the permission engine on one request (FR-P-3, FR-P-4).
   *
   * @param request - The permission request the agent sent.
   * @param session - The session the agent belongs to.
   * @param agentPath - The canonical path of the agent.
   * @param adapter - The adapter of the kind of agent.
   * @returns What the engine decided.
   */
  #judge(
    request: PermissionRequest,
    session: Session | undefined,
    agentPath: string,
    adapter: AgentAdapter | undefined,
  ): PermissionOutcome {
    const input: PermissionRequestInput = {
      agentPath,
      kind: request.kind ?? "",
      title: request.title,
      rawInput: request.rawInput,
      options: request.options,
    };
    const context = this.#permissionContext(session, agentPath, adapter);
    return this.#state.permissionPolicy === "unattended"
      ? judgeUnattendedPermission(input, context)
      : judgePermission(input, context);
  }

  /**
   * Builds the context the engine judges a request in.
   *
   * @param session - The session the agent belongs to.
   * @param agentPath - The canonical path of the agent.
   * @param adapter - The adapter of the kind of agent.
   * @returns The scope, the rules and the matcher.
   */
  #permissionContext(
    session: Session | undefined,
    agentPath: string,
    adapter: AgentAdapter | undefined,
  ): PermissionContext {
    return {
      scope: { workingDirectory: this.#workingDirectoryOf(session, agentPath) },
      rules: {
        allow: this.#state.config.permissions.allow,
        ask: this.#state.config.permissions.ask,
        deny: this.#state.config.permissions.deny,
      },
      matchPermission: adapter?.mapPermission ?? (() => "unrecognised"),
    };
  }

  /**
   * The directory an agent may work in.
   *
   * A worktree agent may only write inside its own worktree (FR-W-2,
   * FR-P-4); the rest of the session shares the working directory.
   *
   * @param session - The session the agent belongs to.
   * @param agentPath - The canonical path of the agent.
   * @returns The working directory of the agent.
   */
  #workingDirectoryOf(session: Session | undefined, agentPath: string): string {
    return (
      session?.tree.get(agentPath)?.worktree?.path ??
      session?.metadata.workspace ??
      "/"
    );
  }

  /**
   * Queues a request the rules did not settle and waits for the user
   * (FR-P-9).
   *
   * @param session - The session the agent belongs to.
   * @param agentPath - The canonical path of the agent.
   * @param decision - What the engine decided.
   * @param requestSeq - The sequence number of the `permission.requested`
   *   event (A-39).
   * @param pendingId - The number the request event gave the queue.
   * @returns What the agent is told once the user answers.
   */
  #awaitDecision(
    session: Session,
    agentPath: string,
    decision: PermissionOutcome,
    requestSeq?: number,
    pendingId?: number,
  ): Promise<PermissionDecision> {
    return new Promise((resolve) => {
      const id = pendingId ?? nextDecisionId(session.decisions.state);
      // The request event was already folded, so the item is in the queue;
      // this only holds the callback that releases the blocked turn.
      session.holdDecision(id, (answer) => {
        const decided = session.log.append("permission.decided", agentPath, {
          requestId: id,
          rule: decision.rule,
          option: answer.option ?? null,
          answer: answer.answer ?? null,
          decidedBy: "user",
          cause: requestSeq,
        });
        session.apply(decided);
        resolve(this.#decisionOf(answer));
      });
    });
  }

  /**
   * Queues a question of an agent and waits for the user (FR-P-7, FR-P-9).
   *
   * The question becomes a pending item of kind `question`; its title is the
   * message the agent asked, its fields are the schema the agent offered. The
   * turn blocks without a timeout and the wait does not count as active time
   * (A-15). The request and the answer are written to the event log (FR-P-8).
   *
   * @param request - The question the agent asked.
   * @param session - The session the agent belongs to.
   * @param agentPath - The canonical path of the agent.
   * @returns The answer for the agent.
   */
  #answerElicitation(
    request: ElicitationRequest,
    session: Session | undefined,
    agentPath: string,
  ): Promise<ElicitationDecision> {
    if (!session) return Promise.resolve({ action: "decline" });
    const title =
      request.message.length > 0
        ? request.message
        : "The agent asked a question.";
    const unattended = this.#state.permissionPolicy === "unattended";
    const pendingId = unattended
      ? undefined
      : nextDecisionId(session.decisions.state);
    const requested = session.log.append("question.requested", agentPath, {
      message: request.message,
      mode: request.mode,
      ...(request.requestedSchema === undefined
        ? {}
        : { requestedSchema: request.requestedSchema }),
      ...(pendingId === undefined
        ? { pending: false }
        : {
            pending: true,
            pendingId,
            sessionId: session.id,
            title,
            description: `The agent ${agentPath} asks: ${title}`,
            context: request.requestedSchema ?? null,
            fields: request.requestedSchema ?? null,
          }),
    });
    session.apply(requested);
    if (unattended) {
      // An evaluation run has nobody to answer a question, so the policy
      // declines it at once and records who declined it (design section 6,
      // FR-E-3).
      const decided = session.log.append("question.decided", agentPath, {
        requestId: null,
        action: "decline",
        decidedBy: "unattended policy",
        cause: requested.seq,
      });
      session.apply(decided);
      session.postRuntimeSummary(
        `The question "${title}" of ${agentPath} was declined by the unattended policy.`,
        requested.seq,
        agentPath,
      );
      return Promise.resolve({ action: "decline" });
    }
    return new Promise((resolve) => {
      const id = pendingId ?? nextDecisionId(session.decisions.state);
      // The request event was already folded, so the item is in the queue;
      // this only holds the callback that releases the blocked turn.
      session.holdDecision(id, (answer) => {
        const decision = decisionOfQuestion(answer);
        const decided = session.log.append("question.decided", agentPath, {
          requestId: id,
          action: decision.action,
          ...(decision.action === "accept"
            ? { content: decision.content }
            : {}),
          decidedBy: "user",
          cause: requested.seq,
        });
        session.apply(decided);
        resolve(decision);
      });
    });
  }

  /**
   * Turns the answer of the user into what the agent is told.
   *
   * @param answer - The answer the user gave.
   * @returns The decision for the agent.
   */
  #decisionOf(answer: PendingAnswer): PermissionDecision {
    return answer.option === undefined
      ? { outcome: "cancelled" }
      : { outcome: "selected", optionId: answer.option };
  }

  /**
   * The adapter of a kind of agent.
   *
   * @param kind - The kind of agent to look up.
   * @returns The adapter, or a plain one when the kind is not known.
   */
  #adapterOf(kind: string): AgentAdapter {
    const known = this.#state.registry.get(kind);
    if (known) return known;
    return {
      kind: "custom",
      title: kind,
      launch: { argv: [kind] },
      askFirst: { source: "none", reason: "The kind of agent is not known." },
      mapPermission: () => "unrecognised",
      shutdown: {
        eofGraceMs: 2000,
        termGraceMs: 10000,
        killGraceMs: 5000,
      },
      isInstalled: () => false,
    };
  }
}

/**
 * The message id one streamed fragment carries.
 *
 * @param update - The update the fragment came in.
 * @returns The id, or undefined when it named none.
 */
function messageIdOf(update: Record<string, unknown>): string | undefined {
  return typeof update.messageId === "string" ? update.messageId : undefined;
}

/**
 * Turns the answer of the user to a question into what the agent is told.
 *
 * A filled-in answer is an acceptance, `cancel` cancels the request, and
 * anything else declines it.
 *
 * @param answer - The answer the user gave.
 * @returns The decision for the agent.
 */
export function decisionOfQuestion(answer: PendingAnswer): ElicitationDecision {
  if (answer.answer && typeof answer.answer === "object") {
    return { action: "accept", content: answer.answer };
  }
  if (answer.option === "cancel") return { action: "cancel" };
  return { action: "decline" };
}

/**
 * The part of the event log the wiring writes into.
 */
type EventLogLike = {
  append<K extends EventKey>(
    type: K,
    agent: string | undefined,
    data: EventData<K>,
  ): unknown;
};

/**
 * The kinds of pending item the wiring creates.
 */
export const PENDING_KINDS: readonly PendingKind[] = ["permission", "question"];

/**
 * The options a pending permission request carries.
 */
export { pendingOptions };

/**
 * The option that carries the opening prompt to a new or loaded session.
 */
type OpeningOption = { systemPrompt?: SystemPrompt };

/**
 * The text of a system prompt, with its non-text blocks left out.
 *
 * @param prompt - The system prompt the runtime built.
 * @returns The opening words the runtime gives the agent.
 */
function systemPromptText(prompt: SystemPrompt): string {
  return prompt.content
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("");
}

/**
 * Records a permission request and returns the sequence number of its event.
 *
 * @param session - The session the agent belongs to, when there is one.
 * @param agentPath - The canonical path of the agent.
 * @param request - The permission request the agent sent.
 * @param extra - The fields that say the request was queued.
 * @returns The sequence number of the event, or undefined without a session.
 */
function recordPermissionRequested(
  session: Session | undefined,
  agentPath: string,
  request: PermissionRequest,
  extra: Record<string, unknown> = {},
): number | undefined {
  if (!session) return undefined;
  const event = session.log.append("permission.requested", agentPath, {
    title: request.title,
    kind: request.kind,
    ...(request.toolCallId === undefined
      ? {}
      : { toolCallId: request.toolCallId }),
    ...(request.rawInput === undefined ? {} : { rawInput: request.rawInput }),
    ...extra,
  } as never);
  session.apply(event);
  return event.seq;
}

/**
 * Records the end of a prompt and returns whether the process had exited.
 *
 * @param session - The session the agent belongs to.
 * @param path - The canonical path of the agent.
 * @param connection - The connection the input was sent over.
 * @param timedOut - Whether the turn outlived its limit.
 * @param failed - Whether the turn failed at all.
 * @param stopReason - The reason the agent gave for stopping, when it did.
 * @param sentSeq - The sequence number of the `agent.prompt.sent` event.
 * @returns Whether the process of the agent had exited.
 */
function recordPromptEnd(
  session: Session,
  path: string,
  connection: AcpConnection,
  timedOut: boolean,
  failed: boolean,
  stopReason: string | undefined,
  sentSeq: number,
): boolean {
  const crashed = failed && connection.exited;
  if (crashed) {
    const exit = connection.exitInfo;
    session.log.append("agent.exited", path, {
      reason: "the process exited",
      ...(exit === undefined ? {} : { code: exit.code, signal: exit.signal }),
    });
  }
  session.log.append("agent.prompt.returned", path, {
    reason: promptReturnReason(timedOut, crashed, failed, stopReason),
    status: turnStatus(timedOut, crashed, failed),
    cause: sentSeq,
  });
  return crashed;
}

/**
 * Why an input the runtime sent to an agent ended.
 *
 * @param timedOut - Whether the turn outlived its limit.
 * @param crashed - Whether the process of the agent had exited.
 * @param failed - Whether the turn failed at all.
 * @param stopReason - The reason the agent gave for stopping, when it did.
 * @returns The reason recorded in the `agent.prompt.returned` event.
 */
function promptReturnReason(
  timedOut: boolean,
  crashed: boolean,
  failed: boolean,
  stopReason: string | undefined,
): string {
  if (timedOut) return "turn_timeout";
  if (crashed) return "process_exited";
  if (failed) return "failed";
  return stopReason ?? "unknown";
}

/**
 * The state a turn ended in.
 *
 * @param timedOut - Whether the turn outlived its limit.
 * @param crashed - Whether the process of the agent had exited.
 * @param failed - Whether the turn failed at all.
 * @returns The state of the agent after the turn.
 */
function turnStatus(
  timedOut: boolean,
  crashed: boolean,
  failed: boolean,
): AgentStatus {
  if (timedOut) return "interrupted";
  if (crashed) return "crashed";
  if (failed) return "errored";
  return "completed";
}
