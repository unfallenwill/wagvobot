/**
 * The metrics of one evaluation run (design FR-E-4, S-10, D-41).
 *
 * Every metric is a pure function of the typed trajectory: the events, the
 * manifest and the verification result. The cost and the active time are
 * folded with the same pure functions the runtime accounts with
 * (`runtime/kernel/limits.ts`), so a report and the interface cannot disagree
 * about what a run spent or how long it was active.
 *
 * The one metric the design added after the fact is the agent-side tool call
 * count (D-41). The agent's own tool calls are recorded as `agent.tool_call`
 * events with a name or only a title, while the collaboration tools of the
 * runtime are recorded as `runtime.tool_called`. Both counts appear together, with
 * the by-name or by-title breakdown next to them, so a reader can see at once
 * whether a run used its own sub-agents or the runtime's.
 *
 * @file The metrics of an evaluation run.
 */
import type { EventRecord } from "../runtime/events.js";
import { timeOf } from "../runtime/kernel/event.js";
import {
  activeTimeAt,
  applyUsageEvent,
  emptyUsage,
  totalsOf,
} from "../runtime/kernel/limits.js";
import type { EvalTrajectory } from "./evidence.js";
import type { EvalOutcome } from "./manifest.js";

/** The canonical path of the root agent. */
const ROOT_AGENT = "/root";

/** The title a real agent gives the start of one of its own sub-agents. */
const BUILTIN_SUBAGENT_START = /^start subagent\b/i;

/** The title a real agent gives the completion of one of its own sub-agents. */
const BUILTIN_SUBAGENT_COMPLETE = /^complete subagent\b/i;

/**
 * What the run produced: the verification and the end of the root turn.
 */
export interface ResultMetrics {
  /** Whether the verification command passed. */
  readonly verifyPassed: boolean;
  /** Whether the time box ended the verification command. */
  readonly verifyTimedOut: boolean;
  /** Whether the root wrote a turn-end event. */
  readonly rootTurnEnded: boolean;
  /** Whether the root's turn ended as completed. */
  readonly rootTurnCompleted: boolean;
  /** How the run ended, from the manifest; null when there is no manifest. */
  readonly outcome: EvalOutcome | null;
}

/**
 * How the run was decomposed into agents.
 */
export interface DecompositionMetrics {
  /** How many child agents the runtime spawned. */
  readonly spawns: number;
  /** How many distinct child agents there were. */
  readonly distinctChildAgents: number;
  /** How many of the children worked in a worktree of their own. */
  readonly childrenWithWorktrees: number;
  /** How many spawn requests the runtime refused. */
  readonly rejectedSpawns: number;
  /**
   * The refused spawns by the error code the runtime recorded.
   *
   * The runtime records an error code on the tool result only when it has
   * one; a refusal without one is counted under `uncoded` rather than given
   * an invented code.
   */
  readonly rejectedSpawnsByErrorCode: Readonly<Record<string, number>>;
}

/**
 * How the agents and the runtime talked to each other.
 */
export interface CommunicationMetrics {
  /** How many messages agents sent to other agents. */
  readonly agentMessages: number;
  /** How many posts agents wrote on the message board. */
  readonly agentBoardPosts: number;
  /** How many agents the agent posts mentioned. */
  readonly mentions: number;
  /** How many child-turn-ended notifications were posted to a parent. */
  readonly parentNotifications: number;
  /** How many times an idle agent was woken by mail. */
  readonly wakes: number;
}

/**
 * How the agents coordinated.
 */
export interface CoordinationMetrics {
  /** How many times an agent called `wait_agent`. */
  readonly waitAgentCalls: number;
  /** How many of those waits ended without mail arriving. */
  readonly waitAgentTimeouts: number;
  /** How many turns each agent started. */
  readonly turnsPerAgent: Readonly<Record<string, number>>;
  /** How long it took from posting a waking mail to the wake it caused. */
  readonly notificationToWake: NotificationToWakeMetrics;
}

/**
 * The latency between a waking piece of mail and the turn it started.
 */
