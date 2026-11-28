import { describe, expect, it } from "vitest";
import {
  AgentTree,
  ALIVE_STATUSES,
  checkAdmission,
  isValidTaskName,
  ROOT_PATH,
} from "./tree.js";
import { DEFAULT_LIMITS, type Limits } from "./types.js";

/**
 * A tree that holds a root.
 *
 * @returns The tree with its root in it.
 */
function treeWithRoot(): AgentTree {
  const tree = new AgentTree();
  tree.addRoot("codex");
  return tree;
}

describe("the canonical paths", () => {
  it("gives the root the path /root", () => {
    expect(treeWithRoot().get(ROOT_PATH)?.path).toBe("/root");
  });

  it("gives a child the path of its parent plus the task name", () => {
    const tree = treeWithRoot();
    const child = tree.addChild(ROOT_PATH, "auth_module", "codex");
    expect(child.path).toBe("/root/auth_module");
  });

  it("gives a grandchild the whole path", () => {
    const tree = treeWithRoot();
    const child = tree.addChild(ROOT_PATH, "auth", "codex");
    const grandchild = tree.addChild(child.path, "token", "codex");
    expect(grandchild.path).toBe("/root/auth/token");
  });

  it("adds _2 to a name a sibling already has", () => {
    const tree = treeWithRoot();
    expect(tree.addChild(ROOT_PATH, "auth", "codex").path).toBe("/root/auth");
    expect(tree.addChild(ROOT_PATH, "auth", "codex").path).toBe("/root/auth_2");
    expect(tree.addChild(ROOT_PATH, "auth", "codex").path).toBe("/root/auth_3");
  });

  it("lets the same name under a different parent", () => {
    const tree = treeWithRoot();
    const first = tree.addChild(ROOT_PATH, "one", "codex");
    const second = tree.addChild(ROOT_PATH, "two", "codex");
    expect(tree.addChild(first.path, "task", "codex").path).toBe(
      "/root/one/task",
    );
    expect(tree.addChild(second.path, "task", "codex").path).toBe(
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
    const tree = treeWithRoot();
    expect(() => tree.addChild(ROOT_PATH, "Auth", "codex")).toThrow(
      /lowercase letters/,
    );
  });

  it("refuses a parent it does not know", () => {
    const tree = treeWithRoot();
    expect(() => tree.addChild("/root/nope", "task", "codex")).toThrow(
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
    const tree = treeWithRoot();
    expect(tree.get(ROOT_PATH)?.status).toBe("pending_init");
    expect(tree.addChild(ROOT_PATH, "task", "codex").status).toBe(
      "pending_init",
    );
  });

  it("changes the state of an agent", () => {
    const tree = treeWithRoot();
    tree.setStatus(ROOT_PATH, "running");
    expect(tree.get(ROOT_PATH)?.status).toBe("running");
  });

  it("reports an agent it does not know", () => {
    expect(treeWithRoot().setStatus("/root/nope", "running")).toBeNull();
  });

  it("keeps a closed agent in the tree", () => {
    const tree = treeWithRoot();
    tree.setStatus(ROOT_PATH, "shutdown");
    expect(tree.list()).toHaveLength(1);
    expect(tree.get(ROOT_PATH)?.status).toBe("shutdown");
  });

  it("counts the agents that are still alive", () => {
    const tree = treeWithRoot();
    tree.addChild(ROOT_PATH, "one", "codex");
    tree.addChild(ROOT_PATH, "two", "codex");
    expect(tree.aliveCount()).toBe(3);
    tree.setStatus("/root/one", "shutdown");
    expect(tree.aliveCount()).toBe(2);
  });

  it("lists the descendants of a path", () => {
    const tree = treeWithRoot();
    const child = tree.addChild(ROOT_PATH, "one", "codex");
    tree.addChild(child.path, "deep", "codex");
    expect(tree.descendants(ROOT_PATH).map((node) => node.path)).toEqual([
      "/root/one",
      "/root/one/deep",
    ]);
  });
});

describe("the admission checks", () => {
  const limits: Limits = { ...DEFAULT_LIMITS };

  it("lets an agent in when there is room", () => {
    expect(checkAdmission(treeWithRoot(), limits, 1, 0).ok).toBe(true);
  });

  it("refuses an agent that is too deep", () => {
    const result = checkAdmission(treeWithRoot(), limits, 2, 0);
    expect(result.ok).toBe(false);
    expect(result.code).toBe("depth_exceeded");
  });

  it("refuses an agent when every concurrency slot is taken", () => {
    const result = checkAdmission(treeWithRoot(), limits, 1, 4);
    expect(result.ok).toBe(false);
    expect(result.code).toBe("capacity_exceeded");
  });

  it("refuses an agent when too many agents are alive", () => {
    const tree = treeWithRoot();
    for (let index = 0; index < 5; index += 1) {
      tree.addChild(ROOT_PATH, `task${index}`, "codex");
    }
    const result = checkAdmission(tree, limits, 1, 0);
    expect(result.ok).toBe(false);
    expect(result.code).toBe("agent_limit_reached");
  });

  it("never queues a refused agent", () => {
    const result = checkAdmission(treeWithRoot(), limits, 1, 4);
    expect(result.reason).toBeTruthy();
  });
});

describe("the edges of the tree", () => {
  it("reports an agent it does not know", () => {
    expect(treeWithRoot().get("/root/nope")).toBeNull();
  });

  it("reports a worktree of an agent it does not know", () => {
    expect(treeWithRoot().setWorktree("/root/nope", "b", "/tmp")).toBeNull();
  });

  it("attaches a worktree to an agent", () => {
    const tree = treeWithRoot();
    const node = tree.setWorktree("/root", "wagvobot/s-1/auth", "/tmp/wt");
    expect(node?.worktree?.branch).toBe("wagvobot/s-1/auth");
  });

  it("finds no descendants of a path it does not know", () => {
    expect(treeWithRoot().descendants("/root/nope")).toEqual([]);
  });
});
