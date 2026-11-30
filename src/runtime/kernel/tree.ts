/**
 * The pure fold of the agent tree (FR-K-2, S-5).
 *
 * The live tree and the recovery fold read the same events through the same
 * functions here. A node is created by `agent.spawned`, its state changes with
 * `agent.status_changed`, its worktree with `agent.worktree_changed`, and the completion of
 * the root is derived from the `session.state_changed` event the creation writes.
 *
 * The functions mutate the state they are given: the live class owns one
 * state object and the reducer owns another, and neither copies the other's
 * data. Nothing here reads a clock or touches the outside world. The creation
 * time of a node is the timestamp of the event that created it.
 *
 * @file The pure fold of the agent tree.
 */
import type { KernelEvent } from "./event.js";

/**
 * The canonical path of the root of a session.
 */
export const ROOT_PATH = "/root";

/**
 * The states an agent can be in, in the order the tree names them.
 */
export const AGENT_STATUSES = [
  "pending_init",
  "running",
  "completed",
  "interrupted",
  "errored",
  "crashed",
  "shutdown",
] as const;

/**
 * One state of an agent.
 */
export type AgentStatus = (typeof AGENT_STATUSES)[number];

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
 * Whether a value names a state of the tree.
 *
 * @param value - The value to check.
 * @returns Whether it is an agent status.
 */
export function isAgentStatus(value: unknown): value is AgentStatus {
  return (
    typeof value === "string" &&
    (AGENT_STATUSES as readonly string[]).includes(value)
  );
}

/**
 * Whether a task name is a task name (FR-T-1).
 *
 * @param name - The name to check.
 * @returns Whether the name may be used.
 */
export function isValidTaskName(name: string): boolean {
  return /^[a-z0-9_]+$/.test(name);
}

/**
 * One agent of the tree.
 */
