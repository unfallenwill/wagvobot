/**
 * The recovery of the sessions after a daemon restart (FR-L-8, FR-L-9).
 *
 * A daemon that starts reads the metadata snapshots, marks the sessions that
 * did not end as interrupted, rebuilds each tree from its event log, cleans
 * the agent processes a crash left behind and puts the unread mail back into
 * the mailboxes. It never starts an agent: a root is only started when the
 * user asks for the session to continue (FR-S-5).
 *
 * The leftover cleanup verifies what it kills. A record that names a process
 * which no longer exists is ignored, and a process whose command line does not
 * match the recorded launch is not touched: a recycled process id must never
 * cost an unrelated process its life. The daemon itself is never signalled.
 *
 * @file The recovery of the sessions after a daemon restart.
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import {
  readAgentRecords,
  writeAgentRecords,
  type AgentProcessRecord,
} from "./agent-record.js";
import { rebuildBoard } from "./board.js";
import { EventLog, readSnapshot, type EventRecord } from "./events.js";
import { readReportedUsage } from "./limits.js";
import type { MailKind } from "./mailbox.js";
import type { Session } from "./session.js";
import type { RuntimeState } from "./state.js";
import { ALIVE_STATUSES, ROOT_PATH } from "./tree.js";
import {
  DEFAULT_LIMITS,
  type AgentKind,
  type AgentStatus,
  type SessionMetadata,
} from "./types.js";

/**
 * What the recovery did, for the log and the tests.
 */
export interface RecoveryReport {
  /** How many sessions were restored from disk. */
  readonly restored: number;
  /** How many of them were marked interrupted. */
  readonly interrupted: number;
  /** How many leftover agent processes were killed. */
  readonly killed: number;
  /** How many pieces of unread mail were put back. */
  readonly restoredMail: number;
}

/**
 * How the recovery looks at and signals a process.
 *
 * The seam exists so that the tests can describe a process instead of
 * starting one.
 */
export interface ProcessGuard {
  /** The process id of the daemon, which is never signalled. */
  readonly selfPid: number;
  /**
   * Whether a process exists.
   *
   * @param pid - The process id.
   * @returns Whether it exists.
   */
  alive(pid: number): boolean;
  /**
   * The command line of a process.
   *
   * @param pid - The process id.
   * @returns The command line, or null when it cannot be read.
   */
  cmdline(pid: number): string | null;
  /**
   * Signals a process or process group.
   *
   * @param pid - The process id, negative for a group.
   * @param signal - The signal to send.
   */
  signal(pid: number, signal: NodeJS.Signals): void;
}

/**
 * The guard the daemon uses: the real process table of the machine.
 */
export const DEFAULT_PROCESS_GUARD: ProcessGuard = {
  selfPid: process.pid,
  alive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  },
  cmdline(pid: number): string | null {
    try {
      return readFileSync(`/proc/${pid}/cmdline`, "utf-8")
        .split("\0")
        .join(" ")
        .trim();
    } catch {
      return null;
    }
  },
  signal(pid: number, signal: NodeJS.Signals): void {
    try {
      process.kill(pid, signal);
    } catch {
      // The process is gone already.
    }
  },
};

/**
 * Whether a command line is the launch the record names.
 *
 * The executable is compared by its base name, because a launcher that a
 * shebang starts shows up as the interpreter followed by the script. Every
 * recorded argument then has to appear in the command line.
 *
 * @param argv - The launch vector of the record.
 * @param cmdline - The command line read from the process.
 * @returns Whether the process is the one the record names.
 */
export function cmdlineMatches(
  argv: readonly string[],
  cmdline: string,
): boolean {
  if (argv.length === 0 || cmdline.length === 0) return false;
  const executable = argv[0] ?? "";
  const head = path.basename(executable);
  const firstToken = cmdline.split(/\s+/).find((token) => token.length > 0);
  const headMatches =
    head.length > 0 &&
    (path.basename(firstToken ?? "") === head || cmdline.includes(executable));
  if (!headMatches) return false;
  return argv.every((argument) => {
    const base = path.basename(argument);
    return (
      base.length === 0 || cmdline.includes(base) || cmdline.includes(argument)
    );
  });
}

