/**
 * The tests of the runtime side of the coordination policy (FR-K-8, S-9).
 *
 * They pin two things: the view the runtime adapts from a session, and that
 * the runtime's tool calls and turn-end notices actually consult the policy.
 * The same decisions as before are asserted through the real tools, so the
 * extraction cannot have changed a sentence an agent sees.
 *
 * @file The tests of the coordination policy as the runtime uses it.
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AGENT_TOOLS,
  agentToolsFor,
  agentToolsForAgent,
  DEPTH_LIMITED_AGENT_TOOLS,
  findAgentTool,
  type AgentToolContext,
} from "./agent-tools.js";
import { matchPermissionOptions } from "./acp/adapter.js";
import { coordinationState, postTurnEnded } from "./coordination.js";
import {
  COORDINATION_TOOL_NAMES,
  DEPTH_LIMITED_TOOL_NAMES,
  RootTreePolicy,
  V1Policy,
  type CoordinationPolicy,
  type CoordinationState,
  type PolicyDecision,
  type TurnEndedEvent,
  type TurnEndedNotification,
} from "./kernel/policy.js";
import { MAIL_RULES } from "./mailbox.js";
import { SessionManager } from "./session.js";
import type { MailKind } from "./kernel/mailbox.js";
import { DEFAULT_LIMITS } from "./types.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * A fresh directory for a test.
 *
 * @returns The path of the directory.
 */
function scratch(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-policy-"));
  directories.push(directory);
  return directory;
}

/**
 * A policy that records the calls and delegates to the v1 rules.
 */
class RecordingPolicy implements CoordinationPolicy {
  /** The names of the decisions that were asked for, in order. */
  readonly calls: string[] = [];
  /** The policy the answers come from. */
  readonly #inner = new RootTreePolicy();

  /**
   * Asks the v1 policy and records the call.
   *
   * @param state - What the policy reads.
   * @param event - The turn that ended.
   * @returns The v1 notice.
   */
  onTurnEnded(
    state: CoordinationState,
    event: TurnEndedEvent,
  ): TurnEndedNotification[] {
    this.calls.push("onTurnEnded");
    return this.#inner.onTurnEnded(state, event);
  }

  /**
   * Asks the v1 policy and records the call.
   *
   * @param state - What the policy reads.
   * @param from - The sender.
   * @param to - The recipient.
   * @returns The v1 decision.
   */
  mayAddress(
    state: CoordinationState,
    from: string,
    to: string,
  ): PolicyDecision {
    this.calls.push("mayAddress");
    return this.#inner.mayAddress(state, from, to);
  }

  /**
   * Asks the v1 policy and records the call.
   *
   * @param state - What the policy reads.
   * @param from - The agent that would spawn.
   * @returns The v1 decision.
   */
  maySpawn(state: CoordinationState, from: string): PolicyDecision {
    this.calls.push("maySpawn");
    return this.#inner.maySpawn(state, from);
  }

  /**
   * Asks the v1 policy and records the call.
   *
   * @param state - What the policy reads.
   * @param from - The agent acting.
   * @param target - The agent acted on.
   * @returns The v1 decision.
   */
  mayControl(
    state: CoordinationState,
    from: string,
    target: string,
  ): PolicyDecision {
    this.calls.push("mayControl");
    return this.#inner.mayControl(state, from, target);
  }

  /**
   * Asks the v1 policy and records the call.
   *
   * @param state - What the policy reads.
   * @param agentPath - The canonical path of the agent.
   * @returns The v1 tool names.
   */
  toolsFor(state: CoordinationState, agentPath: string): string[] {
    this.calls.push("toolsFor");
    return this.#inner.toolsFor(state, agentPath);
  }

  /**
   * Asks the v1 policy and records the call.
   *
   * @param kind - The kind of mail that arrived.
   * @returns The v1 decision.
   */
  wakesIdle(kind: MailKind): boolean {
    this.calls.push("wakesIdle");
    return this.#inner.wakesIdle(kind);
  }

  /**
   * Asks the v1 policy and records the call.
   *
   * @returns The v1 decision.
   */
  deliversMailContent(): boolean {
    this.calls.push("deliversMailContent");
    return this.#inner.deliversMailContent();
  }
}

/**
 * A policy that allows every address.
 *
 * The v1 policy never allows an unknown target, so the runtime tool's own
 * guard is reached only through this test policy.
 */
class AddressEverythingPolicy extends RootTreePolicy {
  /**
   * Allows the address.
   *
   * @returns The allow decision.
   */
  override mayAddress(): PolicyDecision {
    return { allowed: true };
  }
}

/**
 * A session with a room and one spawned child.
 *
 * @param depth - The depth limit the session starts with.
 * @returns The session and the context of the root.
 */
