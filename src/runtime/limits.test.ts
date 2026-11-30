import { describe, expect, it } from "vitest";
import { timeOf, type KernelEvent } from "./kernel/event.js";
import {
  applyUsageEvent,
  emptyUsage,
  restoreActiveTime,
  restoreUsage,
} from "./kernel/limits.js";
import { LimitTracker } from "./limits.js";
import { DEFAULT_LIMITS, type Limits } from "./types.js";

/**
 * The timestamp of a moment, as the log carries it.
 *
 * @param at - The moment in milliseconds.
 * @returns The ISO timestamp.
 */
function iso(at: number): string {
  return new Date(at).toISOString();
}

/**
 * One accounting event.
 *
 * @param seq - The number of the event.
 * @param type - The kind of the event.
 * @param agent - The agent the event is about.
 * @param at - When the event happened, in milliseconds.
 * @param data - What the event carries.
 * @returns The event the kernel folds.
 */
function event(
  seq: number,
  type: string,
  agent: string | undefined,
  at: number,
  data: Record<string, unknown> = {},
): KernelEvent {
  return { seq, ts: iso(at), type, agent, data };
}

/**
 * A tracker whose state is the fold of the given events.
 *
 * @param events - The events to fold.
 * @param limits - The limits that are in force.
 * @param now - The clock, in milliseconds.
 * @returns The tracker the tests read.
 */
function trackerOf(
  events: readonly KernelEvent[],
  limits: Limits = DEFAULT_LIMITS,
  now: () => number = () => 0,
): LimitTracker {
  const state = emptyUsage(limits);
  let previousAt: number | undefined;
  for (const item of events) {
    applyUsageEvent(state, item, previousAt);
    previousAt = timeOf(item);
  }
  return new LimitTracker(limits, now, state);
}

/**
 * A turn that starts.
 *
 * @param seq - The number of the event.
 * @param agent - The agent whose turn starts.
 * @param at - When the turn started, in milliseconds.
 * @returns The event.
 */
function turnStarts(seq: number, agent: string, at: number): KernelEvent {
  return event(seq, "agent.turn_started", agent, at);
}

/**
 * A turn that ends.
 *
 * @param seq - The number of the event.
 * @param agent - The agent whose turn ends.
 * @param at - When the turn ended, in milliseconds.
 * @returns The event.
 */
function turnEnds(seq: number, agent: string, at: number): KernelEvent {
  return event(seq, "agent.turn_ended", agent, at);
}

describe("the limits of a session", () => {
  it("takes a concurrency slot for a turn and gives it back", () => {
    const tracker = trackerOf([
      turnStarts(1, "/root", 0),
      turnEnds(2, "/root", 0),
    ]);
    expect(tracker.runningCount).toBe(0);
  });

  it("refuses a turn when every slot is taken", () => {
    const tracker = trackerOf(
      [turnStarts(1, "/root", 0), turnStarts(2, "/root/child", 0)],
      { ...DEFAULT_LIMITS, concurrency: 1 },
    );
    expect(tracker.runningCount).toBe(1);
  });

  it("holds the slot for the whole turn", () => {
    const tracker = trackerOf([turnStarts(1, "/root", 0)], {
      ...DEFAULT_LIMITS,
      concurrency: 1,
    });
    expect(tracker.runningCount).toBe(1);
  });

  it("counts the usage of every agent", () => {
    const tracker = trackerOf([
      event(1, "agent.usage", "/root", 0, {
        used: 100,
        size: 1000,
        cost: { amount: 0.5 },
      }),
      event(2, "agent.usage", "/root/child", 0, {
        used: 50,
        size: 1000,
        cost: { amount: 0.25 },
      }),
    ]);
    expect(tracker.totals).toEqual({ tokens: 150, cost: 0.75, reported: true });
  });

  it("says that an agent reported no usage", () => {
    const tracker = new LimitTracker();
    expect(tracker.usageOf("/root").reported).toBe(false);
  });

  it("changes the limits", () => {
    const tracker = trackerOf([
      event(1, "session.limits_changed", undefined, 0, {
        limits: { concurrency: 2 },
      }),
    ]);
    expect(tracker.limits.concurrency).toBe(2);
  });
});

