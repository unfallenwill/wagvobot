/**
 * The tests of the coordination policy (FR-K-8, S-9).
 *
 * The policy is pure, so every rule is tested against a small tree built by
 * hand: the allow and deny edges of each of the five decisions, and the tool
 * set at and below the depth limit.
 *
 * @file The tests of the coordination policy.
 */
import { describe, expect, it } from "vitest";
import {
  COORDINATION_TOOL_NAMES,
  DEPTH_LIMITED_TOOL_NAMES,
  RootTreePolicy,
  depthOfAgent,
  isDescendantPath,
  type CoordinationState,
  type PolicyAgent,
} from "./policy.js";

/**
 * Builds the view the policy reads.
 *
 * @param agents - The agents of the tree.
 * @param depthLimit - How deep the tree may grow; one by default.
 * @returns The view.
 */
function state(
  agents: readonly PolicyAgent[],
  depthLimit = 1,
): CoordinationState {
  return {
    agents: new Map(agents.map((agent) => [agent.path, agent])),
    depthLimit,
  };
}

/**
 * Builds one agent of the view.
 *
 * @param path - Its canonical path.
 * @param parent - Its parent, or null for the root.
 * @param status - Its state.
 * @param depth - Its depth, when it is not derived from the parent.
 * @returns The built agent.
 */
function agent(
  path: string,
  parent: string | null,
  status = "completed",
  depth = path.split("/").filter(Boolean).length - 1,
): PolicyAgent {
  return { path, parent, status, depth };
}

/** A root with one child and one grandchild. */
const TREE = [
  agent("/root", null),
  agent("/root/child", "/root"),
  agent("/root/child/grandchild", "/root/child"),
];

describe("the descendant rule", () => {
  it("accepts a path below an ancestor and refuses the others", () => {
    expect(isDescendantPath("/root", "/root/a")).toBe(true);
    expect(isDescendantPath("/root/a", "/root/a/b")).toBe(true);
    expect(isDescendantPath("/root/a", "/root/b")).toBe(false);
    expect(isDescendantPath("/root/a", "/root/a")).toBe(false);
    expect(isDescendantPath("/root/a", "/root/ab")).toBe(false);
  });
});

describe("the depth of an agent", () => {
  it("reads the tree when it holds the agent", () => {
    const view = state([
      agent("/root", null, "running", 0),
      agent("/root/deep", "/root", "running", 7),
    ]);
    expect(depthOfAgent(view.agents, "/root/deep")).toBe(7);
  });

  it("measures a path the tree does not hold by its segments", () => {
    const view = state([agent("/root", null)]);
    expect(depthOfAgent(view.agents, "/root")).toBe(0);
    expect(depthOfAgent(view.agents, "/root/a")).toBe(1);
    expect(depthOfAgent(view.agents, "/root/a/b")).toBe(2);
    expect(depthOfAgent(view.agents, "")).toBe(0);
  });
});

describe("onTurnEnded", () => {
  const policy = new RootTreePolicy();

  it("tells the parent with the v1 mail fields", () => {
    const [notice] = policy.onTurnEnded(state(TREE), {
      agent: "/root/child",
      status: "completed",
      cause: 12,
    });
    expect(notice).toEqual({
      recipient: "/root",
      kind: "turn_ended",
      payload: { agent: "/root/child", status: "completed" },
      busy: false,
      wakes: true,
      reason: "child_turn_ended",
      cause: 12,
    });
  });

  it("carries the worktree handoff when there is one", () => {
    const worktree = {
      branch: "wagvobot/task",
      path: "/work/wt",
      files: ["a.ts"],
    };
    const [notice] = policy.onTurnEnded(state(TREE), {
      agent: "/root/child",
      status: "completed",
      worktree,
    });
    expect(notice?.payload).toEqual({
      agent: "/root/child",
      status: "completed",
      worktree,
    });
  });

  it("carries the last message and the truncation flag (FR-K-10.3)", () => {
    const [notice] = policy.onTurnEnded(state(TREE), {
      agent: "/root/child",
      status: "completed",
      lastMessage: "all done",
      truncated: true,
    });
    expect(notice?.payload).toEqual({
      agent: "/root/child",
      status: "completed",
      lastMessage: "all done",
      truncated: true,
    });
  });

  it("leaves the cause out when the event has none", () => {
    const [notice] = policy.onTurnEnded(state(TREE), {
      agent: "/root/child",
      status: "interrupted",
    });
    expect(notice).toBeDefined();
    expect(notice && "cause" in notice).toBe(false);
  });

  it("queues the notice and does not wake a parent that is running", () => {
    const busy = [
      agent("/root", null, "running"),
      agent("/root/child", "/root"),
    ];
    const [notice] = policy.onTurnEnded(state(busy), {
      agent: "/root/child",
      status: "completed",
    });
    expect(notice?.busy).toBe(true);
    expect(notice?.wakes).toBe(false);
  });

  it("wakes a parent that is idle", () => {
    const idle = [
      agent("/root", null, "completed"),
      agent("/root/child", "/root"),
    ];
    const [notice] = policy.onTurnEnded(state(idle), {
      agent: "/root/child",
      status: "completed",
    });
    expect(notice?.busy).toBe(false);
    expect(notice?.wakes).toBe(true);
  });

  it("tells nobody when the agent has no parent", () => {
    expect(
      policy.onTurnEnded(state(TREE), {
        agent: "/root",
        status: "completed",
      }),
    ).toEqual([]);
  });

  it("tells nobody when the tree does not hold the agent", () => {
    expect(
      policy.onTurnEnded(state(TREE), {
        agent: "/root/ghost",
        status: "completed",
      }),
    ).toEqual([]);
  });

  it("treats a parent the tree does not hold as idle", () => {
    const [notice] = policy.onTurnEnded(
      state([agent("/root/child", "/root/missing")]),
      { agent: "/root/child", status: "completed" },
    );
    expect(notice?.recipient).toBe("/root/missing");
    expect(notice?.busy).toBe(false);
    expect(notice?.wakes).toBe(true);
  });
});