async function sessionWithChild(depth = DEFAULT_LIMITS.depth): Promise<{
  session: Awaited<ReturnType<SessionManager["create"]>>;
  context: AgentToolContext;
}> {
  const manager = new SessionManager({ configDir: scratch() });
  const session = await manager.create({
    agentKind: "codex",
    workspace: "/tmp",
    limits: { ...DEFAULT_LIMITS, depth },
  });
  session.apply(
    session.log.append("agent.spawned", "/root/child", {
      kind: "codex",
      name: "child",
    }),
  );
  return {
    session,
    context: {
      identity: { sessionId: session.id, agentPath: "/root" },
      session,
      matchPermission: matchPermissionOptions,
    },
  };
}

describe("the view the runtime gives the policy", () => {
  it("adapts the folded tree and the depth limit of a session", async () => {
    const { session } = await sessionWithChild();
    const view = coordinationState(session);
    expect(view.depthLimit).toBe(DEFAULT_LIMITS.depth);
    expect(view.agents.get("/root")?.parent).toBeNull();
    expect(view.agents.get("/root/child")?.parent).toBe("/root");
    expect(view.agents.get("/root/child")?.depth).toBe(1);
    expect(view.agents.get("/root/child")?.status).toBe("pending_init");
  });

  it("presents an empty tree and the default limit without a session", () => {
    const view = coordinationState(undefined);
    expect(view.agents.size).toBe(0);
    expect(view.depthLimit).toBe(DEFAULT_LIMITS.depth);
  });

  it("takes an explicit depth limit", async () => {
    const { session } = await sessionWithChild();
    expect(coordinationState(session, 3).depthLimit).toBe(3);
  });
});

describe("the turn-end notice of the runtime", () => {
  it("posts the v1 mail fields through the policy", async () => {
    const { session } = await sessionWithChild();
    const policy = new RecordingPolicy();
    postTurnEnded(
      session,
      { agent: "/root/child", status: "completed", cause: 7 },
      policy,
    );
    const posted = session.log.readAll().at(-1);
    expect(posted?.type).toBe("mail.posted");
    expect(posted?.agent).toBe("/root");
    expect(posted?.data).toEqual({
      recipient: "/root",
      kind: "turn_ended",
      id: 1,
      payload: { agent: "/root/child", status: "completed" },
      atBoundary: false,
      wakes: true,
      reason: "child_turn_ended",
      cause: 7,
    });
    expect(policy.calls).toEqual(["onTurnEnded"]);
  });

  it("queues the notice for a parent that is running", async () => {
    const { session } = await sessionWithChild();
    session.setAgentStatus("/root", "running");
    postTurnEnded(session, {
      agent: "/root/child",
      status: "interrupted",
    });
    const posted = session.log.readAll().at(-1);
    expect(posted?.data.atBoundary).toBe(true);
    expect(posted?.data.wakes).toBe(false);
  });

  it("posts nothing for the root", async () => {
    const { session } = await sessionWithChild();
    const before = session.log.readAll().length;
    postTurnEnded(session, { agent: "/root", status: "completed" });
    expect(session.log.readAll()).toHaveLength(before);
  });
});

describe("the decisions of the tools", () => {
  it("asks the policy before addressing the root and keeps the sentence", async () => {
    const { context } = await sessionWithChild();
    const policy = new RecordingPolicy();
    const answer = await findAgentTool("send_message")?.call(
      { target: "/root", message: "hello" },
      { ...context, policy },
    );
    expect(answer?.text).toBe(
      "The root is the user; a message cannot be sent to it.",
    );
    expect(policy.calls).toEqual(["mayAddress"]);
  });

  it("asks the policy before addressing an unknown agent", async () => {
    const { context } = await sessionWithChild();
    const policy = new RecordingPolicy();
    const answer = await findAgentTool("followup_task")?.call(
      { target: "/root/ghost", message: "hello" },
      { ...context, policy },
    );
    expect(answer?.text).toBe("There is no agent at /root/ghost.");
    expect(policy.calls).toEqual(["mayAddress"]);
  });

  it("keeps the tool's guard for a target the policy let through", async () => {
    const { context } = await sessionWithChild();
    const answer = await findAgentTool("followup_task")?.call(
      { target: "/root/ghost", message: "hello" },
      { ...context, policy: new AddressEverythingPolicy() },
    );
    expect(answer?.isError).toBe(true);
    expect(answer?.text).toBe("There is no agent at /root/ghost.");
  });

  it("asks the policy before controlling another branch", async () => {
    const { session, context } = await sessionWithChild();
    const policy = new RecordingPolicy();
    const answer = await findAgentTool("close_agent")?.call(
      { target: "/root" },
      {
        ...context,
        identity: { sessionId: session.id, agentPath: "/root/child" },
        policy,
      },
    );
    expect(answer?.text).toBe(
      "You may only close your own descendants; /root is not one of them.",
    );
    expect(policy.calls).toEqual(["mayControl"]);
  });

  it("asks the policy before interrupting another branch", async () => {
    const { session, context } = await sessionWithChild();
    const policy = new RecordingPolicy();
    const answer = await findAgentTool("interrupt_agent")?.call(
      { target: "/root" },
      {
        ...context,
        identity: { sessionId: session.id, agentPath: "/root/child" },
        policy,
      },
    );
    expect(answer?.text).toBe(
      "You may only interrupt your own descendants; /root is not one of them.",
    );
    expect(policy.calls).toEqual(["mayControl"]);
  });

  it("asks the policy before spawning at the depth limit", async () => {
    const manager = new SessionManager({ configDir: scratch() });
    const session = await manager.create({
      agentKind: "codex",
      workspace: "/tmp",
      limits: { ...DEFAULT_LIMITS, depth: 0 },
    });
    const policy = new RecordingPolicy();
    const answer = await findAgentTool("spawn_agent")?.call(
      { task_name: "worker", message: "do it" },
      {
        identity: { sessionId: session.id, agentPath: "/root" },
        session,
        matchPermission: matchPermissionOptions,
        policy,
      },
    );
    expect(answer?.text).toBe(
      "The tree is at its depth limit of 0; this agent may not spawn another one.",
    );
    expect(policy.calls).toEqual(["maySpawn"]);
  });
});

