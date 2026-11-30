import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findAgentTool } from "./agent-tools.js";
import { SessionManager } from "./session.js";
import { matchPermissionOptions } from "./acp/adapter.js";
import type { AgentToolContext } from "./agent-tools.js";
import { createVirtualClock } from "./testing/virtual-clock.js";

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

  it("does not offer the input's own mail as news", async () => {
    const clock = createVirtualClock(0);
    const manager = new SessionManager({ configDir: scratch(), clock });
    const created = await manager.create({
      agentKind: "codex",
      workspace: "/tmp",
    });
    const context: AgentToolContext = {
      identity: { sessionId: created.id, agentPath: "/root" },
      session: created,
      matchPermission: matchPermissionOptions,
    };
    const posted = created.postMail(
      "/root",
      "message",
      { from: "user", text: "please look" },
      false,
      "user_message",
    );
    created.apply(
      created.log.append("agent.turn_started", "/root", {
        reason: "user_message",
      }),
    );
    created.apply(
      created.log.append("agent.prompt.sent", "/root", {
        text: "please look",
        reason: "user_message",
        mail: [posted.item.id],
      }),
    );

    let settled = false;
    const first = Promise.resolve(
      findAgentTool("wait_agent")?.call({ timeout_ms: 10_000 }, context),
    ).then((answer) => {
      settled = true;
      return answer;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    await clock.advance(10_000);
    const answer = await first;
    expect(String(answer?.text)).toContain("Nothing arrived");
    expect(String(answer?.text)).not.toContain("please look");
    expect(
      created.log.readAll().some((event) => event.type === "mail.delivered"),
    ).toBe(false);

    const second = findAgentTool("wait_agent")?.call(
      { timeout_ms: 10_000 },
      context,
    );
    created.postMail(
      "/root",
      "message",
      { from: "/root/child", text: "done" },
      false,
      "test",
    );
    const arrived = await second;
    expect(String(arrived?.text)).toContain("/root/child");
    expect(String(arrived?.text)).toContain("done");
    const delivered = created.log
      .readAll()
      .filter((event) => event.type === "mail.delivered");
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.data.mail).toEqual([{ id: 2, kind: "message" }]);
    expect(
      created
        .mailbox("/root")
        .peek()
        .map((item) => item.id),
    ).toEqual([posted.item.id]);
  });
});
