import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { matchPermissionOptions } from "./acp/adapter.js";
import { RuntimeFacade } from "./runtime.js";
import type { Session } from "./session.js";
import { createRuntimeState } from "./state.js";
import { ROOT_PATH } from "./tree.js";
import { projectRoot } from "../config.js";
import type { AgentAdapter } from "./types.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * The adapter of the scripted agent, in the place of a real one.
 *
 * @returns A stand-in for a real agent.
 */
function fakeAdapter(): AgentAdapter {
  return {
    kind: "codex",
    title: "Fake Agent",
    launch: {
      argv: [
        path.join(projectRoot(), "node_modules", ".bin", "tsx"),
        path.join(projectRoot(), "src", "runtime", "testing", "fake-agent.ts"),
      ],
    },
    askFirst: { source: "launch_env", modeId: "default" },
    mapPermission: matchPermissionOptions,
    shutdown: { eofGraceMs: 200, termGraceMs: 500, killGraceMs: 1000 },
    isInstalled: () => true,
  };
}

/**
 * Waits for the authoritative message of an agent to be written.
 *
 * @param session - The session to watch.
 * @param agentPath - The canonical path of the agent.
 * @param count - How many messages to wait for.
 * @returns Nothing; the wait ends when the count is reached.
 */
async function waitForMessages(
  session: Session,
  agentPath: string,
  count: number,
): Promise<void> {
  await vi.waitFor(() => {
    expect(
      session.log
        .readAll()
        .filter(
          (event) =>
            event.type === "agent.message" && event.agent === agentPath,
        ),
    ).toHaveLength(count);
  });
}

describe("the Markdown export of a session", () => {
  it("holds every section of FR-U-11 with its content", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-export-"));
    directories.push(directory);
    const state = createRuntimeState({
      configDir: directory,
      withAgents: true,
    });
    state.registry.addCustom("codex", fakeAdapter());
    const facade = new RuntimeFacade(state);
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    const child = await session.spawn(ROOT_PATH, "worker", "do the thing");
    if (!("path" in child)) throw new Error("the child did not start");
    await waitForMessages(session, child.path, 1);

    const toRoot = await facade.sessionSend(
      session.id,
      ROOT_PATH,
      "hello root",
    );
    expect(toRoot.isError).toBeUndefined();
    await waitForMessages(session, ROOT_PATH, 1);
    const toChild = await facade.sessionSend(
      session.id,
      child.path,
      "hello child",
    );
    expect(toChild.isError).toBeUndefined();
    await waitForMessages(session, child.path, 2);

    session.tree.setWorktree(
      child.path,
      "wagvobot/s/worker",
      "/var/tmp/wagvobot-s/worker",
    );
    session.decisions.add(
      {
        sessionId: session.id,
        agentPath: child.path,
        kind: "permission",
        title: "Run rm -rf build",
        description: "The agent asks to delete the build directory.",
        context: { command: "rm -rf build" },
        options: {
          verbatim: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        },
        rule: "ask",
      },
      () => undefined,
    );
    session.decisions.add(
      {
        sessionId: session.id,
        agentPath: child.path,
        kind: "question",
        title: "Which cache?",
        description: "The agent asks which cache to use.",
        context: { type: "object" },
        fields: { cache: "string" },
      },
      () => undefined,
    );
    session.metadata = {
      ...session.metadata,
      unmanaged: true,
      unmanagedReason: "The fake adapter cannot be governed.",
      interrupted: true,
      interruptedAt: "2026-11-28T00:00:00.000Z",
      paused: {
        reason: "tokens",
        since: "2026-11-28T00:00:00.000Z",
        summary: "The token limit was reached.",
      },
    };

    const answer = facade.sessionExport(session.id);
    expect(answer.isError).toBeUndefined();
    const markdown = String(answer.structured.markdown);
    expect(answer.text).toBe(markdown);

    // The session information.
    expect(markdown).toContain(`# The session ${session.id}`);
    expect(markdown).toContain("## Session information");
    expect(markdown).toContain("- Agent kind: codex");
    expect(markdown).toContain(`- Working directory: ${directory}`);
    expect(markdown).toContain("- State: idle");
    expect(markdown).toContain("- Pending items: 2");
    expect(markdown).toContain("- Unmanaged: yes");
    expect(markdown).toContain("- Paused: tokens since");
    expect(markdown).toContain("- Interrupted at: 2026-11-28T00:00:00.000Z");

    // The conversation with the root: the user message and the final reply.
    expect(markdown).toContain("## Conversation with the root");
    expect(markdown).toContain("hello root");
    expect(markdown).toContain("Working on: hello root");
    expect(markdown).toContain("Implemented.");

    // The direct conversation with the child, without its spawn turn.
    expect(markdown).toContain("## Direct conversations");
    expect(markdown).toContain(`### ${child.path}`);
    expect(markdown).toContain("hello child");
    expect(markdown).toContain("Working on: hello child");
    expect(markdown).not.toContain("Working on: do the thing");

    // The tree, the state and the usage of every agent.
    expect(markdown).toContain("## Agents");
    expect(markdown).toContain("- /root (codex): completed");
    expect(markdown).toContain(`  - ${child.path} (codex): completed`);
    expect(markdown).toContain("## Usage");
    expect(markdown).toContain("- Session: ");
    expect(markdown).toContain(`- ${child.path}: `);
    expect(markdown).toContain("context ");

    // The worktree and the pending items.
    expect(markdown).toContain("## Worktrees");
    expect(markdown).toContain("branch `wagvobot/s/worker`");
    expect(markdown).toContain("`/var/tmp/wagvobot-s/worker`");
    expect(markdown).toContain("## Pending items");
    expect(markdown).toContain("Run rm -rf build");
    expect(markdown).toContain("- Options:");
    expect(markdown).toContain("- Rule: ask");
    expect(markdown).toContain("Which cache?");
    expect(markdown).toContain("- Fields:");

    await state.sessions.stop(session.id);
  });

  it("says so when there is no conversation, worktree or pending item", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-export-"));
    directories.push(directory);
    const state = createRuntimeState({ configDir: directory });
    const facade = new RuntimeFacade(state);
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });

    const markdown = String(
      facade.sessionExport(session.id).structured.markdown,
    );
    expect(markdown).toContain("Nothing was said yet.");
    expect(markdown).toContain("The user did not write to another agent.");
    expect(markdown).toContain("There is no worktree.");
    expect(markdown).toContain("Nothing waits for the user.");

    await state.sessions.stop(session.id);
  });
});