describe("mayAddress", () => {
  const policy = new RootTreePolicy();
  const view = state(TREE);

  it("addresses any agent in the tree that is not the root", () => {
    expect(policy.mayAddress(view, "/root", "/root/child")).toEqual({
      allowed: true,
    });
    expect(
      policy.mayAddress(view, "/root/child", "/root/child/grandchild"),
    ).toEqual({ allowed: true });
    expect(policy.mayAddress(view, "/root/child", "/root/child")).toEqual({
      allowed: true,
    });
  });

  it("refuses the root whoever asks", () => {
    expect(policy.mayAddress(view, "/root/child", "/root")).toEqual({
      allowed: false,
      code: "root",
    });
  });

  it("refuses a path the tree does not hold", () => {
    expect(policy.mayAddress(view, "/root", "/root/ghost")).toEqual({
      allowed: false,
      code: "unknown_agent",
    });
  });

  it("does not let the sender narrow the set", () => {
    expect(policy.mayAddress(view, "/root/unknown", "/root/child")).toEqual({
      allowed: true,
    });
  });
});

describe("maySpawn", () => {
  const policy = new RootTreePolicy();

  it("allows an agent below the depth limit", () => {
    expect(policy.maySpawn(state(TREE, 1), "/root")).toEqual({ allowed: true });
    expect(policy.maySpawn(state(TREE, 2), "/root/child")).toEqual({
      allowed: true,
    });
  });

  it("refuses an agent at the depth limit", () => {
    expect(policy.maySpawn(state(TREE, 1), "/root/child")).toEqual({
      allowed: false,
      code: "depth_exceeded",
    });
    expect(policy.maySpawn(state(TREE, 0), "/root")).toEqual({
      allowed: false,
      code: "depth_exceeded",
    });
  });

  it("counts an agent the tree does not hold as the root", () => {
    expect(policy.maySpawn(state(TREE, 1), "/root/ghost")).toEqual({
      allowed: true,
    });
    expect(policy.maySpawn(state(TREE, 0), "/root/ghost")).toEqual({
      allowed: false,
      code: "depth_exceeded",
    });
  });

  it("trusts the depth the tree records over the path", () => {
    const shallow = state([agent("/root/a/b", "/root", "running", 0)], 1);
    expect(policy.maySpawn(shallow, "/root/a/b")).toEqual({ allowed: true });
  });
});

describe("mayControl", () => {
  const policy = new RootTreePolicy();
  const view = state(TREE);

  it("allows an agent to control its own descendants", () => {
    expect(policy.mayControl(view, "/root", "/root/child")).toEqual({
      allowed: true,
    });
    expect(
      policy.mayControl(view, "/root/child", "/root/child/grandchild"),
    ).toEqual({ allowed: true });
  });

  it("refuses the root, the agent itself and another branch", () => {
    expect(policy.mayControl(view, "/root/child", "/root")).toEqual({
      allowed: false,
      code: "not_descendant",
    });
    expect(policy.mayControl(view, "/root/child", "/root/child")).toEqual({
      allowed: false,
      code: "not_descendant",
    });
    expect(policy.mayControl(view, "/root/child", "/root/sibling")).toEqual({
      allowed: false,
      code: "not_descendant",
    });
  });

  it("refuses an unknown descendant after the descendant test", () => {
    expect(policy.mayControl(view, "/root/child", "/root/child/ghost")).toEqual(
      { allowed: false, code: "unknown_agent" },
    );
    expect(policy.mayControl(view, "/root/child", "/root/ghost")).toEqual({
      allowed: false,
      code: "not_descendant",
    });
  });
});

describe("toolsFor", () => {
  const policy = new RootTreePolicy();

  it("offers the whole set below the depth limit", () => {
    expect(policy.toolsFor(state(TREE, 1), "/root")).toEqual([
      ...COORDINATION_TOOL_NAMES,
    ]);
  });

  it("removes the three descendant tools at the depth limit", () => {
    const names = policy.toolsFor(state(TREE, 1), "/root/child");
    for (const removed of DEPTH_LIMITED_TOOL_NAMES) {
      expect(names).not.toContain(removed);
    }
    expect(names).toContain("send_message");
    expect(names).toContain("followup_task");
    expect(names).toContain("list_agents");
    expect(names).toContain("board_post");
    expect(names).toHaveLength(COORDINATION_TOOL_NAMES.length - 3);
  });

  it("removes them beyond the depth limit too", () => {
    const names = policy.toolsFor(state(TREE, 0), "/root/child");
    expect(names).not.toContain("spawn_agent");
    expect(names).toHaveLength(COORDINATION_TOOL_NAMES.length - 3);
  });

  it("measures an agent the tree does not hold by its path", () => {
    const names = policy.toolsFor(state(TREE, 1), "/root/ghost");
    expect(names).not.toContain("spawn_agent");
  });

  it("trusts the depth the tree records over the path", () => {
    const shallow = state([agent("/root/a/b", "/root", "running", 0)], 1);
    expect(policy.toolsFor(shallow, "/root/a/b")).toEqual([
      ...COORDINATION_TOOL_NAMES,
    ]);
  });

  it("returns a fresh list each time", () => {
    const view = state(TREE, 1);
    const first = policy.toolsFor(view, "/root");
    first.pop();
    expect(policy.toolsFor(view, "/root")).toHaveLength(
      COORDINATION_TOOL_NAMES.length,
    );
  });
});
