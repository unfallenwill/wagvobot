import { describe, expect, it } from "vitest";
import { createVirtualClock } from "./virtual-clock.js";

describe("the virtual clock", () => {
  it("starts at the time it is given", () => {
    const clock = createVirtualClock(1_000);
    expect(clock.now()).toBe(1_000);
    expect(clock.timestamp()).toBe("1970-01-01T00:00:01.000Z");
  });

  it("formats the time it holds, not the system time", () => {
    const clock = createVirtualClock(0);
    expect(clock.timestamp()).toBe(new Date(0).toISOString());
  });

  it("fires a timer only once the clock passes it", async () => {
    const clock = createVirtualClock();
    const fired: string[] = [];
    clock.schedule(() => fired.push("timer"), 100);
    await clock.advance(99);
    expect(fired).toEqual([]);
    expect(clock.pending).toBe(1);
    await clock.advance(1);
    expect(fired).toEqual(["timer"]);
    expect(clock.pending).toBe(0);
  });

  it("runs the timers in due order and in schedule order at one time", async () => {
    const clock = createVirtualClock();
    const order: string[] = [];
    clock.schedule(() => order.push("late"), 30);
    clock.schedule(() => order.push("early"), 10);
    clock.schedule(() => order.push("first at twenty"), 20);
    clock.schedule(() => order.push("second at twenty"), 20);
    await clock.advance(20);
    expect(order).toEqual(["early", "first at twenty", "second at twenty"]);
    expect(clock.pending).toBe(1);
    await clock.advance(10);
    expect(order).toEqual([
      "early",
      "first at twenty",
      "second at twenty",
      "late",
    ]);
  });

  it("does not run a timer that was cancelled", async () => {
    const clock = createVirtualClock();
    const fired: string[] = [];
    const handle = clock.schedule(() => fired.push("cancelled"), 10);
    clock.cancel(handle);
    await clock.advance(100);
    expect(fired).toEqual([]);
    expect(clock.pending).toBe(0);
  });

  it("runs a timer another timer schedules within the window", async () => {
    const clock = createVirtualClock();
    const fired: string[] = [];
    clock.schedule(() => {
      fired.push("first");
      clock.schedule(() => fired.push("second"), 0);
    }, 10);
    await clock.advance(10);
    expect(fired).toEqual(["first", "second"]);
  });

  it("moves the time forward even when no timer falls due", async () => {
    const clock = createVirtualClock(500);
    await clock.advance(250);
    expect(clock.now()).toBe(750);
  });
});
