// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useEvents } from "./use-events.js";
import type { HostBridge } from "./api.js";

type FakeBridge = HostBridge & { callServerTool: ReturnType<typeof vi.fn> };

/**
 * A host bridge whose answer is controlled by the test.
 *
 * @returns A controllable host bridge.
 */
function fakeBridge(): FakeBridge {
  return { callServerTool: vi.fn() } as unknown as FakeBridge;
}

/**
 * The result of a successful event pull.
 *
 * @param events - The events to answer with.
 * @returns The tool result.
 */
function eventsResult(events: unknown[]): unknown {
  return {
    content: [{ type: "text", text: "events" }],
    structuredContent: { events },
  };
}

/** The result of a failed pull. */
const FAILED = {
  content: [{ type: "text", text: "the runtime is away" }],
  structuredContent: { error: "the runtime is away" },
  isError: true,
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete (document as { hidden?: boolean }).hidden;
});

describe("useEvents", () => {
  it("pulls from the cursor, appends the events and advances it", async () => {
    vi.useFakeTimers();
    const app = fakeBridge();
    app.callServerTool.mockResolvedValue(
      eventsResult([
        { seq: 1, ts: "a", type: "session.state_changed", data: {} },
        {
          seq: 2,
          ts: "b",
          type: "agent.status_changed",
          agent: "/root",
          data: {},
        },
        { seq: 6, agent: 5 },
      ]),
    );
    const { result } = renderHook(() =>
      useEvents({ app, sessionId: "s-1", pollIntervalMs: 1_000 }),
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.cursor).toBe(6);
    expect(result.current.events).toHaveLength(3);
    expect(app.callServerTool).toHaveBeenCalledWith({
      name: "events_wait",
      arguments: { session_id: "s-1", after: 0, limit: 200 },
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(app.callServerTool).toHaveBeenCalledTimes(2);
    expect(app.callServerTool.mock.calls[1][0].arguments.after).toBe(6);
    expect(result.current.events).toHaveLength(3);
  });

  it("keeps the events it has and backs off progressively on failure", async () => {
    vi.useFakeTimers();
    const app = fakeBridge();
    app.callServerTool
      .mockResolvedValueOnce(FAILED)
      .mockResolvedValueOnce(FAILED)
      .mockResolvedValue(
        eventsResult([
          { seq: 5, ts: "c", type: "session.state_changed", data: {} },
        ]),
      );
    const { result } = renderHook(() =>
      useEvents({ app, sessionId: "s-1", pollIntervalMs: 1_000 }),
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.error).toBe("the runtime is away");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(999);
    });
    expect(app.callServerTool).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(app.callServerTool).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_999);
    });
    expect(app.callServerTool).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(app.callServerTool).toHaveBeenCalledTimes(3);
    expect(result.current.error).toBeNull();
    expect(result.current.cursor).toBe(5);
  });

  it("does not pull while the document is hidden, and catches up when visible", async () => {
    vi.useFakeTimers();
    let hidden = true;
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => hidden,
    });
    const app = fakeBridge();
    app.callServerTool.mockResolvedValue(
      eventsResult([
        { seq: 1, ts: "a", type: "session.state_changed", data: {} },
      ]),
    );
    const { result } = renderHook(() =>
      useEvents({ app, sessionId: "s-1", pollIntervalMs: 1_000 }),
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(app.callServerTool).not.toHaveBeenCalled();

    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(app.callServerTool).not.toHaveBeenCalled();

    hidden = false;
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(app.callServerTool).toHaveBeenCalledTimes(1);
    expect(result.current.cursor).toBe(1);
  });

  it("caps the backoff at the maximum", async () => {
    vi.useFakeTimers();
    const app = fakeBridge();
    app.callServerTool
      .mockResolvedValueOnce(FAILED)
      .mockResolvedValueOnce(FAILED)
      .mockResolvedValueOnce(FAILED)
      .mockResolvedValue(eventsResult([]));
    renderHook(() =>
      useEvents({
        app,
        sessionId: "s-1",
        pollIntervalMs: 1_000,
        maxBackoffMs: 1_500,
      }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_499);
    });
    expect(app.callServerTool).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(app.callServerTool).toHaveBeenCalledTimes(3);
  });

  it("ignores a second poll while one is in flight and one after unmount", async () => {
    vi.useFakeTimers();
    const app = fakeBridge();
    let resolveFirst: ((value: unknown) => void) | undefined;
    app.callServerTool.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveFirst = resolve;
      }),
    );
    const { unmount } = renderHook(() =>
      useEvents({ app, sessionId: "s-1", pollIntervalMs: 1_000 }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(app.callServerTool).toHaveBeenCalledTimes(1);
    unmount();
    resolveFirst?.(eventsResult([{ seq: 1, ts: "a", type: "x", data: {} }]));
    await act(async () => {
      await Promise.resolve();
    });
    expect(app.callServerTool).toHaveBeenCalledTimes(1);
  });

  it("does nothing without a bridge or a session", async () => {
    vi.useFakeTimers();
    const app = fakeBridge();
    const { result } = renderHook(() =>
      useEvents({ app, sessionId: null, pollIntervalMs: 1_000 }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(app.callServerTool).not.toHaveBeenCalled();
    expect(result.current).toEqual({ events: [], cursor: 0, error: null });
  });
});
