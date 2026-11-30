/**
 * The session manager (FR-S-1..FR-S-7).
 *
 * A session holds the tree of its agents, their mailboxes, its limits and
 * its event log. The manager creates the sessions, lists them, reads their
 * snapshots and ends them.
 *
 * The manager never runs an agent: it asks the layer that can, through the
 * {@link AgentStarter} seam, and records what came back. Without a starter
 * the session is created and the intent to start the root is returned, and
 * the milestone that wires the ACP layer fulfils it.
 *
 * @file The session manager of the wagvobot runtime.
 */
import { readdirSync, rmSync } from "node:fs";
import path from "node:path";
import {
  EventLog,
  createPrivateDirectory,
  hasEarlierVersionEvent,
  readSnapshot,
  truncateText,
  writeSnapshotSafe,
  type EventRecord,
} from "./events.js";
import { messageTextOf } from "./acp/events.js";
import {
  readAgentRecords,
  rootRecord,
  writeAgentRecords,
} from "./agent-record.js";
import {
  Board,
  BoardError,
  DEFAULT_CHANNELS,
  composePost,
  isValidChannelName,
  notifiedOf,
  postEventData,
  previewOf,
  type BoardChannelState,
  type BoardPostInput,
  type BoardPostOutcome,
  type BoardSubscriptions,
  type BoardTarget,
} from "./board.js";
import {
  DecisionQueue,
  type PendingAnswer,
  type PendingItem,
} from "./decisions.js";
import { LimitTracker } from "./limits.js";
import { wakeInputText } from "./mail-delivery.js";
import {
  MAIL_RULES,
  Mailbox,
  type MailItem,
  type MailKind,
} from "./mailbox.js";
import {
  coordinationPolicyFor,
  DEFAULT_PROFILE,
  renderResumeDigest,
  resumeDigestTemplate,
  wrapSpawnTask,
  type Profile,
} from "./profile.js";
import type { CoordinationPolicy } from "./kernel/policy.js";
import {
  AgentTree,
  ALIVE_STATUSES,
  checkAdmission,
  recordWorktree,
  removeWorktree as removeTreeWorktree,
  ROOT_PATH,
  type AgentNode,
} from "./tree.js";
import {
  apply as applyKernel,
  emptyKernelState,
  type KernelState,
} from "./kernel/reduce.js";
import { timeOf } from "./kernel/event.js";
import { mailboxOf } from "./kernel/mailbox.js";
import type { SessionStateData } from "./kernel/session.js";
import type { EffectKind } from "./kernel/events/registry.js";
import { appendEffectFailure, effectFailureReason } from "./effect-failure.js";
import { runGitSync } from "./git-environment.js";
import { systemClock, systemRandom } from "./port-defaults/index.js";
import type { Clock, TimerHandle } from "./ports/clock.js";
import type { RandomSource } from "./ports/random.js";
import { WorktreeManager, type WorktreeInfo } from "./worktree.js";

/**
 * The shape of a session id (FR-S-1).
 *
 * An id is `s-`, a base-36 timestamp, another dash and the alphanumeric noise
 * of the id. The pattern is anchored, so an id that holds a path separator,
 * `..`, an absolute path or nothing at all cannot pass.
 */
export const SESSION_ID_PATTERN = /^s-[0-9a-z]+-[0-9a-z]+$/;

/**
 * Whether a value has the shape of a session id.
 *
 * @param id - The value a caller handed in.
 * @returns Whether the value may be used as a session id.
 */
export function isValidSessionId(id: string): boolean {
  return SESSION_ID_PATTERN.test(id);
}

/**
 * Refuses an id that could address a path outside the session directory.
 *
 * @param id - The id a caller handed in.
 * @throws Error when the id does not have the shape of a session id.
 */
function assertValidSessionId(id: string): void {
  if (isValidSessionId(id)) return;
  throw new Error(
    `The session id "${id}" is not valid: a session id looks like s-<time>-<noise> and holds no path.`,
  );
}

/**
 * The error a lookup raises for a session recorded by an earlier version.
 *
 * The log of such a session is neither migrated nor deleted, and this version
 * does not open it (A-41).
 */
export class EarlierVersionSessionError extends Error {
  /** The identifier of the session. */
  readonly sessionId: string;

  /**
   * Builds the error.
   *
   * @param sessionId - The identifier of the session.
   */
  constructor(sessionId: string) {
    super(
      `The session ${sessionId} was recorded by an earlier version and cannot be opened.`,
    );
    this.name = "EarlierVersionSessionError";
    this.sessionId = sessionId;
  }
}

/**
 * Refuses to touch a session an earlier version recorded (A-41).
 *
 * @param directory - The directory of the session.
 * @param id - The identifier of the session.
 * @param live - Whether the session is open in this process.
 * @throws Error when the session was recorded by an earlier version.
 */
function assertNotEarlierVersion(
  directory: string,
  id: string,
  live: boolean,
): void {
  if (live || !hasEarlierVersionEvent(directory)) return;
  throw new EarlierVersionSessionError(id);
}

/**
 * The git state of a working directory, as the session records it.
 */
export interface WorkspaceGitState {
  /** Whether the directory is inside a git repository. */
  readonly gitRepository: boolean;
  /** The current branch, when the repository is on one. */
  readonly branch?: string;
}

/**
 * Reads the git state of a working directory (FR-S-1 step 1).
 *
 * A directory that is not a repository, or a git command that fails, yields
 * `gitRepository: false` and no branch; the probe never fails a session.
 *
 * @param workspace - The working directory of the session.
 * @returns What the session records about its git state.
 */
export function readWorkspaceGitState(workspace: string): WorkspaceGitState {
  try {
    const inside = runGitSync(["rev-parse", "--is-inside-work-tree"], {
      cwd: workspace,
      timeout: 2000,
    }).trim();
    if (inside !== "true") return { gitRepository: false };
    const branch = runGitSync(["branch", "--show-current"], {
      cwd: workspace,
      timeout: 2000,
    }).trim();
    return {
      gitRepository: true,
      ...(branch.length > 0 ? { branch } : {}),
    };
  } catch {
    return { gitRepository: false };
  }
}
import {
  DEFAULT_LIMITS,
  type AgentKind,
  type AgentStatus,
  type AgentUsageReport,
  type Limits,
  type ReportedUsage,
  type SessionMetadata,
  type SessionPause,
  type SessionState,
  type SessionUsageReport,
  type SpawnErrorCode,
} from "./types.js";

/**
 * What the runtime tells the layer that runs the agents.
 */
export interface AgentStartIntent {
  /** The canonical path the agent gets. */
  readonly path: string;
  /** The kind of agent to run. */
  readonly kind: AgentKind;
  /** The directory the agent works in. */
  readonly cwd: string;
  /** The id of the session the agent belongs to. */
  readonly sessionId: string;
  /** Whether the agent works in a worktree of its own. */
  readonly worktree?: boolean;
}

/**
 * What a turn needs beyond its text (FR-K-10.2).
 */
export interface AgentSendOptions {
  /** The event that caused the input, for the event log (A-39). */
  readonly cause?: number;
  /** Whether the pending mail rides on this input; true by default. */
  readonly attachMail?: boolean;
  /** The mail numbers the input itself already carries as its text. */
  readonly omitMail?: readonly number[];
}

/**
 * The handle of a running agent.
 */
export interface AgentHandle {
  /** The canonical path of the agent. */
  readonly path: string;
  /**
   * Gives the agent something to work on.
   *
   * @param text - What the agent is to do.
   * @param reason - Why the input is sent, for the event log.
   * @param options - The cause of the input and how it carries mail.
   */
  send(
    text: string,
    reason?: string,
    options?: AgentSendOptions,
  ): Promise<void>;
  /** Stops the turn the agent is running. */
  interrupt(): Promise<void>;
  /** Asks the agent to leave. */
  close(): Promise<void>;
  /** Kills the process group at once, for a stop that overran its window. */
  kill?(): void;
}

/**
 * The seam that starts the agents.
 *
 * The runtime core does not know how an agent is started; the layer that
 * speaks the protocol does.
 */
export interface AgentStarter {
  /**
   * Starts an agent and hands back its handle.
   *
   * @param intent - What to start.
   * @param log - The log of the session, so that the starter can record the
   *   steps of its own work.
   * @returns The handle of the agent.
   */
  start(intent: AgentStartIntent, log: EventLog): Promise<AgentHandle>;
  /**
   * Opens an ACP session that was started before, on a new process.
   *
   * @param intent - What to start.
   * @param acpSessionId - The ACP session id to load (FR-L-8).
   * @param log - The log of the session.
   * @returns The handle of the agent.
   */
  resume?(
    intent: AgentStartIntent,
    acpSessionId: string,
    log: EventLog,
  ): Promise<AgentHandle>;
}

/**
 * The options of a session.
 */
export interface CreateSessionInput {
  /** The kind of agent the session runs. */
  readonly agentKind: AgentKind;
  /** The working directory of the session. */
  readonly workspace: string;
  /** The title the user gave the session. */
  readonly title?: string;
  /** The limits the session starts with. */
  readonly limits?: Partial<Limits>;
  /** Whether the user confirmed an unmanaged root (FR-P-2, A-10). */
  readonly confirmUnmanaged?: boolean;
  /**
   * The git state of the workspace, when the caller already knows it.
   *
   * A replay reads it from the recording instead of probing the workspace,
   * which keeps a replay from running git. Every ordinary caller leaves it
   * out and gets the probe, exactly as before.
   */
  readonly gitState?: WorkspaceGitState;
}

/**
 * Why a spawn was refused (FR-T-4).
 */
type SpawnRefusal = { code: SpawnErrorCode; reason: string };

/**
 * The process counts the whole daemon keeps (A-1).
 */
export interface GlobalAdmission {
  /**
   * Counts the agents alive across every session.
   *
   * @returns The number of living agents of the daemon.
   */
  alive: () => number;
  /**
   * The number of processes the daemon may run.
   *
   * @returns The global process limit.
   */
  limit: () => number;
}

/**
 * One session of the runtime.
 */
