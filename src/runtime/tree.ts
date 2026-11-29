/**
 * The agent tree of a session: the canonical paths, the status machine and
 * the admission checks (FR-T-1, FR-T-2, FR-T-4).
 *
 * The tree is pure state: it holds the agents of a session and says whether
 * a new one may be admitted. It never starts anything; the thing that runs an
 * agent is the ACP layer, and it is told what to run by the session manager.
 *
 * The data and the fold live in the kernel (`kernel/tree.ts`), so the live
 * tree and a restart read the same events through the same functions. This
 * class only gives the tree its clock for the calls that create a node
 * directly, which the tests still do.
 *
 * @file The agent tree of a session.
 */
import type { Limits, SpawnErrorCode } from "./types.js";
import { systemClock } from "./port-defaults/index.js";
import type { Clock } from "./ports/clock.js";
import type { KernelEvent } from "./kernel/event.js";
import {
  addChild,
  addRoot,
  aliveCountOf,
  applyTreeEvent,
  descendantsOf,
  listOf,
  nextChildPath,
  setStatus,
  setWorktree,
  type TreeNode,
  type TreeState,
  type AgentStatus,
  ROOT_PATH,
  AGENT_STATUSES,
  ALIVE_STATUSES,
  isValidTaskName,
} from "./kernel/tree.js";

export {
  ROOT_PATH,
  AGENT_STATUSES,
  ALIVE_STATUSES,
  isValidTaskName,
  type AgentStatus,
  type TreeNode,
};

/**
 * One agent of the tree.
 */
export type AgentNode = TreeNode;

/**
 * The tree of the agents of one session.
 */
export class AgentTree {
  /** The agents of the tree, by their canonical path. */
  readonly #state: TreeState = { nodes: new Map(), worktrees: [] };
  /** The clock the creation time of an agent comes from. */
  readonly #clock: Clock;

  /**
   * Builds an empty tree.
   *
   * @param clock - The clock the creation time of an agent comes from.
   */
  constructor(clock: Clock = systemClock) {
    this.#clock = clock;
  }

  /**
   * The state the tree folds.
   *
   * @returns The folded data the tree reads and writes.
   */
  get state(): TreeState {
    return this.#state;
  }

  /**
   * Adds the root of the tree.
   *
   * @param kind - The kind of agent the root runs.
   * @returns The node of the root.
   */
  addRoot(kind: string): AgentNode {
    return addRoot(this.#state, kind, this.#clock.timestamp());
  }

  /**
   * Adds a child to the tree and gives it its canonical path.
   *
   * A name that a sibling already has gets "_2", "_3" and so on; the caller
   * is told the final path (FR-T-1).
   *
   * @param parentPath - The canonical path of the parent.
   * @param name - The task name the agent is spawned with.
   * @param kind - The kind of agent to run.
   * @returns The node of the new agent.
   * @throws Error when the name is not a task name or the parent is unknown.
   */
  addChild(parentPath: string, name: string, kind: string): AgentNode {
    return addChild(
      this.#state,
      parentPath,
      name,
      kind,
      this.#clock.timestamp(),
    );
  }

  /**
   * The canonical path a child of the parent would get.
   *
   * @param parentPath - The canonical path of the parent.
   * @param name - The task name of the child.
   * @returns The path the child will get.
   * @throws Error when the parent is unknown or the name is not a task name.
   */
  nextPath(parentPath: string, name: string): string {
    return nextChildPath(this.#state, parentPath, name);
  }

  /**
   * Folds one event of the log into the tree (FR-K-2, S-5).
   *
   * @param event - The event to read.
   */
  apply(event: KernelEvent): void {
    const fallback = this.#state.nodes.get(ROOT_PATH)?.kind ?? "custom";
    applyTreeEvent(this.#state, event, fallback);
  }

  /**
   * Looks an agent up by its canonical path.
   *
   * @param path - The canonical path of the agent.
   * @returns The node of the agent, or null when there is none.
   */
  get(path: string): AgentNode | null {
    return this.#state.nodes.get(path) ?? null;
  }

  /**
   * Changes the state of an agent.
   *
   * @param path - The canonical path of the agent.
   * @param status - The state the agent is in.
   * @returns The node of the agent, or null when there is none.
   */
  setStatus(path: string, status: AgentStatus): AgentNode | null {
    return setStatus(this.#state, path, status);
  }

  /**
   * Attaches a worktree to an agent.
   *
   * @param path - The canonical path of the agent.
   * @param branch - The name of the branch the worktree is on.
   * @param worktreePath - Where the worktree lives on disk.
   * @returns The node of the agent, or null when there is none.
   */
  setWorktree(
    path: string,
    branch: string,
    worktreePath: string,
  ): AgentNode | null {
    return setWorktree(this.#state, path, branch, worktreePath);
  }

  /**
   * Every agent of the tree.
   *
   * @returns The nodes, the root first.
   */
  list(): AgentNode[] {
    return listOf(this.#state);
  }

  /**
   * The agents below a path, in the order they were added.
   *
   * @param path - The canonical path of the ancestor.
   * @returns The nodes of the descendants.
   */
  descendants(path: string): AgentNode[] {
    return descendantsOf(this.#state, path);
  }

  /**
   * How many agents are still alive.
   *
   * A finished but not closed agent still takes its place (FR-R-1).
   *
   * @returns The number of living agents.
   */
  aliveCount(): number {
    return aliveCountOf(this.#state);
  }
}

/**
 * The verdict of an admission check.
 */
export interface AdmissionResult {
  /** Whether the agent may be admitted. */
  readonly ok: boolean;
  /** The error code, when the agent may not be admitted. */
  readonly code?: SpawnErrorCode;
  /** What went wrong, in words. */
  readonly reason?: string;
}

/**
 * Checks whether a new agent may be admitted (FR-R-1, FR-T-4).
 *
 * Every limit is checked before the agent is admitted, and a refusal is
 * final: the agent is never queued (A-2).
 *
 * @param tree - The tree of the session.
 * @param limits - The limits of the session.
 * @param depth - How deep the new agent would be.
 * @param running - How many agents are executing a turn.
 * @returns Whether the agent may be admitted, and why not.
 */
export function checkAdmission(
  tree: AgentTree,
  limits: Limits,
  depth: number,
  running: number,
): AdmissionResult {
  if (depth > limits.depth) {
    return {
      ok: false,
      code: "depth_exceeded",
      reason: `The tree may be ${limits.depth} deep; this agent would be ${depth}.`,
    };
  }
  if (running >= limits.concurrency) {
    return {
      ok: false,
      code: "capacity_exceeded",
      reason: `All ${limits.concurrency} concurrency slots are taken.`,
    };
  }
  if (tree.aliveCount() >= limits.livingAgents) {
    return {
      ok: false,
      code: "agent_limit_reached",
      reason: `The session may keep ${limits.livingAgents} agents alive.`,
    };
  }
  return { ok: true };
}