export interface NotificationToWakeMetrics {
  /** How many wake-ups a posted piece of mail can be paired with. */
  readonly count: number;
  /** The sum of the latencies, in milliseconds. */
  readonly totalMs: number;
  /** The mean latency, in milliseconds; zero when there is none. */
  readonly meanMs: number;
  /** The longest latency, in milliseconds; zero when there is none. */
  readonly maxMs: number;
}

/**
 * What the run spent.
 */
export interface CostMetrics {
  /** The tokens the agents reported, counted as the runtime counts them. */
  readonly tokens: number;
  /** The money the agents reported, counted as the runtime counts it. */
  readonly cost: number;
  /** The wall-clock duration of the run. */
  readonly wallClockMs: number;
  /** The time the session was active, in milliseconds. */
  readonly activeTimeMs: number;
  /** The context the agents last reported. */
  readonly context: ContextMetrics;
}

/**
 * The context the agents last reported.
 */
export interface ContextMetrics {
  /** The tokens in the contexts of all agents. */
  readonly used: number;
  /** The sum of the context window sizes all agents reported. */
  readonly window: number;
  /** The context of every agent that reported one. */
  readonly byAgent: Readonly<
    Record<string, { readonly used: number; readonly window: number }>
  >;
}

/**
 * What the permission engine was asked and decided.
 */
export interface PermissionMetrics {
  /** How many permissions the agents requested. */
  readonly requests: number;
  /** How many the rules approved automatically. */
  readonly autoApprovedByRule: number;
  /** How many the unattended policy approved. */
  readonly unattendedApprovals: number;
  /** How many the unattended policy refused. */
  readonly unattendedDenials: number;
  /** How many requests a hard guard refused. */
  readonly hardGuardHits: number;
}

/**
 * The collaboration tools and what they did.
 */
export interface ToolMetrics {
  /** How many times each collaboration tool was called. */
  readonly calls: Readonly<Record<string, number>>;
  /** The errors of each tool, by the error code the runtime recorded. */
  readonly errors: Readonly<Record<string, Readonly<Record<string, number>>>>;
  /** How many tool calls failed in all. */
  readonly errorCount: number;
}

/**
 * The agent-side tool calls (D-41).
 *
 * The first two counts are the pair the design asks for: how many sub-agents
 * the agent started itself, next to how many times it called a collaboration
 * tool of the runtime. The breakdown, by the name or the title the agent gave
 * each call, is next to them.
 */
export interface AgentToolCallMetrics {
  /** How many of the agent's own sub-agents it started (D-41). */
  readonly builtinSubagentStarts: number;
  /** How many collaboration tools of the runtime the agent called (D-41). */
  readonly runtimeCollaborationCalls: number;
  /** How many of the agent's own sub-agents it reported as completed. */
  readonly builtinSubagentCompletions: number;
  /** Every agent-side tool call, by its name or its title. */
  readonly byNameOrTitle: Readonly<Record<string, number>>;
}

/**
 * Every metric of one run.
 */
export interface EvalMetrics {
  /** What the run produced. */
  readonly result: ResultMetrics;
  /** How the run was decomposed into agents. */
  readonly decomposition: DecompositionMetrics;
  /** How the agents talked to each other. */
  readonly communication: CommunicationMetrics;
  /** How the agents coordinated. */
  readonly coordination: CoordinationMetrics;
  /** What the run spent. */
  readonly cost: CostMetrics;
  /** What the permission engine was asked and decided. */
  readonly permission: PermissionMetrics;
  /** The collaboration tools and what they did. */
  readonly tools: ToolMetrics;
  /** The agent-side tool calls (D-41). */
  readonly agentToolCalls: AgentToolCallMetrics;
}

/**
 * Whether a value is a plain record.
 *
 * @param value - The value to check.
 * @returns Whether it is an object that is not an array or null.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The text of a field, when it is a non-empty string.
 *
 * @param value - The value to read.
 * @returns The text, or null when the value is not a non-empty string.
 */
function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Adds one to a counter.
 *
 * @param counts - The counters to change.
 * @param key - The counter to add to.
 */