describe("the active time", () => {
  it("counts only while a turn is running", () => {
    let now = 4000;
    const tracker = trackerOf(
      [turnStarts(1, "/root", 1000)],
      DEFAULT_LIMITS,
      () => now,
    );
    expect(tracker.activeTimeMs).toBe(3000);
    now = 9000;
    const ended = trackerOf(
      [turnStarts(1, "/root", 1000), turnEnds(2, "/root", 4000)],
      DEFAULT_LIMITS,
      () => now,
    );
    expect(ended.activeTimeMs).toBe(3000);
  });

  it("does not count the time a turn waits for the user (A-15)", () => {
    let now = 5000;
    const waiting = trackerOf(
      [
        turnStarts(1, "/root", 0),
        event(2, "permission.requested", "/root", 1000, { pending: true }),
      ],
      DEFAULT_LIMITS,
      () => now,
    );
    expect(waiting.activeTimeMs).toBe(1000);
    now = 7000;
    const answered = trackerOf(
      [
        turnStarts(1, "/root", 0),
        event(2, "permission.requested", "/root", 1000, { pending: true }),
        event(3, "permission.decided", "/root", 5000),
      ],
      DEFAULT_LIMITS,
      () => now,
    );
    expect(answered.activeTimeMs).toBe(3000);
    now = 9000;
    const ended = trackerOf(
      [
        turnStarts(1, "/root", 0),
        event(2, "permission.requested", "/root", 1000, { pending: true }),
        event(3, "permission.decided", "/root", 5000),
        turnEnds(4, "/root", 7000),
      ],
      DEFAULT_LIMITS,
      () => now,
    );
    expect(ended.activeTimeMs).toBe(3000);
  });

  it("does not charge the time the daemon was down", () => {
    const start = Date.UTC(2026, 10, 30, 9, 0, 0);
    const last = start + 5 * 60 * 1000;
    const restart = start + 9 * 60 * 60 * 1000;
    const tracker = trackerOf(
      [
        turnStarts(1, "/root", start),
        event(2, "agent.usage", "/root", last, { used: 10, size: 100 }),
        event(3, "daemon.started", undefined, restart, { recovered: true }),
      ],
      DEFAULT_LIMITS,
      () => restart,
    );
    expect(tracker.activeTimeMs).toBe(5 * 60 * 1000);
    expect(tracker.runningCount).toBe(0);
  });

  it("leaves the active time of a session with no open turn unchanged", () => {
    const start = Date.UTC(2026, 10, 30, 9, 0, 0);
    const ended = start + 3 * 60 * 1000;
    const restart = start + 9 * 60 * 60 * 1000;
    const tracker = trackerOf(
      [
        turnStarts(1, "/root", start),
        turnEnds(2, "/root", ended),
        event(3, "daemon.started", undefined, restart, { recovered: true }),
      ],
      DEFAULT_LIMITS,
      () => restart,
    );
    expect(tracker.activeTimeMs).toBe(3 * 60 * 1000);
  });

  it("does not charge a wait the daemon ended", () => {
    const start = Date.UTC(2026, 10, 30, 9, 0, 0);
    const waited = start + 2 * 60 * 1000;
    const restart = start + 9 * 60 * 60 * 1000;
    const tracker = trackerOf(
      [
        turnStarts(1, "/root", start),
        event(2, "permission.requested", "/root", waited, { pending: true }),
        event(3, "daemon.started", undefined, restart, { recovered: true }),
      ],
      DEFAULT_LIMITS,
      () => restart,
    );
    expect(tracker.activeTimeMs).toBe(2 * 60 * 1000);
    expect(tracker.waitingCount).toBe(0);
  });

  it("ends an open turn at a clean stop", () => {
    const start = Date.UTC(2026, 10, 30, 9, 0, 0);
    const stopped = start + 5 * 60 * 1000;
    const tracker = trackerOf(
      [
        turnStarts(1, "/root", start),
        event(2, "daemon.stopped", undefined, stopped, { reason: "test" }),
      ],
      DEFAULT_LIMITS,
      () => stopped,
    );
    expect(tracker.activeTimeMs).toBe(5 * 60 * 1000);
  });

  it("does not count the time nobody is working", () => {
    let now = 100_000;
    const tracker = trackerOf(
      [turnStarts(1, "/root", 0), turnEnds(2, "/root", 1000)],
      DEFAULT_LIMITS,
      () => now,
    );
    expect(tracker.activeTimeMs).toBe(1000);
  });

  it("ignores a decision that ends no wait and a request that did not wait", () => {
    let now = 0;
    const tracker = trackerOf(
      [
        event(1, "permission.decided", "/root", 0),
        event(2, "permission.requested", "/root", 0, { pending: false }),
        event(3, "permission.requested", "/root", 0, { pending: true }),
        turnStarts(4, "/root", 0),
      ],
      DEFAULT_LIMITS,
      () => now,
    );
    expect(tracker.activeTimeMs).toBe(0);
    now = 3000;
    const answered = trackerOf(
      [
        event(1, "permission.decided", "/root", 0),
        event(2, "permission.requested", "/root", 0, { pending: false }),
        event(3, "permission.requested", "/root", 0, { pending: true }),
        turnStarts(4, "/root", 0),
        event(5, "permission.decided", "/root", 1000),
      ],
      DEFAULT_LIMITS,
      () => now,
    );
    expect(answered.activeTimeMs).toBe(2000);
  });
});

