import { describe, expect, it } from "vitest";
import { MAX_TEXT_BYTES, TRUNCATED_MARKER } from "./events.js";
import type { MailItem, MailKind } from "./kernel/mailbox.js";
import {
  appendPendingMail,
  formatMailLine,
  mailContent,
  mailSender,
  notificationMessage,
  pendingMailText,
  wakeInputText,
} from "./mail-delivery.js";
import { DEFAULT_PROFILE, DEFAULT_WAKE_UP } from "./profile.js";

/**
 * A piece of mail for the tests.
 *
 * @param kind - The kind the piece is posted as.
 * @param payload - What it carries.
 * @param reason - Why it was sent.
 * @returns The piece of mail.
 */
function mail(kind: MailKind, payload: unknown, reason = "a_reason"): MailItem {
  return {
    id: 1,
    kind,
    payload,
    at: "2026-01-01T00:00:00.000Z",
    atBoundary: false,
    wakes: true,
    seq: 7,
    reason,
    read: false,
  };
}

describe("the text of one piece of mail", () => {
  it("names the sender and the text of a message", () => {
    const item = mail("message", { text: "a note", from: "/root" });
    expect(mailSender(item)).toBe("/root");
    expect(mailContent(item)).toBe("a note");
    expect(formatMailLine(item)).toBe(
      "- send_message message from /root: a note",
    );
  });

  it("says who sent a task", () => {
    const item = mail("task", { text: "do it", from: "/root" });
    expect(formatMailLine(item)).toBe("- task from /root: do it");
  });

  it("describes a normal turn end with the handoff and the last message", () => {
    const item = mail("turn_ended", {
      agent: "/root/child",
      status: "completed",
      worktree: {
        branch: "wagvobot/s/child",
        path: "/tmp/worktree",
        files: ["a.ts", "b.ts"],
      },
      lastMessage: "all done",
      truncated: false,
    });
    const content = mailContent(item);
    expect(content).toContain(
      "The agent /root/child ended its turn: completed.",
    );
    expect(content).toContain(
      "It worked in the worktree /tmp/worktree on branch wagvobot/s/child (2 changed file(s): a.ts, b.ts).",
    );
    expect(content).toContain("Last message: all done");
  });

  it("says a worktree ended with no changed files", () => {
    const item = mail("turn_ended", {
      agent: "/root/child",
      status: "completed",
      worktree: { branch: "b", path: "/w", files: [] },
    });
    expect(mailContent(item)).toContain("(no changed files)");
  });

  it("does not invent a last message for a turn that did not end normally", () => {
    const item = mail("turn_ended", {
      agent: "/root/child",
      status: "crashed",
    });
    const content = mailContent(item);
    expect(content).toBe("The agent /root/child ended its turn: crashed.");
    expect(content).not.toContain("Last message");
  });

  it("describes a copy of a direct message", () => {
    const item = mail("direct_copy", { to: "/root/child", text: "hello" });
    expect(mailContent(item)).toBe(
      "A copy of a direct message to /root/child: hello",
    );
  });

  it("describes a board notification", () => {
    const item = mail("board", {
      channel: "team",
      thread: 3,
      post: 8,
      author: "/root/child",
      preview: "a post",
    });
    expect(mailSender(item)).toBe("/root/child");
    expect(mailContent(item)).toBe(
      "A message-board notification in team thread 3 post 8: a post",
    );
    const bare = mail("board", { channel: "team", preview: "a post" });
    expect(mailContent(bare)).toBe(
      "A message-board notification in team: a post",
    );
  });

  it("copes with a turn-ended payload that names no fields", () => {
    expect(mailContent(mail("turn_ended", {}))).toBe(
      "The agent a child ended its turn: unknown.",
    );
    expect(mailContent(mail("turn_ended", null))).toBe(
      "The agent a child ended its turn: unknown.",
    );
    const partial = mail("turn_ended", {
      agent: "/root/child",
      status: "completed",
      worktree: { branch: 1, path: null, files: "x" },
    });
    expect(mailContent(partial)).toBe(
      "The agent /root/child ended its turn: completed. It worked in the worktree  on branch  (no changed files).",
    );
  });

  it("copes with a copy and a board notice that name no fields", () => {
    expect(mailContent(mail("direct_copy", {}))).toBe(
      "A copy of a direct message to another agent: ",
    );
    expect(mailContent(mail("board", {}))).toBe(
      "A message-board notification in a channel: ",
    );
    expect(mailContent(mail("board", { channel: "team", thread: 3 }))).toBe(
      "A message-board notification in team thread 3: ",
    );
  });

  it("falls back to the runtime, the text and the payload", () => {
    expect(mailSender(mail("reminder", { text: "careful" }))).toBe(
      "the runtime",
    );
    expect(mailContent(mail("reminder", { text: "careful" }))).toBe("careful");
    expect(mailContent(mail("reminder", { level: 2 }))).toBe('{"level":2}');
    expect(mailContent(mail("reminder", undefined))).toBe("");
  });
});

describe("the input of a woken agent", () => {
  it("opens with the profile's paragraph, the reason and every piece", () => {
    const items = [
      mail(
        "turn_ended",
        { agent: "/root/child", status: "completed" },
        "child_turn_ended",
      ),
      mail("message", { text: "a note", from: "/root" }),
    ];
    const text = wakeInputText(DEFAULT_PROFILE, items, items[0] as MailItem);
    expect(text.startsWith(DEFAULT_WAKE_UP)).toBe(true);
    expect(text).toContain("Wake reason: child_turn_ended.");
    expect(text).toContain("The agent /root/child ended its turn: completed.");
    expect(text).toContain("a note");
  });

  it("falls back to the kind when the piece records no reason", () => {
    const item: MailItem = {
      id: 1,
      kind: "task",
      payload: { text: "do it" },
      at: "",
      atBoundary: false,
      wakes: true,
      seq: 2,
      read: false,
    };
    expect(wakeInputText(DEFAULT_PROFILE, [item], item)).toContain(
      "Wake reason: task.",
    );
  });

  it("uses the profile's wake-up text when it names one", () => {
    const profile = {
      ...DEFAULT_PROFILE,
      prompts: { wakeUp: "CUSTOM WAKE" },
    };
    const item = mail("task", { text: "do it", from: "/root" });
    expect(wakeInputText(profile, [item], item).startsWith("CUSTOM WAKE")).toBe(
      true,
    );
  });

  it("appends the pending mail behind an input that is already there", () => {
    const item = mail("message", { text: "a note", from: "/root" });
    expect(appendPendingMail("do it", [])).toBe("do it");
    const text = appendPendingMail("do it", [item]);
    expect(text).toContain("do it");
    expect(text).toContain("a note");
    expect(pendingMailText([item])).toContain("Undelivered mail:");
  });
});

describe("the truncation of the last message", () => {
  it("keeps a short message as it is", () => {
    expect(notificationMessage("short")).toEqual({
      lastMessage: "short",
      truncated: false,
    });
  });

  it("cuts a long message at the limit and marks it", () => {
    const long = "x".repeat(MAX_TEXT_BYTES + 100);
    const result = notificationMessage(long);
    expect(result.truncated).toBe(true);
    expect(result.lastMessage.endsWith(TRUNCATED_MARKER)).toBe(true);
    expect(Buffer.byteLength(result.lastMessage, "utf-8")).toBeLessThanOrEqual(
      MAX_TEXT_BYTES,
    );
  });
});
