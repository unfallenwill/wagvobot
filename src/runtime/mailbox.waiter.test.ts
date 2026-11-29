import { describe, expect, it } from "vitest";
import { Mailbox } from "./mailbox.js";

describe("the mail arrival wait", () => {
  it("settles when mail arrives", async () => {
    const mailbox = new Mailbox("/root");
    const arrival = mailbox.waitForArrival();
    mailbox.post("message", { from: "/root/child" }, false);
    await arrival.promise;
    expect(mailbox.unreadCount).toBe(1);
  });

  it("settles at once when there already is unread mail", async () => {
    const mailbox = new Mailbox("/root");
    mailbox.post("message", { from: "/root/child" }, false);
    await mailbox.waitForArrival().promise;
    expect(mailbox.unreadCount).toBe(1);
  });

  it("can be stopped before mail arrives", async () => {
    const mailbox = new Mailbox("/root");
    const arrival = mailbox.waitForArrival();
    arrival.cancel();
    let settled = false;
    void arrival.promise.then(() => {
      settled = true;
    });
    mailbox.post("message", { from: "/root/child" }, false);
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(mailbox.unreadCount).toBe(1);
  });

  it("settles when mail is put back after a restart", async () => {
    const mailbox = new Mailbox("/root");
    const arrival = mailbox.waitForArrival();
    mailbox.restore([
      {
        id: 1,
        kind: "message",
        payload: { from: "/root/child" },
        at: "1970-01-01T00:00:00.000Z",
        atBoundary: false,
        wakes: false,
        read: false,
      },
    ]);
    await arrival.promise;
    expect(mailbox.unreadCount).toBe(1);
  });

  it("leaves the waits alone when nothing is put back", () => {
    const mailbox = new Mailbox("/root");
    const arrival = mailbox.waitForArrival();
    mailbox.restore([]);
    arrival.cancel();
    expect(mailbox.unreadCount).toBe(0);
  });
});
