/**
 * Domain types of the wagvobot runtime tier.
 *
 * The types here are the vocabulary the rest of the runtime speaks: the kinds
 * of agent the registry knows, the uniform description of one agent kind
 * (FR-D-1), the state of an agent in the session tree (FR-T-2) and the events
 * the ACP client layer produces (FR-D-4).
 *
 * The types are deliberately free of any protocol detail. The ACP protocol
 * types live in the ACP client layer, the tree and session types belong to the
 * runtime core, and this file only holds what both sides need to name.
 *
 * @file Domain types shared by the wagvobot runtime tier.
 */

/** The kinds of agent that ship with WagvoBot (FR-D-2). */
export type BuiltinAgentKind = "codex" | "codebuddy" | "mcode" | "qoder" | "pi";

/** A kind of agent: one of the built-in ones, or a custom one from the config. */
export type AgentKind = BuiltinAgentKind | "custom";

/**
 * How an agent kind is started.
 *
 * The command is an argument vector, never a shell string: the agent process
 * is spawned directly, so nothing in it is interpreted by a shell.
 */
export interface AgentLaunch {
  /** The argument vector: the executable followed by its arguments. */
  readonly argv: readonly string[];
  /**
   * The environment variables the agent process is started with.
   *
   * Some agents read their "ask before executing" mode from the environment
   * instead of from the protocol. The room is there for that; which of the
   * two ways works is what the probe of a later milestone establishes.
   */
  readonly env?: Readonly<Record<string, string>>;
  /**
   * Whether the command is a launcher that fetches the agent on its first
   * run, rather than the agent itself.
   *
   * For such a kind, finding the command on the PATH says nothing about the
   * agent: only that the launcher is there.
   */
  readonly fetched?: boolean;
  /** A remark about the launch, shown next to the agent in the interface. */
  readonly note?: string;
}

/**
 * How the "ask before executing" mode of an agent kind is set and read back.
 *
 * The three sources mirror the three shapes the setting takes in the agents
 * that WagvoBot knows: a session mode, a session configuration option, or
 * nothing at all.
 */
export type AskFirstSource = "mode" | "config" | "launch_env" | "none";

/**
 * The "ask before executing" setting of one agent kind (FR-P-1).
 *
 * The values recorded for the built-in agents come from the handoff
 * documentation and are not verified in this project yet (V-2). The
 * verification is the job of a later milestone.
 */
export interface AskFirstSetting {
  /** Which kind of setting it is. */
  readonly source: AskFirstSource;
  /**
   * The mode id, when the source is "mode".
   */
  readonly modeId?: string;
  /**
   * The configuration option id, when the source is "config".
   */
  readonly configId?: string;
  /**
   * The value to set, when the source is "config".
   */
  readonly value?: string;
  /**
   * The environment variable that sets the mode before the agent starts,
   * when the source is "launch_env".
   */
  readonly variable?: string;
  /**
   * Why the setting is not available, when the source is "none".
   */
  readonly reason?: string;
}

/**
 * One option of a permission request, as the agent presented it.
 */
export interface PermissionOptionView {
  /** The identifier the agent uses for the option. */
  readonly optionId: string;
  /** The label the agent gave the option. */
  readonly name: string;
  /**
   * The kind of the option, as the protocol names it: "allow_once",
   * "allow_always", "reject_once", "reject_always" or a vendor variant.
   */
  readonly kind: string;
}

/**
 * The two options the runtime needs out of a permission request: the one that
 * allows the action once, and the one that rejects it (FR-P-3, FR-P-6).
 */
export interface PermissionMapping {
  /** The option id that allows the action once. */
  readonly allowOnce: string;
  /** The option id that rejects the action. */
  readonly reject: string;
}

/**
 * How one agent kind maps the options of a permission request.
 *
 * The mapping is computed per request, because the options belong to the
 * request. An adapter that cannot recognise them says so, and the runtime
 * then marks the agent as unmanaged (FR-P-2).
 */
export type PermissionMatcher = (
  options: readonly PermissionOptionView[],
) => PermissionMapping | "unrecognised";

/**
 * How the agent process is asked to stop (FR-L-7).
 *
 * The daemon asks the agent politely first and only then signals the process
 * group. The windows differ per agent kind: some agents need seconds to stop.
 */
export interface ShutdownPlan {
  /** How long the agent may take to leave after its input was closed. */
  readonly eofGraceMs: number;
  /** How long the agent may take to leave after SIGTERM. */
  readonly termGraceMs: number;
  /** How long the agent may take to leave after SIGKILL. */
  readonly killGraceMs: number;
}