describe("the tool set of the runtime", () => {
  it("asks the policy for the tools of an agent", async () => {
    const { session } = await sessionWithChild();
    const policy = new RecordingPolicy();
    const tools = agentToolsForAgent(session, "/root/child", policy);
    expect(policy.calls).toEqual(["toolsFor"]);
    const names = tools.map((tool) => tool.name);
    expect(names).not.toContain("spawn_agent");
    expect(names).toContain("send_message");
  });

  it("asks the policy for the tools of a depth", () => {
    const policy = new RecordingPolicy();
    const tools = agentToolsFor(1, 1, policy);
    expect(policy.calls).toEqual(["toolsFor"]);
    expect(tools.map((tool) => tool.name)).not.toContain("close_agent");
  });

  it("pins the policy's tool names to the runtime's definitions", () => {
    expect(COORDINATION_TOOL_NAMES).toEqual(
      AGENT_TOOLS.map((tool) => tool.name),
    );
    expect([...DEPTH_LIMITED_AGENT_TOOLS]).toEqual([
      ...DEPTH_LIMITED_TOOL_NAMES,
    ]);
  });
});

describe("the wake rule of the root-tree policy", () => {
  it("matches the delivery table of the runtime", () => {
    const policy = new RootTreePolicy();
    for (const kind of Object.keys(MAIL_RULES) as MailKind[]) {
      expect(policy.wakesIdle(kind)).toBe(MAIL_RULES[kind].wakesWhenIdle);
    }
    expect(new V1Policy().wakesIdle("task")).toBe(false);
    expect(new V1Policy().wakesIdle("turn_ended")).toBe(false);
  });
});

describe("the v1 policy in the runtime", () => {
  it("returns only the senders from wait_agent, without the content", async () => {
    const { context } = await sessionWithChild();
    context.session.postMail(
      "/root",
      "message",
      { text: "the secret content", from: "/root/child" },
      false,
      "inter_agent_message",
    );
    const answer = await findAgentTool("wait_agent")?.call(
      { timeout_ms: 10000 },
      { ...context, policy: new V1Policy() },
    );
    expect(answer?.text).toBe("Something arrived from /root/child.");
    expect(answer?.text).not.toContain("the secret content");
    expect(answer?.structured).toEqual({ senders: ["/root/child"] });
  });

  it("names the runtime when the mail carries no sender", async () => {
    const { context } = await sessionWithChild();
    context.session.postMail(
      "/root",
      "turn_ended",
      { agent: "/root/child", status: "completed" },
      false,
      "child_turn_ended",
    );
    const answer = await findAgentTool("wait_agent")?.call(
      { timeout_ms: 10000 },
      { ...context, policy: new V1Policy() },
    );
    expect(answer?.text).toBe("Something arrived from the runtime.");
    expect(answer?.structured).toEqual({ senders: ["the runtime"] });
  });

  it("returns the content of every piece under the default policy", async () => {
    const { context } = await sessionWithChild();
    context.session.postMail(
      "/root",
      "message",
      { text: "the visible content", from: "/root/child" },
      false,
      "inter_agent_message",
    );
    const answer = await findAgentTool("wait_agent")?.call(
      { timeout_ms: 10000 },
      context,
    );
    expect(answer?.text).toContain("Something arrived from /root/child.");
    expect(answer?.text).toContain("the visible content");
  });
});