/**
 * Recovers the sessions of the daemon (FR-L-8, FR-L-9).
 *
 * @param state - The resident state of the daemon.
 * @param guard - How processes are looked at and signalled.
 * @returns What the recovery did.
 */
export function recoverState(
  state: RuntimeState,
  guard: ProcessGuard = DEFAULT_PROCESS_GUARD,
): RecoveryReport {
  const directory = state.sessions.directory;
  const report = { restored: 0, interrupted: 0, killed: 0, restoredMail: 0 };
  let ids: string[];
  try {
    ids = readdirSync(directory);
  } catch {
    return report;
  }
  for (const id of ids) {
    const sessionDir = path.join(directory, id);
    const metadata = readSnapshot(sessionDir);
    if (!metadata) continue;
    const log = new EventLog(sessionDir, state.clock);
    const events = log.readAll();
    const active = metadata.state !== "ended";
    const interruptedAt = state.clock.timestamp();
    const limits = { ...DEFAULT_LIMITS, ...metadata.limits };
    const session = state.sessions.restore(
      id,
      active
        ? {
            ...metadata,
            state: "idle",
            interrupted: true,
            interruptedAt,
            updatedAt: interruptedAt,
          }
        : metadata,
      log,
      limits,
    );
    rebuildTree(session, events);
    rebuildBoard(session, events);
    restoreAccounting(session, events, metadata);
    let restoredMail = 0;
    if (active) {
      restoredMail = restoreUnread(session, events);
      for (const node of session.tree.list()) {
        if (!ALIVE_STATUSES.includes(node.status)) continue;
        session.tree.setStatus(node.path, "interrupted");
        log.append("agent.status", node.path, {
          status: "interrupted",
          reason: "daemon_stop",
        });
      }
      log.append("daemon.started", undefined, {
        pid: guard.selfPid,
        recovered: true,
      });
      session.writeSnapshot();
      report.interrupted += 1;
    }
    report.killed += cleanLeftovers(session, log, guard);
    report.restoredMail += restoredMail;
    report.restored += 1;
    log.close();
  }
  return report;
}

/**
 * Restores the accounting of a session from its log and its snapshot.
 *
 * The usage comes from the event log when it holds usage reports, because the
 * log is the durable record of what the agents did; a snapshot that carries
 * usage but a log that does not is the fallback. The active time is only in
 * the snapshot (FR-R-3, FR-R-4, FR-L-8).
 *
 * @param session - The session to restore.
 * @param events - The events of the session.
 * @param metadata - The metadata the snapshot carried.
 */
function restoreAccounting(
  session: Session,
  events: readonly EventRecord[],
  metadata: SessionMetadata,
): void {
  if (!rebuildUsage(session, events) && metadata.usage) {
    session.tracker.restoreUsage(metadata.usage);
  }
  session.tracker.restoreActiveTime(metadata.activeTimeMs ?? 0);
}

/**
 * Replays the usage reports of the event log (FR-R-3, FR-L-8).
 *
 * The reports are cumulative, so replaying them in order rebuilds the totals
 * of every agent and leaves the tracker ready for the delta of the next
 * report. The session is not paused here; the restored totals make the next
 * check, or the next report, pause it at the same point it would have paused
 * before the restart.
 *
 * @param session - The session to restore.
 * @param events - The events of the session.
 * @returns Whether the log carried a usage report.
 */
export function rebuildUsage(
  session: Session,
  events: readonly EventRecord[],
): boolean {
  let replayed = false;
  for (const event of events) {
    if (event.type !== "agent.usage" || event.agent === undefined) continue;
    session.tracker.recordUsage(event.agent, readReportedUsage(event.data));
    replayed = true;
  }
  return replayed;
}

