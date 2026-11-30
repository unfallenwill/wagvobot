/**
 * The reducer of a session (FR-K-2, S-5).
 *
 * `apply` folds one event into a state; `reduce` folds a whole log. The state
 * of a session is whatever the log makes it, and the live runtime and a
 * restart both reach it through these functions.
 *
 * The reducer is pure: it reads the events it is given, changes the state it
 * is given, and touches nothing else. Time comes from the events (A-31).
 *
 * The reducer folds only the event names this version writes. A log written
 * by an earlier version is not opened at all, so it is never folded (A-41).
 *
 * @file The reducer of a session.
 */
import { applyBoardEvent, emptyBoard, type BoardState } from "./board.js";
import {
  applyDecisionEvent,
  emptyDecisions,
  type DecisionsState,
} from "./decisions.js";
import { timeOf, type KernelEvent } from "./event.js";
import {
  applyMailEvent,
  emptyMailboxes,
  type MailboxesState,
} from "./mailbox.js";
import {
  applyUsageEvent,
  emptyUsage,
  restoreActiveTime,
  restoreUsage,
  setLimits,
  type KernelLimits,
  type UsageSnapshot,
  type UsageState,
} from "./limits.js";
import {
  applySessionEvent,
  emptySessionState,
  type SessionStateData,
} from "./session.js";
import { applyTreeEvent, emptyTree, type TreeState } from "./tree.js";

/**
 * The state of one session, as the log makes it.
 */
export interface KernelState {
  /** The agent tree. */
  readonly tree: TreeState;
  /** The message board. */
  readonly board: BoardState;
  /** The limits, the usage and the active time. */
  readonly usage: UsageState;
  /** The mailboxes. */
  readonly mailboxes: MailboxesState;
  /** The pending items. */
  readonly decisions: DecisionsState;
  /** The session metadata and limits. */
  readonly session: SessionStateData;
}

/**
 * Builds the empty state of a session.
 *
 * @param limits - The limits the session starts with.
 * @returns The state before any event.
 */
export function emptyKernelState(limits?: KernelLimits): KernelState {
  return {
    tree: emptyTree(),
    board: emptyBoard(),
    usage: emptyUsage(limits),
    mailboxes: emptyMailboxes(),
    decisions: emptyDecisions(),
    session: emptySessionState(limits),
  };
}

/**
 * Folds one event into the state.
 *
 * @param state - The state to change.
 * @param event - The event to read.
 * @param previousAt - When the event before this one was written, in
 *   milliseconds, when the caller knows it.
 */
export function apply(
  state: KernelState,
  event: KernelEvent,
  previousAt?: number,
): void {
  applyTreeEvent(state.tree, event, state.session.agentKind || "custom");
  applyBoardEvent(state.board, event);
  applyUsageEvent(state.usage, event, previousAt);
  applyMailEvent(state.mailboxes, event);
  applyDecisionEvent(state.decisions, event);
  applySessionEvent(state.session, event);
  if (event.type === "session.created" && event.data.limits) {
    setLimits(state.usage, event.data.limits as never);
  }
}

/**
 * Folds a whole log into the state.
 *
 * Each event is folded with the time of the one before it, which is what lets
 * a recovered `daemon.started` close the previous run's turns at the last
 * moment that run recorded.
 *
 * @param events - The events of the session, in order.
 * @returns The state the log makes.
 */
export function reduce(events: readonly KernelEvent[]): KernelState {
  const state = emptyKernelState();
  let previousAt: number | undefined;
  for (const event of events) {
    apply(state, event, previousAt);
    previousAt = timeOf(event);
  }
  return state;
}

/**
 * The projection a snapshot holds, as a log of before S-5 left it.
 */
export interface SnapshotSeed {
  /** The state the session was shown in. */
  readonly state?: string;
  /** The usage the snapshot carried. */
  readonly usage?: UsageSnapshot;
  /** The active time the snapshot carried, in milliseconds. */
  readonly activeTimeMs?: number;
}

/**
 * Seeds the state an older log did not record from the snapshot (FR-L-3).
 *
 * The snapshot is a cached projection of the state the log makes. A log
 * written before the accounting became part of the fold may carry no session
 * state, no usage and no turn boundary; for such a log the cached projection
 * is the only record, and it is taken as it stands.
 *
 * @param state - The folded state to seed.
 * @param events - The events of the session, in order.
 * @param snapshot - What the snapshot on disk holds.
 */
export function seedSnapshot(
  state: KernelState,
  events: readonly KernelEvent[],
  snapshot: SnapshotSeed,
): void {
  if (
    !events.some((event) => event.type === "session.state_changed") &&
    typeof snapshot.state === "string"
  ) {
    state.session.state = snapshot.state;
  }
  if (
    !events.some((event) => event.type === "agent.usage") &&
    snapshot.usage !== undefined
  ) {
    restoreUsage(state.usage, snapshot.usage);
  }
  if (
    !events.some((event) => event.type === "agent.turn_started") &&
    typeof snapshot.activeTimeMs === "number"
  ) {
    restoreActiveTime(state.usage, snapshot.activeTimeMs);
  }
}
