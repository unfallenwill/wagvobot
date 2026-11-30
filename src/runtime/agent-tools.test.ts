import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AGENT_TOOLS, findAgentTool, isDescendant } from "./agent-tools.js";
import {
  SessionManager,
  type AgentHandle,
  type AgentStarter,
} from "./session.js";
import type { AgentToolContext } from "./agent-tools.js";
import { matchPermissionOptions } from "./acp/adapter.js";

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
  const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-tools-"));
  directories.push(directory);
  return directory;
}

/**
 * The tools of the table of the specification.
 */
const EXPECTED_TOOLS = [
  "spawn_agent",
  "send_message",
  "followup_task",
  "wait_agent",
  "list_agents",
  "close_agent",
  "interrupt_agent",
  "board_create_channel",
  "board_list_channels",
  "board_list_threads",
  "board_post",
  "board_read_thread",
  "board_read_post",
  "board_search",
  "board_subscribe",
  "board_unsubscribe",
];

describe("the tools of the agents", () => {
  it("holds the tools of the table", () => {
    expect(AGENT_TOOLS.map((tool) => tool.name)).toEqual(EXPECTED_TOOLS);
  });

  it("says what every tool returns and what it raises", () => {
    for (const tool of AGENT_TOOLS) {
      expect(tool.description.length).toBeGreaterThan(40);
    }
  });

  it("finds a tool by its name", () => {
    expect(findAgentTool("list_agents")?.name).toBe("list_agents");
    expect(findAgentTool("nonsense")).toBeNull();
  });

  it("knows a descendant of a path", () => {
    expect(isDescendant("/root", "/root/a")).toBe(true);
    expect(isDescendant("/root/a", "/root/a/b")).toBe(true);
    expect(isDescendant("/root/a", "/root/b")).toBe(false);
    expect(isDescendant("/root/a", "/root/a")).toBe(false);
  });
});

describe("the tools in a session", () => {
  /**
   * A session with a root and a child of the root.
   *
   * @returns The session and the context of the root.
   */
  async function sessionWithChild(): Promise<{
    session: Awaited<ReturnType<SessionManager["create"]>>;
    context: AgentToolContext;
    child: string;
  }> {
    const manager = new SessionManager({ configDir: scratch() });
    const session = await manager.create({
      agentKind: "codex",
      workspace: "/tmp",
    });
    session.apply(
      session.log.append("agent.spawned", "/root/child", {
        kind: "codex",
        name: "child",
      }),
    );
    return {
      session,
      child: "/root/child",
      context: {
        identity: { sessionId: session.id, agentPath: "/root" },
        session,
        matchPermission: matchPermissionOptions,
      },
    };
  }

  it("spawns a child and gives it the task", async () => {
    const { session, context } = await sessionWithChild();
    const answer = await findAgentTool("spawn_agent")?.call(
      { task_name: "worker", message: "do it" },
      context,
    );
    expect(answer?.isError).toBeUndefined();
    expect(session.tree.get("/root/worker")).not.toBeNull();
    expect(session.mailbox("/root/worker").unreadCount).toBe(1);
  });

  it("gives the budget refusal a structured code on every tool", async () => {
    const { session, context, child } = await sessionWithChild();
    session.setState("paused");
    const calls = [
      { name: "spawn_agent", args: { task_name: "worker", message: "do it" } },
      { name: "send_message", args: { target: child, message: "hello" } },
      { name: "followup_task", args: { target: child, message: "more" } },
    ];
    for (const call of calls) {
      const answer = await findAgentTool(call.name)?.call(call.args, context);
      expect(answer?.isError, call.name).toBe(true);
      expect(answer?.text, call.name).toContain("budget_exhausted");
      expect(answer?.structured, call.name).toEqual({
        code: "budget_exhausted",
      });
    }
  });

  it("refuses to spawn at the depth limit", async () => {
    const { session, context, child } = await sessionWithChild();
    const answer = await findAgentTool("spawn_agent")?.call(
      { task_name: "worker", message: "do it" },
      { ...context, identity: { sessionId: session.id, agentPath: child } },
    );
    expect(answer?.isError).toBe(true);
    expect(answer?.text).toContain("depth limit");
  });

  it("sends a message to an agent that is not the root", async () => {
    const { session, context, child } = await sessionWithChild();
    const answer = await findAgentTool("send_message")?.call(
      { target: child, message: "hello" },
      context,
    );
    expect(answer?.isError).toBeUndefined();
    expect(session.mailbox(child).peek()[0]?.kind).toBe("message");
  });

  it("refuses to message the root", async () => {
    const { context } = await sessionWithChild();
    const answer = await findAgentTool("send_message")?.call(
      { target: "/root", message: "hello" },
      context,
    );
    expect(answer?.isError).toBe(true);
  });

  it("refuses to message an agent that is not there", async () => {
    const { context } = await sessionWithChild();
    const answer = await findAgentTool("send_message")?.call(
      { target: "/root/nope", message: "hello" },
      context,
    );
    expect(answer?.isError).toBe(true);
  });

  it("adds a task to an agent", async () => {
    const { session, context, child } = await sessionWithChild();
    await findAgentTool("followup_task")?.call(
      { target: child, message: "more" },
      context,
    );
    expect(session.mailbox(child).peek()[0]?.kind).toBe("task");
  });

  it("lists the agents of the tree", async () => {
    const { context } = await sessionWithChild();
    const answer = await findAgentTool("list_agents")?.call({}, context);
    expect(answer?.structured?.agents).toBeDefined();
  });

  it("closes a descendant", async () => {
    const { session, context, child } = await sessionWithChild();
    const answer = await findAgentTool("close_agent")?.call(
      { target: child },
      context,
    );
    expect(answer?.isError).toBeUndefined();
    expect(session.tree.get(child)?.status).toBe("shutdown");
  });

  it("refuses to close an agent that is not its own", async () => {
    const { context, child } = await sessionWithChild();
    const answer = await findAgentTool("close_agent")?.call(
      { target: "/root/other" },
      context,
    );
    expect(answer?.isError).toBe(true);
    expect(child).toBe("/root/child");
  });

  it("interrupts a descendant", async () => {
    const { session, context, child } = await sessionWithChild();
    await findAgentTool("interrupt_agent")?.call({ target: child }, context);
    expect(session.tree.get(child)?.status).toBe("interrupted");
  });

  it("refuses to interrupt an agent that is not its own", async () => {
    const { context } = await sessionWithChild();
    const answer = await findAgentTool("interrupt_agent")?.call(
      { target: "/root/other" },
      context,
    );
    expect(answer?.isError).toBe(true);
  });

  it("refuses a timeout that is out of range", async () => {
    const { context } = await sessionWithChild();
    const answer = await findAgentTool("wait_agent")?.call(
      { timeout_ms: 1 },
      context,
    );
    expect(answer?.isError).toBe(true);
  });

  it("refuses a board post without a target", async () => {
    const { context } = await sessionWithChild();
    const answer = await findAgentTool("board_post")?.call({}, context);
    expect(answer?.isError).toBe(true);
    expect(answer?.text).toContain("exactly one target");
  });
});

