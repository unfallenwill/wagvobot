import { describe, expect, it } from "vitest";
import type { KernelEvent } from "./kernel/event.js";
import { applyMailEvent, emptyMailboxes, mailboxOf } from "./kernel/mailbox.js";
import { MAIL_RULES, Mailbox, type MailKind } from "./mailbox.js";

const KINDS: MailKind[] = [
  "task",
  "message",
  "turn_ended",
  "direct_copy",
  "board",
  "reminder",
];

/**
 * A posted-mail event.
 *
 * @param seq - The number of the event.
 * @param kind - The kind of the mail.
 * @param payload - What the mail carries.
 * @param atBoundary - Whether the mail waits for the next boundary.
 * @param wakes - Whether the mail wakes an idle agent.
 * @returns The event.
 */
function posted(
  seq: number,
  kind: MailKind,
  payload: unknown,
  atBoundary: boolean,
  wakes: boolean,
): KernelEvent {
  return {
    seq,
    ts: "2026-01-01T00:00:00.000Z",
    type: "mail.posted",
    agent: "/root",
    data: { recipient: "/root", kind, id: seq, payload, atBoundary, wakes },
  };
}

/**
 * A mailbox whose state is the fold of the given events.
 *
 * @param events - The mail events to fold.
 * @returns The mailbox view.
 */
function mailboxOfEvents(events: readonly KernelEvent[]): Mailbox {
  const state = emptyMailboxes();
  for (const item of events) applyMailEvent(state, item);
  return new Mailbox("/root", undefined, mailboxOf(state, "/root"));
}

describe("the delivery rules", () => {
  it("covers the six kinds of mail", () => {
    expect(Object.keys(MAIL_RULES).sort()).toEqual([...KINDS].sort());
  });

  it("wakes an idle agent for a task and for a turn-ended notification", () => {
    expect(MAIL_RULES.task.wakesWhenIdle).toBe(true);
    expect(MAIL_RULES.turn_ended.wakesWhenIdle).toBe(true);
  });

  it("does not wake an idle agent for the other four", () => {
    for (const kind of [
      "message",
      "direct_copy",
      "board",
      "reminder",
    ] as const) {
      expect(MAIL_RULES[kind].wakesWhenIdle).toBe(false);
    }
  });
});

describe("the mailbox", () => {
  it("takes the mail in the order it arrived", () => {
    const mailbox = mailboxOfEvents([
      posted(1, "task", { text: "one" }, false, true),
      posted(2, "message", { text: "two" }, false, false),
    ]);
    const items = mailbox.peek();
    expect(items.map((item) => item.payload)).toEqual([
      { text: "one" },
      { text: "two" },
    ]);
  });

  it("counts the mail that has not been read", () => {
    const mailbox = mailboxOfEvents([posted(1, "task", {}, false, true)]);
    expect(mailbox.unreadCount).toBe(1);
    const state = emptyMailboxes();
    applyMailEvent(state, posted(1, "task", {}, false, true));
    applyMailEvent(state, {
      seq: 2,
      ts: "2026-01-01T00:00:00.000Z",
      type: "mail.delivered",
      agent: "/root",
      data: { recipient: "/root", mail: [{ id: 1 }] },
    });
    expect(
      new Mailbox("/root", undefined, mailboxOf(state, "/root")).unreadCount,
    ).toBe(0);
  });

  it("keeps the flags of a task that wakes an idle agent", () => {
    const mailbox = mailboxOfEvents([posted(1, "task", {}, false, true)]);
    const item = mailbox.peek()[0];
    expect(item?.wakes).toBe(true);
    expect(item?.atBoundary).toBe(false);
  });

  it("keeps the flags of a message that does not wake an idle agent", () => {
    const mailbox = mailboxOfEvents([posted(1, "message", {}, false, false)]);
    const item = mailbox.peek()[0];
    expect(item?.wakes).toBe(false);
    expect(item?.atBoundary).toBe(false);
  });

  it("keeps the boundary flag of mail for a busy agent", () => {
    const mailbox = mailboxOfEvents(
      KINDS.map((kind, index) => posted(index + 1, kind, {}, true, false)),
    );
    for (const item of mailbox.peek()) {
      expect(item.atBoundary).toBe(true);
      expect(item.wakes).toBe(false);
    }
  });

  it("keeps the rule of every kind", () => {
    for (const [index, kind] of KINDS.entries()) {
      const mailbox = mailboxOfEvents([
        posted(index + 1, kind, {}, false, MAIL_RULES[kind].wakesWhenIdle),
      ]);
      expect(mailbox.peek()[0]?.wakes).toBe(MAIL_RULES[kind].wakesWhenIdle);
    }
  });

  it("keeps the mail that was not read over a restart", () => {
    const events = [
      posted(1, "turn_ended", { text: "a child finished" }, false, true),
      posted(2, "reminder", { text: "the budget is low" }, false, false),
    ];
    const mailbox = mailboxOfEvents(events);
    const restored = mailboxOfEvents(events);
    expect(restored.unreadCount).toBe(2);
    expect(restored.peek().map((item) => item.kind)).toEqual([
      "turn_ended",
      "reminder",
    ]);
    expect(mailbox.unreadCount).toBe(2);
  });

  it("does not read the mail it only looks at", () => {
    const mailbox = mailboxOfEvents([posted(1, "task", {}, false, true)]);
    expect(mailbox.peek()).toHaveLength(1);
    expect(mailbox.unreadCount).toBe(1);
  });
});

describe("a wait that is already satisfied", () => {
  it("returns at once and lets the caller drop it", () => {
    const mailbox = mailboxOfEvents([posted(1, "task", {}, false, true)]);
    const arrival = mailbox.waitForArrival();
    arrival.cancel();
    expect(mailbox.unreadCount).toBe(1);
  });
});
