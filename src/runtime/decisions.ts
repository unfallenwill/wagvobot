/**
 * The pending items of a session (FR-P-5..FR-P-9).
 *
 * A pending item is something that needs the user: a permission request or a
 * question. While one is open the agent's turn is blocked, and the time the
 * agent spends waiting does not count towards the active time of the session
 * (A-15).
 *
 * A pending item has no timeout: it waits until the user answers (FR-P-9).
 *
 * The data of the queue is folded from the request and decision events
 * (`kernel/decisions.ts`); the callback that releases the blocked turn is not
 * state and stays here, because it cannot be written to the log.
 *
 * @file The pending items of a session.
 */
import type { PermissionMatcher, PermissionOptionView } from "./types.js";
import { systemClock } from "./port-defaults/index.js";
import type { Clock } from "./ports/clock.js";
import type { KernelEvent } from "./kernel/event.js";
import {
  addDecision,
  applyDecisionEvent,
  nextDecisionId,
  removeDecision,
  type DecisionsState,
  type PendingKind,
  type PendingOptions,
  type PendingStateItem,
} from "./kernel/decisions.js";

export type { PendingKind, PendingOptions };

/**
 * Works out which options the user is offered.
 *
 * @param options - The options the agent offered.
 * @param matchPermission - How the adapter recognises them.
 * @returns The two choices, or the agent's own options.
 */
export function pendingOptions(
  options: readonly PermissionOptionView[],
  matchPermission: PermissionMatcher,
): PendingOptions {
  const mapping = matchPermission(options);
  if (mapping === "unrecognised") {
    return { verbatim: [...options] };
  }
  const allowOnce = options.find(
    (option) => option.optionId === mapping.allowOnce,
  );
  const reject = options.find((option) => option.optionId === mapping.reject);
  return {
    ...(allowOnce ? { allowOnce } : {}),
    ...(reject ? { reject } : {}),
    verbatim: [],
  };
}

/**
 * The answer the user gave to a pending item.
 */
export interface PendingAnswer {
  /** The option the user chose, for a permission request. */
  readonly option?: string;
  /** The fields the user filled in, for a question. */
  readonly answer?: Record<string, unknown>;
}

/**
 * One thing that waits for the user.
 */
export interface PendingItem extends PendingStateItem {
  /** Settles when the user answers. */
  readonly settle: (answer: PendingAnswer) => void;
}

/**
 * The queue of the pending items of one session.
 */
export class DecisionQueue {
  /** The folded data of the queue. */
  readonly #state: DecisionsState = { items: new Map(), counter: 0 };
  /** The callbacks that release the blocked turns, by the number. */
  readonly #settlers = new Map<number, (answer: PendingAnswer) => void>();
  /** The clock the arrival time of an item comes from. */
  readonly #clock: Clock;

  /**
   * Builds an empty queue.
   *
   * @param clock - The clock the arrival time of an item comes from.
   */
  constructor(clock: Clock = systemClock) {
    this.#clock = clock;
  }

  /**
   * The data the queue folds.
   *
   * @returns The folded data the queue reads and writes.
   */
  get state(): DecisionsState {
    return this.#state;
  }

