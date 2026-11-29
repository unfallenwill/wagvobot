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
import {
  emptyDecisions,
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
 * The folded data of a queue, as callers outside the kernel read it.
 */
export interface DecisionsView {
  /** The items that wait, by their number. */
  readonly items: ReadonlyMap<number, PendingStateItem>;
  /** The number of the last item. */
  readonly counter: number;
}

/**
 * The queue of the pending items of one session.
 */
export class DecisionQueue {
  /** The folded data of the queue. */
  readonly #state: DecisionsState;
  /** The callbacks that release the blocked turns, by the number. */
  readonly #settlers = new Map<number, (answer: PendingAnswer) => void>();

  /**
   * Builds a view of a queue.
   *
   * @param _clock - Kept for the callers of the old queue; time now comes
   *   from the events.
   * @param state - The kernel state to read; a fresh one by default.
   */
  constructor(
    _clock: Clock = systemClock,
    state: DecisionsState = emptyDecisions(),
  ) {
    this.#state = state;
  }

  /**
   * The data the queue folds, for reading only.
   *
   * @returns The folded data the queue reads.
   */
  get state(): DecisionsView {
    return this.#state;
  }

  /**
   * Holds the callback that releases a turn blocked on an item.
   *
   * The callback is not state and never enters the log; the item itself is
   * already in the folded queue because its request event was applied.
   *
   * @param id - The number the request event gave the item.
   * @param settle - Called with the answer when the user answers the item.
   */
  hold(id: number, settle: (answer: PendingAnswer) => void): void {
    this.#settlers.set(id, settle);
  }

  /**
   * Takes the callback of an item, so that it settles only once.
   *
   * @param id - The number of the item.
   * @returns The callback, or undefined when the item has none.
   */
  takeSettler(id: number): ((answer: PendingAnswer) => void) | undefined {
    const settle = this.#settlers.get(id);
    if (settle !== undefined) this.#settlers.delete(id);
    return settle;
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
