/**
 * The snapshot the interface restores its state from (FR-U-1, FR-L-6).
 *
 * `session_get` used to answer with the session metadata alone. The interface
 * needs more than that in one call: the agent tree with its states, the usage
 * and active time, the pending items, the limits, the markers of an unmanaged
 * or interrupted session, and the channels of the board. This module builds
 * that view.
 *
 * The builder is read-only: it copies the metadata and reads the live session
 * without changing it. A session that exists only on disk still yields a
 * snapshot, with the metadata it persisted and an empty tree.
 *
 * @file The read-only snapshot view of one session.
 */
import type { BoardChannelView } from "./board.js";
import type { PendingItem, PendingOptions } from "./decisions.js";
import type { Session } from "./session.js";
import type { AgentNode } from "./tree.js";
import {
  DEFAULT_LIMITS,
  type AgentStatus,
  type Limits,
  type SessionMetadata,
  type SessionPause,
  type SessionUsageReport,
} from "./types.js";

/**
 * One agent as the snapshot shows it (FR-U-5).
 */
export interface AgentSnapshot {
  /** The canonical path of the agent. */
  readonly path: string;
  /** The task name the agent was spawned with. */
  readonly name: string;
  /** The canonical path of the parent, or null for the root. */
  readonly parent: string | null;
  /** How deep the agent is; the root is zero. */
  readonly depth: number;
  /** The state of the agent. */
  readonly status: AgentStatus;
  /** The kind of agent. */
  readonly kind: string;
  /** Whether the agent works in a worktree of its own (FR-W-2). */
  readonly worktree: boolean;
  /** The branch of the worktree, when there is one. */
  readonly worktreeBranch?: string;
  /** Where the worktree lives, when there is one. */
  readonly worktreePath?: string;
  /** How many pending items came from this agent (FR-U-5). */
  readonly pendingCount: number;
  /** When the agent last did something, when that was recorded (FR-R-6). */
  readonly lastActivityAt?: number;
}

/**
 * One pending item as the snapshot shows it (FR-U-8).
 *
 * The queue keeps a `settle` callback with every item; it is a function and
 * cannot be sent to the interface, so the snapshot leaves it out.
 */
export interface PendingItemSnapshot {
  /** The number of the item within the queue. */
  readonly id: number;
  /** The session the item belongs to. */
  readonly sessionId: string;
  /** The agent the item came from. */
  readonly agentPath: string;
  /** Whether it is a permission request or a question. */
  readonly kind: "permission" | "question";
  /** The title the user sees. */
  readonly title: string;
  /** What the item is about. */
  readonly description: string;
  /** The context the agent attached. */
  readonly context: unknown;
  /** The choices of a permission request. */
  readonly options?: PendingOptions;
  /** The fields of a question. */
  readonly fields?: unknown;
  /** When the item arrived. */
  readonly at: string;
  /** The rule that matched, so that the interface can say why it was asked. */
  readonly rule?: string;
}

/**
 * The markers the interface shows as banners (FR-P-2, FR-L-8, FR-R-5).
 */
export interface SessionMarkers {
  /** Whether the root cannot be governed by the permission rules. */
  readonly unmanaged: boolean;
  /** Why the root cannot be governed. */
  readonly unmanagedReason?: string;
  /** Whether the daemon stopped while the session was alive. */
  readonly interrupted: boolean;
  /** When the daemon stopped under the session. */
  readonly interruptedAt?: string;
  /** How the root was continued the last time it was resumed. */
  readonly resumeMode?: "load" | "fresh";
  /** Why the session is paused, when it is. */
  readonly paused?: SessionPause;
}

/**
 * The summary of the message board the interface starts from (FR-U-9).
 */
export interface BoardSnapshot {
  /** The channels of the board. */
  readonly channels: readonly BoardChannelView[];
}

/**
 * The whole snapshot of one session.
 */
export interface SessionSnapshotView {
  /** The metadata of the session, as it is persisted. */
  readonly session: SessionMetadata;
  /** The agent tree, the root first. */
  readonly agents: readonly AgentSnapshot[];
  /** The usage of the session and of every agent (FR-R-3). */
  readonly usage: SessionUsageReport;
  /** How long the session has been active, in milliseconds (FR-R-4). */
  readonly activeTimeMs: number;
  /** The pending items and how many there are (FR-U-8). */
  readonly pending: {
    readonly count: number;
    readonly items: readonly PendingItemSnapshot[];
  };
  /** The limits that are in force (FR-R-1). */
  readonly limits: Limits;
  /** The banners of the session. */
  readonly markers: SessionMarkers;
  /** The board summary. */
  readonly board: BoardSnapshot;
}

