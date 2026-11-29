/**
 * The pure fold of the pending decisions (FR-P-5..FR-P-9, FR-K-2, S-5).
 *
 * A piece of the queue is the data the user sees; the callback that releases
 * the blocked turn is not state and never enters the log. The queue is
 * therefore rebuilt from the request event that queued it and the decision
 * event that took it out.
 *
 * Only a request that actually waited is in the queue. The request event names
 * that, and the number the queue gave it, so the fold can tell a queued
 * request from one the rules approved at once.
 *
 * When the daemon starts again the requests of the previous run no longer wait
 * for anyone: the recovery writes a decision for each of them with
 * `decidedBy: "runtime"` and the reason of the invalidation, and the fold then
 * shows an empty queue (S-5).
 *
 * @file The pure fold of the pending decisions.
 */
import type { KernelEvent } from "./event.js";

/**
 * What kind of thing waits for the user.
 */
export type PendingKind = "permission" | "question";

/**
 * The two choices a permission request offers (A-11).
 */
export interface PendingOptions {
  /** The option that allows the action once, when it is known. */
  readonly allowOnce?: { optionId: string; name: string; kind: string };
  /** The option that refuses the action, when it is known. */
  readonly reject?: { optionId: string; name: string; kind: string };
  /** The options as the agent offered them, when they cannot be recognised. */
  readonly verbatim: readonly {
    optionId: string;
    name: string;
    kind: string;
  }[];
}

/**
 * One thing that waits for the user, without the callback that releases it.
 */
export interface PendingStateItem {
  /** The number of the item within the queue. */
  readonly id: number;
  /** The session the item belongs to. */
  readonly sessionId: string;
  /** The agent the item came from. */
  readonly agentPath: string;
  /** What kind of thing it is. */
  readonly kind: PendingKind;
  /** The title the user sees. */
  readonly title: string;
  /** What the item is about. */
  readonly description: string;
  /** The context the agent attached. */
  readonly context: unknown;
  /** The choices of a permission request. */
  readonly options?: PendingOptions;
  /** The fields to fill in, for a question. */
  readonly fields?: unknown;
  /** When the item arrived. */
  readonly at: string;
  /** The rule that matched, for the event log (FR-P-8). */
  readonly rule?: string;
}

/**
 * The queue of pending items of one session.
 */
export interface DecisionsState {
  /** The items that wait, by their number. */
  readonly items: Map<number, PendingStateItem>;
  /** The number of the last item. */
  counter: number;
}

/**
 * Builds an empty queue.
 *
 * @returns The state of an empty queue.
 */
export function emptyDecisions(): DecisionsState {
  return { items: new Map(), counter: 0 };
}

/**
 * The counter a queue reads its next number from.
 */
export interface DecisionCounter {
  /** The number of the last item. */
  readonly counter: number;
}

/**
 * The number the next queued item would get.
 *
 * @param state - The queue to read.
 * @returns The number.
 */
export function nextDecisionId(state: DecisionCounter): number {
  return state.counter + 1;
}

/**
 * Puts an item into the queue with the number the request event carried.
 *
 * @param state - The queue to change.
 * @param item - The item to add.
 */
export function addDecision(
  state: DecisionsState,
  item: PendingStateItem,
): void {
  state.counter = Math.max(state.counter, item.id);
  state.items.set(item.id, item);
}

/**
 * Takes an item out of the queue because it was decided.
 *
 * @param state - The queue to change.
 * @param id - The number of the item.
 * @returns The item that was taken out, or null when there was none.
 */
export function removeDecision(
  state: DecisionsState,
  id: number,
): PendingStateItem | null {
  const item = state.items.get(id) ?? null;
  state.items.delete(id);
  return item;
}

/**
 * Folds one decision event into the state.
 *
 * @param state - The queue to change.
 * @param event - The event to read.
 * @returns Whether the event was a decision event.
 */
export function applyDecisionEvent(
  state: DecisionsState,
  event: KernelEvent,
): boolean {
  if (
    event.type === "permission.requested" ||
    event.type === "question.requested"
  ) {
    applyRequest(state, event);
    return true;
  }
  if (
    event.type === "permission.decided" ||
    event.type === "question.decided"
  ) {
    const id = event.data.requestId;
    if (typeof id === "number") removeDecision(state, id);
    return true;
  }
  return false;
}

/**
 * Folds a request into the queue when it actually waited.
 *
 * A request that the rules approved at once carries no `pending` flag and
 * never entered the queue; a log of before S-5 carries no flag either and is
 * left out, because the queue was never part of it.
 *
 * @param state - The queue to change.
 * @param event - What the agent asked for, and whether it waited.
 */
function applyRequest(state: DecisionsState, event: KernelEvent): void {
  if (event.agent === undefined || event.data.pending !== true) return;
  const id = event.data.pendingId;
  if (typeof id !== "number" || !Number.isInteger(id)) return;
  addDecision(state, pendingItemOf(event, event.agent, id));
}

/**
 * Builds the queued item a request event describes.
 *
 * @param event - The request that waited.
 * @param agentPath - The agent that asked.
 * @param id - The number the request event gave the queue.
 * @returns The item the queue holds.
 */
function pendingItemOf(
  event: KernelEvent,
  agentPath: string,
  id: number,
): PendingStateItem {
  const permission = event.type === "permission.requested";
  const title = requestTitle(event);
  return {
    id,
    sessionId:
      typeof event.data.sessionId === "string" ? event.data.sessionId : "",
    agentPath,
    kind: permission ? "permission" : "question",
    title,
    description: requestDescription(event, agentPath, title),
    context: event.data.context,
    ...(permission && event.data.options !== undefined
      ? { options: event.data.options as PendingOptions }
      : {}),
    ...(!permission && event.data.fields !== undefined
      ? { fields: event.data.fields }
      : {}),
    at: event.ts,
    ...(typeof event.data.rule === "string" ? { rule: event.data.rule } : {}),
  };
}

/**
 * The title the user sees for a request.
 *
 * @param event - The request that waited.
 * @returns The title, or the title a question without a message gets.
 */
function requestTitle(event: KernelEvent): string {
  if (typeof event.data.title === "string") return event.data.title;
  if (typeof event.data.message === "string" && event.data.message.length > 0) {
    return event.data.message;
  }
  return "The agent asked a question.";
}

/**
 * The sentence the user sees under the title.
 *
 * @param event - The request that waited.
 * @param agentPath - The agent that asked.
 * @param title - What the user sees first.
 * @returns The sentence.
 */
function requestDescription(
  event: KernelEvent,
  agentPath: string,
  title: string,
): string {
  return typeof event.data.description === "string"
    ? event.data.description
    : `The agent ${agentPath} asks: ${title}`;
}
