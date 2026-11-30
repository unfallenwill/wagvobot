/**
 * The pure fold of the limits, the usage and the active time (FR-R-1..FR-R-5,
 * FR-K-2, S-5).
 *
 * The tracker of a session is a fold of the events: `agent.usage` carries the
 * cumulative usage an agent reported, `agent.turn_started` and
 * `agent.turn_ended` open and close the interval a turn holds a concurrency
 * slot, and a queued request closes the active interval while its owner waits
 * for the user (A-15). Every duration is measured between the timestamps of
 * those events, so the live tracker and a restart produce the same number.
 *
 * The snapshot is a cached projection of this state (FR-L-3); it is no longer
 * the only home of the active time.
 *
 * @file The pure fold of the limits, usage and active time.
 */

import { timeOf, type KernelEvent } from "./event.js";

/**
 * The limits of a session (FR-R-1, A-1).
 */
export interface KernelLimits {
  /** How many agents may execute a turn at the same time. */
  concurrency: number;
  /** How many agents may be alive. */
  livingAgents: number;
  /** How deep the tree may grow. */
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
  /** How long an idle agent may live, when unloading is on. */
  idleUnloadMs?: number;
}

/**
 * The default limits, for a log that names none.
 *
 * The values are the ones of the specification; the kernel keeps its own copy
 * because it may not import the runtime's types.
 */
