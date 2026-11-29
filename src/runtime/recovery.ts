/**
 * The recovery of the sessions after a daemon restart (FR-L-8, FR-L-9, S-5).
 *
 * A daemon that starts reads the metadata snapshots to find the sessions,
 * opens each event log, folds it into the session, invalidates the requests
 * of the previous run that no longer wait for anyone, cleans the agent
 * processes a crash left behind and writes the snapshot back. It never starts
 * an agent: a root is only started when the user asks for the session to
 * continue (FR-S-5).
 *
 * The fold is the same fold the live runtime uses (`Session.apply` and the
 * kernel reducers), so a restart shows the state the running daemon held. The
 * unread mail comes from the per-piece `mail.posted` records, which is why a
 * daemon killed with SIGKILL no longer loses it (A-27, the one visible change
 * of S-5).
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
import { EventLog, readSnapshot, type EventRecord } from "./events.js";
import { reduce } from "./kernel/reduce.js";
import type { KernelState } from "./kernel/reduce.js";
import type { Session } from "./session.js";
import type { RuntimeState } from "./state.js";
import type {
  Limits,
  SessionMetadata,
  SessionPause,
  SessionState,
} from "./types.js";
import { DEFAULT_LIMITS } from "./types.js";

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
  /** How many pieces of unread mail the fold put back. */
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
 * Recovers the sessions of the daemon (FR-L-8, FR-L-9, S-5).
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
    const snapshot = readSnapshot(sessionDir);
    if (!snapshot) continue;
    const log = new EventLog(sessionDir, state.clock);
    const events = log.readAll();
    const folded = reduce(events);
    const metadata = metadataOf(id, folded, snapshot);
    const limits: Limits = { ...DEFAULT_LIMITS, ...metadata.limits };
    const session = state.sessions.restore(id, metadata, log, limits);
    replay(session, events);
    seedFromSnapshot(session, events, snapshot);
    const active = session.metadata.state !== "ended";
    let restoredMail = 0;
    if (active) {
      invalidatePending(session);
      for (const node of session.tree.list()) {
        if (!ALIVE_STATUSES.includes(node.status)) continue;
        session.setAgentStatus(node.path, "interrupted", "daemon_stop");
      }
      const started = log.append("daemon.started", undefined, {
        pid: guard.selfPid,
        recovered: true,
      });
      session.apply(started);
      session.writeSnapshot();
      restoredMail = unreadCount(session);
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
 * Replays the events of a log through the live fold.
 *
 * The events are applied in order. The events of an older log that the
 * current code no longer writes are applied after them: a `mailbox.unread`
 * record for a mailbox that has no per-piece mail, and a runtime summary that
 * was an ordinary event of the runtime channel.
 *
 * @param session - The session to fill.
 * @param events - The events of the session.
 */
function replay(session: Session, events: readonly EventRecord[]): void {
  const posted = new Set<string>();
  for (const event of events) {
    if (event.type !== "mail.posted") continue;
    const recipient =
      typeof event.data.recipient === "string"
        ? event.data.recipient
        : event.agent;
    if (recipient !== undefined) posted.add(recipient);
  }
  for (const event of events) session.apply(event);
  for (const event of events) {
    session.board.applyLegacy(event);
    if (event.type !== "mailbox.unread" || event.agent === undefined) continue;
    if (posted.has(event.agent)) continue;
    session.applyLegacyUnread(event);
  }
}

/**
 * Seeds the state an older log did not record from the snapshot (FR-L-3).
 *
 * The snapshot is a cached projection of the state the log makes. A log
 * written before the accounting became part of the fold may carry no usage
 * or no turn boundary; for such a log the cached projection is the only
 * record, and it is taken as it stands.
 *
 * @param session - The session that was replayed.
 * @param events - The events of the session.
 * @param snapshot - What the snapshot on disk holds.
 */
function seedFromSnapshot(
  session: Session,
  events: readonly EventRecord[],
  snapshot: SessionMetadata,
): void {
  if (!events.some((event) => event.type === "session.state")) {
    session.metadata = { ...session.metadata, state: snapshot.state };
  }
  if (
    !events.some((event) => event.type === "agent.usage") &&
    snapshot.usage !== undefined
  ) {
    session.tracker.restoreUsage(snapshot.usage);
  }
  if (
    !events.some((event) => event.type === "agent.turn_started") &&
    snapshot.activeTimeMs !== undefined
  ) {
    session.tracker.restoreActiveTime(snapshot.activeTimeMs);
  }
}

/**
 * Builds the metadata of a restored session from its fold.
 *
 * The fold is the source; the snapshot is the seed for the fields an older log
 * did not record, which is what the snapshot has always been: a cached
 * projection (FR-L-3).
 *
 * @param id - The identifier of the session.
 * @param folded - What the event log makes of the session.
 * @param snapshot - What the snapshot on disk holds.
 * @returns The metadata of the restored session.
 */
function metadataOf(
  id: string,
  folded: KernelState,
  snapshot: SessionMetadata,
): SessionMetadata {
  const session = folded.session;
  return {
    id,
    title: session.title || snapshot.title,
    agentKind: session.agentKind || snapshot.agentKind,
    workspace: session.workspace || snapshot.workspace,
    state: restoredState(session, snapshot),
    createdAt: session.createdAt || snapshot.createdAt,
    updatedAt: session.updatedAt || snapshot.updatedAt,
    pendingCount: folded.decisions.items.size,
    gitRepository: session.gitRepository,
    ...markerFields(session),
    activeTimeMs: folded.usage.activeTimeMs,
    limits: { ...session.limits } as unknown as Limits,
  };
}

/**
 * The state a restored session starts in.
 *
 * @param session - The metadata the fold built.
 * @param snapshot - What the snapshot on disk holds.
 * @returns The state the session is shown in.
 */
function restoredState(
  session: KernelState["session"],
  snapshot: SessionMetadata,
): SessionState {
  return session.state === "starting"
    ? snapshot.state
    : (session.state as SessionState);
}

/**
 * The optional markers of a restored session.
 *
 * @param session - The metadata the fold built.
 * @returns The fields the session persisted, when they are set.
 */
function markerFields(
  session: KernelState["session"],
): Partial<SessionMetadata> {
  const fields: Record<string, unknown> = {};
  if (session.branch !== undefined) fields.branch = session.branch;
  if (session.error !== undefined) fields.error = session.error;
  if (session.interrupted !== undefined) {
    fields.interrupted = session.interrupted;
  }
  if (session.interruptedAt !== undefined) {
    fields.interruptedAt = session.interruptedAt;
  }
  if (session.unmanaged !== undefined) fields.unmanaged = session.unmanaged;
  if (session.unmanagedReason !== undefined) {
    fields.unmanagedReason = session.unmanagedReason;
  }
  if (session.paused !== undefined) {
    const paused: SessionPause = {
      reason: session.paused.reason as SessionPause["reason"],
      since: session.paused.since,
      summary: session.paused.summary,
    };
    fields.paused = paused;
  }
  if (session.resumeMode !== undefined) {
    fields.resumeMode = session.resumeMode as "load" | "fresh";
  }
  return fields as Partial<SessionMetadata>;
}

/**
 * Invalidates the pending items the previous daemon left (S-5).
 *
 * Nobody waits for an answer anymore, so each open request is decided by the
 * runtime with the reason of the invalidation, and the fold then shows an
 * empty queue.
 *
 * @param session - The session whose queue is invalidated.
 */
function invalidatePending(session: Session): void {
  for (const item of session.decisions.list()) {
    if (item.kind === "permission") {
      const decided = session.log.append("permission.decided", item.agentPath, {
        requestId: item.id,
        rule: item.rule ?? "restart",
        option: null,
        answer: null,
        reason: "invalidated by a restart",
        decidedBy: "runtime",
      });
      session.apply(decided);
      continue;
    }
    const decided = session.log.append("question.decided", item.agentPath, {
      requestId: item.id,
      action: "decline",
      reason: "invalidated by a restart",
      decidedBy: "runtime",
    });
    session.apply(decided);
  }
}

/**
 * Counts the unread mail of a session.
 *
 * @param session - The session to count.
 * @returns The number of unread pieces.
 */
function unreadCount(session: Session): number {
  let count = 0;
  for (const [, mailbox] of session.mailboxes) count += mailbox.unreadCount;
  return count;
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

/** The states that mean the agent can still work. */
const ALIVE_STATUSES: readonly string[] = [
  "pending_init",
  "running",
  "completed",
  "interrupted",
  "errored",
];