/**
 * The uniform description of one agent kind (FR-D-1).
 *
 * An adapter describes; it does not act. The process, the session and the
 * protocol belong to the ACP client layer.
 */
export interface AgentAdapter {
  /** The kind of agent this adapter describes. */
  readonly kind: AgentKind;
  /** The name of the agent, as it is shown to the user. */
  readonly title: string;
  /** How the agent is started. */
  readonly launch: AgentLaunch;
  /** The "ask before executing" setting of the agent. */
  readonly askFirst: AskFirstSetting;
  /** How the permission options of the agent are recognised. */
  readonly mapPermission: PermissionMatcher;
  /**
   * The transport the collaboration server is handed over on.
   *
   * It is `"stdio"` unless a kind has been proven to call tools over HTTP. An
   * agent that advertises HTTP may still cancel the calls (Codex 2.12.1 did
   * in probe run 3), so the advertisement alone is not enough.
   */
  readonly mcpTransport?: "http" | "stdio";
  /** How the agent is asked to stop. */
  readonly shutdown: ShutdownPlan;
  /**
   * Whether the agent is installed on this machine.
   *
   * @param env - The environment whose PATH is searched.
   * @returns Whether the launch command can be found.
   */
  isInstalled(env: NodeJS.ProcessEnv): boolean;
}

/**
 * One agent kind as the interface shows it: what it is called, how it is
 * started, and what the machine says about it.
 */
export interface AgentDescriptor {
  /** The id under which the agent is known. */
  readonly id: string;
  /** The name of the agent, as it is shown to the user. */
  readonly title: string;
  /** How the agent is started. */
  readonly launch: AgentLaunch;
  /** The "ask before executing" setting of the agent. */
  readonly askFirst: AskFirstSetting;
  /**
   * Whether the launch command was found on the PATH.
   *
   * For a kind whose command is a launcher, this says that the launcher is
   * there, not that the agent is.
   */
  readonly installed: boolean;
  /** Whether the command fetches the agent on its first run. */
  readonly fetched: boolean;
  /** A remark about the agent. */
  readonly note?: string;
}

/**
 * The state of an agent in the session tree (FR-T-2).
 *
 * The first five states are alive, the last two are finished.
 */
export type AgentStatus =
  | "pending_init"
  | "running"
  | "completed"
  | "interrupted"
  | "errored"
  | "crashed"
  | "shutdown";

/**
 * The types of event the ACP client layer produces (FR-D-4).
 *
 * The table of the specification maps the session updates of the protocol onto
 * these names.
 */
export type AcpEventType =
  | "agent.message.delta"
  | "agent.message"
  | "agent.thought"
  | "agent.tool_call"
  | "agent.plan"
  | "agent.usage"
  | "agent.inner_subagent"
  | "agent.other";

/**
 * One event produced by the ACP client layer.
 *
 * The payload is the raw update of the protocol, so that nothing is lost
 * between the agent and the event log.
 */
export interface AcpEvent {
  /** The type of the event. */
  readonly type: AcpEventType;
  /** The session the event belongs to. */
  readonly sessionId: string;
  /** The kind of the protocol update the event came from. */
  readonly updateKind: string;
  /** The update itself, as the agent sent it. */
  readonly update: Record<string, unknown>;
}

/**
 * A permission request the agent sent to the client (FR-P-3).
 */
export interface PermissionRequest {
  /** The session the request belongs to. */
  readonly sessionId: string;
  /** The identifier of the tool call, when the agent sent one. */
  readonly toolCallId?: string;
  /** The name of the tool call, when the agent sent one. */
  readonly name?: string;
  /** The title of the tool call that needs the permission. */
  readonly title: string;
  /** The kind of the tool call, empty when the agent named none. */
  readonly kind: string;
  /** The raw input of the tool call, as the agent sent it. */
  readonly rawInput?: unknown;
  /** The options the agent offers. */
  readonly options: readonly PermissionOptionView[];
}

/**
 * The answer to a permission request (FR-P-6).
 *
 * The runtime only ever chooses between "allow once" and "reject"; every
 * other option is refused, so that an agent cannot widen its own permissions.
 */
export type PermissionDecision =
  | { readonly outcome: "selected"; readonly optionId: string }
  | { readonly outcome: "cancelled" };

/**
 * A question the agent asked the client (FR-P-7).
 */
export interface ElicitationRequest {
  /** The session the question belongs to. */
  readonly sessionId: string;
  /** The question the agent asked. */
  readonly message: string;
  /** The mode of the question, as the agent named it. */
  readonly mode: string;
  /** The schema of the fields the agent expects, when it asked for a form. */
  readonly requestedSchema?: unknown;
}