export class Session {
  /** The identifier the session is known by. */
  readonly id: string;
  /** The state the event log folds to; the only state the session holds. */
  readonly #state: KernelState;
  /** The metadata the snapshot seeded, for the fields an older log omits. */
  readonly #metadataSeed: SessionMetadata;
  /** The tree of the agents. */
  readonly tree: AgentTree;
  /** The views of the mailboxes, by their canonical path. */
  readonly #mailboxViews = new Map<string, Mailbox>();
  /** The limits and the usage of the session. */
  readonly tracker: LimitTracker;
  /** The event log of the session. */
  readonly log: EventLog;
  /** The message board of the session (FR-B-1..FR-B-7). */
  readonly board: Board;
  /** The items that wait for the user. */
  readonly decisions: DecisionQueue;
  /** The layer that starts the agents of this session. */
  readonly starter: AgentStarter | undefined;
  /** The handles of the running agents, by their canonical path. */
  readonly handles = new Map<string, AgentHandle>();
  /** The agents whose `wait_agent` is waiting, by their canonical path. */
  readonly #mailWaiters = new Set<string>();
  /** The listeners that are called when the session has settled. */
  readonly #settledListeners = new Set<() => void>();
  /** Whether the session is being stopped, so nothing may be woken. */
  #stopping = false;
  /** When each agent last did something, for the idle unload (FR-R-6). */
  readonly lastActivity = new Map<string, number>();
  /** The clock of every timestamp of the session. */
  readonly #clock: Clock;
  /** The experiment profile the session runs under (S-8). */
  readonly #profile: Profile;
  /** The coordination policy the profile selects (FR-K-7, FR-K-8). */
  readonly #policy: CoordinationPolicy;
  /** The clock as a plain function, for the idle unload. */
  readonly #now: () => number;
  /** When the event this session applied last was written. */
  #lastEventAt: number | null = null;
  /** How many agent processes the whole daemon runs (A-1). */
  readonly #globalAlive: () => number;
  /** How many agent processes the whole daemon may run (A-1). */
  readonly #globalLimit: () => number;

