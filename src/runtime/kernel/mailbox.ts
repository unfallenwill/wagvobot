/**
 * The pure fold of the mailboxes (FR-C-1..FR-C-3, FR-K-2, S-5).
 *
 * A piece of mail is on the log from the moment it is posted (`mail.posted`)
 * until its owner takes it (`mail.delivered`). The unread mail of a mailbox is
 * therefore the posted mail minus the delivered mail, which is what lets a
 * daemon that was killed without a chance to flush its state still find the
 * unread mail when it starts again. This is the one visible behaviour change
 * of S-5 (A-27).
 *
 * The older `mailbox.unread` event was written once at a graceful stop. The
 * reducer reads it only for a mailbox that has no `mail.posted` event, so a
 * log of the current code is folded from the per-piece records alone.
 *
 * @file The pure fold of the mailboxes.
 */
import type { KernelEvent } from "./event.js";

/**
 * The kinds of mail a mailbox holds (FR-C-1).
 */
export type MailKind =
  "task" | "message" | "turn_ended" | "direct_copy" | "board" | "reminder";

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
  /** The sequence number of the `mail.posted` event, when the fold knows it. */
  readonly seq?: number;
  /** Why the mail was sent, when the posting event carries it. */
  readonly reason?: string;
  /**
   * Whether the mail was already handed over as the text of an input.
   *
   * Such a piece is still unread, because the runtime did not take it out of
   * the mailbox with `mail.delivered`; it must not wake the agent a second
   * time and must not ride on a later input.
   */
  prompted?: boolean;
  /** Whether the mail was read. */
  read: boolean;
}

/** The mailbox of one agent. */
export interface MailboxState {
  /** The mail that has not been read. */
  readonly unread: MailItem[];
  /** The number of the last piece of mail. */
  counter: number;
}

/**
 * The mailboxes of a session, by the canonical path of the owner.
 */
export type MailboxesState = Map<string, MailboxState>;

/**
 * Builds an empty set of mailboxes.
 *
 * @returns The empty state.
 */
export function emptyMailboxes(): MailboxesState {
  return new Map();
}

/**
 * The mailbox of an agent, created when it is not there yet.
 *
 * @param state - The mailboxes to read.
 * @param path - The canonical path of the owner.
 * @returns The mailbox of the agent.
 */
export function mailboxOf(state: MailboxesState, path: string): MailboxState {
  const known = state.get(path);
  if (known) return known;
  const created: MailboxState = { unread: [], counter: 0 };
  state.set(path, created);
  return created;
}

/**
 * Puts a piece of mail into a mailbox.
 *
 * @param state - The mailboxes to change.
 * @param path - The canonical path of the owner.
 * @param item - The piece of mail.
 */
export function receiveMail(
  state: MailboxesState,
  path: string,
  item: MailItem,
): void {
  const mailbox = mailboxOf(state, path);
  mailbox.counter = Math.max(mailbox.counter, item.id);
  mailbox.unread.push({ ...item, read: false });
}

/**
 * Takes the pieces of mail with the given numbers out of a mailbox.
 *
 * @param state - The mailboxes to change.
 * @param path - The canonical path of the owner.
 * @param ids - The numbers of the pieces of mail that were taken.
 */
export function deliverMail(
  state: MailboxesState,
  path: string,
  ids: readonly number[],
): void {
  const mailbox = state.get(path);
  if (!mailbox) return;
  const taken = new Set(ids);
  const kept = mailbox.unread.filter((item) => !taken.has(item.id));
  mailbox.unread.splice(0, mailbox.unread.length, ...kept);
}

/**
 * Reads the kind of a piece of mail, when it is one the runtime knows.
 *
 * @param value - What the event carries.
 * @returns The kind, or null when it is not a known kind.
 */
function kindOf(value: unknown): MailKind | null {
  return value === "task" ||
    value === "message" ||
    value === "turn_ended" ||
    value === "direct_copy" ||
    value === "board" ||
    value === "reminder"
    ? value
    : null;
}

/**
 * Folds one mail event into the state.
 *
 * @param state - The mailboxes to change.
 * @param event - The event to read.
 * @returns Whether the event was a mail event.
 */
export function applyMailEvent(
  state: MailboxesState,
  event: KernelEvent,
): boolean {
  if (event.type === "mail.posted") {
    applyPosted(state, event);
    return true;
  }
  if (event.type === "mail.delivered") {
    applyDelivered(state, event);
    return true;
  }
  if (event.type === "agent.prompt.sent") {
    applyPrompted(state, event);
    return true;
  }
  return false;
}

/**
 * Marks the mail an input already carried as prompted.
 *
 * The runtime leaves such a piece unread, because it was not taken with
 * `mail.delivered`; the mark keeps it from waking the agent again or riding on
 * a later input.
 *
 * @param state - The mailboxes to change.
 * @param event - The input event.
 */
