import { describe, expect, it } from "vitest";
import { MAIL_RULES, Mailbox, type MailKind } from "./mailbox.js";

const KINDS: MailKind[] = [
  "task",
  "message",
  "turn_ended",
  "direct_copy",
  "board",
  "reminder",
];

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
    const mailbox = new Mailbox("/root");
    mailbox.post("task", { text: "one" }, false);
    mailbox.post("message", { text: "two" }, false);
    const items = mailbox.drain();
    expect(items.map((item) => item.payload)).toEqual([
      { text: "one" },
      { text: "two" },
    ]);
  });

  it("counts the mail that has not been read", () => {
    const mailbox = new Mailbox("/root");
    expect(mailbox.unreadCount).toBe(0);
    mailbox.post("task", {}, false);
    expect(mailbox.unreadCount).toBe(1);
    mailbox.drain();
    expect(mailbox.unreadCount).toBe(0);
  });

  it("lets a task wake an idle agent", () => {
    const mailbox = new Mailbox("/root");
    const item = mailbox.post("task", {}, false);
    expect(item.wakes).toBe(true);
    expect(item.atBoundary).toBe(false);
  });

  it("does not let a message wake an idle agent", () => {
    const mailbox = new Mailbox("/root");
    const item = mailbox.post("message", {}, false);
    expect(item.wakes).toBe(false);
    expect(item.atBoundary).toBe(false);
  });

  it("waits for the next message boundary when the agent is busy", () => {
    const mailbox = new Mailbox("/root");
    for (const kind of KINDS) {
      const item = mailbox.post(kind, {}, true);
      expect(item.atBoundary).toBe(true);
      expect(item.wakes).toBe(false);
    }
  });

  it("applies the rule of every kind", () => {
    for (const kind of KINDS) {
      const mailbox = new Mailbox("/root");
      const item = mailbox.post(kind, {}, false);
      expect(item.wakes).toBe(MAIL_RULES[kind].wakesWhenIdle);
    }
  });

  it("keeps the mail that was not read over a restart", () => {
    const mailbox = new Mailbox("/root");
    mailbox.post("turn_ended", { text: "a child finished" }, false);
    mailbox.post("reminder", { text: "the budget is low" }, false);
    const restored = new Mailbox("/root");
    restored.restore(mailbox.peek());
    expect(restored.unreadCount).toBe(2);
    expect(restored.drain().map((item) => item.kind)).toEqual([
      "turn_ended",
      "reminder",
    ]);
  });

  it("does not read the mail it only looks at", () => {
    const mailbox = new Mailbox("/root");
    mailbox.post("task", {}, false);
    expect(mailbox.peek()).toHaveLength(1);
    expect(mailbox.unreadCount).toBe(1);
  });
});

describe("a wait that is already satisfied", () => {
  it("returns at once and lets the caller drop it", () => {
    const mailbox = new Mailbox("/root");
    mailbox.post("task", {}, false);
    const arrival = mailbox.waitForArrival();
    arrival.cancel();
    expect(mailbox.unreadCount).toBe(1);
  });
});