  /**
   * Builds a session.
   *
   * The state is built from the kernel's empty state, or is the state a
   * recovery already folded from the log. The view objects share that state,
   * so the fold and the views never hold two copies.
   *
   * @param id - The identifier the session is known by.
   * @param metadata - What the interface shows about it.
   * @param log - Where the events of the session are written.
   * @param limits - The limits it starts with.
   * @param starter - The layer that starts the agents, when there is one.
   * @param clock - The clock every timestamp of the session comes from.
   * @param global - The process counts of the whole daemon (A-1).
   * @param profile - The experiment profile the session runs under (S-8).
   * @param state - The folded state a recovery passes; empty otherwise.
   * @param lastEventAt - When the last event of a restored log was written,
   *   in milliseconds. A session created new passes nothing.
   */
  constructor(
    id: string,
    metadata: SessionMetadata,
    log: EventLog,
    limits: Limits,
    starter?: AgentStarter,
    clock: Clock = systemClock,
    global: GlobalAdmission = {
      alive: () => 0,
      limit: () => Number.POSITIVE_INFINITY,
    },
    profile: Profile = DEFAULT_PROFILE,
    state?: KernelState,
    lastEventAt?: number,
  ) {
    this.id = id;
    this.#metadataSeed = metadata;
    this.log = log;
    this.#lastEventAt = lastEventAt ?? null;
    this.#clock = clock;
    this.#profile = profile;
    this.#policy = coordinationPolicyFor(profile);
    this.#state = state ?? emptyKernelState(limits);
    this.tree = new AgentTree(clock, this.#state.tree);
    this.board = new Board({ state: this.#state.board });
    this.tracker = new LimitTracker(
      limits,
      () => clock.now(),
      this.#state.usage,
    );
    this.decisions = new DecisionQueue(clock, this.#state.decisions);
    this.starter = starter;
    this.#now = () => clock.now();
    this.#globalAlive = global.alive;
    this.#globalLimit = global.limit;
    mailboxOf(this.#state.mailboxes, ROOT_PATH);
  }

  /**
   * What the interface shows about the session.
   *
   * It is a projection of the folded state: a restart and a live session
   * derive it the same way, and it is not itself mutable.
   *
   * @returns The fields the interface shows.
   */
  get metadata(): SessionMetadata {
    const session = this.#state.session;
    return {
      ...baseMetadata(
        this.id,
        session,
        this.#metadataSeed,
        this.#state.decisions.items.size,
        this.tracker.activeTimeMs,
        this.usageReport(),
      ),
      ...markerMetadata(session),
    };
  }

  /**
   * The worktrees the agents of the session work in (FR-W-2, FR-W-5).
   *
   * It is a projection of the worktrees the tree folds, with the session
   * facts the worktree events do not carry.
   *
   * @returns The worktrees, in the order they were recorded.
   */
  get worktrees(): readonly WorktreeInfo[] {
    const workspace = this.#state.session.workspace;
    return this.#state.tree.worktrees.map((tree) => ({
      branch: tree.branch,
      path: tree.path,
      taskName: tree.path.split("/").pop() ?? "agent",
      sessionId: this.id,
      workspace,
    }));
  }

  /**
   * The mailboxes of the agents, by their canonical path.
   *
   * It is a read-only projection of the mailboxes the log folds.
   *
   * @returns The views of the mailboxes.
   */
  get mailboxes(): ReadonlyMap<string, Mailbox> {
    for (const agentPath of this.#state.mailboxes.keys()) {
      this.#mailboxView(agentPath);
    }
    return this.#mailboxViews;
  }

  /**
   * Records a worktree the session's agents work in (FR-W-2, FR-W-5).
   *
   * The same path is replaced rather than listed twice, so a recovered session
   * and a live spawn cannot describe one worktree as two.
   *
   * @param worktree - The worktree that was created.
   */
  addWorktree(worktree: WorktreeInfo): void {
    recordWorktree(this.#state.tree, worktree.branch, worktree.path);
  }

  /**
   * Finds the worktree a path belongs to.
   *
   * @param worktreePath - Where the worktree lives.
   * @returns The worktree, or undefined when it is not recorded.
   */
  findWorktree(worktreePath: string): WorktreeInfo | undefined {
    return this.worktrees.find((tree) => tree.path === worktreePath);
  }

  /**
   * Forgets a worktree that was removed (FR-W-5).
   *
   * @param worktreePath - Where the worktree lived.
   */
  removeWorktree(worktreePath: string): void {
    removeTreeWorktree(this.#state.tree, worktreePath);
  }

  /**
   * Folds one event of the log into the live state (FR-K-2, S-5).
   *
   * This is the one runtime seam: the live path appends an event and then
   * calls this, and a recovery folds the log through the same kernel
   * functions. The state belongs to the kernel; this method delegates to it
   * and does the one runtime-only side effect, waking the waits for mail.
   *
   * @param event - The event to read.
   */
  apply(event: EventRecord): void {
    const previousAt = this.#lastEventAt ?? undefined;
    this.#lastEventAt = timeOf(event);
    applyKernel(this.#state, event, previousAt);
    this.#notifyMail(event);
  }

  /**
   * Wakes the waits of a mailbox that a mail event changed.
   *
   * The waiters are not state: they are the promises of the calls that are
   * blocked on the mailbox, and they stay in the runtime.
   *
   * @param event - The event that was folded.
   */
  #notifyMail(event: EventRecord): void {
    if (event.type !== "mail.posted" && event.type !== "mail.delivered") {
      return;
    }
    const recipient =
      typeof event.data.recipient === "string"
        ? event.data.recipient
        : event.agent;
    if (recipient !== undefined) this.#mailboxViews.get(recipient)?.notify();
  }

  /**
   * Changes the state of an agent and records it (FR-T-2, FR-K-2).
   *
   * The event is written first and the tree is changed from it, so the live
   * tree and a restart fold the same event.
   *
   * @param path - The canonical path of the agent.
   * @param status - The state the agent is in.
   * @param reason - Why the agent changed state, when the event carries one.
   * @returns The event that was written.
   */
  setAgentStatus(
    path: string,
    status: AgentStatus,
    reason?: string,
  ): EventRecord {
    const event = this.log.append("agent.status_changed", path, {
      status,
      ...(reason === undefined ? {} : { reason }),
    });
    this.apply(event);
    return event;
  }

  /**
   * Closes the handle of an agent and records a refusal as an event.
   *
   * The close is an effect on the outside world, so its failure is a result
   * the log keeps rather than an exception the caller sees (FR-K-3): the
   * `agent.exited` event carries the reason the close did not happen. The
   * handle is forgotten by the caller whether the close worked or not.
   *
   * @param path - The canonical path of the agent.
   * @param handle - The handle to close.
   */
  async closeHandle(path: string, handle: AgentHandle): Promise<void> {
    try {
      await handle.close();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log.append("agent.exited", path, {
        reason: `The agent could not be closed: ${message}`,
      });
    }
  }

  /**
   * Kills the handle of an agent and records a refusal as an event.
   *
   * The kill is the last resort when the graceful window overran, so its
   * failure is a result the log keeps rather than an exception the caller
   * sees (FR-K-3): the `agent.exited` event carries the reason the agent
   * could not be killed. The caller still forgets the handle and goes on
   * with the other agents.
   *
   * @param path - The canonical path of the agent.
   * @param handle - The handle to kill.
   */
  killHandle(path: string, handle: AgentHandle): void {
    try {
      handle.kill?.();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log.append("agent.exited", path, {
        reason: `The agent could not be killed: ${message}`,
      });
    }
  }

  /**
   * The mailbox of an agent, built when it is not there yet.
   *
   * @param path - The canonical path of the agent.
   * @returns The mailbox of the agent.
   */
  mailbox(path: string): Mailbox {
    return this.#mailboxView(path);
  }

  /**
   * The view of a mailbox, built when it is not there yet.
   *
   * The view shares the mailbox state the kernel folds; the waiters it holds
   * are runtime bookkeeping and are not state.
   *
   * @param path - The canonical path of the agent.
   * @returns The view of the mailbox.
   */
  #mailboxView(path: string): Mailbox {
    const known = this.#mailboxViews.get(path);
    if (known) return known;
    const created = new Mailbox(
      path,
      this.#clock,
      mailboxOf(this.#state.mailboxes, path),
    );
    this.#mailboxViews.set(path, created);
    return created;
  }

  /**
   * Waits for mail to reach a mailbox, or for the timeout to run out.
   *
   * The wait is woken by the mailbox itself rather than by polling: the time
   * it takes from the mail being posted to this call returning does not
   * depend on a polling interval.
   *
   * @param path - The canonical path of the agent.
   * @param timeoutMs - How long to wait, in milliseconds.
   */
  async waitForMail(path: string, timeoutMs: number): Promise<void> {
    this.#mailWaiters.add(path);
    try {
      const mailbox = this.mailbox(path);
      if (mailbox.pendingCount > 0) return;
      const arrival = mailbox.waitForArrival();
      let timer!: TimerHandle;
      await new Promise<void>((resolve) => {
        // The two events are harmless to repeat: cancelling a timer that has
        // already run, dropping a wait that has already settled and resolving
        // the promise a second time all do nothing.
        const finish = (): void => {
          this.#clock.cancel(timer);
          arrival.cancel();
          resolve();
        };
        timer = this.#clock.schedule(finish, timeoutMs);
        void arrival.promise.then(finish);
      });
    } finally {
      this.#mailWaiters.delete(path);
    }
  }

  /**
   * Puts a piece of mail into a mailbox and records it (FR-C-1, FR-K-9).
   *
   * The `mail.posted` event carries the recipient, the kind, whether the mail
   * waits for the next message boundary, whether it wakes an idle agent and
   * why it was sent.
   *
   * @param recipient - The canonical path of the agent.
   * @param kind - What sort of mail it is.
   * @param payload - What the mail carries.
   * @param recipientBusy - Whether the recipient is executing a turn.
   * @param reason - Why the mail was sent.
   * @param cause - The sequence number of the event that caused it (A-39).
   * @returns The piece of mail and the event that was written for it.
   * @throws Error when the fold did not put the mail into the mailbox.
   */
  postMail(
    recipient: string,
    kind: MailKind,
    payload: unknown,
    recipientBusy: boolean,
    reason: string,
    cause?: number,
  ): { item: MailItem; event: EventRecord } {
    const mailboxState = mailboxOf(this.#state.mailboxes, recipient);
    const id = mailboxState.counter + 1;
    const atBoundary = recipientBusy;
    const wakes = !recipientBusy && MAIL_RULES[kind].wakesWhenIdle;
    const event = this.log.append("mail.posted", recipient, {
      recipient,
      kind,
      id,
      payload,
      atBoundary,
      wakes,
      reason,
      ...(cause === undefined ? {} : { cause }),
    });
    this.apply(event);
    const item = this.mailbox(recipient)
      .peek()
      .find((entry) => entry.id === id);
    if (!item)
      throw new Error(`The mail ${id} of ${recipient} was not folded.`);
    return { item, event };
  }

  /**
   * Records that mail was taken out of a mailbox (FR-C-3).
   *
   * @param path - The canonical path of the owner.
   * @param items - The pieces of mail that were taken.
   * @param cause - The event that caused the delivery (A-39).
   */
  deliver(path: string, items: readonly MailItem[], cause?: number): void {
    if (items.length === 0) return;
    const event = this.log.append("mail.delivered", path, {
      recipient: path,
      mail: items.map((item) => ({ id: item.id, kind: item.kind })),
      ...(cause === undefined ? {} : { cause }),
    });
    this.apply(event);
  }

  /**
   * Hands the pending mail to a turn that is starting (FR-K-10.2, FR-K-10.5).
   *
   * The mail the input already carries as its own text is left alone: it was
   * never taken out of the mailbox, so it stays unread, but the input that
   * carried it is recorded and the piece is not offered again.
   *
   * @param path - The canonical path of the agent.
   * @param carried - The mail numbers the input itself carries.
   * @returns The mail that rides on the input.
   */
  takeTurnMail(path: string, carried: readonly number[] = []): MailItem[] {
    const prompted = new Set(carried);
    const items = this.mailbox(path)
      .peek()
      .filter((item) => item.prompted !== true && !prompted.has(item.id));
    if (items.length === 0) return [];
    this.deliver(path, items);
    return items;
  }

  /**
   * Wakes an idle agent that holds waking mail (FR-K-10.1, FR-K-10.6).
   *
   * A task or a turn-ended notification wakes an agent that is not executing
   * a turn. The wake is a turn, so it needs a free concurrency slot; when
   * there is none the mail stays and a later turn end retries. A paused or
   * ended session, a closed or crashed agent, an agent without a handle and
   * an agent blocked in `wait_agent` are not woken; their mail is kept.
   *
   * @param path - The canonical path of the agent.
   * @returns Whether a turn was started.
   */
  settleMail(path: string): boolean {
    const handle = this.#wakeable(path);
    if (!handle) return false;
    const items = this.mailbox(path)
      .peek()
      .filter((item) => item.prompted !== true);
    const trigger = items.find((item) => this.#policy.wakesIdle(item.kind));
    if (!trigger) return false;
    if (this.tracker.runningCount >= this.tracker.limits.concurrency) {
      return false;
    }
    this.#wake(path, handle, items, trigger);
    return true;
  }

  /**
   * The handle of an agent that may be woken, or null (FR-K-10.6).
   *
   * @param path - The canonical path of the agent.
   * @returns The handle to drive, or null when the agent must not be woken.
   */
  #wakeable(path: string): AgentHandle | null {
    if (this.#stopping) return null;
    const state = this.metadata.state;
    if (state !== "idle" && state !== "running") return null;
    if (this.#mailWaiters.has(path)) return null;
    const node = this.tree.get(path);
    if (!node || node.status === "running") return null;
    if (node.status === "shutdown" || node.status === "crashed") return null;
    return this.handles.get(path) ?? null;
  }

  /**
   * Starts the woken turn and records the wake and the delivery.
   *
   * @param path - The canonical path of the agent.
   * @param handle - The handle that drives the agent.
   * @param items - The undelivered mail.
   * @param trigger - The piece of mail that wakes the agent.
   */
  #wake(
    path: string,
    handle: AgentHandle,
    items: readonly MailItem[],
    trigger: MailItem,
  ): void {
    const cause = typeof trigger.seq === "number" ? trigger.seq : undefined;
    const woken = this.log.append("mail.woken", path, {
      recipient: path,
      reason: trigger.reason ?? "mail_woken",
      kind: trigger.kind,
      ...(cause === undefined ? {} : { cause }),
    });
    this.apply(woken);
    this.deliver(path, items, cause);
    const text = wakeInputText(this.#profile, items, trigger);
    void handle
      .send(text, "mail_woken", {
        ...(cause === undefined ? {} : { cause }),
        attachMail: false,
      })
      .catch(() => undefined);
  }

  /**
   * Retries the wake of every agent that holds waking mail (FR-K-10.6).
   *
   * A turn end frees a concurrency slot and is the message boundary of a busy
   * agent, so every turn end retries the wakes that were waiting.
   */
  settlePendingWakes(): void {
    if (this.#stopping) return;
    for (const node of this.tree.list()) this.settleMail(node.path);
  }

  /**
   * Subscribes to the moment the session has settled.
   *
   * A session has settled when the runtime has finished everything a turn set
   * in motion: the turn's own events, the notifications it posts to other
   * agents, and every wake those notifications start. When the listener runs,
   * no agent is running a turn and no turn is waiting to start; a turn a wake
   * starts is already recorded as running by then.
   *
   * The listener is called once per settlement. The runtime announces at the
   * end of every turn and wherever else an agent stops being `running` or
   * `pending_init` without its turn reaching the end.
   *
   * @param listener - What to call when the session settles.
   * @returns The function that unsubscribes the listener.
   */
  onSettled(listener: () => void): () => void {
    this.#settledListeners.add(listener);
    return () => {
      this.#settledListeners.delete(listener);
    };
  }

  /**
   * Tells every settled listener that the runtime has finished a turn.
   *
   * The runtime calls this as the last step of a turn, after
   * {@link settlePendingWakes}, so a listener that asks whether the session
   * is quiet gets the exact answer.
   */
  announceSettled(): void {
    for (const listener of this.#settledListeners) listener();
  }

  /**
   * Stops the session from waking anyone while it is shutting down.
   *
   * The state becomes `ended` only at the end of the stop, so a turn that
   * ends during the window must not start another one (FR-K-10.6).
   */
  beginStop(): void {
    this.#stopping = true;
  }

  /**
   * Whether an agent is blocked in `wait_agent` (FR-K-10.1).
   *
   * Such an agent is not idle: the mail it waits for must reach it instead of
   * waking it.
   *
   * @param path - The canonical path of the agent.
   * @returns Whether the agent is waiting for mail.
   */
  isWaitingForMail(path: string): boolean {
    return this.#mailWaiters.has(path);
  }

  /**
   * Creates a channel on the board (FR-B-4, FR-B-7).
   *
   * @param name - The name a channel is known by: lowercase letters, digits,
   *   underscores and dashes.
   * @param author - The canonical path of the creator, or `user`.
   * @returns The channel that was created.
   * @throws BoardError when the name is not valid or the channel exists.
   */
  createBoardChannel(name: string, author: string): BoardChannelState {
    if (!isValidChannelName(name)) {
      throw new BoardError(
        "invalid_channel_name",
        `A channel name may only hold lowercase letters, digits, underscores and dashes, at most 64 of them: ${name}`,
      );
    }
    if (this.#state.board.channels.has(name)) {
      throw new BoardError(
        "channel_exists",
        `There already is a channel called ${name}.`,
      );
    }
    const createdAt = this.#clock.timestamp();
    const event = this.log.append(
      "board.channel_created",
      author === "user" ? undefined : author,
      { name, createdAt },
    );
    this.apply(event);
    return { name, createdAt };
  }

  /**
   * Subscribes an agent to a channel or a thread (FR-B-4).
   *
   * The event is written first and the board is folded from it, so the live
   * board and a restart follow the same subscription event.
   *
   * @param agentPath - The canonical path of the agent.
   * @param target - The channel to follow, the thread to follow, or both.
   * @returns The subscriptions of the agent after the change.
   * @throws BoardError when the target does not exist.
   */
  subscribeBoard(agentPath: string, target: BoardTarget): BoardSubscriptions {
    if (target.channel === undefined && target.thread === undefined) {
      throw new BoardError(
        "no_target",
        "Name a channel or a thread to subscribe to.",
      );
    }
    this.#requireBoardChannel(target.channel);
    this.#requireBoardThread(target.thread);
    const event = this.log.append("board.subscribed", agentPath, {
      ...(target.channel === undefined ? {} : { channel: target.channel }),
      ...(target.thread === undefined ? {} : { thread: target.thread }),
    });
    this.apply(event);
    return this.board.subscriptionsOf(agentPath);
  }

  /**
   * Unsubscribes an agent from a channel or a thread (FR-B-4).
   *
   * @param agentPath - The canonical path of the agent.
   * @param target - The channel to stop following, the thread to stop
   *   following, or both.
   * @returns The subscriptions of the agent after the change.
   * @throws BoardError when neither a channel nor a thread is named.
   */
  unsubscribeBoard(agentPath: string, target: BoardTarget): BoardSubscriptions {
    if (target.channel === undefined && target.thread === undefined) {
      throw new BoardError(
        "no_target",
        "Name a channel or a thread to unsubscribe from.",
      );
    }
    if (!this.#state.board.subscriptions.has(agentPath)) {
      return this.board.subscriptionsOf(agentPath);
    }
    const event = this.log.append("board.unsubscribed", agentPath, {
      ...(target.channel === undefined ? {} : { channel: target.channel }),
      ...(target.thread === undefined ? {} : { thread: target.thread }),
    });
    this.apply(event);
    return this.board.subscriptionsOf(agentPath);
  }

  /**
   * Refuses a channel a subscription names that the board does not have.
   *
   * @param name - The channel name, when one is named.
   * @throws BoardError when the channel does not exist.
   */
  #requireBoardChannel(name: string | undefined): void {
    if (name !== undefined && !this.#state.board.channels.has(name)) {
      throw new BoardError("no_channel", `There is no channel called ${name}.`);
    }
  }

  /**
   * Refuses a thread a subscription names that the board does not have.
   *
   * @param threadId - The thread number, when one is named.
   * @throws BoardError when the thread does not exist.
   */
  #requireBoardThread(threadId: number | undefined): void {
    if (threadId !== undefined && !this.#state.board.threads.has(threadId)) {
      throw new BoardError(
        "no_thread",
        `There is no thread with the number ${threadId}.`,
      );
    }
  }

  /**
   * Posts to the board and delivers the notifications it earns (FR-B-4).
   *
   * Every agent the post names has to be in the tree; a post that names an
   * agent which is not there is refused rather than silently dropped. Each
   * agent that is to be told gets `board` mail in its mailbox, which never
   * wakes it when it is idle (FR-C-2).
   *
   * @param input - What to post.
   * @returns The post and the agents that were told about it.
   * @throws BoardError when the post or a mentioned agent is not valid.
   */
  postToBoard(input: BoardPostInput): BoardPostOutcome {
    for (const mention of input.mentions ?? []) {
      if (mention === "user" || this.tree.get(mention)) continue;
      throw new BoardError(
        "unknown_agent",
        `There is no agent at ${mention} to notify.`,
      );
    }
    const post = composePost(this.#state.board, input, this.#clock.timestamp());
    const event = this.log.append(
      "board.post_created",
      post.author === "user" ? undefined : post.author,
      postEventData(post),
    );
    this.apply(event);
    const stored = this.#state.board.posts.get(post.id) ?? post;
    const notified = notifiedOf(this.#state.board, stored);
    for (const agentPath of notified) {
      this.#deliverBoardMail(agentPath, stored);
    }
    return { post: stored, notified };
  }

  /**
   * Writes a summary of the runtime into the `runtime` channel (FR-B-3).
   *
   * The summary is attributed to the agent it is about, or to the root when
   * it is about the session. It notifies nobody, and it carries the event it
   * was derived from, so that a rebuild from the log does not duplicate it.
   *
   * @param text - What the runtime did.
   * @param sourceSeq - The event the summary is derived from.
   * @param about - The agent the summary is about; the root by default.
   * @returns The post that was written.
   */
  postRuntimeSummary(
    text: string,
    sourceSeq?: number,
    about: string = ROOT_PATH,
  ): BoardPostOutcome["post"] {
    const post = composePost(
      this.#state.board,
      {
        author: about,
        body: text,
        channel: "runtime",
        system: true,
        ...(sourceSeq === undefined ? {} : { sourceSeq }),
      },
      this.#clock.timestamp(),
    );
    const event = this.log.append(
      "board.post_created",
      post.author === "user" ? undefined : post.author,
      postEventData(post),
    );
    this.apply(event);
    return this.#state.board.posts.get(post.id) ?? post;
  }

  /**
   * Puts `board` mail into the mailbox of an agent (FR-B-4, FR-C-2).
   *
   * @param agentPath - The canonical path of the agent.
   * @param post - The post the mail is about.
   */
  #deliverBoardMail(agentPath: string, post: BoardPostOutcome["post"]): void {
    const node = this.tree.get(agentPath);
    if (!node) return;
    this.postMail(
      agentPath,
      "board",
      {
        event: "board.post",
        channel: post.channel,
        thread: post.thread,
        post: post.id,
        author: post.author,
        preview: previewOf(post.body),
      },
      node.status === "running",
      "board_notification",
    );
  }

  /**
   * Changes the state of the session and records it.
   *
   * @param state - The state the session is in.
   * @param error - Why the session failed, when it failed.
   */
  setState(state: SessionState, error?: string): void {
    const event = this.log.append("session.state_changed", undefined, {
      state,
      ...(error ? { error } : {}),
    });
    this.apply(event);
  }

  /**
   * Marks the root of the session as unmanaged (FR-P-2).
   *
   * The children of the root inherit the mark, because it lives on the
   * session.
   *
   * @param reason - Why the agent cannot be governed.
   */
  markUnmanaged(reason: string): void {
    if (this.metadata.unmanaged === true) return;
    const event = this.log.append("agent.unmanaged", ROOT_PATH, { reason });
    this.apply(event);
    this.writeSnapshot();
  }

  /**
   * Remembers that an agent did something just now (FR-R-6).
   *
   * @param path - The canonical path of the agent.
   */
  touch(path: string): void {
    this.lastActivity.set(path, this.#now());
  }

  /**
   * The usage of the session and of every agent (FR-R-3).
   *
   * An agent that reported nothing is listed with `reported: false`; the
   * interface shows it as "not reported".
   *
   * @returns The tokens, the cost and the context of every agent.
   */
  usageReport(): SessionUsageReport {
    const agents: AgentUsageReport[] = this.tree.list().map((node) => {
      const usage = this.tracker.usageOf(node.path);
      const context = this.tracker.contextOf(node.path);
      return {
        path: node.path,
        ...usage,
        ...(context ? { context } : {}),
      };
    });
    return { ...this.tracker.totals, agents };
  }

  /**
   * Records the usage an agent reported and pauses the session when a limit
   * is reached (FR-R-3, FR-R-5).
   *
   * @param path - The canonical path of the agent.
   * @param usage - The usage the agent reported.
   * @returns Whether the report paused the session.
   */
  recordUsage(path: string, usage: ReportedUsage): boolean {
    const event = this.log.append("agent.usage", path, {
      used: usage.used,
      size: usage.size,
      ...(usage.cost === undefined ? {} : { cost: { amount: usage.cost } }),
    });
    this.apply(event);
    this.touch(path);
    return this.checkBudget();
  }

  /**
   * Pauses the session when a limit has been reached (FR-R-5).
   *
   * Every running turn is cancelled, the pause is recorded with the summary
   * of the runtime channel and the snapshot carries the pause data.
   *
   * @returns Whether the session was paused by this call.
   */
  checkBudget(): boolean {
    if (this.metadata.state === "ended" || this.metadata.state === "paused") {
      return false;
    }
    const reason = this.tracker.exhaustedBy();
    if (!reason) return false;
    const summary =
      `The session reached its ${reason} limit and was paused; ` +
      "the running turns were cancelled. Raise the limit with " +
      "session_set_limits to continue, or end the session.";
    const pausedEvent = this.log.append("session.paused", undefined, {
      reason,
      summary,
      channel: "runtime",
      usage: this.usageReport(),
      limits: this.tracker.limits,
    });
    this.apply(pausedEvent);
    this.postRuntimeSummary(summary, pausedEvent.seq);
    for (const handle of this.handles.values()) {
      void handle.interrupt().catch((error: unknown) => {
        this.recordEffectFailure("cancel", handle.path, error, handle.path);
      });
    }
    this.setState("paused");
    this.writeSnapshot();
    return true;
  }

  /**
   * Returns a paused session to `idle` when its limits allow it (FR-R-5).
   *
   * @returns Whether the session was resumed.
   */
  resumePaused(): boolean {
    if (this.metadata.state !== "paused") return false;
    if (this.tracker.exhausted) return false;
    const event = this.log.append("session.resumed", undefined, {
      reason: "limits_raised",
    });
    this.apply(event);
    this.setState("idle");
    this.writeSnapshot();
    return true;
  }

  /**
   * Spawns a child agent in a session (FR-T-3).
   *
   * The admission is checked first and a refusal is final; the child is
   * started through the starter of the session.
   *
   * @param parentPath - The canonical path of the parent.
   * @param taskName - The path segment the new agent gets; lowercase letters,
   *   digits and underscores.
   * @param message - What the agent is to do.
   * @param worktree - Whether the agent works in a worktree of its own.
   * @returns The path of the new agent, or the code that refused it.
   */
  async spawn(
    parentPath: string,
    taskName: string,
    message: string,
    worktree = false,
  ): Promise<
    { path: string; status: string } | { code: SpawnErrorCode; reason: string }
  > {
    if (this.metadata.state === "paused" || this.tracker.exhausted) {
      return {
        code: "budget_exhausted",
        reason: "The session is paused because its budget is spent.",
      };
    }
    const admitted = this.#admitForSpawn(parentPath);
    if ("code" in admitted) return admitted;
    if (this.#globalAlive() >= this.#globalLimit()) {
      return {
        code: "capacity_exceeded",
        reason: `The daemon may run ${this.#globalLimit()} agent processes.`,
      };
    }
    let path: string;
    try {
      path = this.tree.nextPath(admitted.parent.path, taskName);
    } catch (error) {
      return {
        code: "unknown_agent_kind",
        reason: error instanceof Error ? error.message : String(error),
      };
    }
    const spawned = this.log.append("agent.spawned", path, {
      kind: admitted.parent.kind,
      name: taskName,
      worktree,
    });
    this.apply(spawned);
    const node = this.tree.get(path);
    if (!node) {
      return {
        code: "unknown_agent_kind",
        reason: `The agent ${path} was not added.`,
      };
    }
    this.postRuntimeSummary(
      `The agent ${node.path} (${node.kind}) was spawned.`,
      spawned.seq,
      node.path,
    );
    return this.#startChild(
      node,
      wrapSpawnTask(this.#profile, message),
      worktree,
    );
  }

  /**
   * Checks whether a child of an agent may be admitted (FR-R-1).
   *
   * @param parentPath - The canonical path of the parent.
   * @returns The node of the parent, or the code and reason of the refusal.
   */
  #admitForSpawn(parentPath: string): { parent: AgentNode } | SpawnRefusal {
    const parent = this.tree.get(parentPath);
    if (!parent) {
      return {
        code: "unknown_agent_kind",
        reason: `There is no agent at ${parentPath}.`,
      };
    }
    const admission = checkAdmission(
      this.tree,
      this.tracker.limits,
      parent.depth + 1,
      this.tracker.runningCount,
    );
    if (!admission.ok) {
      return {
        code: admission.code ?? "start_failed",
        reason: admission.reason ?? "the limits are reached",
      };
    }
    return { parent };
  }

  /**
   * Starts a node that was admitted and gives it its first task (FR-T-3).
   *
   * @param node - The node of the new agent.
   * @param message - What the agent is to do.
   * @param worktree - Whether the agent works in a worktree of its own.
   * @returns The path and state of the agent, or the code that refused it.
   */
  async #startChild(
    node: AgentNode,
    message: string,
    worktree: boolean,
  ): Promise<{ path: string; status: string } | SpawnRefusal> {
    if (!this.starter) {
      this.postMail(node.path, "task", { text: message }, false, "spawn_task");
      return { path: node.path, status: node.status };
    }
    try {
      const handle = await this.starter.start(
        {
          path: node.path,
          kind: node.kind as AgentKind,
          cwd: this.metadata.workspace,
          sessionId: this.id,
          ...(worktree ? { worktree: true } : {}),
        },
        this.log,
      );
      this.handles.set(node.path, handle);
      // The task description is the first input of the new agent (FR-T-3).
      void handle
        .send(message, "spawn_task", { attachMail: false })
        .catch(() => undefined);
      this.setAgentStatus(node.path, "running");
      return { path: node.path, status: "running" };
    } catch (error) {
      const reason = effectFailureReason(error);
      const code = (error as { code?: unknown }).code;
      if (code === "worktree_unavailable") {
        this.recordEffectFailure("worktree", node.path, error, node.path);
      }
      this.setAgentStatus(node.path, "errored");
      // The child stopped being pending_init without a turn to end.
      this.announceSettled();
      return {
        code:
          code === "worktree_unavailable"
            ? "worktree_unavailable"
            : "start_failed",
        reason,
      };
    }
  }

  /**
   * Writes the metadata snapshot of the session.
   *
   * The snapshot carries the usage and the active time as they stand, so that
   * a list read from disk shows the numbers without replaying the log
   * (FR-L-3, FR-R-3).
   *
   * @returns The path of the snapshot, or undefined when it could not be written.
   */
  writeSnapshot(): string | undefined {
    // The metadata getter already projects the active time and the usage, so
    // the snapshot is written without touching the state. A failure is
    // recorded as an event and swallowed: the snapshot is a cache of the
    // event log, and the caller can go on (FR-L-3, D-38).
    return writeSnapshotSafe(
      path.dirname(this.log.file),
      this.metadata,
      (error) =>
        this.recordEffectFailure("snapshot", this.log.directory, error),
    );
  }

  /**
   * Records the failure of a side effect (D-38).
   *
   * The event goes through the log's registry seam, and the append itself is
   * guarded: a log that cannot take the event leaves the caller with the
   * behaviour it had before. The one effect whose failure is not recorded is
   * the discard of a worktree while the session is deleted, because the log
   * is being deleted too (see {@link SessionManager.delete}).
   *
   * @param effect - Which kind of effect failed.
   * @param target - The agent path, session id or session directory.
   * @param error - What the effect failed with.
   * @param agent - The agent the effect was for, when it was for one.
   */
  recordEffectFailure(
    effect: EffectKind,
    target: string,
    error: unknown,
    agent?: string,
  ): void {
    appendEffectFailure(
      this.log,
      effect,
      target,
      effectFailureReason(error),
      agent,
    );
  }

  /**
   * Creates the channels every session starts with (FR-B-3, A-5).
   *
   * The creation is an event, so a restart folds the same channels.
   */
  openDefaultChannels(): void {
    for (const name of DEFAULT_CHANNELS) {
      if (this.#state.board.channels.has(name)) continue;
      const createdAt = this.#clock.timestamp();
      const event = this.log.append("board.channel_created", undefined, {
        name,
        createdAt,
        default: true,
      });
      this.apply(event);
    }
  }

  /**
   * Holds the callback that releases a turn blocked on a pending item.
   *
   * The callback is runtime bookkeeping, not state; the item is already in
   * the queue the request event folded.
   *
   * @param id - The number the request event gave the item.
   * @param settle - Called with the answer when the user answers the item.
   */
  holdDecision(id: number, settle: (answer: PendingAnswer) => void): void {
    this.decisions.hold(id, settle);
  }

  /**
   * Answers a pending item (FR-P-9).
   *
   * The item is taken out of the live queue by the decision event its
   * callback writes, and the fold applies that event before the callback
   * returns. An item that has no callback in this process gets the same
   * decision event written here, so the live queue stays equal to the folded
   * one.
   *
   * @param id - The number of the item.
   * @param answer - The answer the user gave, when there is one.
   * @returns The item that was answered, or null when there was none.
   */
  answerDecision(id: number, answer: PendingAnswer = {}): PendingItem | null {
    const item = this.decisions.get(id);
    if (!item) return null;
    const settle = this.decisions.takeSettler(id);
    if (settle) {
      settle(answer);
    } else {
      this.#decideWithoutSettler(item, answer);
    }
    return item;
  }

  /**
   * Writes the decision event of an item that has no callback here.
   *
   * @param item - The item that was answered.
   * @param answer - The answer the user gave.
   */
  #decideWithoutSettler(item: PendingItem, answer: PendingAnswer): void {
    if (item.kind === "permission") {
      const decided = this.log.append("permission.decided", item.agentPath, {
        requestId: item.id,
        rule: item.rule,
        option: answer.option ?? null,
        answer: answer.answer ?? null,
        decidedBy: "user",
      });
      this.apply(decided);
      return;
    }
    const accepted = answer.answer !== undefined;
    const decided = this.log.append("question.decided", item.agentPath, {
      requestId: item.id,
      action: accepted ? "accept" : "decline",
      ...(accepted ? { content: answer.answer } : {}),
      decidedBy: "user",
    });
    this.apply(decided);
  }

  /**
   * Releases every pending item of the session (FR-S-6).
   *
   * The settler of an item writes the decision event that takes it out of the
   * queue; an item without a settler gets the same event written here, so the
   * live queue stays equal to the folded one.
   *
   * @param answer - The answer every item is settled with.
   */
  releasePending(answer: PendingAnswer = {}): void {
    for (const item of this.decisions.list()) item.settle(answer);
    for (const item of this.decisions.list()) {
      const decided =
        item.kind === "permission"
          ? this.log.append("permission.decided", item.agentPath, {
              requestId: item.id,
              rule: item.rule ?? "runtime",
              option: null,
              answer: null,
              reason: "the session stopped",
              decidedBy: "runtime",
            })
          : this.log.append("question.decided", item.agentPath, {
              requestId: item.id,
              action: "decline",
              reason: "the session stopped",
              decidedBy: "runtime",
            });
      this.apply(decided);
    }
  }

  /**
   * The directory the session keeps its files in.
   *
   * @returns Where the event log and the records live.
   */
  get directory(): string {
    return path.dirname(this.log.file);
  }
}

/**
 * How the manager of the sessions is set up.
 */
export interface SessionManagerOptions {
  /** The configuration directory the sessions live in. */
  readonly configDir: string;
  /** The layer that starts the agents, when there is one. */
  readonly starter?: AgentStarter;
  /** The clock every timestamp of the manager comes from. */
  readonly clock?: Clock;
  /** The source of the random identifiers of the sessions. */
  readonly random?: RandomSource;
  /** Looks a kind of agent up, to enforce the unmanaged rule (FR-P-2). */
  readonly resolveKind?: (
    kind: string,
  ) => { askFirst: { source: string; reason?: string } } | null;
  /** How many agent processes the whole daemon may run (A-1). */
  readonly globalProcessLimit?: number;
  /** Whether a kind can load an ACP session again (V-5, FR-L-8, FR-R-6). */
  readonly supportsResume?: (kind: string) => boolean;
  /** The manager of the worktrees, so a delete can check and discard them. */
  readonly worktrees?: WorktreeManager;
  /**
   * The hash of the experiment profile the sessions are created under
   * (FR-K-7), recorded in every `session.created`.
   */
  readonly profileHash?: string;
  /** The effective experiment profile the sessions run under (S-8). */
  readonly profile?: Profile;
}

/**
 * The bounds of a graceful stop (FR-L-7).
 */
export interface ShutdownOptions {
  /** How long the agents have to leave before the rest is killed. */
  readonly timeoutMs?: number;
  /** Why the daemon is stopping, as the events name it. */
  readonly reason?: string;
}

/**
 * The manager of the sessions of the runtime.
 */
export class SessionManager {
  /** The configuration directory the sessions live in. */
  readonly #configDir: string;
  /** The layer that starts the agents, when there is one. */
  starter: AgentStarter | undefined;

  /** The clock every timestamp of the manager comes from. */
  readonly #clock: Clock;
  /** The source of the random identifiers of the sessions. */
  readonly #random: RandomSource;
  /** The sessions that are open, by their id. */
  readonly #sessions = new Map<string, Session>();
  /** Looks a kind of agent up, to enforce the unmanaged rule (FR-P-2). */
  readonly #resolveKind:
    | ((
        kind: string,
      ) => { askFirst: { source: string; reason?: string } } | null)
    | undefined;
  /** How many agent processes the whole daemon may run (A-1). */
  #globalProcessLimit: number;
  /** Whether a kind can load an ACP session again (V-5). */
  readonly #supportsResume: ((kind: string) => boolean) | undefined;
  /** The manager of the worktrees (FR-W-5, FR-S-7). */
  readonly #worktrees: WorktreeManager;
  /** The hash of the profile every new session records (FR-K-7). */
  readonly #profileHash: string | undefined;
  /** The profile every session runs under (S-8). */
  readonly #profile: Profile;

  /**
   * Builds the manager.
   *
   * @param options - How the manager is set up.
   */
  constructor(options: SessionManagerOptions) {
    this.#configDir = options.configDir;
    this.starter = options.starter;
    this.#clock = options.clock ?? systemClock;
    this.#random = options.random ?? systemRandom;
    this.#resolveKind = options.resolveKind;
    this.#globalProcessLimit =
      options.globalProcessLimit ?? Number.POSITIVE_INFINITY;
    this.#supportsResume = options.supportsResume;
    this.#worktrees = options.worktrees ?? new WorktreeManager(this.#configDir);
    this.#profileHash = options.profileHash;
    this.#profile = options.profile ?? DEFAULT_PROFILE;
  }

  /**
   * Whether a kind can load an ACP session again (V-5).
   *
   * @param kind - The kind of agent.
   * @returns Whether the probe cache says the kind supports loading.
   */
  supportsResume(kind: string): boolean {
    return this.#supportsResume?.(kind) ?? false;
  }

  /**
   * How many agent processes the whole daemon may run (A-1).
   *
   * @returns How many agents may run at once across every session.
   */
  get globalProcessLimit(): number {
    return this.#globalProcessLimit;
  }

  /**
   * How many agents are alive across every session (A-1).
   *
   * @returns The number of living agents of the daemon.
   */
  totalAlive(): number {
    let alive = 0;
    for (const session of this.#sessions.values()) {
      alive += session.tree.aliveCount();
    }
    return alive;
  }

  /**
   * The process counts a session uses for its admission (A-1).
   *
   * @returns The global alive count and the global limit.
   */
  #globalAdmission(): { alive: () => number; limit: () => number } {
    return {
      alive: () => this.totalAlive(),
      limit: () => this.#globalProcessLimit,
    };
  }

  /**
   * The directory the sessions live in.
   *
   * @returns The path of the directory.
   */
  get directory(): string {
    return path.join(this.#configDir, "sessions");
  }

  /**
   * Creates a session (FR-S-1).
   *
   * The steps are: the working directory and its git state are recorded, the
   * root is admitted and started, and the session goes to `idle`. When the
   * agent cannot be started the session goes to `error` with the reason, and
   * it can be retried.
   *
   * @param input - What the session is.
   * @returns The session that was created.
   */
  async create(input: CreateSessionInput): Promise<Session> {
    const adapter = this.#admitKind(input);
    const id = this.#newId();
    createPrivateDirectory(this.directory);
    const directory = path.join(this.directory, id);
    createPrivateDirectory(directory);
    const log = new EventLog(directory, this.#clock);
    const limits: Limits = { ...DEFAULT_LIMITS, ...input.limits };
    const git = input.gitState ?? readWorkspaceGitState(input.workspace);
    const metadata = this.#metadataFor(id, input, limits, adapter, git);
    const session = new Session(
      id,
      metadata,
      log,
      limits,
      this.starter,
      this.#clock,
      this.#globalAdmission(),
      this.#profile,
    );
    this.#sessions.set(id, session);
    const created = log.append("session.created", undefined, {
      workspace: input.workspace,
      agentKind: input.agentKind,
      title: metadata.title,
      gitRepository: git.gitRepository,
      ...(git.branch === undefined ? {} : { branch: git.branch }),
      limits: { ...limits },
      ...(this.#profileHash === undefined
        ? {}
        : { profileHash: this.#profileHash }),
      ...(metadata.unmanaged === true
        ? {
            unmanaged: true,
            ...(metadata.unmanagedReason === undefined
              ? {}
              : { unmanagedReason: metadata.unmanagedReason }),
          }
        : {}),
    });
    session.apply(created);
    session.openDefaultChannels();
    const spawned = log.append("agent.spawned", ROOT_PATH, {
      kind: input.agentKind,
      name: "root",
    });
    session.apply(spawned);
    const root = session.tree.get(ROOT_PATH);
    if (!root) throw new Error("The root agent was not added.");
    session.postRuntimeSummary(
      `The root agent ${root.path} (${input.agentKind}) was spawned.`,
      spawned.seq,
      root.path,
    );
    await this.#startRoot(session, root, input.workspace);
    session.writeSnapshot();
    return session;
  }

  /**
   * Starts the root of a session.
   *
   * @param session - The session to start.
   * @param root - The node of the root.
   * @param workspace - The working directory of the session.
   */
  async #startRoot(
    session: Session,
    root: AgentNode,
    workspace: string,
  ): Promise<void> {
    if (!this.starter) {
      // The layer that starts the agents is not there yet: the session waits
      // in the state it was created in.
      return;
    }
    try {
      const handle = await this.starter.start(
        {
          path: root.path,
          kind: session.metadata.agentKind as AgentKind,
          cwd: workspace,
          sessionId: session.id,
        },
        session.log,
      );
      session.handles.set(root.path, handle);
      // The root was started but no turn is running: the agent is idle. The
      // `session.state_changed` event is what moves the root out of pending_init.
      session.touch(root.path);
      session.setState("idle");
      // The root left pending_init; no turn has run yet.
      session.announceSettled();
    } catch (error) {
      const code = (error as { code?: number }).code;
      const reason =
        code === -32000
          ? "The agent is not signed in; sign in with the agent's own command."
          : error instanceof Error
            ? error.message
            : String(error);
      session.setState("error", reason);
      const stateEvent = session.log.append(
        "session.state_changed",
        undefined,
        {
          state: "error",
          reason,
          code: code ?? null,
        },
      );
      session.apply(stateEvent);
      // The root left pending_init because its start failed.
      session.announceSettled();
    }
  }

  /**
   * Checks that a session may run this kind of agent (FR-P-2, A-10).
   *
   * @param input - What the session is.
   * @returns The adapter of the kind, when there is one.
   * @throws Error when the kind is unknown or needs the user's confirmation.
   */
  #admitKind(
    input: CreateSessionInput,
  ): { askFirst: { source: string; reason?: string } } | null {
    const adapter = this.#resolveKind?.(String(input.agentKind)) ?? null;
    if (this.#resolveKind && !adapter) {
      throw Object.assign(
        new Error(`There is no agent kind "${input.agentKind}".`),
        { code: "unknown_agent_kind" },
      );
    }
    if (
      adapter?.askFirst.source === "none" &&
      input.confirmUnmanaged !== true
    ) {
      throw Object.assign(
        new Error(
          `The agent kind "${input.agentKind}" cannot be governed by the ` +
            "permission rules; create the session again with " +
            "confirm_unmanaged: true to use it anyway.",
        ),
        { code: "unmanaged_confirmation_required" },
      );
    }
    return adapter;
  }

  /**
   * Builds the metadata of a new session.
   *
   * @param id - The identifier the session gets.
   * @param input - What the session is.
   * @param limits - The limits it starts with.
   * @param adapter - The adapter of its kind, when there is one.
   * @param git - The git state of the working directory.
   * @returns The metadata the snapshot holds.
   */
  #metadataFor(
    id: string,
    input: CreateSessionInput,
    limits: Limits,
    adapter: { askFirst: { source: string; reason?: string } } | null,
    git: WorkspaceGitState,
  ): SessionMetadata {
    const unmanaged = adapter?.askFirst.source === "none";
    const reason = adapter?.askFirst.reason;
    return {
      id,
      title: input.title ?? id,
      agentKind: input.agentKind,
      workspace: input.workspace,
      state: "starting",
      createdAt: this.#clock.timestamp(),
      updatedAt: this.#clock.timestamp(),
      pendingCount: 0,
      gitRepository: git.gitRepository,
      ...(git.branch === undefined ? {} : { branch: git.branch }),
      limits: { ...limits },
      ...(unmanaged ? { unmanaged: true } : {}),
      ...(unmanaged && reason ? { unmanagedReason: reason } : {}),
    };
  }

  /**
   * The id of a new session.
   *
   * @returns The id.
   */
  #newId(): string {
    const stamp = this.#clock.now().toString(36);
    const noise = this.#random.uuid().slice(0, 8);
    return `s-${stamp}-${noise}`;
  }

  /**
   * The sessions that are open.
   *
   * @returns The metadata of the sessions, the most recently active first.
   */
  list(): SessionMetadata[] {
    return [...this.#sessions.values()]
      .map((session) => session.metadata)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  /**
   * The sessions that are on disk, including the ones of an earlier run.
   *
   * @returns The metadata of the sessions, the most recently active first.
   */
  listPersisted(): SessionMetadata[] {
    const found: SessionMetadata[] = [];
    let ids: string[];
    try {
      ids = readdirSync(this.directory);
    } catch {
      return found;
    }
    for (const id of ids) {
      const sessionDir = path.join(this.directory, id);
      // A session of the previous version is no longer listed (A-41).
      if (hasEarlierVersionEvent(sessionDir)) continue;
      const metadata = readSnapshot(sessionDir);
      if (metadata) found.push(metadata);
    }
    return found.sort((left, right) =>
      right.updatedAt.localeCompare(left.updatedAt),
    );
  }

  /**
   * Looks a session up.
   *
   * @param id - The identifier the session is known by.
   * @returns The session, or null when there is none.
   */
  get(id: string): Session | null {
    return this.#sessions.get(id) ?? null;
  }

  /**
   * Says why a session with an id cannot be used.
   *
   * A session of the previous version is not opened at all (A-41), so a call
   * that names one is told that rather than that the session does not exist.
   *
   * @param id - The identifier the session is known by.
   * @returns The message the caller shows.
   */
  missingSessionMessage(id: string): string {
    if (
      isValidSessionId(id) &&
      hasEarlierVersionEvent(path.join(this.directory, id))
    ) {
      return `The session ${id} was recorded by an earlier version and cannot be opened.`;
    }
    return `There is no session with the id ${id}.`;
  }

  /**
   * The snapshot of a session.
   *
   * @param id - The identifier the session is known by.
   * @returns What the interface shows about it, or null when there is none.
   * @throws Error when the session was recorded by an earlier version (A-41).
   */
  snapshot(id: string): SessionMetadata | null {
    const live = this.#sessions.get(id);
    if (live) return live.metadata;
    if (!isValidSessionId(id)) return null;
    const sessionDir = path.join(this.directory, id);
    if (hasEarlierVersionEvent(sessionDir)) {
      throw new EarlierVersionSessionError(id);
    }
    return readSnapshot(sessionDir);
  }

  /**
   * Gives the manager the layer that starts the agents.
   *
   * The layer needs the resident state, and the state holds this manager, so
   * the starter is given after both are built.
   *
   * @param starter - The layer that starts the agents.
   */
  setStarter(starter: AgentStarter): void {
    (this as { starter?: AgentStarter }).starter = starter;
    // A session that was created before the layer was wired still has to see
    // it, because the daemon wires the layer and the state in either order.
    for (const session of this.#sessions.values()) {
      (session as { starter?: AgentStarter }).starter = starter;
    }
  }

  /**
   * Changes the limits of a session.
   *
   * @param id - The identifier the session is known by.
   * @param changes - The limits to change.
   * @returns The limits that are in force, or null when there is no session.
   */
  setLimits(id: string, changes: Partial<Limits>): Limits | null {
    const session = this.#sessions.get(id);
    if (!session) return null;
    const limits = { ...session.tracker.limits, ...changes };
    const event = session.log.append("session.limits_changed", undefined, {
      limits,
    });
    session.apply(event);
    // Raising a limit is the way out of the paused state (FR-R-5): when the
    // session is no longer over budget, it goes back to idle with its agents.
    if (session.metadata.state === "paused") session.resumePaused();
    session.writeSnapshot();
    return session.tracker.limits;
  }

  /**
   * Asks whether a new agent may be admitted to a session.
   *
   * @param session - The session the agent would join.
   * @param depth - How deep the agent would be.
   * @returns Whether the agent may be admitted, and why not.
   */
  admit(
    session: Session,
    depth: number,
  ): {
    ok: boolean;
    code?: SpawnErrorCode;
    reason?: string;
  } {
    return checkAdmission(
      session.tree,
      session.tracker.limits,
      depth,
      session.tracker.runningCount,
    );
  }

  /**
   * Ends a session (FR-S-6).
   *
   * The turns are cancelled, the agents are closed and the worktrees are
   * kept: they are listed for the user (FR-W-6).
   *
   * @param id - The identifier the session is known by.
   * @returns Whether there was a session to end.
   */
  async stop(id: string): Promise<boolean> {
    const session = this.#sessions.get(id);
    if (!session) return false;
    session.beginStop();
    for (const [agentPath, handle] of session.handles) {
      await handle.interrupt().catch((error: unknown) => {
        session.recordEffectFailure("cancel", agentPath, error, agentPath);
      });
      await session.closeHandle(agentPath, handle);
    }
    session.handles.clear();
    session.releasePending();
    this.#clearRecordPids(session, "session_stopped");
    session.setState("ended");
    session.writeSnapshot();
    session.announceSettled();
    return true;
  }

  /**
   * Stops every session the way the daemon stops (FR-L-7).
   *
   * The turns are cancelled, every agent is asked to leave through its
   * adapter's shutdown plan, and whatever is left after the overall window is
   * killed. The sessions end up `idle` and their surviving agents are marked
   * `interrupted` with the reason of the stop.
   *
   * @param options - The window and the reason of the stop.
   * @returns Nothing; every session has stopped when the call returns.
   */
  async shutdownAll(options: ShutdownOptions = {}): Promise<void> {
    const timeoutMs = options.timeoutMs ?? 8000;
    const reason = options.reason ?? "daemon_stop";
    await Promise.all(
      [...this.#sessions.values()].map((session) =>
        this.#shutdownSession(session, timeoutMs, reason),
      ),
    );
  }

  /**
   * Stops one session for the daemon (FR-L-7).
   *
   * @param session - The session to stop.
   * @param timeoutMs - How long its agents have to leave.
   * @param reason - Why the daemon is stopping.
   */
  async #shutdownSession(
    session: Session,
    timeoutMs: number,
    reason: string,
  ): Promise<void> {
    if (session.metadata.state === "ended") {
      session.writeSnapshot();
      return;
    }
    session.beginStop();
    const handles = [...session.handles.entries()];
    await Promise.all(
      handles.map(([agentPath, handle]) =>
        handle.interrupt().catch((error: unknown) => {
          session.recordEffectFailure("cancel", agentPath, error, agentPath);
        }),
      ),
    );
    const timedOut = await this.#closeWithin(session, handles, timeoutMs);
    if (timedOut) {
      for (const [agentPath, handle] of handles) {
        session.killHandle(agentPath, handle);
      }
    }
    session.handles.clear();
    session.releasePending();
    for (const node of session.tree.list()) {
      if (!ALIVE_STATUSES.includes(node.status)) continue;
      session.setAgentStatus(node.path, "interrupted", reason);
    }
    session.setState("idle");
    const stopped = session.log.append("daemon.stopped", undefined, { reason });
    session.apply(stopped);
    this.#clearRecordPids(session, reason);
    session.writeSnapshot();
    session.announceSettled();
  }

  /**
   * Closes the handles of a session within one overall window.
   *
   * @param session - The session whose handles are closed.
   * @param handles - The handles to close.
   * @param timeoutMs - How long they have to leave.
   * @returns Whether the window ran out with a handle still open.
   */
  async #closeWithin(
    session: Session,
    handles: readonly [string, AgentHandle][],
    timeoutMs: number,
  ): Promise<boolean> {
    if (handles.length === 0) return false;
    let timer!: TimerHandle;
    const closed = Promise.all(
      handles.map(([agentPath, handle]) =>
        session.closeHandle(agentPath, handle),
      ),
    ).then(() => false);
    const timeout = new Promise<boolean>((resolve) => {
      timer = this.#clock.schedule(() => resolve(true), timeoutMs);
    });
    try {
      return await Promise.race([closed, timeout]);
    } finally {
      this.#clock.cancel(timer);
    }
  }

  /**
   * Forgets the process ids of a session that no longer runs agents.
   *
   * @param session - The session whose processes are gone.
   * @param reason - Why they are gone, for the record.
   */
  #clearRecordPids(session: Session, reason: string): void {
    const records = readAgentRecords(session.directory);
    if (records.length === 0) return;
    const cleared = records.map((record) => {
      const { pid: _pid, pgid: _pgid, ...rest } = record;
      void _pid;
      void _pgid;
      const interrupted =
        record.status !== "unknown" && ALIVE_STATUSES.includes(record.status);
      return {
        ...rest,
        status: interrupted ? ("interrupted" as const) : record.status,
      };
    });
    void reason;
    writeAgentRecords(session.directory, cleared);
  }

  /**
   * Opens a session that was persisted by an earlier daemon (FR-L-8).
   *
   * The caller folds the event log into the state; this puts the session
   * back into the manager so that the server tier can use it.
   *
   * @param id - The identifier the session is known by.
   * @param metadata - What the snapshot says about it.
   * @param log - Its event log.
   * @param limits - The limits it runs with.
   * @param state - The folded state a recovery passes; empty otherwise.
   * @param lastEventAt - When the last event of the log was written, in
   *   milliseconds, so the session does not have to read the log to learn it.
   * @returns The restored session.
   */
  restore(
    id: string,
    metadata: SessionMetadata,
    log: EventLog,
    limits: Limits,
    state?: KernelState,
    lastEventAt?: number,
  ): Session {
    const session = new Session(
      id,
      metadata,
      log,
      limits,
      this.starter,
      this.#clock,
      this.#globalAdmission(),
      this.#profile,
      state,
      lastEventAt,
    );
    this.#sessions.set(id, session);
    return session;
  }

  /**
   * Continues a session that was paused or interrupted (FR-L-8, FR-S-5).
   *
   * A paused session whose limits allow it simply goes back to `idle` with
   * its agents. An interrupted session gets its root back: the original ACP
   * session when the kind can load one, otherwise a fresh process that is
   * given a digest of the session so far. Other agents are not restarted.
   *
   * @param id - The identifier the session is known by.
   * @returns How the session was continued, or null when there is no such
   *   session.
   */
  async resume(
    id: string,
  ): Promise<{ resumed: boolean; mode: "load" | "fresh" } | null> {
    const session = this.#sessions.get(id);
    if (!session) return null;
    if (session.metadata.state === "paused") {
      return { resumed: session.resumePaused(), mode: "load" };
    }
    if (session.handles.get(ROOT_PATH)) {
      return this.#resumeLiveRoot(session);
    }
    return this.#resumeRoot(session);
  }

  /**
   * Continues a session whose root process is still there (FR-S-5).
   *
   * @param session - The session to continue.
   * @returns The outcome of the continuation.
   */
  #resumeLiveRoot(session: Session): {
    resumed: boolean;
    mode: "load" | "fresh";
  } {
    const event = session.log.append("agent.resumed", ROOT_PATH, {
      mode: "load",
    });
    session.apply(event);
    session.setState("idle");
    session.writeSnapshot();
    return { resumed: true, mode: "load" };
  }

  /**
   * Starts the root of an interrupted session again (FR-L-8).
   *
   * @param session - The session to continue.
   * @returns The outcome of the continuation.
   */
  async #resumeRoot(
    session: Session,
  ): Promise<{ resumed: boolean; mode: "load" | "fresh" }> {
    const intent: AgentStartIntent = {
      path: ROOT_PATH,
      kind: session.metadata.agentKind as AgentKind,
      cwd: session.metadata.workspace,
      sessionId: session.id,
    };
    if (await this.#tryLoad(session, intent)) {
      return { resumed: true, mode: "load" };
    }
    if (!this.starter) {
      session.setState("idle");
      session.announceSettled();
      return { resumed: false, mode: "fresh" };
    }
    const handle = await this.starter
      .start(intent, session.log)
      .catch((error: unknown) => {
        session.recordEffectFailure("resume", session.id, error, ROOT_PATH);
        throw error;
      });
    const outcome = this.#resumedWith(session, handle, "fresh");
    session.touch(ROOT_PATH);
    void handle
      .send(this.#digest(session), "resume_digest", { attachMail: false })
      .catch(() => undefined);
    return outcome;
  }

  /**
   * Tries to load the ACP session the record names (FR-L-8, V-5).
   *
   * @param session - The session to continue.
   * @param intent - What to start.
   * @returns Whether the root was loaded.
   */
  async #tryLoad(session: Session, intent: AgentStartIntent): Promise<boolean> {
    const stored = rootRecord(session.directory)?.acpSessionId;
    if (!stored) return false;
    if (!this.supportsResume(session.metadata.agentKind)) return false;
    if (typeof this.starter?.resume !== "function") return false;
    try {
      const handle = await this.starter.resume(intent, stored, session.log);
      this.#resumedWith(session, handle, "load");
      return true;
    } catch {
      // The agent refused the load; the fresh route is the fallback.
      return false;
    }
  }

  /**
   * Attaches a new root handle and settles the session around it.
   *
   * @param session - The session that was continued.
   * @param handle - The handle of the new root process.
   * @param mode - How the root was continued.
   * @returns The outcome the caller reports.
   */
  #resumedWith(
    session: Session,
    handle: AgentHandle,
    mode: "load" | "fresh",
  ): { resumed: boolean; mode: "load" | "fresh" } {
    session.handles.set(ROOT_PATH, handle);
    session.setAgentStatus(ROOT_PATH, "completed");
    const resumed = session.log.append("agent.resumed", ROOT_PATH, { mode });
    session.apply(resumed);
    session.setState("idle");
    session.writeSnapshot();
    session.announceSettled();
    return { resumed: true, mode };
  }

  /**
   * The digest a fresh root is given in place of an ACP session (A-13).
   *
   * @param session - The session whose past is summarised.
   * @returns The opening material, cut short to a bounded size.
   */
  #digest(session: Session): string {
    const events = session.log.readAll();
    const tree = session.tree
      .list()
      .map((node) => `${node.path} (${node.status})`)
      .join(", ");
    const recent = events
      .filter((event) => event.agent !== undefined)
      .slice(-20)
      .map((event) => `${event.seq} ${event.type} ${event.agent ?? ""}`.trim());
    return truncateText(
      renderResumeDigest(resumeDigestTemplate(this.#profile), {
        workspace: session.metadata.workspace,
        agentKind: session.metadata.agentKind,
        tree,
        recent: recent.join("; "),
        conversation: conversationDigestLines(events).join("\n"),
        board: boardDigestLines(events).join("\n"),
      }),
    ) as string;
  }

  /**
   * How long an idle agent of a session may live before it is unloaded.
   *
   * The unload is off by default and only turns on when it is configured AND
   * the probe cache says the kind can load an ACP session again (FR-R-6,
   * A-12).
   *
   * @param session - The session to look at.
   * @returns The idle window in milliseconds, or null when unloading is off.
   */
  idleUnloadWindow(session: Session): number | null {
    const idleMs = session.tracker.limits.idleUnloadMs;
    if (idleMs === undefined || idleMs <= 0) return null;
    if (!this.supportsResume(session.metadata.agentKind)) return null;
    return idleMs;
  }

  /**
   * Unloads the agents that have been idle long enough (FR-R-6).
   *
   * Their process is closed, but their status and their unread mail stay: the
   * record only loses the process ids, so nothing is lost.
   *
   * @param now - The current time, for the tests.
   * @returns The canonical paths of the agents that were unloaded.
   */
  async unloadIdleAgents(now: number = this.#clock.now()): Promise<string[]> {
    const unloaded: string[] = [];
    for (const session of this.#sessions.values()) {
      const window = this.idleUnloadWindow(session);
      if (window === null) continue;
      unloaded.push(...(await this.#unloadSession(session, window, now)));
    }
    return unloaded;
  }

  /**
   * Unloads the idle agents of one session (FR-R-6).
   *
   * @param session - The session to look at.
   * @param window - How long an agent may be idle.
   * @param now - The current time.
   * @returns The canonical paths of the agents that were unloaded.
   */
  async #unloadSession(
    session: Session,
    window: number,
    now: number,
  ): Promise<string[]> {
    const unloaded: string[] = [];
    for (const [path, handle] of session.handles) {
      if (!this.#isIdleLongEnough(session, path, window, now)) continue;
      await session.closeHandle(path, handle);
      session.handles.delete(path);
      this.#forgetProcess(session, path);
      session.log.append("agent.unloaded", path, { reason: "idle" });
      unloaded.push(path);
    }
    return unloaded;
  }

  /**
   * Whether an agent has been idle long enough to be unloaded (FR-R-6).
   *
   * @param session - The session the agent belongs to.
   * @param path - The canonical path of the agent.
   * @param window - How long an agent may be idle.
   * @param now - The current time.
   * @returns Whether the agent may be unloaded.
   */
  #isIdleLongEnough(
    session: Session,
    path: string,
    window: number,
    now: number,
  ): boolean {
    const node = session.tree.get(path);
    if (!node) return false;
    if (node.status === "running" || node.status === "pending_init") {
      return false;
    }
    const since = session.lastActivity.get(path) ?? now;
    return now - since >= window;
  }

  /**
   * Forgets the process ids of one agent without touching its state.
   *
   * @param session - The session the agent belongs to.
   * @param path - The canonical path of the agent.
   */
  #forgetProcess(session: Session, path: string): void {
    const records = readAgentRecords(session.directory);
    if (records.length === 0) return;
    writeAgentRecords(
      session.directory,
      records.map((record) => {
        if (record.path !== path) return record;
        const { pid: _pid, pgid: _pgid, ...rest } = record;
        void _pid;
        void _pgid;
        return rest;
      }),
    );
  }

  /**
   * Deletes the record of a session (FR-S-7).
   *
   * Only an ended session may be deleted, and a session whose worktrees
   * still hold changes is refused unless the caller insists.
   *
   * The worktrees of the session are checked against git, not against a flag
   * (FR-S-7): a worktree that still holds uncommitted files refuses the delete
   * until the caller insists, and insisting discards the worktrees.
   *
   * @param id - The identifier the session is known by.
   * @param force - Whether the changes may be thrown away.
   * @returns Whether the record was deleted.
   * @throws Error when the session may not be deleted.
   */
  async delete(id: string, force = false): Promise<boolean> {
    assertValidSessionId(id);
    const session = this.#sessions.get(id);
    const sessionDir = path.join(this.directory, id);
    assertNotEarlierVersion(sessionDir, id, session !== undefined);
    const metadata = session?.metadata ?? readSnapshot(sessionDir);
    if (!metadata) return false;
    if (metadata.state !== "ended") {
      throw new Error(
        `Only an ended session may be deleted; ${id} is ${metadata.state}.`,
      );
    }
    if (!force && (await this.#changedWorktrees(session)).length > 0) {
      throw new Error(
        `The session ${id} has worktrees with uncommitted changes; delete it again with the changes discarded.`,
      );
    }
    if (force) await this.#discardWorktrees(session);
    rmSync(path.join(this.directory, id), { recursive: true, force: true });
    this.#sessions.delete(id);
    return true;
  }

  /**
   * Discards every worktree of a session that is being deleted (FR-S-7).
   *
   * @param session - The session whose changes are thrown away.
   */
  async #discardWorktrees(session: Session | undefined): Promise<void> {
    if (!session) return;
    // A failure here is not recorded as `runtime.effect_failed`: the log of
    // the session is deleted right after this call, so there is nowhere to
    // write the event. This is D-38's one exception.
    for (const worktree of session.worktrees.slice()) {
      await this.#worktrees.discard(worktree);
      session.removeWorktree(worktree.path);
    }
  }

  /**
   * The worktrees of a session that still hold uncommitted changes (FR-S-7).
   *
   * @param session - The live session, or undefined when only the disk copy
   *   exists.
   * @returns The worktrees that would lose changes if the session were deleted.
   */
  async #changedWorktrees(
    session: Session | undefined,
  ): Promise<WorktreeInfo[]> {
    if (!session) return [];
    const changed: WorktreeInfo[] = [];
    for (const worktree of session.worktrees) {
      if ((await this.#worktrees.changedFiles(worktree)).length > 0) {
        changed.push(worktree);
      }
    }
    return changed;
  }
}

/**
 * The core fields of the metadata, as the fold and the snapshot seed it.
 *
 * @param id - The identifier the session is known by.
 * @param session - The metadata the fold built.
 * @param seed - The metadata the snapshot seeded.
 * @param pendingCount - How many items wait for the user.
 * @param activeTimeMs - How long the session has been active.
 * @param usage - The usage of the session and its agents.
 * @returns The core metadata.
 */
function baseMetadata(
  id: string,
  session: SessionStateData,
  seed: SessionMetadata,
  pendingCount: number,
  activeTimeMs: number,
  usage: SessionUsageReport,
): SessionMetadata {
  return {
    id,
    title: session.title || seed.title,
    agentKind: session.agentKind || seed.agentKind,
    workspace: session.workspace || seed.workspace,
    state:
      session.state === "starting"
        ? seed.state
        : (session.state as SessionState),
    createdAt: session.createdAt || seed.createdAt,
    updatedAt: session.updatedAt || seed.updatedAt,
    pendingCount,
    gitRepository: session.gitRepository,
    activeTimeMs,
    usage,
    limits: { ...session.limits } as unknown as Limits,
  };
}

/**
 * The optional markers of the metadata the fold set.
 *
 * @param session - The metadata the fold built.
 * @returns The markers that are set.
 */
function markerMetadata(session: SessionStateData): Partial<SessionMetadata> {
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
    fields.paused = {
      reason: session.paused.reason as SessionPause["reason"],
      since: session.paused.since,
      summary: session.paused.summary,
    };
  }
  if (session.resumeMode !== undefined) {
    fields.resumeMode = session.resumeMode as "load" | "fresh";
  }
  return fields as Partial<SessionMetadata>;
}