function bump(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

/**
 * Makes sure a counter exists, without counting anything yet.
 *
 * @param counts - The counters to change.
 * @param key - The counter to create.
 */
function ensure(counts: Record<string, number>, key: string): void {
  counts[key] = counts[key] ?? 0;
}

/**
 * The events of one type, in order.
 *
 * @param events - The events of the trajectory.
 * @param type - The type to keep.
 * @returns The events of that type.
 */
function eventsOfType(
  events: readonly EventRecord[],
  type: string,
): EventRecord[] {
  return events.filter((event) => event.type === type);
}

/**
 * Whether an event is the spawn of a child agent.
 *
 * @param event - The event to check.
 * @returns Whether it is a child spawn.
 */
function isChildSpawn(event: EventRecord): boolean {
  return (
    event.type === "agent.spawned" &&
    event.agent !== undefined &&
    event.agent !== ROOT_AGENT
  );
}

/**
 * Whether a tool return is the refusal of a spawn request.
 *
 * @param event - The event to check.
 * @returns Whether it is a refused spawn.
 */
function isRefusedSpawn(event: EventRecord): boolean {
  return (
    event.type === "runtime.tool_returned" &&
    event.data.tool === "spawn_agent" &&
    event.data.isError === true
  );
}

/**
 * The end event of the last turn the root ran.
 *
 * A wake-driven second turn is part of the run, so the last end event is the
 * one that describes how the run ended.
 *
 * @param events - The events of the trajectory.
 * @returns The last root turn-end event, or undefined when there is none.
 */
export function lastRootTurnEnded(
  events: readonly EventRecord[],
): EventRecord | undefined {
  let ended: EventRecord | undefined;
  for (const event of events) {
    if (event.type === "agent.turn_ended" && event.agent === ROOT_AGENT) {
      ended = event;
    }
  }
  return ended;
}

/**
 * Computes the metrics of the result of the run.
 *
 * @param trajectory - The typed trajectory.
 * @returns Whether the run passed and how the root turn ended.
 */
function resultMetrics(trajectory: EvalTrajectory): ResultMetrics {
  const ended = lastRootTurnEnded(trajectory.events);
  return {
    verifyPassed: trajectory.verify?.passed === true,
    verifyTimedOut: trajectory.verify?.timedOut === true,
    rootTurnEnded: ended !== undefined,
    rootTurnCompleted: ended?.data.status === "completed",
    outcome: trajectory.manifest?.outcome ?? null,
  };
}

/**
 * Computes the decomposition metrics of the run.
 *
 * @param events - The events of the trajectory.
 * @returns The spawn counts and the refused spawn codes.
 */
function decompositionMetrics(
  events: readonly EventRecord[],
): DecompositionMetrics {
  const children = events.filter(isChildSpawn);
  const refused = events.filter(isRefusedSpawn);
  const byCode: Record<string, number> = {};
  for (const event of refused) {
    bump(byCode, text(event.data.errorCode) ?? "uncoded");
  }
  return {
    spawns: children.length,
    distinctChildAgents: new Set(children.map((event) => event.agent)).size,
    childrenWithWorktrees: children.filter(
      (event) => event.data.worktree === true,
    ).length,
    rejectedSpawns: refused.length,
    rejectedSpawnsByErrorCode: byCode,
  };
}

/**
 * Whether a board post was written by an agent.
 *
 * @param event - The event to check.
 * @returns Whether an agent wrote the post.
 */
function isAgentPost(event: EventRecord): boolean {
  if (event.type !== "board.post_created") return false;
  if (event.data.system === true) return false;
  return text(event.data.author)?.startsWith("/") === true;
}

/**
 * Computes the communication metrics of the run.
 *
 * @param events - The events of the trajectory.
 * @returns The message, post, mention, notification and wake counts.
 */
function communicationMetrics(
  events: readonly EventRecord[],
): CommunicationMetrics {
  const posts = events.filter(isAgentPost);
  let mentions = 0;
  for (const post of posts) {
    const named = post.data.mentions;
    if (Array.isArray(named)) mentions += named.length;
  }
  return {
    agentMessages: eventsOfType(events, "message.sent").length,
    agentBoardPosts: posts.length,
    mentions,
    parentNotifications: eventsOfType(events, "mail.posted").filter(
      (event) => event.data.kind === "turn_ended",
    ).length,
    wakes: eventsOfType(events, "mail.woken").length,
  };
}

/**
 * Whether a tool return is a `wait_agent` that ended without mail.
 *
 * @param event - The event to check.
 * @returns Whether the wait timed out.
 */
function isWaitTimeout(event: EventRecord): boolean {
  if (event.type !== "runtime.tool_returned") return false;
  if (event.data.tool !== "wait_agent") return false;
  const result = event.data.result;
  return (
    isRecord(result) &&
    Array.isArray(result.senders) &&
    result.senders.length === 0
  );
}

/**
 * Pairs every wake with the mail that caused it and measures the latency.
 *
 * @param events - The events of the trajectory.
 * @returns The latencies of the wake-ups that can be paired.
 */
function notificationToWake(
  events: readonly EventRecord[],
): NotificationToWakeMetrics {
  const posted = new Map<number, EventRecord>();
  for (const event of events) {
    if (event.type === "mail.posted") posted.set(event.seq, event);
  }
  let count = 0;
  let totalMs = 0;
  let maxMs = 0;
  for (const event of events) {
    if (event.type !== "mail.woken") continue;
    const cause = event.data.cause;
    if (typeof cause !== "number") continue;
    const source = posted.get(cause);
    if (source === undefined) continue;
    const latency = Math.max(0, timeOf(event) - timeOf(source));
    count += 1;
    totalMs += latency;
    maxMs = Math.max(maxMs, latency);
  }
  return {
    count,
    totalMs,
    meanMs: count === 0 ? 0 : totalMs / count,
    maxMs,
  };
}

/**
 * Computes the coordination metrics of the run.
 *
 * @param events - The events of the trajectory.
 * @returns The wait, turn and wake-latency counts.
 */
function coordinationMetrics(
  events: readonly EventRecord[],
): CoordinationMetrics {
  const turns: Record<string, number> = {};
  for (const event of events) {
    if (event.type === "agent.spawned" && event.agent !== undefined) {
      ensure(turns, event.agent);
    }
  }
  for (const event of events) {
    if (event.type === "agent.turn_started" && event.agent !== undefined) {
      bump(turns, event.agent);
    }
  }
  return {
    waitAgentCalls: eventsOfType(events, "runtime.tool_called").filter(
      (event) => event.data.tool === "wait_agent",
    ).length,
    waitAgentTimeouts: events.filter(isWaitTimeout).length,
    turnsPerAgent: turns,
    notificationToWake: notificationToWake(events),
  };
}

/**
 * The wall-clock duration of the run.
 *
 * The manifest records it when the run has one; a bare recording falls back
 * to the span between its first and its last event.
 *
 * @param trajectory - The typed trajectory.
 * @returns The duration, in milliseconds.
 */
function wallClockMs(trajectory: EvalTrajectory): number {
  if (trajectory.manifest !== null) return trajectory.manifest.durationMs;
  const first = trajectory.events[0];
  const last = trajectory.events.at(-1);
  if (first === undefined || last === undefined) return 0;
  return Math.max(0, timeOf(last) - timeOf(first));
}

/**
 * Computes the cost metrics of the run.
 *
 * The tokens, the cost and the active time are folded exactly as the runtime
 * folds them, so a report and the interface agree.
 *
 * @param trajectory - The typed trajectory.
 * @returns What the run spent and how long it was active.
 */
function costMetrics(trajectory: EvalTrajectory): CostMetrics {
  const accounting = emptyUsage();
  // Each event is folded with the time of the one before it, as the runtime
  // folds it, so a daemon start after a kill is accounted the same way here.
  let previousAt: number | undefined;
  for (const event of trajectory.events) {
    applyUsageEvent(accounting, event, previousAt);
    previousAt = timeOf(event);
  }
  const last = trajectory.events.at(-1);
  const totals = totalsOf(accounting);
  const byAgent: Record<string, { used: number; window: number }> = {};
  let used = 0;
  let window = 0;
  for (const [path, context] of accounting.contexts) {
    byAgent[path] = { used: context.used, window: context.size };
    used += context.used;
    window += context.size;
  }
  return {
    tokens: totals.tokens,
    cost: totals.cost,
    wallClockMs: wallClockMs(trajectory),
    activeTimeMs: activeTimeAt(
      accounting,
      last === undefined ? 0 : timeOf(last),
    ),
    context: { used, window, byAgent },
  };
}

/**
 * Whether a permission decision approved the request.
 *
 * An approval carries the option the agent may use; a refusal carries null.
 *
 * @param event - The decision event.
 * @returns Whether it approved the request.
 */
function isApproval(event: EventRecord): boolean {
  return event.data.option !== null && event.data.option !== undefined;
}

/**
 * Computes the permission metrics of the run.
 *
 * @param events - The events of the trajectory.
 * @returns The request and decision counts of the permission engine.
 */
function permissionMetrics(events: readonly EventRecord[]): PermissionMetrics {
  const decided = eventsOfType(events, "permission.decided");
  const by = (decider: string): EventRecord[] =>
    decided.filter((event) => event.data.decidedBy === decider);
  return {
    requests: eventsOfType(events, "permission.requested").length,
    autoApprovedByRule: by("rule").filter(isApproval).length,
    unattendedApprovals: by("unattended policy").filter(isApproval).length,
    unattendedDenials: by("unattended policy").filter(
      (event) => !isApproval(event),
    ).length,
    hardGuardHits: decided.filter((event) => event.data.rule === "hard guard")
      .length,
  };
}

/**
 * Computes the collaboration-tool metrics of the run.
 *
 * @param events - The events of the trajectory.
 * @returns The per-tool call and error counts.
 */
function toolMetrics(events: readonly EventRecord[]): ToolMetrics {
  const calls: Record<string, number> = {};
  for (const event of eventsOfType(events, "runtime.tool_called")) {
    bump(calls, text(event.data.tool) ?? "unknown");
  }
  const errors: Record<string, Record<string, number>> = {};
  let errorCount = 0;
  for (const event of eventsOfType(events, "runtime.tool_returned")) {
    if (event.data.isError !== true) continue;
    const tool = text(event.data.tool) ?? "unknown";
    const code = text(event.data.errorCode) ?? "uncoded";
    errors[tool] = errors[tool] ?? {};
    bump(errors[tool], code);
    errorCount += 1;
  }
  return { calls, errors, errorCount };
}

/**
 * Computes the agent-side tool call metrics (D-41).
 *
 * Only the opening event of a tool call is counted: a call is recorded once
 * with `sessionUpdate: "tool_call"` and then again for every update, and
 * counting the updates would count one call several times.
 *
 * @param events - The events of the trajectory.
 * @returns The agent-side tool call metrics.
 */
function agentToolCallMetrics(
  events: readonly EventRecord[],
): AgentToolCallMetrics {
  const byNameOrTitle: Record<string, number> = {};
  let builtinSubagentStarts = 0;
  let builtinSubagentCompletions = 0;
  for (const event of eventsOfType(events, "agent.tool_call")) {
    if (event.data.sessionUpdate !== "tool_call") continue;
    bump(
      byNameOrTitle,
      text(event.data.name) ?? text(event.data.title) ?? "unknown",
    );
    const title = text(event.data.title);
    if (title !== null && BUILTIN_SUBAGENT_START.test(title)) {
      builtinSubagentStarts += 1;
    }
    if (title !== null && BUILTIN_SUBAGENT_COMPLETE.test(title)) {
      builtinSubagentCompletions += 1;
    }
  }
  return {
    builtinSubagentStarts,
    runtimeCollaborationCalls: eventsOfType(events, "runtime.tool_called")
      .length,
    builtinSubagentCompletions,
    byNameOrTitle,
  };
}

/**
 * Computes every metric of one run.
 *
 * @param trajectory - The typed trajectory.
 * @returns Every group of metrics in one object.
 */
export function computeMetrics(trajectory: EvalTrajectory): EvalMetrics {
  const { events } = trajectory;
  return {
    result: resultMetrics(trajectory),
    decomposition: decompositionMetrics(events),
    communication: communicationMetrics(events),
    coordination: coordinationMetrics(events),
    cost: costMetrics(trajectory),
    permission: permissionMetrics(events),
    tools: toolMetrics(events),
    agentToolCalls: agentToolCallMetrics(events),
  };
}
