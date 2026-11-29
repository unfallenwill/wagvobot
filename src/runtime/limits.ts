/**
 * The limits of a session, the accounting of its usage and the rule that
 * pauses it (FR-R-1..FR-R-5, A-1).
 *
 * The tracker holds the numbers of the session: how many agents are
 * executing a turn, how long the session has been active, how many tokens and
 * how much money it has spent. It never starts or stops anything; it says
 * what may happen next.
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

/**
 * The tracker of the limits and the usage of one session.
 */
export class LimitTracker {
  /** The limits that are in force. */
  #limits: Limits;
  /** The agents that are executing a turn. */
  readonly #running = new Set<string>();
  /** The usage of every agent, by its canonical path. */
  readonly #usage = new Map<string, UsageTotals>();
  /** The last cumulative usage report of every agent, by its path. */
  readonly #reported = new Map<string, { used: number; cost: number }>();
  /** The context window every agent reported, by its path. */
  readonly #contexts = new Map<string, ContextUsage>();
  /** The agents whose turn waits for the user (A-15). */
  readonly #waiting = new Set<string>();
  /** When the session last had a running turn. */
  #runningSince: number | null = null;
  /** The time the session has been active, in milliseconds. */
  #activeTimeMs = 0;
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
    this.#limits = { ...limits };
    this.#now = now;
  }

  /**
   * The limits that are in force.
   *
   * @returns A copy of the limits.
   */
  get limits(): Limits {
    return { ...this.#limits };
  }

  /**
   * How many agents are executing a turn.
   *
   * @returns The number of running turns.
   */
  get runningCount(): number {
    return this.#running.size;
  }

  /**
   * The time the session has been active, in milliseconds.
   *
   * @returns The milliseconds the session was active.
   */
  get activeTimeMs(): number {
    return this.#activeTimeMs + this.#activeSince();
  }

  /**
   * Whether the session is waiting for the user to answer a pending item.
   *
   * @returns Whether at least one turn is blocked on a pending item.
   */
  get waitingCount(): number {
    return this.#waiting.size;
  }

  /**
   * The usage of the whole session.
   *
   * @returns The tokens and the money the session spent.
   */
  get totals(): UsageTotals {
    let tokens = 0;
    let cost = 0;
    let reported = false;
    for (const usage of this.#usage.values()) {
      tokens += usage.tokens;
      cost += usage.cost;
      reported = reported || usage.reported;
    }
    return { tokens, cost, reported };
  }

  /**
   * The usage of one agent.
   *
   * @param path - The canonical path of the agent.
   * @returns The usage of the agent.
   */
  usageOf(path: string): UsageTotals {
    return this.#usage.get(path) ?? { tokens: 0, cost: 0, reported: false };
  }

  /**
   * Changes the limits.
   *
   * @param changes - The limits to change.
   * @returns The limits that are in force afterwards.
   */
  setLimits(changes: Partial<Limits>): Limits {
    this.#limits = { ...this.#limits, ...changes };
    return this.limits;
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
    if (this.#running.size >= this.#limits.concurrency) return false;
    // The active time runs from the first turn that starts until the last one
    // that ends, and it stops while a turn waits for the user (A-15).
    if (this.#running.size === 0 && this.#waiting.size === 0) {
      this.#runningSince = this.#now();
    }
    this.#running.add(path);
    return true;
  }

  /**
   * Gives the concurrency slot of a turn back.
   *
   * @param path - The canonical path of the agent.
   */
  endTurn(path: string): void {
    if (!this.#running.delete(path)) return;
    this.#waiting.delete(path);
    if (this.#running.size > 0) return;
    if (this.#waiting.size === 0 && this.#runningSince !== null) {
      this.#activeTimeMs += this.#now() - this.#runningSince;
    }
    this.#runningSince = null;
  }

  /**
   * Stops the active time while a turn waits for the user (A-15).
   *
   * @param path - The canonical path of the waiting agent.
   */
  beginWait(path: string): void {
    if (this.#waiting.has(path)) return;
    if (this.#waiting.size === 0 && this.#running.size > 0) {
      if (this.#runningSince !== null) {
        this.#activeTimeMs += this.#now() - this.#runningSince;
      }
      this.#runningSince = null;
    }
    this.#waiting.add(path);
  }

  /**
   * Starts the active time again once the user answered (A-15).
   *
   * @param path - The canonical path of the agent that waited.
   */
  endWait(path: string): void {
    if (!this.#waiting.delete(path)) return;
    if (
      this.#waiting.size === 0 &&
      this.#running.size > 0 &&
      this.#runningSince === null
    ) {
      this.#runningSince = this.#now();
    }
  }

  /**
   * Adds the usage an agent reported.
   *
   * @param path - The canonical path of the agent.
   * @param tokens - The tokens the agent spent.
   * @param cost - The money the agent spent.
   */
  addUsage(path: string, tokens: number, cost: number): void {
    const known = this.usageOf(path);
    this.#usage.set(path, {
      tokens: known.tokens + tokens,
      cost: known.cost + cost,
      reported: true,
    });
  }

  /**
   * Records the cumulative usage an agent reported (FR-R-3).
   *
   * The reports of an agent are treated as cumulative snapshots: the delta
   * from the previous report is added to the totals. A report that decreases
   * means the agent started its counter afresh (a new process, for instance),
   * and is added whole, so that neither shape loses tokens.
   *
   * @param path - The canonical path of the agent.
   * @param usage - The usage the agent reported.
   */
  recordUsage(path: string, usage: ReportedUsage): void {
    const known = this.usageOf(path);
    const previous = this.#reported.get(path) ?? { used: 0, cost: 0 };
    const used = Math.max(0, usage.used);
    const usedDelta = used >= previous.used ? used - previous.used : used;
    const costValue = Math.max(0, usage.cost ?? 0);
    const costDelta =
      usage.cost === undefined
        ? 0
        : costValue >= previous.cost
          ? costValue - previous.cost
          : costValue;
    this.#usage.set(path, {
      tokens: known.tokens + usedDelta,
      cost: known.cost + costDelta,
      reported: true,
    });
    this.#reported.set(path, {
      used,
      cost: usage.cost === undefined ? previous.cost : costValue,
    });
    this.#contexts.set(path, { used, size: Math.max(0, usage.size) });
  }

  /**
   * The context window an agent last reported (FR-R-3).
   *
   * @param path - The canonical path of the agent.
   * @returns The context window, or null when the agent reported nothing.
   */
  contextOf(path: string): ContextUsage | null {
    return this.#contexts.get(path) ?? null;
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
    if (this.activeTimeMs >= this.#limits.activeTimeMs) return "active_time";
    const totals = this.totals;
    if (
      this.#limits.maxTokens !== undefined &&
      totals.tokens >= this.#limits.maxTokens
    ) {
      return "tokens";
    }
    if (
      this.#limits.maxCost !== undefined &&
      totals.cost >= this.#limits.maxCost
    ) {
      return "cost";
    }
    return null;
  }

  /**
   * Takes back the usage a previous daemon persisted (FR-R-3, FR-L-8).
   *
   * The numbers are the cumulative totals of the session, so they are set
   * rather than added. The last reports are restored with them, so that the
   * next cumulative report of an agent adds only its delta instead of its
   * whole total.
   *
   * @param report - The usage the snapshot carried.
   */
  restoreUsage(report: SessionUsageReport): void {
    for (const agent of report.agents) {
      this.#usage.set(agent.path, {
        tokens: agent.tokens,
        cost: agent.cost,
        reported: agent.reported,
      });
      this.#reported.set(agent.path, {
        used: agent.context?.used ?? 0,
        cost: agent.cost,
      });
      if (agent.context) this.#contexts.set(agent.path, { ...agent.context });
    }
  }

  /**
   * Takes back the active time a previous daemon persisted (FR-R-4, FR-L-8).
   *
   * @param milliseconds - The active time of the session in milliseconds.
   */
  restoreActiveTime(milliseconds: number): void {
    this.#activeTimeMs = Math.max(0, milliseconds);
  }

  /**
   * The time the session has been active, without the running turn.
   *
   * @returns The milliseconds the session was active before the last turn.
   */
  #activeSince(): number {
    if (this.#running.size === 0 || this.#waiting.size > 0) return 0;
    if (this.#runningSince === null) return 0;
    return this.#now() - this.#runningSince;
  }
}

/**
 * Reads the usage an agent reported (FR-R-3).
 *
 * The fields are read defensively: an agent that sends no numbers reports a
 * zero-size context rather than breaking the accounting.
 *
 * @param update - The usage update the agent sent.
 * @returns The usage in the shape the tracker takes.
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
