/**
 * The limits of a session, the accounting of its usage and the rule that
 * pauses it (FR-R-1..FR-R-5, A-1).
 *
 * The tracker holds the numbers of the session: how many agents are
 * executing a turn, how long the session has been active, how many tokens and
 * how much money it has spent. It never starts or stops anything; it says
 * what may happen next.
 *
 * The numbers are a fold of the events (`kernel/limits.ts`): the live tracker
 * and a restart reach the same totals and the same active time through the
 * same functions. Every duration is measured between event timestamps, so the
 * snapshot's active time and the folded one agree.
 *
 * @file The limits of a session and the accounting of its usage.
 */
import {
  DEFAULT_LIMITS,
  type ContextUsage,
  type Limits,
  type ReportedUsage,
  type SessionUsageReport,
  type UsageTotals,
} from "./types.js";
import { systemClock } from "./port-defaults/index.js";
import type { KernelEvent } from "./kernel/event.js";
import {
  activeTimeAt,
  addUsage,
  applyUsageEvent,
  beginTurnAt,
  beginWaitAt,
  contextOf,
  emptyUsage,
  endTurnAt,
  endWaitAt,
  readReportedUsage,
  recordUsage,
  setLimits,
  totalsOf,
  usageOf,
  type UsageState,
} from "./kernel/limits.js";

export { readReportedUsage };

/**
 * The tracker of the limits and the usage of one session.
 */
export class LimitTracker {
  /** The folded accounting state. */
  readonly #state: UsageState;
  /** The clock, so that the tests can decide what time it is. */
  readonly #now: () => number;

  /**
   * Builds the tracker.
   *
   * @param limits - The limits that are in force.
   * @param now - The clock, in milliseconds.
   */
  constructor(
    limits: Limits = { ...DEFAULT_LIMITS },
    now: () => number = systemClock.now,
  ) {
    this.#state = emptyUsage(limits);
    this.#now = now;
  }

  /**
   * The state the tracker folds.
   *
   * @returns The accounting state.
   */
  get state(): UsageState {
    return this.#state;
  }