/**
 * The answer to a question (FR-P-6).
 */
export type ElicitationDecision =
  | { readonly action: "accept"; readonly content: Record<string, unknown> }
  | { readonly action: "decline" }
  | { readonly action: "cancel" };

/**
 * The usage the agent reported for a session (FR-R-3).
 */
export interface UsageSnapshot {
  /** The tokens that are in the context. */
  readonly used: number;
  /** The size of the context window. */
  readonly size: number;
  /** The cost of the session, when the agent reported one. */
  readonly cost?: number;
}

/**
 * What the runtime knows about one session of an agent (FR-P-1 read back).
 */
export interface SessionSnapshot {
  /** The id of the session. */
  readonly sessionId: string;
  /** The id of the mode the session is in, when the agent reports modes. */
  readonly currentModeId?: string;
  /** The modes the agent offers. */
  readonly availableModes: readonly { id: string; name: string }[];
  /** The configuration options of the session, with their current values. */
  readonly configOptions: readonly SessionConfigSnapshot[];
}

/**
 * One configuration option of a session, with the value it currently holds.
 */
export interface SessionConfigSnapshot {
  /** The identifier of the option. */
  readonly id: string;
  /** The label of the option. */
  readonly name: string;
  /** The value the option currently holds. */
  readonly currentValue: string | boolean | undefined;
}

/**
 * The result of applying the "ask before executing" setting of an agent kind
 * (FR-P-1, FR-P-2).
 */
export interface AskFirstOutcome {
  /** Whether the setting could be applied at all. */
  readonly applied: boolean;
  /**
   * Whether the setting was read back and confirmed.
   *
   * A setting that was applied but not confirmed leaves the agent unmanaged
   * (FR-P-2), because the runtime cannot tell whether the agent asks.
   */
  readonly verified: boolean;
  /** Why it was not applied or not confirmed. */
  readonly reason?: string;
}

/**
 * One capability of an agent kind, as the probe records it (FR-S-9).
 */
export interface ProbeResult {
  /** The kind of agent the result belongs to. */
  readonly kind: AgentKind;
  /** The version of the agent, when the probe found one. */
  readonly version?: string;
  /** The result per capability, keyed by the name of the capability. */
  readonly capabilities: Readonly<
    Record<string, "supported" | "unsupported" | "untested">
  >;
  /** When the probe ran. */
  readonly probedAt: string;
}

/**
 * One event of a session log (FR-L-2).
 */
export interface RuntimeEvent {
  /** The number of the event within its session; it never repeats. */
  readonly seq: number;
  /** When the event was written. */
  readonly ts: string;
  /** The type of the event, as in the table of FR-L-2. */
  readonly type: string;
  /** The agent the event is about, when it is about one. */
  readonly agent?: string;
  /** What the event carries. */
  readonly data: Record<string, unknown>;
}

/**
 * The state of a session (FR-S-2).
 */
export type SessionState =
  "starting" | "idle" | "running" | "paused" | "error" | "ended";

/**
 * The error codes a refused spawn carries (FR-T-4).
 */
export type SpawnErrorCode =
  | "capacity_exceeded"
  | "agent_limit_reached"
  | "depth_exceeded"
  | "unknown_agent_kind"
  | "worktree_unavailable"
  | "needs_auth"
  | "start_failed"
  | "budget_exhausted";

/**
 * The error codes an agent tool puts in its structured answer (FR-R-5).
 *
 * The sentence of the answer stays; the code lets the agent branch on the
 * reason without reading the prose.
 */
export type AgentToolErrorCode = "budget_exhausted";

/**
 * The limits of a session (FR-R-1, A-1).
 *
 * The values can be changed while the session runs, so they are not frozen.
 */
export interface Limits {
  /** How many agents may execute a turn at the same time, the root included. */
  concurrency: number;
  /** How many agents may be alive, the finished but not closed ones included. */
  livingAgents: number;
  /** How deep the tree may grow, the root excluded. */
  depth: number;
  /** How long one turn may take, in milliseconds. */
  turnTimeoutMs: number;
  /** How long the session may be active in total, in milliseconds. */
  activeTimeMs: number;
  /** How many tokens the session may spend, when there is a limit. */
  maxTokens?: number;
  /** How much the session may spend, when there is a limit. */
  maxCost?: number;
  /** The shortest wait `wait_agent` accepts, in milliseconds. */
  waitAgentMinMs: number;
  /** The longest wait `wait_agent` accepts, in milliseconds. */
  waitAgentMaxMs: number;
  /** The wait `wait_agent` uses when none is given, in milliseconds. */
  waitAgentDefaultMs: number;
  /** How long an idle agent may live before it is unloaded, when that is on. */
  idleUnloadMs?: number;
}