  /**
   * Puts an item into the queue.
   *
   * @param item - The item, without its number, its time and its callback.
   * @param settle - Called with the answer when the user answers the item.
   * @returns The item that was queued.
   */
  add(
    item: Omit<PendingItem, "id" | "at" | "settle">,
    settle: (answer: PendingAnswer) => void,
  ): PendingItem {
    return this.addWithId(nextDecisionId(this.#state), item, settle);
  }

  /**
   * Puts an item into the queue with the number its event carried.
   *
   * @param id - The number the item gets.
   * @param item - The item, without its number, its time and its callback.
   * @param settle - Called with the answer when the user answers the item.
   * @returns The item that was queued.
   */
  addWithId(
    id: number,
    item: Omit<PendingItem, "id" | "at" | "settle">,
    settle: (answer: PendingAnswer) => void,
  ): PendingItem {
    const at = this.#clock.timestamp();
    const queued: PendingItem = { ...item, id, at, settle };
    addDecision(this.#state, {
      id,
      sessionId: item.sessionId,
      agentPath: item.agentPath,
      kind: item.kind,
      title: item.title,
      description: item.description,
      context: item.context,
      ...(item.options === undefined ? {} : { options: item.options }),
      ...(item.fields === undefined ? {} : { fields: item.fields }),
      at,
      ...(item.rule === undefined ? {} : { rule: item.rule }),
    });
    this.#settlers.set(id, settle);
    return queued;
  }

  /**
   * The number the next item would get.
   *
   * @returns The number.
   */
  nextId(): number {
    return nextDecisionId(this.#state);
  }

  /**
   * How many items wait.
   *
   * @returns The number of items in the queue.
   */
  get size(): number {
    return this.#state.items.size;
  }

  /**
   * Looks an item up.
   *
   * @param id - The number of the item.
   * @returns The item, or null when there is none.
   */
  get(id: number): PendingItem | null {
    const item = this.#state.items.get(id);
    if (!item) return null;
    return this.#withSettler(item);
  }

  /**
   * The items that wait, in the order they arrived.
   *
   * @returns The items.
   */
  list(): PendingItem[] {
    return [...this.#state.items.values()].map((item) =>
      this.#withSettler(item),
    );
  }

  /**
   * Takes an item out of the queue, because it was answered.
   *
   * The callback settles the blocked turn; it writes the decision event before
   * the item is taken out, so the log names the change before the state makes
   * it (FR-K-3).
   *
   * @param id - The number of the item.
   * @param answer - The answer the user gave, when there is one.
   * @returns The item that was answered, or null when there was none.
   */
  answer(id: number, answer?: PendingAnswer): PendingItem | null {
    const item = this.#state.items.get(id);
    if (!item) return null;
    const settle = this.#settlers.get(id);
    if (answer) settle?.(answer);
    removeDecision(this.#state, id);
    this.#settlers.delete(id);
    return this.#withSettler(item);
  }

  /**
   * Takes every item out of the queue and settles it.
   *
   * A blocked turn is released with the answer it is given; a session that
   * stops answers with nothing, which the turn reads as a cancellation.
   *
   * @param answer - The answer every item is settled with.
   * @returns The items that were taken out.
   */
  answerAll(answer: PendingAnswer = {}): PendingItem[] {
    const taken = [...this.#state.items.values()];
    for (const item of taken) this.#settlers.get(item.id)?.(answer);
    for (const item of taken) {
      removeDecision(this.#state, item.id);
      this.#settlers.delete(item.id);
    }
    return taken.map((item) => this.#withSettler(item));
  }

  /**
   * Takes every item of an agent out of the queue.
   *
   * @param agentPath - The canonical path of the agent.
   * @returns The items that were taken out.
   */
  answerAllOf(agentPath: string): PendingItem[] {
    const taken: PendingItem[] = [];
    for (const item of this.#state.items.values()) {
      if (item.agentPath !== agentPath) continue;
      removeDecision(this.#state, item.id);
      this.#settlers.delete(item.id);
      taken.push(this.#withSettler(item));
    }
    return taken;
  }

  /**
   * Folds one decision event into the queue (FR-K-2, S-5).
   *
   * @param event - The event to read.
   */
  apply(event: KernelEvent): void {
    applyDecisionEvent(this.#state, event);
  }

  /**
   * Turns a folded item into the item the caller sees.
   *
   * @param item - The folded item.
   * @returns The item with its callback.
   */
  #withSettler(item: PendingStateItem): PendingItem {
    return {
      ...item,
      settle: this.#settlers.get(item.id) ?? (() => undefined),
    };
  }
}
