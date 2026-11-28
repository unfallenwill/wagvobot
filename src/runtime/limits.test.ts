import { describe, expect, it } from "vitest";
import { LimitTracker } from "./limits.js";
import { DEFAULT_LIMITS } from "./types.js";

describe("the limits of a session", () => {
  it("takes a concurrency slot for a turn and gives it back", () => {
    const tracker = new LimitTracker();
    expect(tracker.beginTurn("/root")).toBe(true);
    expect(tracker.runningCount).toBe(1);
    tracker.endTurn("/root");
    expect(tracker.runningCount).toBe(0);
  });

  it("refuses a turn when every slot is taken", () => {
    const tracker = new LimitTracker({ ...DEFAULT_LIMITS, concurrency: 1 });
    expect(tracker.beginTurn("/root")).toBe(true);
    expect(tracker.beginTurn("/root/child")).toBe(false);
  });

  it("holds the slot for the whole turn", () => {
    const tracker = new LimitTracker({ ...DEFAULT_LIMITS, concurrency: 1 });
    tracker.beginTurn("/root");
    expect(tracker.runningCount).toBe(1);
    tracker.endTurn("/root");
    expect(tracker.runningCount).toBe(0);
  });

  it("counts the usage of every agent", () => {
    const tracker = new LimitTracker();
    tracker.addUsage("/root", 100, 0.5);
    tracker.addUsage("/root/child", 50, 0.25);
    expect(tracker.totals).toEqual({ tokens: 150, cost: 0.75, reported: true });
  });

  it("says that an agent reported no usage", () => {
    const tracker = new LimitTracker();
    expect(tracker.usageOf("/root").reported).toBe(false);
  });

  it("changes the limits", () => {
    const tracker = new LimitTracker();
    expect(tracker.setLimits({ concurrency: 2 }).concurrency).toBe(2);
    expect(tracker.limits.concurrency).toBe(2);
  });
});

describe("the active time", () => {
  it("counts only while a turn is running", () => {
    let now = 1000;
    const tracker = new LimitTracker(DEFAULT_LIMITS, () => now);
    expect(tracker.activeTimeMs).toBe(0);
    tracker.beginTurn("/root");
    now = 4000;
    expect(tracker.activeTimeMs).toBe(3000);
    tracker.endTurn("/root");
    now = 9000;
    expect(tracker.activeTimeMs).toBe(3000);
  });

  it("does not count the time a turn waits for the user (A-15)", () => {
    let now = 0;
    const tracker = new LimitTracker(DEFAULT_LIMITS, () => now);
    tracker.beginTurn("/root");
    now = 1000;
    tracker.beginWait("/root");
    now = 5000;
    expect(tracker.activeTimeMs).toBe(1000);
    tracker.endWait("/root");
    now = 7000;
    expect(tracker.activeTimeMs).toBe(3000);
    tracker.endTurn("/root");
    now = 9000;
    expect(tracker.activeTimeMs).toBe(3000);
  });

  it("does not count the time nobody is working", () => {
    let now = 0;
    const tracker = new LimitTracker(DEFAULT_LIMITS, () => now);
    tracker.beginTurn("/root");
    now = 1000;
    tracker.endTurn("/root");
    now = 100_000;
    expect(tracker.activeTimeMs).toBe(1000);
  });

  it("ignores a wait that was not started and a start while waiting", () => {
    let now = 0;
    const tracker = new LimitTracker(DEFAULT_LIMITS, () => now);
    tracker.endWait("/root");
    tracker.beginWait("/root");
    tracker.beginWait("/root");
    tracker.beginTurn("/root");
    now = 1000;
    expect(tracker.activeTimeMs).toBe(0);
    tracker.endWait("/root");
    now = 3000;
    expect(tracker.activeTimeMs).toBe(2000);
    tracker.endTurn("/root");
  });
});

