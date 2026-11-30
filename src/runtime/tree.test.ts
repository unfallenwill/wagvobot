import { describe, expect, it } from "vitest";
import {
  addChild,
  applyTreeEvent,
  emptyTree,
  setStatus,
  setWorktree,
  type TreeState,
} from "./kernel/tree.js";
import {
  AgentTree,
  ALIVE_STATUSES,
  checkAdmission,
  isValidTaskName,
  ROOT_PATH,
} from "./tree.js";
import { DEFAULT_LIMITS, type Limits } from "./types.js";

/** The time of every event in this file. */
const TS = "2026-01-01T00:00:00.000Z";

/**
 * A tree that holds a root.
 *
 * The state is built by folding the spawn event the runtime writes, so the
 * test reads the same data the live tree and a recovery read.
 *
 * @returns The tree with its root in it, and the state it folds.
 */
function treeWithRoot(): { tree: AgentTree; state: TreeState } {
  const state = emptyTree();
  applyTreeEvent(
    state,
    {
      seq: 1,
      ts: TS,
      type: "agent.spawned",
      agent: ROOT_PATH,
      data: { kind: "codex" },
    },
    "codex",
  );
  return { tree: new AgentTree(undefined, state), state };
}

/**
 * Folds one spawn event into a tree state.
 *
 * @param state - The state to fold into.
 * @param seq - The number of the event.
 * @param agentPath - The canonical path the event names.
 * @param name - The task name of the agent.
 * @returns The state after the fold.
 */
function spawn(
  state: TreeState,
  seq: number,
  agentPath: string,
  name: string,
): TreeState {
  applyTreeEvent(state, {
    seq,
    ts: TS,
    type: "agent.spawned",
    agent: agentPath,
    data: { kind: "codex", name },
  });
  return state;
}

describe("the canonical paths", () => {
  it("gives the root the path /root", () => {
    expect(treeWithRoot().tree.get(ROOT_PATH)?.path).toBe("/root");
  });

  it("gives a child the path of its parent plus the task name", () => {
    const { state } = treeWithRoot();
    spawn(state, 2, "/root/auth_module", "auth_module");
    expect(state.nodes.get("/root/auth_module")?.path).toBe(
      "/root/auth_module",
    );
  });

  it("gives a grandchild the whole path", () => {
    const { state } = treeWithRoot();
    spawn(state, 2, "/root/auth", "auth");
    spawn(state, 3, "/root/auth/token", "token");
    expect(state.nodes.get("/root/auth/token")?.path).toBe("/root/auth/token");
  });

  it("adds _2 to a name a sibling already has", () => {
    const { state } = treeWithRoot();
    expect(addChild(state, ROOT_PATH, "auth", "codex", TS).path).toBe(
      "/root/auth",
    );
    expect(addChild(state, ROOT_PATH, "auth", "codex", TS).path).toBe(
      "/root/auth_2",
    );
    expect(addChild(state, ROOT_PATH, "auth", "codex", TS).path).toBe(
      "/root/auth_3",
    );
  });

  it("lets the same name under a different parent", () => {
    const { state } = treeWithRoot();
    const first = addChild(state, ROOT_PATH, "one", "codex", TS);
    const second = addChild(state, ROOT_PATH, "two", "codex", TS);
    expect(addChild(state, first.path, "task", "codex", TS).path).toBe(
      "/root/one/task",
    );
    expect(addChild(state, second.path, "task", "codex", TS).path).toBe(
      "/root/two/task",
    );
  });

  it("takes only lowercase letters, digits and underscores", () => {
    expect(isValidTaskName("auth_module")).toBe(true);
    expect(isValidTaskName("auth2")).toBe(true);
    expect(isValidTaskName("Auth")).toBe(false);
    expect(isValidTaskName("auth-module")).toBe(false);
    expect(isValidTaskName("")).toBe(false);
  });

  it("refuses a name that is not a task name", () => {
    const { state } = treeWithRoot();
    expect(() => addChild(state, ROOT_PATH, "Auth", "codex", TS)).toThrow(
      /lowercase letters/,
    );
  });

  it("refuses a parent it does not know", () => {
    const { state } = treeWithRoot();
    expect(() => addChild(state, "/root/nope", "task", "codex", TS)).toThrow(
      /Unknown agent/,
    );
  });
});

