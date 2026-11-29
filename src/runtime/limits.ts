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
  type UsageTotals,
} from "./types.js";
import { systemClock } from "./port-defaults/index.js";
import {
  activeTimeAt,
  contextOf,
  emptyUsage,
  readReportedUsage,
  totalsOf,
  usageOf,
  type KernelLimits,
  type UsageState,
} from "./kernel/limits.js";

export { readReportedUsage };

/**
 * The accounting as callers outside the kernel read it.
 */
export interface UsageViewState {
  /** The limits that are in force. */
  readonly limits: Readonly<KernelLimits>;
  /** The agents that are executing a turn. */
  readonly running: ReadonlySet<string>;
  /** The agents whose turn waits for the user. */
  readonly waiting: ReadonlySet<string>;
  /** The usage of every agent, by its canonical path. */
  readonly usage: ReadonlyMap<string, UsageTotals>;
  /** The last cumulative usage report of every agent. */
  readonly reported: ReadonlyMap<
    string,
    { readonly used: number; readonly cost: number }
  >;
  /** The context window every agent reported. */
  readonly contexts: ReadonlyMap<string, ContextUsage>;
  /** When the session last had a running turn. */
  readonly runningSince: number | null;
  /** The time the session has been active, in milliseconds. */
  readonly activeTimeMs: number;
}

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
    state?: UsageState,
  ) {
    this.#state = state ?? emptyUsage(limits);
    this.#now = now;
  }

  /**
   * The state the tracker folds, for reading only.
   *
   * @returns The accounting state.
   */
  get state(): UsageViewState {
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
}