  /**
   * The limits that are in force.
   *
   * @returns A copy of the limits.
   */
  get limits(): Limits {
    return { ...this.#state.limits };
  }

  /**
   * How many agents are executing a turn.
   *
   * @returns The number of running turns.
   */
  get runningCount(): number {
    return this.#state.running.size;
  }

  /**
   * The time the session has been active, in milliseconds.
   *
   * @returns The milliseconds the session was active.
   */
  get activeTimeMs(): number {
    return this.activeTimeAt(this.#now());
  }

  /**
   * The time the session had been active at a moment.
   *
   * @param now - The moment to measure to, in milliseconds.
   * @returns The milliseconds the session was active.
   */
  activeTimeAt(now: number): number {
    return activeTimeAt(this.#state, now);
  }

  /**
   * Whether the session is waiting for the user to answer a pending item.
   *
   * @returns Whether at least one turn is blocked on a pending item.
   */
  get waitingCount(): number {
    return this.#state.waiting.size;
  }

  /**
   * The usage of the whole session.
   *
   * @returns The tokens and the money the session spent.
   */
  get totals(): UsageTotals {
    return totalsOf(this.#state);
  }

  /**
   * The usage of one agent.
   *
   * @param path - The canonical path of the agent.
   * @returns The usage of the agent.
   */
  usageOf(path: string): UsageTotals {
    return usageOf(this.#state, path);
  }

  /**
   * Changes the limits.
   *
   * @param changes - The limits to change.
   * @returns The limits that are in force afterwards.
   */
  setLimits(changes: Partial<Limits>): Limits {
    return setLimits(this.#state, changes);
  }

  /**
   * Takes a concurrency slot for a turn.
   *
   * The slot is held for the whole turn (FR-R-2).
   *
   * @param path - The canonical path of the agent.
   * @returns Whether the slot was taken.
   */
  beginTurn(path: string): boolean {
    return this.beginTurnAt(path, this.#now());
  }

  /**
   * Takes a concurrency slot for a turn at a moment.
   *
   * @param path - The canonical path of the agent.
   * @param now - When the turn started, in milliseconds.
   * @returns Whether the slot was taken.
   */
  beginTurnAt(path: string, now: number): boolean {
    return beginTurnAt(this.#state, path, now);
  }

  /**
   * Gives the concurrency slot of a turn back.
   *
   * @param path - The canonical path of the agent.
   */
  endTurn(path: string): void {
    this.endTurnAt(path, this.#now());
  }

  /**
   * Gives the concurrency slot of a turn back at a moment.
   *
   * @param path - The canonical path of the agent.
   * @param now - When the turn ended, in milliseconds.
   */
  endTurnAt(path: string, now: number): void {
    endTurnAt(this.#state, path, now);
  }

  /**
   * Stops the active time while a turn waits for the user (A-15).
   *
   * @param path - The canonical path of the waiting agent.
   */
  beginWait(path: string): void {
    this.beginWaitAt(path, this.#now());
  }

  /**
   * Stops the active time at a moment.
   *
   * @param path - The canonical path of the waiting agent.
   * @param now - When the wait started, in milliseconds.
   */
  beginWaitAt(path: string, now: number): void {
    beginWaitAt(this.#state, path, now);
  }

  /**
   * Starts the active time again once the user answered (A-15).
   *
   * @param path - The canonical path of the agent that waited.
   */
  endWait(path: string): void {
    this.endWaitAt(path, this.#now());
  }

  /**
   * Starts the active time again at a moment.
   *
   * @param path - The canonical path of the agent that waited.
   * @param now - When the wait ended, in milliseconds.
   */
  endWaitAt(path: string, now: number): void {
    endWaitAt(this.#state, path, now);
  }

  /**
   * Adds the usage an agent reported.
   *
   * @param path - The canonical path of the agent.
   * @param tokens - The tokens the agent spent.
   * @param cost - The money the agent spent.
   */
  addUsage(path: string, tokens: number, cost: number): void {
    addUsage(this.#state, path, tokens, cost);
  }

  /**
   * Records the cumulative usage an agent reported (FR-R-3).
   *
   * @param path - The canonical path of the agent.
   * @param usage - The usage the agent reported.
   */
  recordUsage(path: string, usage: ReportedUsage): void {
    recordUsage(this.#state, path, usage);
  }

  /**
   * The context window an agent last reported (FR-R-3).
   *
   * @param path - The canonical path of the agent.
   * @returns The context window, or null when the agent reported nothing.
   */
  contextOf(path: string): ContextUsage | null {
    return contextOf(this.#state, path);
  }

  /**
   * Whether a limit has been reached (FR-R-5).
   *
   * @returns Whether the session has to be paused.
   */
  get exhausted(): boolean {
    return this.exhaustedBy() !== null;
  }

  /**
   * The limit that has been reached, when one has (FR-R-5).
   *
   * @returns The name of the limit, or null when the session may run on.
   */
  exhaustedBy(): "active_time" | "tokens" | "cost" | null {
    if (this.activeTimeMs >= this.#state.limits.activeTimeMs) {
      return "active_time";
    }
    const totals = this.totals;
    if (
      this.#state.limits.maxTokens !== undefined &&
      totals.tokens >= this.#state.limits.maxTokens
    ) {
      return "tokens";
    }
    if (
      this.#state.limits.maxCost !== undefined &&
      totals.cost >= this.#state.limits.maxCost
    ) {
      return "cost";
    }
    return null;
  }

  /**
   * Takes back the usage a previous daemon persisted (FR-R-3, FR-L-8).
   *
   * @param report - The usage the snapshot carried.
   */
  restoreUsage(report: SessionUsageReport): void {
    for (const agent of report.agents) {
      this.#state.usage.set(agent.path, {
        tokens: agent.tokens,
        cost: agent.cost,
        reported: agent.reported,
      });
      this.#state.reported.set(agent.path, {
        used: agent.context?.used ?? 0,
        cost: agent.cost,
      });
      if (agent.context) {
        this.#state.contexts.set(agent.path, { ...agent.context });
      }
    }
  }

  /**
   * Takes back the active time a previous daemon persisted (FR-R-4, FR-L-8).
   *
   * @param milliseconds - The active time of the session in milliseconds.
   */
  restoreActiveTime(milliseconds: number): void {
    this.#state.activeTimeMs = Math.max(0, milliseconds);
    this.#state.runningSince = null;
  }

  /**
   * Folds one event of the accounting into the tracker (FR-K-2, S-5).
   *
   * @param event - The event to read.
   */
  apply(event: KernelEvent): void {
    applyUsageEvent(this.#state, event);
  }
}