describe("the lifecycle tools on a running agent", () => {
  /**
   * A manager whose starter records every agent it starts.
   *
   * @returns The manager, the starts and a count of the handle actions.
   */
  function managerWithStarter(): {
    manager: SessionManager;
    starts: { path: string; worktree: boolean }[];
    actions: string[];
  } {
    const starts: { path: string; worktree: boolean }[] = [];
    const actions: string[] = [];
    const handleOf = (path: string): AgentHandle => ({
      path,
      send: async (text) => {
        actions.push(`send:${path}:${text}`);
      },
      interrupt: async () => {
        actions.push(`interrupt:${path}`);
      },
      close: async () => {
        actions.push(`close:${path}`);
      },
    });
    const starter: AgentStarter = {
      start: async (intent) => {
        starts.push({ path: intent.path, worktree: intent.worktree === true });
        return handleOf(intent.path);
      },
      resume: async (intent) => handleOf(intent.path),
    };
    return {
      manager: new SessionManager({ configDir: scratch(), starter }),
      starts,
      actions,
    };
  }

  it("spawns through the starter and keeps the worktree flag", async () => {
    const { manager, starts } = managerWithStarter();
    const session = await manager.create({
      agentKind: "codex",
      workspace: "/tmp",
    });
    const answer = await findAgentTool("spawn_agent")?.call(
      { task_name: "worker", message: "do it", worktree: true },
      {
        identity: { sessionId: session.id, agentPath: "/root" },
        session,
        matchPermission: matchPermissionOptions,
      },
    );
    expect(answer?.isError).toBeUndefined();
    expect(answer?.structured).toEqual({
      path: "/root/worker",
      status: "running",
    });
    expect(starts).toContainEqual({ path: "/root/worker", worktree: true });
    expect(session.handles.get("/root/worker")?.path).toBe("/root/worker");
  });

  it("wakes an idle child with a follow-up and queues it for a busy one", async () => {
    const { manager, actions } = managerWithStarter();
    const session = await manager.create({
      agentKind: "codex",
      workspace: "/tmp",
    });
    const context: AgentToolContext = {
      identity: { sessionId: session.id, agentPath: "/root" },
      session,
      matchPermission: matchPermissionOptions,
    };
    await findAgentTool("spawn_agent")?.call(
      { task_name: "worker", message: "do it" },
      context,
    );
    actions.length = 0;
    session.setAgentStatus("/root/worker", "completed");
    await findAgentTool("followup_task")?.call(
      { target: "/root/worker", message: "more" },
      context,
    );
    expect(actions).toEqual(["send:/root/worker:more"]);
    actions.length = 0;
    session.setAgentStatus("/root/worker", "running");
    await findAgentTool("followup_task")?.call(
      { target: "/root/worker", message: "later" },
      context,
    );
    expect(actions).toEqual([]);
    // The idle follow-up was the text of its turn and is delivered; only the
    // task queued for the busy agent is still unread (FR-K-10.1).
    expect(session.mailbox("/root/worker").unreadCount).toBe(1);
    expect(
      session.log
        .readAll()
        .some(
          (event) =>
            event.type === "mail.delivered" &&
            event.agent === "/root/worker" &&
            Array.isArray(event.data.mail) &&
            event.data.mail.length === 1,
        ),
    ).toBe(true);
  });

  it("interrupts and closes the handle of a descendant", async () => {
    const { manager, actions } = managerWithStarter();
    const session = await manager.create({
      agentKind: "codex",
      workspace: "/tmp",
    });
    const context: AgentToolContext = {
      identity: { sessionId: session.id, agentPath: "/root" },
      session,
      matchPermission: matchPermissionOptions,
    };
    await findAgentTool("spawn_agent")?.call(
      { task_name: "worker", message: "do it" },
      context,
    );
    await findAgentTool("interrupt_agent")?.call(
      { target: "/root/worker" },
      context,
    );
    expect(actions).toContain("interrupt:/root/worker");
    await findAgentTool("close_agent")?.call(
      { target: "/root/worker" },
      context,
    );
    expect(actions).toContain("close:/root/worker");
    expect(session.handles.has("/root/worker")).toBe(false);
  });
});