describe("the reported usage", () => {
  it("treats the reports as cumulative snapshots", () => {
    const tracker = new LimitTracker();
    tracker.recordUsage("/root", { used: 100, size: 1000, cost: 0.1 });
    expect(tracker.totals).toEqual({ tokens: 100, cost: 0.1, reported: true });
    tracker.recordUsage("/root", { used: 150, size: 1000, cost: 0.15 });
    expect(tracker.totals).toEqual({ tokens: 150, cost: 0.15, reported: true });
    expect(tracker.contextOf("/root")).toEqual({ used: 150, size: 1000 });
  });

  it("adds a report that decreases as a fresh counter", () => {
    const tracker = new LimitTracker();
    tracker.recordUsage("/root", { used: 100, size: 1000, cost: 0.1 });
    tracker.recordUsage("/root", { used: 10, size: 1000, cost: 0.01 });
    expect(tracker.totals.tokens).toBe(110);
    expect(tracker.totals.cost).toBeCloseTo(0.11);
  });

  it("says that an agent that reported nothing is unknown", () => {
    const tracker = new LimitTracker();
    expect(tracker.contextOf("/root")).toBeNull();
    expect(tracker.usageOf("/root").reported).toBe(false);
  });

  it("keeps the cost when a later report carries none", () => {
    const tracker = new LimitTracker();
    tracker.recordUsage("/root", { used: 10, size: 100, cost: 0.2 });
    tracker.recordUsage("/root", { used: 20, size: 100 });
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
    let now = 0;
    const tracker = new LimitTracker(
      { ...DEFAULT_LIMITS, activeTimeMs: 1000 },
      () => now,
    );
    tracker.beginTurn("/root");
    now = 1500;
    expect(tracker.exhausted).toBe(true);
  });

  it("is paused when the tokens reached the limit", () => {
    const tracker = new LimitTracker({ ...DEFAULT_LIMITS, maxTokens: 100 });
    tracker.addUsage("/root", 100, 0);
    expect(tracker.exhausted).toBe(true);
  });

  it("is paused when the cost reached the limit", () => {
    const tracker = new LimitTracker({ ...DEFAULT_LIMITS, maxCost: 1 });
    tracker.addUsage("/root", 10, 1);
    expect(tracker.exhausted).toBe(true);
  });

  it("is not paused again when the limit is raised", () => {
    const tracker = new LimitTracker({ ...DEFAULT_LIMITS, maxTokens: 100 });
    tracker.addUsage("/root", 100, 0);
    expect(tracker.exhausted).toBe(true);
    tracker.setLimits({ maxTokens: 1000 });
    expect(tracker.exhausted).toBe(false);
  });
});

describe("the edges of the limits", () => {
  it("gives back the slot of a turn that is not running", () => {
    const tracker = new LimitTracker();
    tracker.endTurn("/root");
    expect(tracker.runningCount).toBe(0);
  });

  it("keeps the time running while another turn runs", () => {
    let now = 0;
    const tracker = new LimitTracker(
      { ...DEFAULT_LIMITS, concurrency: 2 },
      () => now,
    );
    tracker.beginTurn("/root");
    now = 1000;
    tracker.beginTurn("/root/child");
    tracker.endTurn("/root");
    now = 2000;
    expect(tracker.activeTimeMs).toBe(2000);
    tracker.endTurn("/root/child");
    now = 3000;
    expect(tracker.activeTimeMs).toBe(2000);
  });
});

describe("the accounting a restart restores", () => {
  it("restores the totals, the contexts and the last reports", () => {
    const tracker = new LimitTracker({ ...DEFAULT_LIMITS, maxTokens: 50 });
    tracker.restoreUsage({
      tokens: 60,
      cost: 0.5,
      reported: true,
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
    tracker.restoreActiveTime(9_000);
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
    tracker.recordUsage("/root", { used: 50, size: 100, cost: 0.3 });
    expect(tracker.usageOf("/root").tokens).toBe(50);
  });

  it("never restores a negative active time", () => {
    const tracker = new LimitTracker();
    tracker.restoreActiveTime(-5);
    expect(tracker.activeTimeMs).toBe(0);
  });
});
