/**
 * How the runtime puts mail into the input of an agent (FR-K-10, S-9).
 *
 * A woken agent receives the reason it was woken and every piece of mail it
 * has not been given yet: who sent it, what kind it is and what it carries.
 * The same description is what `wait_agent` returns as its text, so an agent
 * that waited and an agent that was woken see the same content.
 *
 * The opening line of a woken input comes from the profile (`prompts.wakeUp`);
 * the default profile keeps the sentence the runtime used before the profile
 * existed.
 *
 * @file The text of delivered mail.
 */
import { truncateText } from "./events.js";
import type { MailItem, MailKind } from "./kernel/mailbox.js";
import type { TurnEndedHandoff } from "./kernel/policy.js";
import { MAIL_RULES } from "./mailbox.js";
import { wakeUpText, type Profile } from "./profile.js";

/**
 * The label of a kind of mail, as the rules table names it.
 *
 * @param kind - The kind whose label is wanted.
 * @returns The name the rules table gives it.
 */
function kindLabel(kind: MailKind): string {
  return MAIL_RULES[kind].label;
}

/**
 * Reads a string field out of an unknown payload.
 *
 * @param payload - What the mail carries.
 * @param key - The field to read.
 * @returns The string, or undefined when the field is not one.
 */
function payloadText(payload: unknown, key: string): string | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const value = (payload as Record<string, unknown>)[key];
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  return undefined;
}

/**
 * Reads the worktree handoff out of a turn-ended payload.
 *
 * @param payload - What the mail carries.
 * @returns The branch, the path and the changed files, when there is a handoff.
 */
function handoffOf(payload: unknown): TurnEndedHandoff | null {
  if (typeof payload !== "object" || payload === null) return null;
  const handoff = (payload as Record<string, unknown>).worktree;
  if (typeof handoff !== "object" || handoff === null) return null;
  const record = handoff as Record<string, unknown>;
  const branch = typeof record.branch === "string" ? record.branch : "";
  const path = typeof record.path === "string" ? record.path : "";
  const files = Array.isArray(record.files)
    ? record.files.filter((file): file is string => typeof file === "string")
    : [];
  return { branch, path, files };
}

/**
 * Who sent a piece of mail.
 *
 * @param item - The piece whose sender is wanted.
 * @returns The sender, or "the runtime" when the mail names none.
 */
export function mailSender(item: MailItem): string {
  return (
    payloadText(item.payload, "from") ??
    payloadText(item.payload, "author") ??
    "the runtime"
  );
}

/**
 * What a piece of mail carries, as readable text.
 *
 * @param item - The piece whose content is rendered.
 * @returns What the piece says.
 */
export function mailContent(item: MailItem): string {
  switch (item.kind) {
    case "turn_ended":
      return turnEndedContent(item.payload);
    case "direct_copy":
      return directCopyContent(item.payload);
    case "board":
      return boardContent(item.payload);
    default:
      return plainContent(item.payload);
  }
}

/**
 * What a finished turn carries.
 *
 * @param payload - What the end recorded.
 * @returns The description of the end.
 */
function turnEndedContent(payload: unknown): string {
  const agent = payloadText(payload, "agent") ?? "a child";
  const status = payloadText(payload, "status") ?? "unknown";
  const parts = [`The agent ${agent} ended its turn: ${status}.`];
  const handoff = handoffOf(payload);
  if (handoff) parts.push(handoffText(handoff));
  const lastMessage = payloadText(payload, "lastMessage");
  if (lastMessage !== undefined) parts.push(`Last message: ${lastMessage}`);
  return parts.join(" ");
}

/**
 * What a worktree handoff says.
 *
 * @param handoff - What the worktree handed over.
 * @returns The sentence about the worktree.
 */
function handoffText(handoff: TurnEndedHandoff): string {
  const files =
    handoff.files.length === 0
      ? "no changed files"
      : `${handoff.files.length} changed file(s): ${handoff.files.join(", ")}`;
  return `It worked in the worktree ${handoff.path} on branch ${handoff.branch} (${files}).`;
}

/**
 * What a copy of a direct message carries.
 *
 * @param payload - What the copy recorded.
 * @returns The description of the copy.
 */
function directCopyContent(payload: unknown): string {
  const to = payloadText(payload, "to") ?? "another agent";
  const text = payloadText(payload, "text") ?? "";
  return `A copy of a direct message to ${to}: ${text}`;
}

/**
 * What a message-board notification carries.
 *
 * @param payload - What the notice recorded.
 * @returns The description of the notification.
 */
function boardContent(payload: unknown): string {
  const channel = payloadText(payload, "channel") ?? "a channel";
  const thread = payloadText(payload, "thread");
  const post = payloadText(payload, "post");
  const preview = payloadText(payload, "preview") ?? "";
  const where =
    thread === undefined
      ? channel
      : `${channel} thread ${thread}${post === undefined ? "" : ` post ${post}`}`;
  return `A message-board notification in ${where}: ${preview}`;
}

/**
 * What the mail of any other kind carries.
 *
 * @param payload - The payload of the piece.
 * @returns Its text, or the payload itself as JSON.
 */
function plainContent(payload: unknown): string {
  const text = payloadText(payload, "text");
  if (text !== undefined) return text;
  return payload === undefined ? "" : JSON.stringify(payload);
}

/**
 * One piece of mail as a line of text.
 *
 * @param item - The piece to turn into one line.
 * @returns The line, with the sender, the kind and the content.
 */
export function formatMailLine(item: MailItem): string {
  return `- ${kindLabel(item.kind)} from ${mailSender(item)}: ${mailContent(item)}`;
}

/**
 * Every piece of mail as the lines of an input.
 *
 * @param items - The mail to describe.
 * @returns The lines, each on its own.
 */
export function pendingMailText(items: readonly MailItem[]): string {
  return `Undelivered mail:\n${items.map(formatMailLine).join("\n")}`;
}

/**
 * The input of an agent woken by mail (FR-K-10.1, FR-K-10.2).
 *
 * The opening paragraph is the profile's; the reason names the mail that
 * woke the agent; the rest is every undelivered piece.
 *
 * @param profile - The experiment profile.
 * @param items - The undelivered mail.
 * @param trigger - The piece of mail that woke the agent.
 * @returns The text handed to the agent.
 */
export function wakeInputText(
  profile: Profile,
  items: readonly MailItem[],
  trigger: MailItem,
): string {
  const reason = trigger.reason ?? kindLabel(trigger.kind);
  return `${wakeUpText(profile)}\n\nWake reason: ${reason}.\n\n${pendingMailText(items)}`;
}

/**
 * Adds the pending mail behind an input the agent already receives.
 *
 * @param text - The input of the turn.
 * @param items - The mail that rides on it.
 * @returns The input, with the mail appended when there is some.
 */
export function appendPendingMail(
  text: string,
  items: readonly MailItem[],
): string {
  return items.length === 0 ? text : `${text}\n\n${pendingMailText(items)}`;
}

/**
 * The last message of a turn, cut short and marked when it is too long
 * (FR-K-10.3, FR-L-4).
 *
 * @param text - The message the turn ended with.
 * @returns The message to record and whether it was cut.
 */
export function notificationMessage(text: string): {
  lastMessage: string;
  truncated: boolean;
} {
  const lastMessage = truncateText(text) as string;
  return { lastMessage, truncated: lastMessage !== text };
}
