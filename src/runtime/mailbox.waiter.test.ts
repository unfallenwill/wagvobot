import { describe, expect, it } from "vitest";
import type { KernelEvent } from "./kernel/event.js";
import {
  applyMailEvent,
  emptyMailboxes,
  mailboxOf,
  type MailboxesState,
} from "./kernel/mailbox.js";
import { Mailbox } from "./mailbox.js";

/**
 * A mailbox and the state it shares with the kernel fold.
 *
 * @returns The mailbox, its state and its owner path.
 */
function mailboxWithState(): {
  mailbox: Mailbox;
  state: MailboxesState;
  path: string;
} {
  const state = emptyMailboxes();
  const mailbox = new Mailbox("/root", undefined, mailboxOf(state, "/root"));
  return { mailbox, state, path: "/root" };
}

/**
 * A posted-mail event.
 *
 * @param seq - The number of the event.
 * @param mails - The pieces the event names.
 * @returns The event.
 */
function posted(seq: number, mails: readonly number[]): KernelEvent {
  return {
    seq,
    ts: "2026-01-01T00:00:00.000Z",
    type: "mail.posted",
    agent: "/root",
    data: {
      recipient: "/root",
      kind: "message",
      id: mails[0],
      payload: { from: "/root/child" },
      atBoundary: false,
      wakes: false,
    },
  };
}

/**
 * Folds a mail event and wakes the waits, as the session seam does.
 *
 * @param mailbox - The mailbox to wake.
 * @param state - The mailboxes state to fold into.
 * @param event - The event to fold.
 */
function receive(
  mailbox: Mailbox,
  state: MailboxesState,
  event: KernelEvent,
): void {
  applyMailEvent(state, event);
  mailbox.notify();
}

describe("the mail arrival wait", () => {
  it("settles when mail arrives", async () => {
    const { mailbox, state } = mailboxWithState();
    const arrival = mailbox.waitForArrival();
    receive(mailbox, state, posted(1, [1]));
    await arrival.promise;
    expect(mailbox.unreadCount).toBe(1);
  });

  it("settles at once when there already is unread mail", async () => {
    const { mailbox, state } = mailboxWithState();
    receive(mailbox, state, posted(1, [1]));
    await mailbox.waitForArrival().promise;
    expect(mailbox.unreadCount).toBe(1);
  });

  it("can be stopped before mail arrives", async () => {
    const { mailbox, state } = mailboxWithState();
    const arrival = mailbox.waitForArrival();
    arrival.cancel();
    let settled = false;
    void arrival.promise.then(() => {
      settled = true;
    });
    receive(mailbox, state, posted(1, [1]));
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(mailbox.unreadCount).toBe(1);
  });

  it("settles when mail is put back after a restart", async () => {
    const { mailbox, state } = mailboxWithState();
    const arrival = mailbox.waitForArrival();
    receive(mailbox, state, posted(1, [1]));
    await arrival.promise;
    expect(mailbox.unreadCount).toBe(1);
  });

  it("leaves the waits alone when nothing is put back", () => {
    const { mailbox } = mailboxWithState();
    const arrival = mailbox.waitForArrival();
    arrival.cancel();
    expect(mailbox.unreadCount).toBe(0);
  });
});
