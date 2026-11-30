import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findAgentTool } from "./agent-tools.js";
import { SessionManager } from "./session.js";
import { matchPermissionOptions } from "./acp/adapter.js";
import type { AgentToolContext } from "./agent-tools.js";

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
 * A session with a root, its child and a busy grandchild.
 *
 * @returns The session and the context of the root.
 */
async function session(): Promise<{
  session: Awaited<ReturnType<SessionManager["create"]>>;
  context: AgentToolContext;
}> {
  const manager = new SessionManager({ configDir: scratch() });
  const created = await manager.create({
    agentKind: "codex",
    workspace: "/tmp",
  });
  created.apply(
    created.log.append("agent.spawned", "/root/child", {
      kind: "codex",
      name: "child",
    }),
  );
  created.apply(
    created.log.append("agent.spawned", "/root/child/grandchild", {
      kind: "codex",
      name: "grandchild",
    }),
  );
  return {
    session: created,
    context: {
      identity: { sessionId: created.id, agentPath: "/root" },
      session: created,
      matchPermission: matchPermissionOptions,
    },
  };
}

describe("the edges of the tools", () => {
  it("refuses a spawn when the session has no room", async () => {
    const { session: created, context } = await session();
    created.apply(
      created.log.append("session.limits_changed", undefined, {
        limits: { ...created.tracker.limits, concurrency: 1, livingAgents: 2 },
      }),
    );
    created.apply(
      created.log.append("agent.turn_started", "/root", { reason: "test" }),
    );
    const answer = await findAgentTool("spawn_agent")?.call(
      { task_name: "worker", message: "do it" },
      context,
    );
    expect(answer?.isError).toBe(true);
    expect(answer?.text).toContain("not spawned");
  });

  it("refuses a task name it cannot use", async () => {
    const { context } = await session();
    const answer = await findAgentTool("spawn_agent")?.call({}, context);
    expect(answer?.isError).toBe(true);
    expect(String(answer?.text)).toContain("task name");
  });

  it("closes an agent that is not in the tree", async () => {
    const { context } = await session();
    const answer = await findAgentTool("close_agent")?.call(
      { target: "/root/nobody" },
      context,
    );
    expect(answer?.isError).toBe(true);
  });

  it("refuses a timeout that is too long", async () => {
    const { context } = await session();
    const answer = await findAgentTool("wait_agent")?.call(
      { timeout_ms: 10_000_000 },
      context,
    );
    expect(answer?.isError).toBe(true);
  });

  it("waits for something that arrives", async () => {
    const { session: created, context } = await session();
    created.postMail(
      "/root",
      "message",
      { from: "/root/child" },
      false,
      "test",
    );
    const answer = await findAgentTool("wait_agent")?.call(
      { timeout_ms: 10_000 },
      context,
    );
    expect(answer?.isError).toBeUndefined();
    expect(String(answer?.text)).toContain("/root/child");
  });

  it("says that the runtime sent something", async () => {
    const { session: created, context } = await session();
    created.postMail(
      "/root",
      "reminder",
      { text: "the budget is low" },
      false,
      "test",
    );
    const answer = await findAgentTool("wait_agent")?.call(
      { timeout_ms: 10_000 },
      context,
    );
    expect(String(answer?.text)).toContain("the runtime");
  });

  it("says that nothing arrived", async () => {
    const { session: created, context } = await session();
    // The wait is made short, so that the test does not depend on the clock.
    created.apply(
      created.log.append("session.limits_changed", undefined, {
        limits: {
          ...created.tracker.limits,
          waitAgentMinMs: 1,
          waitAgentDefaultMs: 1,
        },
      }),
    );
    const answer = await findAgentTool("wait_agent")?.call({}, context);
    expect(String(answer?.text)).toContain("Nothing arrived");
  });

  it("takes a target that is not given", async () => {
    const { context } = await session();
    const answer = await findAgentTool("send_message")?.call({}, context);
    expect(answer?.isError).toBe(true);
  });
});
