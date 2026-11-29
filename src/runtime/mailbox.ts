/**
 * The mailboxes of the agents and the rules that decide how a mail is
 * delivered (FR-C-1, FR-C-2, FR-C-3).
 *
 * The six kinds of mail and their rules are data, not six near-identical
 * branches. Every kind waits for the next message boundary while the agent is
 * busy; a task and a turn-ended notification wake an idle agent, the other
 * four do not.
 *
 * @file The mailboxes of the agents and the delivery rules.
 */
import { systemClock } from "./port-defaults/index.js";
import type { Clock } from "./ports/clock.js";

/**
 * The kinds of mail a mailbox holds (FR-C-1).
 */
export type MailKind =
  "task" | "message" | "turn_ended" | "direct_copy" | "board" | "reminder";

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
 * One piece of mail.
 */
export interface MailItem {
  /** The number of the piece of mail within the mailbox. */
  readonly id: number;
  /** The kind of the mail. */
  readonly kind: MailKind;
  /** What the mail carries. */
  readonly payload: unknown;
  /** When the mail arrived. */
  readonly at: string;
  /** Whether the mail waits for the next message boundary. */
  readonly atBoundary: boolean;
  /** Whether the mail wakes an idle agent. */
  readonly wakes: boolean;
  /** Whether the mail was read. */
  read: boolean;
}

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
 * The mailbox of one agent.
 */
export class Mailbox {
  /** The canonical path of the owner. */
  readonly path: string;
  /** The mail that has not been read. */
  readonly #unread: MailItem[] = [];
  /** The number of the last piece of mail. */
  #counter = 0;
  /** The waits for the next piece of mail. */
  readonly #waiters = new Set<() => void>();
  /** The clock the arrival time of a piece of mail comes from. */
  readonly #clock: Clock;

  /**
   * Builds the mailbox of an agent.
   *
   * @param path - The canonical path of the owner.
   * @param clock - The clock the arrival time of a piece of mail comes from.
   */
  constructor(path: string, clock: Clock = systemClock) {
    this.path = path;
    this.#clock = clock;
  }

  /**
   * How many pieces of mail have not been read.
   *
   * @returns The number of pieces of mail waiting.
   */
  get unreadCount(): number {
    return this.#unread.length;
  }

  /**
   * Puts a piece of mail into the mailbox.
   *
   * @param kind - The kind of the mail.
   * @param payload - What the mail carries.
   * @param recipientBusy - Whether the owner is executing a turn.
   * @returns The piece of mail that was put in.
   */
  post(kind: MailKind, payload: unknown, recipientBusy: boolean): MailItem {
    this.#counter += 1;
    const rule = MAIL_RULES[kind];
    const item: MailItem = {
      id: this.#counter,
      kind,
      payload,
      at: this.#clock.timestamp(),
      atBoundary: recipientBusy,
      wakes: !recipientBusy && rule.wakesWhenIdle,
      read: false,
    };
    this.#unread.push(item);
    this.#notifyArrival();
    return item;
  }

  /**
   * Waits for the next piece of mail.
   *
   * The wait settles as soon as mail is put into the mailbox, so a caller
   * does not have to poll. It settles at once when there already is unread
   * mail.
   *
   * @returns The wait, with the way to stop it.
   */
  waitForArrival(): MailArrival {
    if (this.#unread.length > 0) {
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
   * Wakes every wait that is still waiting.
   */
  #notifyArrival(): void {
    const waiters = [...this.#waiters];
    this.#waiters.clear();
    for (const waiter of waiters) waiter();
  }

  /**
   * Takes the mail that has not been read and marks it as read.
   *
   * @returns The pieces of mail, in the order they arrived.
   */
  drain(): MailItem[] {
    const items = this.#unread.splice(0, this.#unread.length);
    for (const item of items) item.read = true;
    return items;
  }

  /**
   * The mail that has not been read, without taking it.
   *
   * @returns The pieces of mail.
   */
  peek(): MailItem[] {
    return [...this.#unread];
  }

  /**
   * Puts pieces of mail back, so that they survive a restart (FR-C-3).
   *
   * @param items - The pieces of mail to restore.
   */
  restore(items: readonly MailItem[]): void {
    for (const item of items) {
      this.#counter = Math.max(this.#counter, item.id);
      this.#unread.push({ ...item, read: false });
    }
    if (items.length > 0) this.#notifyArrival();
  }
}
