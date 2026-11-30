/**
 * The append-only event log and the metadata snapshot (FR-L-2, FR-L-3, FR-L-4).
 *
 * The log of a session is a file of JSON objects, one per line. It is only
 * ever appended to, so that a crash cannot damage what is already written
 * (NFR-4). A half-written line at the end is discarded when the log is read
 * again (FR-L-9).
 *
 * The snapshot of a session is rewritten atomically whenever its state
 * changes: the new text is written into a temporary file in the same
 * directory and then renamed over the old one. Listing the sessions therefore
 * never replays the event logs.
 *
 * @file The append-only event log and the metadata snapshot.
 */
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import {
  EVENT_SCHEMAS,
  type EventData,
  type EventKey,
} from "./kernel/events/registry.js";
import { systemClock } from "./port-defaults/index.js";
import type { Clock } from "./ports/clock.js";
import type { SessionMetadata } from "./types.js";

/** The name of the event log inside the session directory. */
export const EVENT_LOG_NAME = "events.jsonl";

/** The name of the metadata snapshot inside the session directory. */
export const SNAPSHOT_NAME = "meta.json";

/** How long the text of an event may be in the list view (FR-L-4). */
export const MAX_TEXT_BYTES = 8192;

/** The permission a directory of the configuration directory gets (FR-L-11). */
export const DIRECTORY_MODE = 0o700;

/** The permission a file of the configuration directory gets (FR-L-11). */
export const FILE_MODE = 0o600;

/**
 * The marker that says the text of an event was cut short.
 */
export const TRUNCATED_MARKER = "…[truncated]";

/**
 * One event of a session log.
 */
export interface EventRecord {
  /** The number of the event within its session; it never repeats. */
  readonly seq: number;
  /** When the event was written. */
  readonly ts: string;
  /** The type of the event, as in the table of FR-L-2. */
  readonly type: string;
  /** The agent the event is about, when it is about one. */
  readonly agent?: string;
  /** What the event carries. */
  readonly data: Record<string, unknown>;
}

/**
 * Creates a directory with the permissions of the configuration directory.
 *
 * The mode is set again afterwards, because a directory that already existed
 * keeps the mode it had (FR-L-11).
 *
 * @param directory - The directory to create.
 */
export function createPrivateDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: DIRECTORY_MODE });
  chmodSync(directory, DIRECTORY_MODE);
}

/**
 * Writes a file with the permissions of the configuration directory.
 *
 * @param file - The file to write.
 * @param content - What to write into it.
 */
export function writeStateFile(file: string, content: string): void {
  writeFileSync(file, content, { mode: FILE_MODE });
  chmodSync(file, FILE_MODE);
}

/**
 * Cuts the text of an event short and says that it was cut.
 *
 * @param value - The value to cut.
 * @returns The value, cut short when it is too long.
 */
export function truncateText(value: unknown): unknown {
  if (typeof value !== "string") return value;
  if (Buffer.byteLength(value, "utf-8") <= MAX_TEXT_BYTES) return value;
  const marker = TRUNCATED_MARKER;
  const room = MAX_TEXT_BYTES - Buffer.byteLength(marker, "utf-8");
  return `${Buffer.from(value, "utf-8").subarray(0, room).toString("utf-8")}${marker}`;
}

/**
 * The event log of one session.
 */
export class EventLog {
  /** The directory the log lives in. */
  readonly directory: string;
  /** The file the log is written to. */
  readonly file: string;
  /** The number of the last event that was written. */
  #seq: number;
  /** The file descriptor of the log. */
  #fd: number | null = null;
  /** The clock every timestamp of the log comes from. */
  readonly #clock: Clock;