export const KERNEL_DEFAULT_LIMITS: KernelLimits = {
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
 * The usage of one agent.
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
 * The context window an agent reported.
 */
export interface ContextUsage {
  /** The tokens that are in the context. */
  readonly used: number;
  /** The size of the context window. */
  readonly size: number;
}

/**
 * The usage an agent reported.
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
 * The accounting state of one session.
 */
export interface UsageState {
  /** The limits that are in force. */
  limits: KernelLimits;
  /** The agents that are executing a turn. */
  readonly running: Set<string>;
  /** The agents whose turn waits for the user. */
  readonly waiting: Set<string>;
  /** The usage of every agent, by its canonical path. */
  readonly usage: Map<string, UsageTotals>;
  /** The last cumulative usage report of every agent. */
  readonly reported: Map<string, { used: number; cost: number }>;
  /** The context window every agent reported. */
  readonly contexts: Map<string, ContextUsage>;
  /** When the session last had a running turn. */
  runningSince: number | null;
  /** The time the session has been active, in milliseconds. */
  activeTimeMs: number;
}

/**
 * Builds the accounting state of a new session.
 *
 * @param limits - The limits the session starts with.
 * @returns The state of the accounting.
 */
export function emptyUsage(
  limits: KernelLimits = { ...KERNEL_DEFAULT_LIMITS },
): UsageState {
  return {
    limits: { ...limits },
    running: new Set(),
    waiting: new Set(),
    usage: new Map(),
    reported: new Map(),
    contexts: new Map(),
    runningSince: null,
    activeTimeMs: 0,
  };
}

/**
 * The usage of one agent.
 *
 * @param state - The accounting to read.
 * @param path - The canonical path of the agent.
 * @returns The usage of the agent.
 */
export function usageOf(state: UsageState, path: string): UsageTotals {
  return state.usage.get(path) ?? { tokens: 0, cost: 0, reported: false };
}

/**
 * The usage of the whole session.
 *
 * @param state - The accounting to read.
 * @returns The tokens and the money the session spent.
 */
export function totalsOf(state: UsageState): UsageTotals {
  let tokens = 0;
  let cost = 0;
  let reported = false;
  for (const usage of state.usage.values()) {
    tokens += usage.tokens;
    cost += usage.cost;
    reported = reported || usage.reported;
  }
  return { tokens, cost, reported };
}

/**
 * The time the session has been active up to a moment.
 *
 * @param state - The accounting to read.
 * @param now - The moment to measure to, in milliseconds.
 * @returns The milliseconds the session was active.
 */
export function activeTimeAt(state: UsageState, now: number): number {
  if (state.running.size === 0 || state.waiting.size > 0) {
    return state.activeTimeMs;
  }
  if (state.runningSince === null) return state.activeTimeMs;
  return state.activeTimeMs + (now - state.runningSince);
}

/**
 * Changes the limits.
 *
 * @param state - The accounting to change.
 * @param changes - The limits to change.
 * @returns The limits that are in force afterwards.
 */
export function setLimits(
  state: UsageState,
  changes: Partial<KernelLimits>,
): KernelLimits {
  state.limits = { ...state.limits, ...changes };
  return { ...state.limits };
}

/**
 * Takes a concurrency slot for a turn (FR-R-2).
 *
 * @param state - The accounting to change.
 * @param path - The canonical path of the agent.
 * @param at - When the turn started, in milliseconds.
 * @returns Whether the slot was taken.
 */
export function beginTurnAt(
  state: UsageState,
  path: string,
  at: number,
): boolean {
  if (state.running.size >= state.limits.concurrency) return false;
  if (state.running.size === 0 && state.waiting.size === 0) {
    state.runningSince = at;
  }
  state.running.add(path);
  return true;
}

/**
 * Gives the concurrency slot of a turn back.
 *
 * @param state - The accounting to change.
 * @param path - The canonical path of the agent.
 * @param at - When the turn ended, in milliseconds.
 */
export function endTurnAt(state: UsageState, path: string, at: number): void {
  if (!state.running.delete(path)) return;
  state.waiting.delete(path);
  if (state.running.size > 0) return;
  if (state.waiting.size === 0 && state.runningSince !== null) {
    state.activeTimeMs += Math.max(0, at - state.runningSince);
  }
  state.runningSince = null;
}

/**
 * Stops the active time while a turn waits for the user (A-15).
 *
 * @param state - The accounting to change.
 * @param path - The canonical path of the waiting agent.
 * @param at - When the wait started, in milliseconds.
 */
export function beginWaitAt(state: UsageState, path: string, at: number): void {
  if (state.waiting.has(path)) return;
  if (state.waiting.size === 0 && state.running.size > 0) {
    if (state.runningSince !== null) {
      state.activeTimeMs += Math.max(0, at - state.runningSince);
    }
    state.runningSince = null;
  }
  state.waiting.add(path);
}

/**
 * Starts the active time again once the user answered (A-15).
 *
 * @param state - The accounting to change.
 * @param path - The canonical path of the agent that waited.
 * @param at - When the wait ended, in milliseconds.
 */
export function endWaitAt(state: UsageState, path: string, at: number): void {
  if (!state.waiting.delete(path)) return;
  if (
    state.waiting.size === 0 &&
    state.running.size > 0 &&
    state.runningSince === null
  ) {
    state.runningSince = at;
  }
}

/**
 * Adds usage an agent reported, as an increment.
 *
 * @param state - The accounting to change.
 * @param path - The canonical path of the agent.
 * @param tokens - The tokens the agent spent.
 * @param cost - The money the agent spent.
 */
export function addUsage(
  state: UsageState,
  path: string,
  tokens: number,
  cost: number,
): void {
  const known = usageOf(state, path);
  state.usage.set(path, {
    tokens: known.tokens + tokens,
    cost: known.cost + cost,
    reported: true,
  });
}

/**
 * Records the cumulative usage an agent reported (FR-R-3).
 *
 * @param state - The accounting to change.
 * @param path - The canonical path of the agent.
 * @param usage - The usage the agent reported.
 */
export function recordUsage(
  state: UsageState,
  path: string,
  usage: ReportedUsage,
): void {
  const known = usageOf(state, path);
  const previous = state.reported.get(path) ?? { used: 0, cost: 0 };
  const used = Math.max(0, usage.used);
  const usedDelta = used >= previous.used ? used - previous.used : used;
  const costValue = Math.max(0, usage.cost ?? 0);
  const costDelta =
    usage.cost === undefined
      ? 0
      : costValue >= previous.cost
        ? costValue - previous.cost
        : costValue;
  state.usage.set(path, {
    tokens: known.tokens + usedDelta,
    cost: known.cost + costDelta,
    reported: true,
  });
  state.reported.set(path, {
    used,
    cost: usage.cost === undefined ? previous.cost : costValue,
  });
  state.contexts.set(path, { used, size: Math.max(0, usage.size) });
}

/**
 * The context window an agent last reported (FR-R-3).
 *
 * @param state - The accounting to read.
 * @param path - The canonical path of the agent.
 * @returns The context window, or null when the agent reported nothing.
 */
export function contextOf(
  state: UsageState,
  path: string,
): ContextUsage | null {
  return state.contexts.get(path) ?? null;
}

/**
 * The usage of one agent, as a snapshot carried it.
 */
export interface UsageSnapshotAgent {
  /** The canonical path of the agent. */
  readonly path: string;
  /** The tokens that were spent. */
  readonly tokens: number;
  /** The cost that was spent. */
  readonly cost: number;
  /** Whether the agent reported its usage. */
  readonly reported: boolean;
  /** The context window the agent last reported. */
  readonly context?: {
    /** The tokens that are in the context. */
    readonly used: number;
    /** The size of the context window. */
    readonly size: number;
  };
}

/**
 * The usage a snapshot carried, when the log recorded none.
 */
export interface UsageSnapshot {
  /** The usage of every agent. */
  readonly agents: readonly UsageSnapshotAgent[];
}

/**
 * Takes back the usage a snapshot persisted (FR-R-3, FR-L-8).
 *
 * A log written before the accounting became part of the fold carries no
 * `agent.usage` events; for such a log the snapshot is the only record.
 *
 * @param state - The accounting to change.
 * @param report - The usage the snapshot carried.
 */
export function restoreUsage(state: UsageState, report: UsageSnapshot): void {
  for (const agent of report.agents) {
    state.usage.set(agent.path, {
      tokens: agent.tokens,
      cost: agent.cost,
      reported: agent.reported,
    });
    state.reported.set(agent.path, {
      used: agent.context?.used ?? 0,
      cost: agent.cost,
    });
    if (agent.context) {
      state.contexts.set(agent.path, { ...agent.context });
    }
  }
}

/**
 * Takes back the active time a snapshot persisted (FR-R-4, FR-L-8).
 *
 * @param state - The accounting to change.
 * @param milliseconds - The active time of the session in milliseconds.
 */
export function restoreActiveTime(
  state: UsageState,
  milliseconds: number,
): void {
  state.activeTimeMs = Math.max(0, milliseconds);
  state.runningSince = null;
}

/**
 * Reads the usage an agent reported (FR-R-3).
 *
 * @param update - The usage update the agent sent.
 * @returns The usage in the shape the accounting takes.
 */
export function readReportedUsage(
  update: Record<string, unknown>,
): ReportedUsage {
  const cost = update.cost as { amount?: unknown } | undefined;
  return {
    used: typeof update.used === "number" ? update.used : 0,
    size: typeof update.size === "number" ? update.size : 0,
    ...(typeof cost?.amount === "number" ? { cost: cost.amount } : {}),
  };
}

/**
 * Ends every open turn and wait, at a moment.
 *
 * A daemon that starts again ends the turns of the previous run, and so does
 * one that stops gracefully. The fold applies this to `daemon.stopped` at the
 * stop's own time and to `daemon.started` at the time of the event before it,
 * so the time the daemon was down is never charged.
 *
 * @param state - The accounting to change.
 * @param at - When the turns ended, in milliseconds.
 */
export function endAllTurns(state: UsageState, at: number): void {
  for (const path of state.running) endTurnAt(state, path, at);
  state.waiting.clear();
  state.runningSince = null;
}

/**
 * Folds one event of the accounting into the state.
 *
 * @param state - The accounting to change.
 * @param event - The event to read.
 * @param previousAt - When the event before this one was written, in
 *   milliseconds, when the fold knows it.
 * @returns Whether the event was one of the accounting.
 */
export function applyUsageEvent(
  state: UsageState,
  event: KernelEvent,
  previousAt?: number,
): boolean {
  const at = timeOf(event);
  // A daemon that starts again ends what the previous run left open at the
  // last moment that run recorded, not at the restart: the gap is downtime.
  if (event.type === "daemon.started") {
    endAllTurns(state, previousAt ?? at);
    return true;
  }
  const handler = USAGE_HANDLERS[event.type];
  if (handler === undefined) return false;
  handler(state, event, at);
  return true;
}

/**
 * The accounting events and the functions that fold them.
 *
 * The `at` argument of a handler is the time of the event, in milliseconds.
 */
const USAGE_HANDLERS: Readonly<
  Record<string, (state: UsageState, event: KernelEvent, at: number) => void>
> = {
  "agent.usage": applyUsageEventTo,
  "agent.turn_started": startTurnAt,
  "agent.turn_ended": endTurnOf,
  "permission.requested": startWaitOf,
  "question.requested": startWaitOf,
  "permission.decided": endWaitOf,
  "question.decided": endWaitOf,
  "session.limits_changed": applyLimitsEvent,
  "daemon.stopped": endAllAt,
};

/**
 * Ends every open turn at the time of an event.
 *
 * @param state - The accounting to change.
 * @param event - The daemon event.
 * @param at - When the turns ended, in milliseconds.
 */
function endAllAt(state: UsageState, event: KernelEvent, at: number): void {
  void event;
  endAllTurns(state, at);
}

/**
 * Records the usage an event carries.
 *
 * @param state - The accounting to change.
 * @param event - The event that carries the report.
 */
function applyUsageEventTo(state: UsageState, event: KernelEvent): void {
  if (event.agent === undefined) return;
  recordUsage(state, event.agent, readReportedUsage(event.data));
}

/**
 * Opens the turn an event names.
 *
 * @param state - The accounting to change.
 * @param event - The event that names the agent.
 * @param at - When the turn started, in milliseconds.
 */
function startTurnAt(state: UsageState, event: KernelEvent, at: number): void {
  if (event.agent === undefined) return;
  beginTurnAt(state, event.agent, at);
}

/**
 * Closes the turn and the wait an event names.
 *
 * @param state - The accounting to change.
 * @param event - The event that names the agent.
 * @param at - When the turn ended, in milliseconds.
 */
function endTurnOf(state: UsageState, event: KernelEvent, at: number): void {
  if (event.agent === undefined) return;
  endTurnAt(state, event.agent, at);
  endWaitAt(state, event.agent, at);
}

/**
 * Opens a wait when a request actually waited.
 *
 * @param state - The accounting to change.
 * @param event - The request event.
 * @param at - When the wait started, in milliseconds.
 */
function startWaitOf(state: UsageState, event: KernelEvent, at: number): void {
  if (event.agent === undefined || event.data.pending !== true) return;
  beginWaitAt(state, event.agent, at);
}

/**
 * Closes the wait a decision ended.
 *
 * @param state - The accounting to change.
 * @param event - The decision event.
 * @param at - When the wait ended, in milliseconds.
 */
function endWaitOf(state: UsageState, event: KernelEvent, at: number): void {
  if (event.agent === undefined) return;
  endWaitAt(state, event.agent, at);
}

/**
 * Puts the limits an event carries in force.
 *
 * @param state - The accounting to change.
 * @param event - The event that carries the new limits.
 */
function applyLimitsEvent(state: UsageState, event: KernelEvent): void {
  if (typeof event.data.limits !== "object" || event.data.limits === null) {
    return;
  }
  setLimits(state, event.data.limits as Partial<KernelLimits>);
}