function applyPrompted(state: MailboxesState, event: KernelEvent): void {
  if (event.agent === undefined) return;
  const mailbox = state.get(event.agent);
  if (!mailbox) return;
  markPrompted(mailbox, event.data.mail);
}

/**
 * Marks the mail of one mailbox that an input already carried.
 *
 * @param mailbox - The mailbox to change.
 * @param ids - The mail numbers the input carried.
 */
function markPrompted(mailbox: MailboxState, ids: unknown): void {
  if (!Array.isArray(ids)) return;
  const carried = new Set(
    ids.filter(
      (id): id is number => typeof id === "number" && Number.isInteger(id),
    ),
  );
  if (carried.size === 0) return;
  for (const item of mailbox.unread) {
    if (carried.has(item.id)) item.prompted = true;
  }
}

/**
 * Folds a posted piece of mail into one mailbox.
 *
 * The event may carry the number the mailbox gave the piece; when it does not
 * (a log of before S-5), the next number of the mailbox is used, which is the
 * order the pieces arrived in.
 *
 * @param mailbox - The mailbox to change.
 * @param event - The event to read.
 */
export function receivePostedMail(
  mailbox: MailboxState,
  event: KernelEvent,
): void {
  const kind = kindOf(event.data.kind);
  if (kind === null) return;
  const carried = event.data.id;
  const id =
    typeof carried === "number" && Number.isInteger(carried) && carried > 0
      ? carried
      : mailbox.counter + 1;
  mailbox.counter = Math.max(mailbox.counter, id);
  mailbox.unread.push({
    id,
    kind,
    payload: event.data.payload,
    at: event.ts,
    atBoundary: event.data.atBoundary === true,
    wakes: event.data.wakes === true,
    seq: event.seq,
    ...(typeof event.data.reason === "string"
      ? { reason: event.data.reason }
      : {}),
    read: false,
  });
}

/**
 * Folds the delivery of mail into one mailbox.
 *
 * @param mailbox - The mailbox to change.
 * @param event - The event to read.
 */
export function takeDeliveredMail(
  mailbox: MailboxState,
  event: KernelEvent,
): void {
  const mail = event.data.mail;
  if (!Array.isArray(mail)) return;
  const taken = new Set<number>();
  for (const entry of mail) {
    if (typeof entry !== "object" || entry === null) continue;
    const id = (entry as { id?: unknown }).id;
    if (typeof id === "number") taken.add(id);
  }
  const kept = mailbox.unread.filter((item) => !taken.has(item.id));
  mailbox.unread.splice(0, mailbox.unread.length, ...kept);
}

/**
 * Folds one mail event into one mailbox.
 *
 * @param mailbox - The mailbox to change.
 * @param event - The event to read.
 * @returns Whether the event was a mail event.
 */
export function applyMailboxEvent(
  mailbox: MailboxState,
  event: KernelEvent,
): boolean {
  if (event.type === "mail.posted") {
    receivePostedMail(mailbox, event);
    return true;
  }
  if (event.type === "mail.delivered") {
    takeDeliveredMail(mailbox, event);
    return true;
  }
  if (event.type === "agent.prompt.sent") {
    markPrompted(mailbox, event.data.mail);
    return true;
  }
  return false;
}

/**
 * Folds a posted piece of mail into its mailbox.
 *
 * @param state - The mailboxes to change.
 * @param event - The event to read.
 */
function applyPosted(state: MailboxesState, event: KernelEvent): void {
  const recipient =
    typeof event.data.recipient === "string"
      ? event.data.recipient
      : event.agent;
  if (recipient === undefined) return;
  receivePostedMail(mailboxOf(state, recipient), event);
}

/**
 * Folds the delivery of mail into the mailbox it left.
 *
 * @param state - The mailboxes to change.
 * @param event - The event to read.
 */
function applyDelivered(state: MailboxesState, event: KernelEvent): void {
  const recipient =
    typeof event.data.recipient === "string"
      ? event.data.recipient
      : event.agent;
  if (recipient === undefined) return;
  const mailbox = state.get(recipient);
  if (!mailbox) return;
  takeDeliveredMail(mailbox, event);
}

/**
 * Folds one legacy `mailbox.unread` event into a mailbox.
 *
 * The recovery of a log of before S-5 reads these; a log that records its mail
 * per piece has no need of them, and the reducer skips them for the mailbox
 * that has at least one `mail.posted` event.
 *
 * @param state - The mailboxes to change.
 * @param event - The event to read.
 */
export function applyLegacyUnread(
  state: MailboxesState,
  event: KernelEvent,
): void {
  if (event.type !== "mailbox.unread" || event.agent === undefined) return;
  const kind = kindOf(event.data.kind);
  if (kind === null) return;
  receiveMail(state, event.agent, {
    id: typeof event.data.id === "number" ? event.data.id : 0,
    kind,
    payload: event.data.payload,
    at: typeof event.data.at === "string" ? event.data.at : "",
    atBoundary: false,
    wakes: false,
    read: false,
  });
}