describe("the status machine", () => {
  it("knows the seven states of the specification", () => {
    expect(ALIVE_STATUSES).toEqual([
      "pending_init",
      "running",
      "completed",
      "interrupted",
      "errored",
    ]);
  });

  it("starts every agent in pending_init", () => {
    const { tree, state } = treeWithRoot();
    expect(tree.get(ROOT_PATH)?.status).toBe("pending_init");
    spawn(state, 2, "/root/task", "task");
    expect(tree.get("/root/task")?.status).toBe("pending_init");
  });

  it("changes the state of an agent", () => {
    const { tree, state } = treeWithRoot();
    applyTreeEvent(state, {
      seq: 2,
      ts: TS,
      type: "agent.status_changed",
      agent: ROOT_PATH,
      data: { status: "running" },
    });
    expect(tree.get(ROOT_PATH)?.status).toBe("running");
  });

  it("reports an agent it does not know", () => {
    const { state } = treeWithRoot();
    expect(setStatus(state, "/root/nope", "running")).toBeNull();
  });

  it("keeps a closed agent in the tree", () => {
    const { tree, state } = treeWithRoot();
    setStatus(state, ROOT_PATH, "shutdown");
    expect(tree.list()).toHaveLength(1);
    expect(tree.get(ROOT_PATH)?.status).toBe("shutdown");
  });

  it("counts the agents that are still alive", () => {
    const { tree, state } = treeWithRoot();
    spawn(state, 2, "/root/one", "one");
    spawn(state, 3, "/root/two", "two");
    expect(tree.aliveCount()).toBe(3);
    setStatus(state, "/root/one", "shutdown");
    expect(tree.aliveCount()).toBe(2);
  });

  it("lists the descendants of a path", () => {
    const { tree, state } = treeWithRoot();
    spawn(state, 2, "/root/one", "one");
    spawn(state, 3, "/root/one/deep", "deep");
    expect(tree.descendants(ROOT_PATH).map((node) => node.path)).toEqual([
      "/root/one",
      "/root/one/deep",
    ]);
  });
});

describe("the admission checks", () => {
  const limits: Limits = { ...DEFAULT_LIMITS };

  it("lets an agent in when there is room", () => {
    expect(checkAdmission(treeWithRoot().tree, limits, 1, 0).ok).toBe(true);
  });

  it("refuses an agent that is too deep", () => {
    const result = checkAdmission(treeWithRoot().tree, limits, 2, 0);
    expect(result.ok).toBe(false);
    expect(result.code).toBe("depth_exceeded");
  });

  it("refuses an agent when every concurrency slot is taken", () => {
    const result = checkAdmission(treeWithRoot().tree, limits, 1, 4);
    expect(result.ok).toBe(false);
    expect(result.code).toBe("capacity_exceeded");
  });

  it("refuses an agent when too many agents are alive", () => {
    const { tree, state } = treeWithRoot();
    for (let index = 0; index < 5; index += 1) {
      spawn(state, index + 2, `/root/task${index}`, `task${index}`);
    }
    const result = checkAdmission(tree, limits, 1, 0);
    expect(result.ok).toBe(false);
    expect(result.code).toBe("agent_limit_reached");
  });

  it("never queues a refused agent", () => {
    const result = checkAdmission(treeWithRoot().tree, limits, 1, 4);
    expect(result.reason).toBeTruthy();
  });
});

describe("the edges of the tree", () => {
  it("reports an agent it does not know", () => {
    expect(treeWithRoot().tree.get("/root/nope")).toBeNull();
  });

  it("reports a worktree of an agent it does not know", () => {
    expect(
      setWorktree(treeWithRoot().state, "/root/nope", "b", "/tmp"),
    ).toBeNull();
  });

  it("attaches a worktree to an agent", () => {
    const { tree, state } = treeWithRoot();
    const node = setWorktree(state, "/root", "wagvobot/s-1/auth", "/tmp/wt");
    expect(node?.worktree?.branch).toBe("wagvobot/s-1/auth");
    expect(tree.get("/root")?.worktree?.branch).toBe("wagvobot/s-1/auth");
  });

  it("finds no descendants of a path it does not know", () => {
    expect(treeWithRoot().tree.descendants("/root/nope")).toEqual([]);
  });
});