/**
 * Copies a pending item without its settle callback.
 *
 * @param item - The item in the queue.
 * @returns The item as the snapshot shows it.
 */
export function pendingItemSnapshot(item: PendingItem): PendingItemSnapshot {
  return {
    id: item.id,
    sessionId: item.sessionId,
    agentPath: item.agentPath,
    kind: item.kind,
    title: item.title,
    description: item.description,
    context: item.context,
    ...(item.options === undefined ? {} : { options: item.options }),
    ...(item.fields === undefined ? {} : { fields: item.fields }),
    at: item.at,
    ...(item.rule === undefined ? {} : { rule: item.rule }),
  };
}

/**
 * Turns one tree node into its snapshot, with its pending count.
 *
 * @param node - The node of the tree.
 * @param session - The live session, so that the activity can be read.
 * @param pending - How many pending items each agent path has.
 * @returns The snapshot of the node.
 */
function agentSnapshot(
  node: AgentNode,
  session: Session,
  pending: ReadonlyMap<string, number>,
): AgentSnapshot {
  const lastActivityAt = session.lastActivity.get(node.path);
  return {
    path: node.path,
    name: node.name,
    parent: node.parent,
    depth: node.depth,
    status: node.status,
    kind: node.kind,
    worktree: node.worktree !== undefined,
    ...(node.worktree
      ? {
          worktreeBranch: node.worktree.branch,
          worktreePath: node.worktree.path,
        }
      : {}),
    pendingCount: pending.get(node.path) ?? 0,
    ...(lastActivityAt === undefined ? {} : { lastActivityAt }),
  };
}

/**
 * Counts the pending items of each agent.
 *
 * @param items - The pending items of the session.
 * @returns How many items each agent path has.
 */
function pendingCounts(items: readonly PendingItem[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) {
    counts.set(item.agentPath, (counts.get(item.agentPath) ?? 0) + 1);
  }
  return counts;
}

/**
 * The markers of a session, from its metadata.
 *
 * @param metadata - The metadata of the session.
 * @returns The banners the interface shows.
 */
function markersOf(metadata: SessionMetadata): SessionMarkers {
  return {
    unmanaged: metadata.unmanaged === true,
    ...(metadata.unmanagedReason === undefined
      ? {}
      : { unmanagedReason: metadata.unmanagedReason }),
    interrupted: metadata.interrupted === true,
    ...(metadata.interruptedAt === undefined
      ? {}
      : { interruptedAt: metadata.interruptedAt }),
    ...(metadata.resumeMode === undefined
      ? {}
      : { resumeMode: metadata.resumeMode }),
    ...(metadata.paused === undefined ? {} : { paused: metadata.paused }),
  };
}

/**
 * Builds the read-only snapshot of a session.
 *
 * @param metadata - What the snapshot on disk holds.
 * @param session - The live session, or null when only the disk copy is there.
 * @returns The snapshot the interface restores its state from.
 */
export function buildSessionSnapshot(
  metadata: SessionMetadata,
  session: Session | null,
): SessionSnapshotView {
  if (!session) {
    return {
      session: metadata,
      agents: [],
      usage: metadata.usage ?? {
        tokens: 0,
        cost: 0,
        reported: false,
        agents: [],
      },
      activeTimeMs: metadata.activeTimeMs ?? 0,
      pending: { count: metadata.pendingCount, items: [] },
      limits: metadata.limits ?? { ...DEFAULT_LIMITS },
      markers: markersOf(metadata),
      board: { channels: [] },
    };
  }
  const pendingItems = session.decisions.list();
  const counts = pendingCounts(pendingItems);
  return {
    session: metadata,
    agents: session.tree
      .list()
      .map((node) => agentSnapshot(node, session, counts)),
    usage: session.usageReport(),
    activeTimeMs: session.tracker.activeTimeMs,
    pending: {
      count: pendingItems.length,
      items: pendingItems.map(pendingItemSnapshot),
    },
    limits: session.tracker.limits,
    markers: markersOf(metadata),
    board: { channels: session.board.listChannels(undefined, 100).items },
  };
}