  /**
   * Opens the log of a session, creating it when it is not there yet.
   *
   * @param directory - The directory of the session.
   * @param clock - The clock the event timestamps come from.
   */
  constructor(directory: string, clock: Clock = systemClock) {
    this.directory = directory;
    this.#clock = clock;
    this.file = path.join(directory, EVENT_LOG_NAME);
    createPrivateDirectory(directory);
    if (!existsSync(this.file)) {
      writeStateFile(this.file, "");
    }
    this.#seq = this.readAll().at(-1)?.seq ?? 0;
    this.#repairTrailingLine();
  }

  /**
   * The number of the last event that was written.
   *
   * @returns The number of the last event.
   */
  get lastSeq(): number {
    return this.#seq;
  }

  /**
   * Appends an event to the log.
   *
   * The name has to be one of the registry, and the data has to satisfy the
   * schema of that name (FR-K-9). A name the registry does not hold cannot be
   * passed: the parameter is typed as a registry key.
   *
   * @param type - The kind of event, one of the registry.
   * @param agent - The agent the event is about, when it is about one.
   * @param data - What the event carries; its type comes from the schema.
   * @returns The event that was written.
   */
  append<K extends EventKey>(
    type: K,
    agent: string | undefined,
    data: EventData<K>,
  ): EventRecord {
    EVENT_SCHEMAS[type].parse(data);
    this.#seq += 1;
    const event: EventRecord = {
      seq: this.#seq,
      ts: this.#clock.timestamp(),
      type,
      ...(agent ? { agent } : {}),
      data,
    };
    const line = `${JSON.stringify(event)}\n`;
    if (this.#fd === null) {
      this.#fd = openSync(this.file, "a", FILE_MODE);
      chmodSync(this.file, FILE_MODE);
    }
    writeSync(this.#fd, line);
    return event;
  }

  /**
   * Cuts the half-written line a crash left at the end of the log.
   *
   * A crash can leave a line that was not finished. That line is discarded
   * when the log is read again (FR-L-9); it is cut here as well, so that the
   * next event starts on a line of its own.
   */
  #repairTrailingLine(): void {
    let content: string;
    try {
      content = readFileSync(this.file, "utf-8");
    } catch {
      return;
    }
    if (content.length === 0 || content.endsWith("\n")) return;
    const lastBreak = content.lastIndexOf("\n");
    truncateSync(this.file, lastBreak + 1);
    chmodSync(this.file, FILE_MODE);
  }

  /**
   * Reads every event of the log.
   *
   * A trailing half-written line is discarded: the crash that wrote it must
   * not damage the events before it (FR-L-9).
   *
   * @returns The events of the log, in the order they were written.
   */
  readAll(): EventRecord[] {
    let content: string;
    try {
      content = readFileSync(this.file, "utf-8");
    } catch {
      return [];
    }
    const events: EventRecord[] = [];
    for (const line of content.split("\n")) {
      if (!line.trim()) continue;
      try {
        events.push(JSON.parse(line) as EventRecord);
      } catch {
        // The last line was cut in half by a crash: it is dropped.
        break;
      }
    }
    return events;
  }

  /**
   * Reads the events after a cursor, in the view the list uses.
   *
   * The text of an event is cut short here; the whole text comes from
   * {@link EventLog.get} (FR-L-4).
   *
   * @param after - The number of the last event the caller has.
   * @param limit - How many events to return at most.
   * @returns The events after the cursor.
   */
  list(after: number, limit: number): EventRecord[] {
    return this.readAll()
      .filter((event) => event.seq > after)
      .slice(0, limit)
      .map((event) => ({
        ...event,
        data: truncateData(event.data),
      }));
  }

  /**
   * Reads one event with its whole text.
   *
   * @param seq - The number of the event.
   * @returns The event, or null when the log does not hold it.
   */
  get(seq: number): EventRecord | null {
    return this.readAll().find((event) => event.seq === seq) ?? null;
  }