/**
 * The default limits of a session (FR-R-1, A-1).
 */
export const DEFAULT_LIMITS: Limits = {
  concurrency: 4,
  livingAgents: 6,
  depth: 1,
  turnTimeoutMs: 30 * 60 * 1000,
  activeTimeMs: 180 * 60 * 1000,
  waitAgentMinMs: 10 * 1000,
  waitAgentMaxMs: 60 * 60 * 1000,
  waitAgentDefaultMs: 30 * 1000,
};

/**
 * The usage an agent reported (FR-R-3).
 */
export interface UsageTotals {
  /** The tokens that were spent. */
  readonly tokens: number;
  /** The cost that was spent. */
  readonly cost: number;
  /** Whether the agent reported its usage at all. */
  readonly reported: boolean;
}

/**
 * The context window an agent reported, when it reported one.
 */
export interface ContextUsage {
  /** The tokens that are in the context. */
  readonly used: number;
  /** The size of the context window. */
  readonly size: number;
}

/**
 * One usage report an agent sent (V-4, FR-R-3).
 *
 * The values are treated as cumulative: `used` is the size of the context at
 * the time of the report and `cost` the cost so far. A value that decreases
 * is treated as the start of a new counter, so that an agent that reports
 * increments instead of totals is still accounted for defensively.
 */
export interface ReportedUsage {
  /** The tokens that are in the context. */
  readonly used: number;
  /** The size of the context window. */
  readonly size: number;
  /** The cost so far, when the agent reported one. */
  readonly cost?: number;
}

/**
 * The usage one agent reported, as the snapshot shows it (FR-R-3).
 */
export interface AgentUsageReport extends UsageTotals {
  /** The canonical path of the agent. */
  readonly path: string;
  /** The context window of the agent, when it reported one. */
  readonly context?: ContextUsage;
}

/**
 * The usage of a whole session, as the snapshot shows it (FR-R-3).
 *
 * An agent that reported nothing is listed with `reported: false`, which the
 * interface shows as "not reported" (FR-R-3).
 */
export interface SessionUsageReport extends UsageTotals {
  /** The usage of every agent of the session. */
  readonly agents: readonly AgentUsageReport[];
}

/**
 * Why a session was paused (FR-R-5).
 */
export interface SessionPause {
  /** The limit that was reached. */
  readonly reason: "active_time" | "tokens" | "cost";
  /** When the session was paused. */
  readonly since: string;
  /** The summary that was written to the runtime channel. */
  readonly summary: string;
}

/**
 * The metadata of a session, as it is written to the snapshot (FR-L-3).
 */
export interface SessionMetadata {
  /** The id of the session. */
  readonly id: string;
  /** The title the user gave it. */
  readonly title: string;
  /** The kind of agent the session runs. */
  readonly agentKind: string;
  /** The working directory of the session. */
  readonly workspace: string;
  /** The state of the session. */
  readonly state: SessionState;
  /** When the session was created. */
  readonly createdAt: string;
  /** When the session last changed. */
  readonly updatedAt: string;
  /** How many items wait for the user. */
  readonly pendingCount: number;
  /** Why the session failed, when it failed. */
  readonly error?: string;
  /** Whether the working directory is a git repository. */
  readonly gitRepository: boolean;
  /** The branch the working directory was on. */
  readonly branch?: string;
  /**
   * Whether the daemon stopped while the session was alive (FR-L-8).
   *
   * The session state stays `idle`; this marker tells the interface that the
   * agents of the session did not survive the stop.
   */
  readonly interrupted?: boolean;
  /** When the daemon stopped under the session (FR-L-8). */
  readonly interruptedAt?: string;
  /**
   * Whether the root agent cannot be governed by the permission rules
   * (FR-P-2). The children of the root inherit it.
   */
  readonly unmanaged?: boolean;
  /** Why the root agent is unmanaged (FR-P-2). */
  readonly unmanagedReason?: string;
  /** Why the session is paused, when it is (FR-R-5). */
  readonly paused?: SessionPause;
  /** How the root was continued the last time it was resumed (FR-L-8). */
  readonly resumeMode?: "load" | "fresh";
  /** How long the session has been active, in milliseconds (FR-R-4). */
  readonly activeTimeMs?: number;
  /** The usage of the session and of its agents (FR-R-3). */
  readonly usage?: SessionUsageReport;
  /** The limits the session runs with, so that a restart keeps them. */
  readonly limits?: Limits;
}