/**
 * The recent conversation of a session, for the opening material (FR-L-8).
 *
 * The user's messages and the root's final answers are the durable record of
 * the conversation (FR-L-2); the streamed fragments are not repeated.
 *
 * @param events - The events of the session.
 * @returns The lines of the conversation, the last ten at most.
 */
function conversationDigestLines(events: readonly EventRecord[]): string[] {
  const lines: string[] = [];
  for (const event of events) {
    const line = conversationLineOf(event);
    if (line !== null) lines.push(line);
  }
  return lines.length === 0 ? ["No message was recorded."] : lines.slice(-10);
}

/**
 * One line of the recent conversation, when an event is part of it (FR-L-2).
 *
 * @param event - The event of the session.
 * @returns The line, or null when the event is not a message of the record.
 */
function conversationLineOf(event: EventRecord): string | null {
  if (event.type === "message.user") {
    const text = event.data.text as string;
    if (text.length === 0) return null;
    const target = event.data.target as string;
    return target === ROOT_PATH
      ? `User: ${text}`
      : `User -> ${target}: ${text}`;
  }
  if (event.type === "agent.message" && event.agent === ROOT_PATH) {
    const text = messageTextOf(event.data);
    return text.length > 0 ? `Root: ${text}` : null;
  }
  return null;
}

/**
 * The highlights of the message board, for the opening material (FR-L-8).
 *
 * The runtime channel and the system posts are summaries of the runtime, not
 * a conversation, so they are left out (FR-B-3).
 *
 * @param events - The events of the session.
 * @returns The lines of the last posts, three at most.
 */
function boardDigestLines(events: readonly EventRecord[]): string[] {
  const lines: string[] = [];
  for (const event of events) {
    if (event.type !== "board.post_created") continue;
    if (event.data.system === true) continue;
    const post = event.data as {
      author: string;
      channel: string;
      body: string;
    };
    lines.push(`- ${post.channel} (${post.author}): ${previewOf(post.body)}`);
  }
  return lines.length === 0 ? ["No post was recorded."] : lines.slice(-3);
}
