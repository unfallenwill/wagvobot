/**
 * The mailboxes of the agents and the rules that decide how a mail is
 * delivered (FR-C-1, FR-C-2, FR-C-3).
 *
 * The six kinds of mail and their rules are data, not six near-identical
 * branches. Every kind waits for the next message boundary while the agent is
 * busy; a task and a turn-ended notification wake an idle agent, the other
 * four do not.
 *
 * The mailbox itself is a fold of the mail events (`kernel/mailbox.ts`): the
 * live runtime and a restart add and take the same pieces through the same
 * functions. A caller that puts a piece of mail in without an event (a test,
 * or a value restored from an older log) still can.
 *
 * @file The mailboxes of the agents and the delivery rules.
 */
import { systemClock } from "./port-defaults/index.js";
import type { Clock } from "./ports/clock.js";
import {
  type MailItem,
  type MailboxState,
  type MailKind,
} from "./kernel/mailbox.js";

export type { MailItem, MailKind };

/**
 * How one kind of mail is delivered (FR-C-2).
 */
export interface MailRule {
  /** What the rule is called, for the interface and the events. */
  readonly label: string;
  /** Whether the mail wakes an agent that is idle. */
  readonly wakesWhenIdle: boolean;
}

/**
 * The delivery rule of every kind of mail (FR-C-2).
 *
 * | Mail                          | The other side runs | The other side is idle |
 * | ----------------------------- | ------------------- | ---------------------- |
 * | task                          | next boundary       | wakes it               |
 * | send_message message          | next boundary       | does not wake it       |
 * | child turn-ended notification | next boundary       | wakes it               |
 * | copy of a direct message      | next boundary       | does not wake it       |
 * | board notification            | next boundary       | does not wake it       |
 * | runtime reminder              | next boundary       | does not wake it       |
 */
export const MAIL_RULES: Readonly<Record<MailKind, MailRule>> = {
  task: { label: "task", wakesWhenIdle: true },
  message: { label: "send_message message", wakesWhenIdle: false },
  turn_ended: { label: "child turn-ended notification", wakesWhenIdle: true },
  direct_copy: {
    label: "copy of a direct message",
    wakesWhenIdle: false,
  },
  board: { label: "board notification", wakesWhenIdle: false },
  reminder: { label: "runtime reminder", wakesWhenIdle: false },
};

/**
 * A wait for the next piece of mail.
 */
export interface MailArrival {
  /** Settles when mail arrives, or at once when there already is some. */
  readonly promise: Promise<void>;
  /** Stops the wait without waiting for mail. */
  cancel(): void;
}

/**
 * The mail of a mailbox as callers outside the kernel read it.
 */
export interface MailboxViewState {
  /** The mail that has not been read. */
  readonly unread: readonly Readonly<MailItem>[];
  /** The number of the last piece of mail. */
  readonly counter: number;
}

/**
 * The mailbox of one agent.
 */
export class Mailbox {
  /** The canonical path of the owner. */
  readonly path: string;
  /** The folded state of the mailbox. */
  readonly #state: MailboxState;
  /** The waits for the next piece of mail. */
  readonly #waiters = new Set<() => void>();

  /**
   * Builds a view of a mailbox.
   *
   * @param path - The canonical path of the owner.
   * @param _clock - Kept for the callers of the old mailbox; time now comes
   *   from the events.
   * @param state - The kernel state to read; a fresh one by default.
   */
  constructor(
    path: string,
    _clock: Clock = systemClock,
    state: MailboxState = { unread: [], counter: 0 },
  ) {
    this.path = path;
    this.#state = state;
  }

  /**
   * The state the mailbox folds, for reading only.
   *
   * @returns The folded data the mailbox reads.
   */
  get state(): MailboxViewState {
    return this.#state;
  }

  /**
   * How many pieces of mail have not been read.
   *
   * A piece an input already carried stays unread, because the runtime did not
   * take it out with `mail.delivered`; it counts here.
   *
   * @returns The number of pieces of mail waiting.
   */
  get unreadCount(): number {
    return this.#state.unread.length;
  }

  /**
   * The mail that is new to the owner.
   *
   * The pieces an earlier input already carried are left out: the owner has
   * read them, even though they are still unread in the mailbox.
   *
   * @returns The pieces that arrived and were not handed over yet.
   */
  pending(): MailItem[] {
    return this.#state.unread.filter((item) => item.prompted !== true);
  }

  /**
   * How many pieces of mail are new to the owner.
   *
   * @returns The number of pieces that were not handed over yet.
   */
  get pendingCount(): number {
    return this.pending().length;
  }

  /**
   * Waits for the next piece of mail.
   *
   * The wait settles as soon as new mail is put into the mailbox, so a caller
   * does not have to poll. It settles at once when there already is new mail;
   * mail an input already carried does not settle it.
   *
   * @returns The wait, with the way to stop it.
   */
  waitForArrival(): MailArrival {
    if (this.pendingCount > 0) {
      return { promise: Promise.resolve(), cancel: () => undefined };
    }
    let settle!: () => void;
    const promise = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const waiter = (): void => settle();
    this.#waiters.add(waiter);
    return {
      promise,
      cancel: () => {
        this.#waiters.delete(waiter);
      },
    };
  }

  /**
   * Wakes every wait that is still waiting, when there is new mail.
   *
   * A mailbox that only holds mail an input already carried wakes nobody: the
   * owner has seen those pieces already.
   */
  notify(): void {
    if (this.pendingCount === 0) return;
    const waiters = [...this.#waiters];
    this.#waiters.clear();
    for (const waiter of waiters) waiter();
  }

  /**
   * The mail that has not been read, without taking it.
   *
   * @returns The pieces of mail.
   */
  peek(): MailItem[] {
    return [...this.#state.unread];
  }
}
