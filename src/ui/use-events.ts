/**
 * The event puller of the interface (FR-U-13, NFR-5, FR-L-4).
 *
 * The page asks `events_wait` for the events after the cursor it already
 * holds. A failed call backs off progressively; a hidden document pauses the
 * pull, and the moment it becomes visible again the page catches up at once.
 * The cursor lives in a ref, so a poll that finishes after a re-render still
 * continues from the last event it read.
 *
 * @file The event puller of the interface.
 */
import { useEffect, useState } from "react";
import { callTool, eventsOf, type HostBridge } from "./api.js";
import { asRecord, type EventView } from "./model.js";

/** What the event puller needs. */
export interface UseEventsOptions {
  /** The host bridge, or null before the app is connected. */
  readonly app: HostBridge | null;
  /** The session to read, or null when none is open. */
  readonly sessionId: string | null;
  /** How long to wait between successful pulls. */
  readonly pollIntervalMs?: number;
  /** The longest backoff after a failure. */
  readonly maxBackoffMs?: number;
}

/** What the event puller answers. */
export interface EventsState {
  /** The events read so far, oldest first. */
  readonly events: readonly EventView[];
  /** The cursor after the last event read. */
  readonly cursor: number;
  /** Why the last pull failed, when it did. */
  readonly error: string | null;
}

/** The default interval between successful pulls (NFR-5 asks for two seconds). */
export const DEFAULT_POLL_INTERVAL_MS = 1500;

/** The default longest backoff after a failure. */
export const DEFAULT_MAX_BACKOFF_MS = 30_000;

/**
 * Reads one value as an event.
 *
 * @param value - The value the tool answered with.
 * @returns The event, with safe defaults.
 */
function toEvent(value: unknown): EventView {
  const record = asRecord(value);
  return {
    seq: typeof record.seq === "number" ? record.seq : 0,
    ts: typeof record.ts === "string" ? record.ts : "",
    type: typeof record.type === "string" ? record.type : "",
    ...(typeof record.agent === "string" ? { agent: record.agent } : {}),
    data: asRecord(record.data),
  };
}

/**
 * Pulls the events of a session after a cursor.
 *
 * @param options - The bridge, the session and the timings.
 * @returns The events, the cursor and the last error.
 */
export function useEvents(options: UseEventsOptions): EventsState {
  const {
    app,
    sessionId,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    maxBackoffMs = DEFAULT_MAX_BACKOFF_MS,
  } = options;
  const [events, setEvents] = useState<readonly EventView[]>([]);
  const [cursor, setCursor] = useState(0);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setEvents([]);
    setCursor(0);
    setError(null);
    if (!app || !sessionId) return undefined;
    const bridge = app;
    const openSession = sessionId;

    let cancelled = false;
    let busy = false;
    let cursorValue = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let backoff = 0;

    const schedule = (delay: number): void => {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        void poll();
      }, delay);
    };

    const fail = (text: string): void => {
      setError(text);
      backoff = backoff === 0 ? pollIntervalMs : backoff * 2;
      schedule(Math.min(backoff, maxBackoffMs));
    };

    const append = (answer: Awaited<ReturnType<typeof callTool>>): void => {
      const fresh = eventsOf(answer)
        .map(toEvent)
        .filter((event) => event.seq > cursorValue);
      if (fresh.length === 0) return;
      cursorValue = fresh[fresh.length - 1].seq;
      setCursor(cursorValue);
      setEvents((current) => [...current, ...fresh]);
    };

    const succeed = (answer: Awaited<ReturnType<typeof callTool>>): void => {
      backoff = 0;
      setError(null);
      append(answer);
      schedule(pollIntervalMs);
    };

    async function poll(): Promise<void> {
      if (cancelled || busy) return;
      if (document.hidden) {
        schedule(pollIntervalMs);
        return;
      }
      busy = true;
      const answer = await callTool(bridge, "events_wait", {
        session_id: openSession,
        after: cursorValue,
        limit: 200,
      });
      busy = false;
      if (cancelled) return;
      if (answer.isError) fail(answer.text);
      else succeed(answer);
    }

    const onVisibility = (): void => {
      if (document.hidden) return;
      if (timer !== null) clearTimeout(timer);
      void poll();
    };
    document.addEventListener("visibilitychange", onVisibility);
    schedule(0);
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [app, sessionId, pollIntervalMs, maxBackoffMs]);

  return { events, cursor, error };
}
