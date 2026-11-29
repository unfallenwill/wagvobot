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
 * @file The pending items of a session.
 */
import type { PermissionMatcher, PermissionOptionView } from "./types.js";
import { systemClock } from "./port-defaults/index.js";
import type { Clock } from "./ports/clock.js";

/**
 * What kind of thing waits for the user.
 */
export type PendingKind = "permission" | "question";

/**
 * The two choices a permission request offers (A-11).
 *
 * When the adapter cannot recognise which option is which, the agent's own
 * options are listed verbatim instead (FR-P-6).
 */
export interface PendingOptions {
  /** The option that allows the action once, when it is known. */
  readonly allowOnce?: PermissionOptionView;
  /** The option that refuses the action, when it is known. */
  readonly reject?: PermissionOptionView;
  /** The options as the agent offered them, when they cannot be recognised. */
  readonly verbatim: readonly PermissionOptionView[];
}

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
export interface PendingItem {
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
  /** Settles when the user answers. */
  readonly settle: (answer: PendingAnswer) => void;
}

/**
 * The queue of the pending items of one session.
 */
export class DecisionQueue {
  /** The items that wait, by their number. */
  readonly #items = new Map<number, PendingItem>();
  /** The number of the last item. */
  #counter = 0;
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
   * Puts an item into the queue.
   *
   * @param item - The item, without its number and its time.
   * @param settle - Called with the answer when the user answers the item.
   * @returns The item that was queued.
   */
  add(
    item: Omit<PendingItem, "id" | "at" | "settle">,
    settle: (answer: PendingAnswer) => void,
  ): PendingItem {
    this.#counter += 1;
    const queued: PendingItem = {
      ...item,
      id: this.#counter,
      at: this.#clock.timestamp(),
      settle,
    };
    this.#items.set(queued.id, queued);
    return queued;
  }

  /**
   * How many items wait.
   *
   * @returns The number of items in the queue.
   */
  get size(): number {
    return this.#items.size;
  }

  /**
   * Looks an item up.
   *
   * @param id - The number of the item.
   * @returns The item, or null when there is none.
   */
  get(id: number): PendingItem | null {
    return this.#items.get(id) ?? null;
  }

  /**
   * The items that wait, in the order they arrived.
   *
   * @returns The items.
   */
  list(): PendingItem[] {
    return [...this.#items.values()];
  }

  /**
   * Takes an item out of the queue, because it was answered.
   *
   * @param id - The number of the item.
   * @param answer - The answer the user gave, when there is one.
   * @returns The item that was answered, or null when there was none.
   */
  answer(id: number, answer?: PendingAnswer): PendingItem | null {
    const item = this.#items.get(id) ?? null;
    this.#items.delete(id);
    if (item && answer) item.settle(answer);
    return item;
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
    const taken = [...this.#items.values()];
    this.#items.clear();
    for (const item of taken) item.settle(answer);
    return taken;
  }

  /**
   * Takes every item of an agent out of the queue.
   *
   * @param agentPath - The canonical path of the agent.
   * @returns The items that were taken out.
   */
  answerAllOf(agentPath: string): PendingItem[] {
    const taken: PendingItem[] = [];
    for (const [id, item] of this.#items) {
      if (item.agentPath !== agentPath) continue;
      this.#items.delete(id);
      taken.push(item);
    }
    return taken;
  }
}
