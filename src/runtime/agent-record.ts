/**
 * The per-session record of the agent processes (FR-L-8, FR-L-9, NFR-4).
 *
 * A session directory holds a small JSON file next to its event log and its
 * metadata snapshot. The file names every agent the session started and what
 * the runtime knows about its process: the canonical path, the launch vector,
 * the process and process-group ids, when it started, and the ACP session id
 * that can be loaded again. It is written atomically with the permissions of
 * the configuration directory (FR-L-11).
 *
 * The record is what makes a crash recoverable: the next daemon reads it and
 * can tell a leftover agent process from an unrelated one before it signals
 * anything (FR-L-9).
 *
 * @file The per-session record of the agent processes.
 */
import { readFileSync, renameSync } from "node:fs";
import path from "node:path";
import { createPrivateDirectory, writeStateFile } from "./events.js";
import type { AgentStatus } from "./types.js";

/** The name of the agent record inside the session directory. */
export const AGENT_RECORD_NAME = "agents.json";

/**
 * What the runtime remembers about one agent process.
 *
 * Every field is optional except the identity of the agent, because a record
 * written before the process started has no id yet, and a record of a process
 * that is gone has none any more.
 */
export interface AgentProcessRecord {
  /** The canonical path of the agent. */
  readonly path: string;
  /** The kind of agent. */
  readonly kind: string;
  /** The process id, when the process was started. */
  readonly pid?: number;
  /** The process-group id, when the process leads a group of its own. */
  readonly pgid?: number;
  /** The argument vector the process was started with. */
  readonly argv: readonly string[];
  /** When the process started. */
  readonly startedAt: string;
  /** The ACP session id, so that the session can be loaded again (FR-L-8). */
  readonly acpSessionId?: string;
  /** The status the agent had when the record was written. */
  readonly status: AgentStatus | "unknown";
  /** Whether the agent is unmanaged (FR-P-2). */
  readonly unmanaged?: boolean;
  /** The worktree of the agent, when it has one. */
  readonly worktree?: { branch: string; path: string };
  /** Whether the agent is the root of its session. */
  readonly root?: boolean;
  /** When the agent last did something, for the idle unload (FR-R-6). */
  readonly lastActivityAt?: string;
}

/**
 * The file a session keeps its agent records in.
 *
 * @param directory - The directory of the session.
 * @returns The path of the record file.
 */
export function agentRecordPath(directory: string): string {
  return path.join(directory, AGENT_RECORD_NAME);
}

/**
 * Reads the agent records of a session.
 *
 * @param directory - The directory of the session.
 * @returns The records, or an empty list when there is no readable record.
 */
export function readAgentRecords(directory: string): AgentProcessRecord[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(agentRecordPath(directory), "utf-8"));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (entry): entry is AgentProcessRecord =>
      Boolean(entry) &&
      typeof entry === "object" &&
      typeof (entry as { path?: unknown }).path === "string",
  );
}

/**
 * Writes the agent records of a session atomically.
 *
 * @param directory - The directory of the session.
 * @param records - The records to write.
 * @returns The path of the file the records were written to.
 */
export function writeAgentRecords(
  directory: string,
  records: readonly AgentProcessRecord[],
): string {
  createPrivateDirectory(directory);
  const file = agentRecordPath(directory);
  const temporary = `${file}.tmp`;
  writeStateFile(temporary, `${JSON.stringify(records, null, 2)}\n`);
  renameSync(temporary, file);
  return file;
}

/**
 * Adds or replaces the record of one agent.
 *
 * @param directory - The directory of the session.
 * @param path - The canonical path of the agent.
 * @param record - What is known about the process of the agent.
 * @returns Every record of the session afterwards.
 */
export function putAgentRecord(
  directory: string,
  path: string,
  record: AgentProcessRecord,
): AgentProcessRecord[] {
  const records = readAgentRecords(directory);
  const next = records.filter((entry) => entry.path !== path);
  next.push(record);
  writeAgentRecords(directory, next);
  return next;
}

/**
 * Changes the fields of one record, when it is there.
 *
 * @param directory - The directory of the session.
 * @param path - The canonical path of the agent.
 * @param changes - The fields to change.
 * @returns Every record of the session afterwards.
 */
export function patchAgentRecord(
  directory: string,
  path: string,
  changes: Partial<AgentProcessRecord>,
): AgentProcessRecord[] {
  const records = readAgentRecords(directory).map((record) =>
    record.path === path ? { ...record, ...changes } : record,
  );
  writeAgentRecords(directory, records);
  return records;
}

/**
 * The record of the root of a session.
 *
 * @param directory - The directory of the session.
 * @returns The record of the root, or null when the session has none.
 */
export function rootRecord(directory: string): AgentProcessRecord | null {
  return (
    readAgentRecords(directory).find(
      (record) => record.root === true || record.path === "/root",
    ) ?? null
  );
}