  /**
   * Closes the log.
   */
  close(): void {
    if (this.#fd === null) return;
    closeSync(this.#fd);
    this.#fd = null;
  }
}

/**
 * Cuts the long texts of the data of an event short.
 *
 * @param data - The data of the event.
 * @returns The data, with its long texts cut short.
 */
function truncateData(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    out[key] = truncateText(value);
  }
  return out;
}

/**
 * Writes the metadata snapshot of a session.
 *
 * The new text goes into a temporary file in the same directory and is then
 * renamed over the old one, so that a reader never sees half a snapshot
 * (FR-L-3).
 *
 * @param directory - The directory of the session.
 * @param metadata - The metadata to write.
 * @returns The path of the snapshot.
 */
export function writeSnapshot(
  directory: string,
  metadata: SessionMetadata,
): string {
  createPrivateDirectory(directory);
  const file = path.join(directory, SNAPSHOT_NAME);
  const temporary = `${file}.tmp`;
  writeStateFile(temporary, `${JSON.stringify(metadata, null, 2)}\n`);
  renameSync(temporary, file);
  chmodSync(file, FILE_MODE);
  return file;
}

/**
 * Writes the metadata snapshot of a session, swallowing a failure.
 *
 * The snapshot is only a cache of what the event log already holds, so a
 * failure to write it must not bring down the caller (FR-L-3). The failure is
 * handed to `onFailure` so that the runtime can record it as
 * `runtime.effect_failed` (D-38); the caller keeps the log and can go on. The
 * returned path tells the caller whether the write worked.
 *
 * @param directory - The directory of the session.
 * @param metadata - The metadata to write.
 * @param onFailure - Called with the failure before it is swallowed.
 * @returns The path of the snapshot, or undefined when it could not be written.
 */
export function writeSnapshotSafe(
  directory: string,
  metadata: SessionMetadata,
  onFailure?: (error: unknown) => void,
): string | undefined {
  try {
    return writeSnapshot(directory, metadata);
  } catch (error) {
    onFailure?.(error);
    return undefined;
  }
}

/**
 * The event names the previous version wrote and this one does not.
 *
 * The seven names S-12 settled are joined by the legacy `mailbox.unread`
 * record, which the current version no longer writes. A log that holds any of
 * them was written by an earlier version.
 */
export const EARLIER_VERSION_EVENT_TYPES: ReadonlySet<string> = new Set([
  "session.state",
  "session.limits",
  "agent.status",
  "agent.worktree",
  "agent.ask_first",
  "tool.called",
  "tool.returned",
  "mailbox.unread",
]);

/**
 * Whether the event log of a session was written by an earlier version.
 *
 * The log is read once and the scan stops at the first old name. A directory
 * without a log has no event of the previous format, so it is not refused
 * here; the caller decides from what else the directory holds.
 *
 * @param directory - The directory of the session.
 * @returns Whether the log holds an event of the previous format.
 */
export function hasEarlierVersionEvent(directory: string): boolean {
  let content: string;
  try {
    content = readFileSync(path.join(directory, EVENT_LOG_NAME), "utf-8");
  } catch {
    return false;
  }
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      // The last line was cut in half by a crash: nothing follows it.
      break;
    }
    const type = (event as { type?: unknown } | null)?.type;
    if (typeof type === "string" && EARLIER_VERSION_EVENT_TYPES.has(type)) {
      return true;
    }
  }
  return false;
}

/**
 * Reads the metadata snapshot of a session.
 *
 * @param directory - The directory of the session.
 * @returns The metadata, or null when there is none or it cannot be read.
 */
export function readSnapshot(directory: string): SessionMetadata | null {
  try {
    const parsed = JSON.parse(
      readFileSync(path.join(directory, SNAPSHOT_NAME), "utf-8"),
    ) as SessionMetadata;
    return parsed && typeof parsed.id === "string" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Appends a line to a file of the configuration directory.
 *
 * @param file - The file to append to.
 * @param line - The line to append.
 */
export function appendStateLine(file: string, line: string): void {
  appendFileSync(file, line, { mode: FILE_MODE });
  // A file that already existed keeps the mode it had.
  chmodSync(file, FILE_MODE);
}
