/**
 * The agent tree of a session: the canonical paths, the status machine and
 * the admission checks (FR-T-1, FR-T-2, FR-T-4).
 *
 * The tree is pure state: it holds the agents of a session and says whether
 * a new one may be admitted. It never starts anything; the thing that runs an
 * agent is the ACP layer, and it is told what to run by the session manager.
 *
 * @file The agent tree of a session.
 */
import type {
  AgentKind,
  AgentStatus,
  Limits,
  SpawnErrorCode,
} from "./types.js";
import { systemClock } from "./port-defaults/index.js";
import type { Clock } from "./ports/clock.js";

/**
 * The canonical path of the root of a session.
 */
export const ROOT_PATH = "/root";

/**
 * The states an agent can be in (FR-T-2).
 *
 * The first five are alive, the last two are finished. A closed agent stays
 * in the tree.
 */
export const AGENT_STATUSES: readonly AgentStatus[] = [
  "pending_init",
  "running",
  "completed",
  "interrupted",
  "errored",
  "crashed",
  "shutdown",
];

/**
 * The states that mean the agent can still work.
 */
export const ALIVE_STATUSES: readonly AgentStatus[] = [
  "pending_init",
  "running",
  "completed",
  "interrupted",
  "errored",
];

/**
 * One agent of the tree.
 */
export interface AgentNode {
  /** The canonical path of the agent. */
  readonly path: string;
  /** The task name the agent was spawned with. */
  readonly name: string;
  /** The canonical path of the parent, or null for the root. */
  readonly parent: string | null;
  /** The kind of agent. */
  readonly kind: AgentKind;
  /** The state of the agent. */
  status: AgentStatus;
  /** How deep the agent is; the root is zero. */
  readonly depth: number;
  /** The canonical paths of the children. */
  readonly children: string[];
  /** The worktree of the agent, when it has one. */
  worktree?: { branch: string; path: string };
  /** When the agent was added to the tree. */
  readonly createdAt: string;
}

/**
 * Why a task name is not a task name (FR-T-1).
 *
 * @param name - The name to check.
 * @returns Whether the name may be used.
 */
export function isValidTaskName(name: string): boolean {
  return /^[a-z0-9_]+$/.test(name);
}

/**
 * The tree of the agents of one session.
 */
export class AgentTree {
  /** The agents of the tree, by their canonical path. */
  readonly #nodes = new Map<string, AgentNode>();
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
   * Adds the root of the tree.
   *
   * @param kind - The kind of agent the root runs.
   * @returns The node of the root.
   */
  addRoot(kind: AgentKind): AgentNode {
    const node: AgentNode = {
      path: ROOT_PATH,
      name: "root",
      parent: null,
      kind,
      status: "pending_init",
      depth: 0,
      children: [],
      createdAt: this.#clock.timestamp(),
    };
    this.#nodes.set(node.path, node);
    return node;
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
  addChild(parentPath: string, name: string, kind: AgentKind): AgentNode {
    const parent = this.#nodes.get(parentPath);
    if (!parent) throw new Error(`Unknown agent: ${parentPath}`);
    if (!isValidTaskName(name)) {
      throw new Error(
        `A task name may only hold lowercase letters, digits and underscores: ${name}`,
      );
    }
    const path = this.#uniquePath(parent, name);
    const node: AgentNode = {
      path,
      name,
      parent: parentPath,
      kind,
      status: "pending_init",
      depth: parent.depth + 1,
      children: [],
      createdAt: this.#clock.timestamp(),
    };
    this.#nodes.set(path, node);
    parent.children.push(path);
    return node;
  }

  /**
   * The canonical path a child of the parent would get.
   *
   * @param parent - The parent of the child.
   * @param name - The task name of the child.
   * @returns The path, with the suffix that keeps it unique.
   */
  #uniquePath(parent: AgentNode, name: string): string {
    let candidate = `${parent.path}/${name}`;
    let suffix = 2;
    while (this.#nodes.has(candidate)) {
      candidate = `${parent.path}/${name}_${suffix}`;
      suffix += 1;
    }
    return candidate;
  }

  /**
   * Looks an agent up by its canonical path.
   *
   * @param path - The canonical path of the agent.
   * @returns The node of the agent, or null when there is none.
   */
  get(path: string): AgentNode | null {
    return this.#nodes.get(path) ?? null;
  }

  /**
   * Changes the state of an agent.
   *
   * @param path - The canonical path of the agent.
   * @param status - The state the agent is in.
   * @returns The node of the agent, or null when there is none.
   */
  setStatus(path: string, status: AgentStatus): AgentNode | null {
    const node = this.#nodes.get(path);
    if (!node) return null;
    node.status = status;
    return node;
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
    const node = this.#nodes.get(path);
    if (!node) return null;
    node.worktree = { branch, path: worktreePath };
    return node;
  }

  /**
   * Detaches the worktree from an agent, after it was removed.
   *
   * @param path - The canonical path of the agent.
   * @returns The node of the agent, or null when there is none.
   */
  clearWorktree(path: string): AgentNode | null {
    const node = this.#nodes.get(path);
    if (!node) return null;
    delete node.worktree;
    return node;
  }

  /**
   * Every agent of the tree.
   *
   * @returns The nodes, the root first.
   */
  list(): AgentNode[] {
    return [...this.#nodes.values()];
  }

  /**
   * The agents below a path, in the order they were added.
   *
   * @param path - The canonical path of the ancestor.
   * @returns The nodes of the descendants.
   */
  descendants(path: string): AgentNode[] {
    const found: AgentNode[] = [];
    const walk = (current: string): void => {
      const node = this.#nodes.get(current);
      if (!node) return;
      for (const child of node.children) {
        const childNode = this.#nodes.get(child);
        if (childNode) found.push(childNode);
        walk(child);
      }
    };
    walk(path);
    return found;
  }

  /**
   * How many agents are still alive.
   *
   * A finished but not closed agent still takes its place (FR-R-1).
   *
   * @returns The number of living agents.
   */
  aliveCount(): number {
    return this.list().filter((node) => ALIVE_STATUSES.includes(node.status))
      .length;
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