/**
 * Rebuilds the tree of a session from its event log (FR-L-8).
 *
 * The spawn events name the canonical paths; the parent of an agent is its
 * path without the last segment, and its task name is the last segment. The
 * worktree events attach the worktrees, and the last status event of an agent
 * is the state it had when the daemon stopped.
 *
 * @param session - The session to rebuild.
 * @param events - The events of the session.
 */
export function rebuildTree(
  session: Session,
  events: readonly EventRecord[],
): void {
  const statuses = new Map<string, AgentStatus>();
  const worktrees = new Map<string, { branch: string; path: string }>();
  // The root has to exist before a child event can attach to it, even when
  // the log of the session somehow lacks the spawn event of the root.
  if (!session.tree.get(ROOT_PATH)) {
    session.tree.addRoot(session.metadata.agentKind as AgentKind);
  }
  for (const event of events) {
    collectEvent(session, event, statuses, worktrees);
  }
  for (const [agentPath, worktree] of worktrees) {
    session.tree.setWorktree(agentPath, worktree.branch, worktree.path);
    session.addWorktree({
      branch: worktree.branch,
      path: worktree.path,
      taskName: worktree.path.split("/").pop() ?? "agent",
      sessionId: session.id,
      workspace: session.metadata.workspace,
    });
  }
  for (const [agentPath, status] of statuses) {
    session.tree.setStatus(agentPath, status);
  }
}

/**
 * Folds one event of the log into the rebuild of a tree.
 *
 * @param session - The session to rebuild.
 * @param event - The event to read.
 * @param statuses - The last status of every agent, by its path.
 * @param worktrees - The worktree of every agent, by its path.
 */
function collectEvent(
  session: Session,
  event: EventRecord,
  statuses: Map<string, AgentStatus>,
  worktrees: Map<string, { branch: string; path: string }>,
): void {
  if (!event.agent) return;
  if (event.type === "agent.spawned") {
    addSpawnedNode(session, event.agent, event.data);
  }
  if (event.type === "agent.worktree") {
    applyWorktreeEvent(worktrees, event.agent, event.data);
  }
  if (event.type === "agent.status") {
    const status = event.data.status;
    if (typeof status === "string" && isAgentStatus(status)) {
      statuses.set(event.agent, status);
    }
  }
}

/**
 * Folds one worktree event into the rebuild (FR-W-2, FR-W-5).
 *
 * A cleanup that removed the worktree takes it out again, so a rebuild does
 * not show a directory that is gone.
 *
 * @param worktrees - The worktree of every agent, by its path.
 * @param agentPath - The canonical path of the agent.
 * @param data - What the worktree event carried.
 */
function applyWorktreeEvent(
  worktrees: Map<string, { branch: string; path: string }>,
  agentPath: string,
  data: Record<string, unknown>,
): void {
  if (data.action === "discard" || data.action === "remove") {
    worktrees.delete(agentPath);
    return;
  }
  const branch = data.branch;
  const worktreePath = data.path;
  if (typeof branch === "string" && typeof worktreePath === "string") {
    worktrees.set(agentPath, { branch, path: worktreePath });
  }
}

/**
 * Adds one spawned agent to the tree of a session.
 *
 * @param session - The session to rebuild.
 * @param agentPath - The canonical path of the agent.
 * @param data - The data of the spawn event.
 */
function addSpawnedNode(
  session: Session,
  agentPath: string,
  data: Record<string, unknown>,
): void {
  const kind = (
    typeof data.kind === "string" ? data.kind : session.metadata.agentKind
  ) as AgentKind;
  if (agentPath === ROOT_PATH) {
    if (!session.tree.get(ROOT_PATH)) session.tree.addRoot(kind);
    return;
  }
  const separator = agentPath.lastIndexOf("/");
  if (separator <= 0) return;
  const name = agentPath.slice(separator + 1);
  let parent = agentPath.slice(0, separator);
  if (!session.tree.get(parent)) parent = ROOT_PATH;
  if (session.tree.get(agentPath)) return;
  try {
    session.tree.addChild(parent, name, kind);
  } catch {
    // A path that cannot be rebuilt is dropped rather than breaking the tree.
  }
}