describe("the reported usage", () => {
  it("treats the reports as cumulative snapshots", () => {
    const tracker = trackerOf([
      event(1, "agent.usage", "/root", 0, {
        used: 100,
        size: 1000,
        cost: { amount: 0.1 },
      }),
      event(2, "agent.usage", "/root", 0, {
        used: 150,
        size: 1000,
        cost: { amount: 0.15 },
      }),
    ]);
    expect(tracker.totals).toEqual({ tokens: 150, cost: 0.15, reported: true });
    expect(tracker.contextOf("/root")).toEqual({ used: 150, size: 1000 });
  });

  it("adds a report that decreases as a fresh counter", () => {
    const tracker = trackerOf([
      event(1, "agent.usage", "/root", 0, {
        used: 100,
        size: 1000,
        cost: { amount: 0.1 },
      }),
      event(2, "agent.usage", "/root", 0, {
        used: 10,
        size: 1000,
        cost: { amount: 0.01 },
      }),
    ]);
    expect(tracker.totals.tokens).toBe(110);
    expect(tracker.totals.cost).toBeCloseTo(0.11);
  });

  it("says that an agent that reported nothing is unknown", () => {
    const tracker = new LimitTracker();
    expect(tracker.contextOf("/root")).toBeNull();
    expect(tracker.usageOf("/root").reported).toBe(false);
  });

  it("keeps the cost when a later report carries none", () => {
    const tracker = trackerOf([
      event(1, "agent.usage", "/root", 0, {
        used: 10,
        size: 100,
        cost: { amount: 0.2 },
      }),
      event(2, "agent.usage", "/root", 0, { used: 20, size: 100 }),
    ]);
    expect(tracker.totals.cost).toBeCloseTo(0.2);
    expect(tracker.totals.tokens).toBe(20);
  });
});

