import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentRuntime } from "./agents.js";
import { matchPermissionOptions } from "./acp/adapter.js";
import { SessionManager } from "./session.js";
import { createRuntimeState } from "./state.js";
import { WorktreeManager } from "./worktree.js";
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
 * @param mode - The behaviour of the scripted agent.
 * @returns A stand-in for a real agent, driven by the mode.
 */
function fakeAdapter(mode: string): AgentAdapter {
  return {
    kind: "codex",
    title: "Fake Agent",
    launch: {
      argv: [
        path.join(projectRoot(), "node_modules", ".bin", "tsx"),
        path.join(projectRoot(), "src", "runtime", "testing", "fake-agent.ts"),
        ...(mode ? [mode] : []),
      ],
    },
    askFirst: { source: "launch_env", modeId: "default" },
    mapPermission: matchPermissionOptions,
    shutdown: { eofGraceMs: 200, termGraceMs: 500, killGraceMs: 1000 },
    isInstalled: () => true,
  };
}

/**
 * A session with a scripted agent behind it.
 *
 * @param mode - The behaviour of the scripted agent.
 * @returns The manager and the session.
 */
async function sessionWithAgent(mode: string): Promise<{
  manager: SessionManager;
  session: Awaited<ReturnType<SessionManager["create"]>>;
}> {
  const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-turn-"));
  directories.push(directory);
  const state = createRuntimeState({ configDir: directory });
  state.registry.addCustom("codex", fakeAdapter(mode));
  const runtime = new AgentRuntime({
    state,
    worktrees: new WorktreeManager(directory),
  });
  const manager = state.sessions;
  manager.setStarter(runtime.starter());
  const session = await manager.create({
    agentKind: "codex",
    workspace: directory,
  });
  return { manager, session };
}

describe("a turn of an agent", () => {
  it("ends in completed and notifies the parent", async () => {
    const { manager, session } = await sessionWithAgent("");
    const child = await session.spawn("/root", "child", "do the thing");
    expect("path" in child).toBe(true);
    if (!("path" in child)) return;
    const handle = session.handles.get(child.path);
    await handle?.send("hello");
    expect(session.tree.get(child.path)?.status).toBe("completed");
    const events = session.log.readAll().map((event) => event.type);
    expect(events).toContain("agent.turn_ended");
    expect(events).toContain("agent.status");
    await manager.stop(session.id);
  });

  it("holds the concurrency slot for the whole turn", async () => {
    const { manager, session } = await sessionWithAgent("");
    const child = await session.spawn("/root", "child", "do the thing");
    if (!("path" in child)) return;
    const handle = session.handles.get(child.path);
    const running = handle?.send("hello");
    expect(session.tracker.runningCount).toBe(1);
    await running;
    expect(session.tracker.runningCount).toBe(0);
    await manager.stop(session.id);
  });

  it("lets the root finish a turn without a parent to notify", async () => {
    const { manager, session } = await sessionWithAgent("");
    await session.handles.get("/root")?.send("hello");
    expect(session.tree.get("/root")?.status).toBe("completed");
    await manager.stop(session.id);
  });

  it("interrupts a turn that outlives its limit", async () => {
    const { manager, session } = await sessionWithAgent("");
    const child = await session.spawn("/root", "child", "do the thing");
    if (!("path" in child)) return;
    await vi.waitFor(() => {
      expect(session.tree.get(child.path)?.status).toBe("completed");
    });
    session.tracker.setLimits({ turnTimeoutMs: 100 });
    await session.handles.get(child.path)?.send("@stall");
    expect(session.tree.get(child.path)?.status).toBe("interrupted");
    await manager.stop(session.id);
  });

  it("records a turn the agent dies in as crashed", async () => {
    const { manager, session } = await sessionWithAgent("");
    const child = await session.spawn("/root", "child", "do the thing");
    if (!("path" in child)) return;
    await vi.waitFor(() => {
      expect(session.tree.get(child.path)?.status).toBe("completed");
    });
    await session.handles.get(child.path)?.send("@crash");
    expect(session.tree.get(child.path)?.status).toBe("crashed");
    const runtimeThreads = session.board.listThreads("runtime").items;
    expect(
      runtimeThreads.some((thread) => thread.preview.includes("crashed")),
    ).toBe(true);
    await manager.stop(session.id);
  });

  it("refuses to spawn when the tree is at its depth limit", async () => {
    const { manager, session } = await sessionWithAgent("");
    const child = await session.spawn("/root", "child", "do the thing");
    expect("path" in child).toBe(true);
    if (!("path" in child)) return;
    const tooDeep = await session.spawn(child.path, "grandchild", "more");
    expect("code" in tooDeep).toBe(true);
    if ("code" in tooDeep) expect(tooDeep.code).toBe("depth_exceeded");
    await manager.stop(session.id);
  });

  it("refuses to spawn an agent with a name it cannot use", async () => {
    const { manager, session } = await sessionWithAgent("");
    const refused = await session.spawn("/root", "Not A Name", "do it");
    expect("code" in refused).toBe(true);
    await manager.stop(session.id);
  });
});

describe("the message of the user", () => {
  it("starts a turn in an idle agent", async () => {
    const { manager, session } = await sessionWithAgent("");
    const child = await session.spawn("/root", "child", "do the thing");
    if (!("path" in child)) return;
    const handle = session.handles.get(child.path);
    const running = handle?.send("hello");
    expect(session.tree.get(child.path)?.status).toBe("running");
    await running;
    expect(session.tree.get(child.path)?.status).toBe("completed");
    await manager.stop(session.id);
  });
});