export interface TreeNode {
  /** The canonical path of the agent. */
  readonly path: string;
  /** The task name the agent was spawned with. */
  readonly name: string;
  /** The canonical path of the parent, or null for the root. */
  readonly parent: string | null;
  /** The kind of agent. */
  readonly kind: string;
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
 * The tree of the agents of one session.
 */
export interface TreeState {
  /** The agents of the tree, by their canonical path. */
  readonly nodes: Map<string, TreeNode>;
  /** The worktrees the agents of the session work in. */
  readonly worktrees: { branch: string; path: string }[];
}

/**
 * Builds an empty tree.
 *
 * @returns The state of an empty tree.
 */
export function emptyTree(): TreeState {
  return { nodes: new Map(), worktrees: [] };
}

/**
 * Adds the root of the tree.
 *
 * @param state - The tree to add to.
 * @param kind - The kind of agent the root runs.
 * @param createdAt - When the root was added.
 * @returns The node of the root.
 */
export function addRoot(
  state: TreeState,
  kind: string,
  createdAt: string,
): TreeNode {
  const node: TreeNode = {
    path: ROOT_PATH,
    name: "root",
    parent: null,
    kind,
    status: "pending_init",
    depth: 0,
    children: [],
    createdAt,
  };
  state.nodes.set(node.path, node);
  return node;
}

/**
 * The canonical path a child of the parent would get (FR-T-1).
 *
 * @param state - The tree to look at.
 * @param parentPath - The canonical path of the parent.
 * @param name - The task name of the child.
 * @returns The path, with the suffix that keeps it unique.
 * @throws Error when the parent is unknown or the name is not a task name.
 */
export function nextChildPath(
  state: TreeState,
  parentPath: string,
  name: string,
): string {
  const parent = state.nodes.get(parentPath);
  if (!parent) throw new Error(`Unknown agent: ${parentPath}`);
  if (!isValidTaskName(name)) {
    throw new Error(
      `A task name may only hold lowercase letters, digits and underscores: ${name}`,
    );
  }
  let candidate = `${parent.path}/${name}`;
  let suffix = 2;
  while (state.nodes.has(candidate)) {
    candidate = `${parent.path}/${name}_${suffix}`;
    suffix += 1;
  }
  return candidate;
}

/**
 * Adds a child to the tree and gives it its canonical path.
 *
 * @param state - The tree to add to.
 * @param parentPath - The canonical path of the parent.
 * @param name - The task name the agent is spawned with.
 * @param kind - The kind of agent to run.
 * @param createdAt - When the agent was added.
 * @returns The node of the new agent.
 * @throws Error when the name is not a task name or the parent is unknown.
 */
export function addChild(
  state: TreeState,
  parentPath: string,
  name: string,
  kind: string,
  createdAt: string,
): TreeNode {
  const parent = state.nodes.get(parentPath);
  if (!parent) throw new Error(`Unknown agent: ${parentPath}`);
  if (!isValidTaskName(name)) {
    throw new Error(
      `A task name may only hold lowercase letters, digits and underscores: ${name}`,
    );
  }
  const path = nextChildPath(state, parentPath, name);
  const node: TreeNode = {
    path,
    name,
    parent: parentPath,
    kind,
    status: "pending_init",
    depth: parent.depth + 1,
    children: [],
    createdAt,
  };
  state.nodes.set(path, node);
  parent.children.push(path);
  return node;
}

/**
 * Changes the state of an agent.
 *
 * @param state - The tree to change.
 * @param path - The canonical path of the agent.
 * @param status - The state the agent is in.
 * @returns The node of the agent, or null when there is none.
 */
export function setStatus(
  state: TreeState,
  path: string,
  status: AgentStatus,
): TreeNode | null {
  const node = state.nodes.get(path);
  if (!node) return null;
  node.status = status;
  return node;
}

/**
 * Attaches a worktree to an agent.
 *
 * @param state - The tree to change.
 * @param path - The canonical path of the agent.
 * @param branch - The name of the branch the worktree is on.
 * @param worktreePath - Where the worktree lives on disk.
 * @returns The node of the agent, or null when there is none.
 */
export function setWorktree(
  state: TreeState,
  path: string,
  branch: string,
  worktreePath: string,
): TreeNode | null {
  const node = state.nodes.get(path);
  if (!node) return null;
  node.worktree = { branch, path: worktreePath };
  return node;
}

/**
 * Detaches the worktree from an agent, after it was removed.
 *
 * @param state - The tree to change.
 * @param path - The canonical path of the agent.
 * @returns The node of the agent, or null when there is none.
 */
export function clearWorktree(state: TreeState, path: string): TreeNode | null {
  const node = state.nodes.get(path);
  if (!node) return null;
  delete node.worktree;
  return node;
}

/**
 * Every agent of the tree.
 *
 * @param state - The tree to read.
 * @returns The nodes, in the order they were added.
 */
export function listOf(state: TreeState): TreeNode[] {
  return [...state.nodes.values()];
}

/**
 * The agents below a path, in the order they were added.
 *
 * @param state - The tree to read.
 * @param path - The canonical path of the ancestor.
 * @returns The nodes of the descendants.
 */
export function descendantsOf(state: TreeState, path: string): TreeNode[] {
  const found: TreeNode[] = [];
  const walk = (current: string): void => {
    const node = state.nodes.get(current);
    if (!node) return;
    for (const child of node.children) {
      const childNode = state.nodes.get(child);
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
 * @param state - The tree to read.
 * @returns The number of living agents.
 */
export function aliveCountOf(state: TreeState): number {
  return listOf(state).filter((node) => ALIVE_STATUSES.includes(node.status))
    .length;
}

/**
 * Folds one tree event into the state.
 *
 * @param state - The tree to change.
 * @param event - The event to read.
 * @param fallbackKind - The kind to use when a spawn event names none.
 */
export function applyTreeEvent(
  state: TreeState,
  event: KernelEvent,
  fallbackKind = "custom",
): void {
  switch (event.type) {
    case "agent.spawned":
      applySpawn(state, event, fallbackKind);
      return;
    case "agent.status_changed":
      applyStatus(state, event);
      return;
    case "agent.worktree_changed":
      applyWorktree(state, event);
      return;
    case "session.state_changed":
      applySessionState(state, event);
      return;
    case "session.created":
      if (!state.nodes.has(ROOT_PATH)) {
        const kind =
          typeof event.data.agentKind === "string"
            ? event.data.agentKind
            : fallbackKind;
        addRoot(state, kind, event.ts);
      }
      return;
    default:
      return;
  }
}

/**
 * Adds the agent of a spawn event.
 *
 * The event names the final canonical path. A path whose parent is not in the
 * tree is attached to the root, and a path that cannot be rebuilt is dropped
 * rather than breaking the tree, which is what the recovery has always done.
 *
 * @param state - The tree to change.
 * @param event - The agent that was admitted.
 * @param fallbackKind - The kind to use when the event names none.
 */
function applySpawn(
  state: TreeState,
  event: KernelEvent,
  fallbackKind: string,
): void {
  const agentPath = event.agent;
  if (agentPath === undefined || agentPath.length === 0) return;
  if (state.nodes.has(agentPath)) return;
  const kind =
    typeof event.data.kind === "string" ? event.data.kind : fallbackKind;
  if (agentPath === ROOT_PATH) {
    addRoot(state, kind, event.ts);
    return;
  }
  const separator = agentPath.lastIndexOf("/");
  if (separator <= 0) return;
  const name =
    typeof event.data.name === "string"
      ? event.data.name
      : agentPath.slice(separator + 1);
  const parentPath = state.nodes.has(agentPath.slice(0, separator))
    ? agentPath.slice(0, separator)
    : ROOT_PATH;
  try {
    addChild(state, parentPath, name, kind, event.ts);
  } catch {
    // A path that cannot be rebuilt is dropped rather than breaking the tree.
  }
}

/**
 * Folds a status event into the tree.
 *
 * @param state - The tree to change.
 * @param event - The state the agent moved to.
 */
function applyStatus(state: TreeState, event: KernelEvent): void {
  if (event.agent === undefined) return;
  const status = event.data.status;
  if (!isAgentStatus(status)) return;
  setStatus(state, event.agent, status);
}

/**
 * Folds a worktree event into the tree (FR-W-2, FR-W-5).
 *
 * @param state - The tree to change.
 * @param event - What happened to the worktree.
 */
function applyWorktree(state: TreeState, event: KernelEvent): void {
  if (event.agent === undefined) return;
  const action = event.data.action;
  // "remove" always means the directory is gone. A "discard" only says so when
  // git confirmed it; a refused or legacy discard keeps the record (FR-W-5).
  if (
    action === "remove" ||
    (action === "discard" && event.data.removed === true)
  ) {
    clearWorktree(state, event.agent);
    const worktreePath = event.data.path;
    if (typeof worktreePath === "string") removeWorktree(state, worktreePath);
    return;
  }
  if (action === "discard") return;
  const branch = event.data.branch;
  const worktreePath = event.data.path;
  if (typeof branch !== "string" || typeof worktreePath !== "string") return;
  setWorktree(state, event.agent, branch, worktreePath);
  recordWorktree(state, branch, worktreePath);
}

/**
 * Records a worktree the agents of the session work in.
 *
 * The same path is replaced rather than listed twice, so a recovered session
 * and a live spawn cannot describe one worktree as two.
 *
 * @param state - The tree to change.
 * @param branch - The name of the branch the worktree is on.
 * @param worktreePath - Where the worktree lives on disk.
 */
export function recordWorktree(
  state: TreeState,
  branch: string,
  worktreePath: string,
): void {
  const known = state.worktrees.findIndex((tree) => tree.path === worktreePath);
  if (known === -1) state.worktrees.push({ branch, path: worktreePath });
  else state.worktrees[known] = { branch, path: worktreePath };
}

/**
 * Forgets a worktree that was removed.
 *
 * @param state - The tree to change.
 * @param worktreePath - Where the worktree lived.
 */
export function removeWorktree(state: TreeState, worktreePath: string): void {
  const found = state.worktrees.findIndex((tree) => tree.path === worktreePath);
  if (found !== -1) state.worktrees.splice(found, 1);
}

/**
 * Derives the state of the root from the state of the session.
 *
 * The creation of a session starts the root and then writes `session.state_changed`
 * `idle` when the agent answered; no separate status event is written for the
 * root at creation, and this rule is what makes the log enough. A session
 * that failed to start writes `error` in the same way.
 *
 * @param state - The tree to change.
 * @param event - The state the session moved to.
 */
function applySessionState(state: TreeState, event: KernelEvent): void {
  const root = state.nodes.get(ROOT_PATH);
  if (!root) return;
  const sessionState = event.data.state;
  if (sessionState === "idle" && root.status === "pending_init") {
    root.status = "completed";
  }
  if (sessionState === "error" && root.status === "pending_init") {
    root.status = "errored";
  }
}