describe("the pause rule", () => {
  it("is not paused when the limits are far away", () => {
    const tracker = new LimitTracker();
    expect(tracker.exhausted).toBe(false);
  });

  it("is paused when the active time reached the limit", () => {
    const tracker = trackerOf(
      [turnStarts(1, "/root", 0)],
      {
        ...DEFAULT_LIMITS,
        activeTimeMs: 1000,
      },
      () => 1500,
    );
    expect(tracker.exhausted).toBe(true);
  });

  it("is paused when the tokens reached the limit", () => {
    const tracker = trackerOf(
      [
        event(1, "agent.usage", "/root", 0, {
          used: 100,
          size: 100,
          cost: { amount: 0 },
        }),
      ],
      { ...DEFAULT_LIMITS, maxTokens: 100 },
    );
    expect(tracker.exhausted).toBe(true);
  });

  it("is paused when the cost reached the limit", () => {
    const tracker = trackerOf(
      [
        event(1, "agent.usage", "/root", 0, {
          used: 10,
          size: 100,
          cost: { amount: 1 },
        }),
      ],
      { ...DEFAULT_LIMITS, maxCost: 1 },
    );
    expect(tracker.exhausted).toBe(true);
  });

  it("is not paused again when the limit is raised", () => {
    const tracker = trackerOf(
      [
        event(1, "agent.usage", "/root", 0, {
          used: 100,
          size: 100,
          cost: { amount: 0 },
        }),
        event(2, "session.limits_changed", undefined, 0, {
          limits: { maxTokens: 1000 },
        }),
      ],
      { ...DEFAULT_LIMITS, maxTokens: 100 },
    );
    expect(tracker.exhausted).toBe(false);
  });
});

describe("the edges of the limits", () => {
  it("gives back the slot of a turn that is not running", () => {
    const tracker = trackerOf([turnEnds(1, "/root", 0)]);
    expect(tracker.runningCount).toBe(0);
  });

  it("keeps the time running while another turn runs", () => {
    let now = 2000;
    const tracker = trackerOf(
      [
        turnStarts(1, "/root", 0),
        turnStarts(2, "/root/child", 1000),
        turnEnds(3, "/root", 1000),
      ],
      { ...DEFAULT_LIMITS, concurrency: 2 },
      () => now,
    );
    expect(tracker.activeTimeMs).toBe(2000);
    now = 3000;
    const ended = trackerOf(
      [
        turnStarts(1, "/root", 0),
        turnStarts(2, "/root/child", 1000),
        turnEnds(3, "/root", 1000),
        turnEnds(4, "/root/child", 2000),
      ],
      { ...DEFAULT_LIMITS, concurrency: 2 },
      () => now,
    );
    expect(ended.activeTimeMs).toBe(2000);
  });
});

describe("the accounting a restart restores", () => {
  it("restores the totals, the contexts and the last reports", () => {
    const state = emptyUsage({ ...DEFAULT_LIMITS, maxTokens: 50 });
    restoreUsage(state, {
      agents: [
        {
          path: "/root",
          tokens: 40,
          cost: 0.25,
          reported: true,
          context: { used: 40, size: 100 },
        },
        {
          path: "/root/child",
          tokens: 20,
          cost: 0.25,
          reported: true,
        },
      ],
    });
    restoreActiveTime(state, 9_000);
    const tracker = new LimitTracker(DEFAULT_LIMITS, () => 0, state);
    expect(tracker.totals).toEqual({ tokens: 60, cost: 0.5, reported: true });
    expect(tracker.usageOf("/root/child")).toEqual({
      tokens: 20,
      cost: 0.25,
      reported: true,
    });
    expect(tracker.contextOf("/root")).toEqual({ used: 40, size: 100 });
    expect(tracker.contextOf("/root/child")).toBeNull();
    expect(tracker.activeTimeMs).toBe(9_000);
    expect(tracker.exhaustedBy()).toBe("tokens");
  });

  it("never restores a negative active time", () => {
    const state = emptyUsage();
    restoreActiveTime(state, -5);
    const tracker = new LimitTracker(DEFAULT_LIMITS, () => 0, state);
    expect(tracker.activeTimeMs).toBe(0);
  });
});
