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
 * An older log recorded some state in a form the current code no longer
 * writes: the unread mail of a graceful stop (`mailbox.unread`) and the
 * runtime summaries that were ordinary events of the `runtime` channel. The
 * reducer reads both, so a log written before S-5 still folds.
 *
 * @file The reducer of a session.
 */
import {
  applyBoardEvent,
  applyLegacySummary,
  emptyBoard,
  type BoardState,
} from "./board.js";
import {
  applyDecisionEvent,
  emptyDecisions,
  type DecisionsState,
} from "./decisions.js";
import type { KernelEvent } from "./event.js";
import {
  applyMailEvent,
  applyLegacyUnread,
  emptyMailboxes,
  type MailboxesState,
} from "./mailbox.js";
import {
  applyUsageEvent,
  emptyUsage,
  setLimits,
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
 * @returns The state before any event.
 */
export function emptyKernelState(): KernelState {
  return {
    tree: emptyTree(),
    board: emptyBoard(),
    usage: emptyUsage(),
    mailboxes: emptyMailboxes(),
    decisions: emptyDecisions(),
    session: emptySessionState(),
  };
}

/**
 * Folds one event into the state.
 *
 * @param state - The state to change.
 * @param event - The event to read.
 */
export function apply(state: KernelState, event: KernelEvent): void {
  applyTreeEvent(state.tree, event, state.session.agentKind || "custom");
  applyBoardEvent(state.board, event);
  applyUsageEvent(state.usage, event);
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
 * @param events - The events of the session, in order.
 * @returns The state the log makes.
 */
export function reduce(events: readonly KernelEvent[]): KernelState {
  const state = emptyKernelState();
  for (const event of events) apply(state, event);
  applyLegacySessions(state, events);
  return state;
}

/**
 * Folds the parts of an older log the current code no longer writes.
 *
 * @param state - The state to change.
 * @param events - The events of the session, in order.
 */
function applyLegacySessions(
  state: KernelState,
  events: readonly KernelEvent[],
): void {
  const postedRecipients = new Set<string>();
  for (const event of events) {
    if (event.type !== "mail.posted") continue;
    const recipient =
      typeof event.data.recipient === "string"
        ? event.data.recipient
        : event.agent;
    if (recipient !== undefined) postedRecipients.add(recipient);
  }
  for (const event of events) {
    if (event.agent !== undefined && !postedRecipients.has(event.agent)) {
      applyLegacyUnread(state.mailboxes, event);
    }
    applyLegacySummary(state.board, event);
  }
}