/**
 * Whether a string names a status of the tree.
 *
 * @param value - The string to check.
 * @returns Whether it is an agent status.
 */
function isAgentStatus(value: string): value is AgentStatus {
  return (
    value === "pending_init" ||
    value === "running" ||
    value === "completed" ||
    value === "interrupted" ||
    value === "errored" ||
    value === "crashed" ||
    value === "shutdown"
  );
}

/**
 * Puts the unread mail of the log back into the mailboxes (FR-C-3).
 *
 * @param session - The session to restore.
 * @param events - The events of the session.
 * @returns How many pieces of mail were restored.
 */
function restoreUnread(
  session: Session,
  events: readonly EventRecord[],
): number {
  let restored = 0;
  for (const event of events) {
    if (event.type !== "mailbox.unread" || !event.agent) continue;
    const kind = event.data.kind;
    if (typeof kind !== "string") continue;
    session.mailbox(event.agent).restore([
      {
        id: typeof event.data.id === "number" ? event.data.id : 0,
        kind: kind as MailKind,
        payload: event.data.payload,
        at: typeof event.data.at === "string" ? event.data.at : "",
        atBoundary: false,
        wakes: false,
        read: false,
      },
    ]);
    restored += 1;
  }
  return restored;
}

/**
 * Kills the agent processes a crash left behind (FR-L-9, NFR-4).
 *
 * @param session - The session whose records are checked.
 * @param log - The event log of the session.
 * @param guard - How processes are looked at and signalled.
 * @returns How many processes were killed.
 */
function cleanLeftovers(
  session: Session,
  log: EventLog,
  guard: ProcessGuard,
): number {
  const records = readAgentRecords(session.directory);
  if (records.length === 0) return 0;
  let killed = 0;
  for (const record of records) {
    if (killLeftover(record, guard, log)) killed += 1;
  }
  writeAgentRecords(
    session.directory,
    records.map((record) => {
      const { pid: _pid, pgid: _pgid, ...rest } = record;
      void _pid;
      void _pgid;
      return rest;
    }),
  );
  return killed;
}

/**
 * Kills one recorded process when it is still the one the record names.
 *
 * @param record - The record of the process.
 * @param guard - How processes are looked at and signalled.
 * @param log - The event log of the session.
 * @returns Whether a process was killed.
 */
function killLeftover(
  record: AgentProcessRecord,
  guard: ProcessGuard,
  log: EventLog,
): boolean {
  const pid = record.pid;
  if (pid === undefined || !maySignal(record, guard)) return false;
  if (!guard.alive(pid)) return false;
  const cmdline = guard.cmdline(pid);
  if (cmdline === null || !cmdlineMatches(record.argv, cmdline)) return false;
  const target =
    record.pgid !== undefined && record.pgid > 0 ? -record.pgid : pid;
  guard.signal(target, "SIGKILL");
  log.append("daemon.leftover_killed", record.path, {
    pid,
    pgid: record.pgid ?? null,
  });
  return true;
}

/**
 * Whether a record may be signalled at all.
 *
 * @param record - The record of the process.
 * @param guard - How processes are looked at.
 * @returns Whether the process is not the daemon itself.
 */
function maySignal(record: AgentProcessRecord, guard: ProcessGuard): boolean {
  const pid = record.pid;
  if (pid === undefined) return false;
  if (pid === guard.selfPid) return false;
  if (record.pgid !== undefined && Math.abs(record.pgid) === guard.selfPid) {
    return false;
  }
  return true;
}
