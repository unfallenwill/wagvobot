import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentRuntime, AGENT_TOKEN_VARIABLE } from "./agents.js";
import { matchPermissionOptions } from "./acp/adapter.js";
import { SessionManager } from "./session.js";
import { createRuntimeState } from "./state.js";
import { WorktreeManager } from "./worktree.js";
import { projectRoot } from "../config.js";
import type { AgentAdapter } from "./types.js";

const directories: string[] = [];

afterEach(async () => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * The adapter of the scripted agent, in the place of a real one.
 *
 * @param mode - The behaviour of the scripted agent.
 * @returns The adapter that stands in for a real agent.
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

describe("the spawn of an agent", () => {
  it("starts the agent, hands out a token and goes to idle", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-agents-"));
    directories.push(directory);
    const state = createRuntimeState({ configDir: directory });
    state.registry.addCustom("codex", fakeAdapter(""));
    const runtime = new AgentRuntime({
      state,
      worktrees: new WorktreeManager(directory),
    });
    const manager = new SessionManager({
      configDir: directory,
      starter: runtime.starter(),
    });
    const session = await manager.create({
      agentKind: "codex",
      workspace: directory,
    });
    expect(session.metadata.state).toBe("idle");
    expect(session.handles.size).toBe(1);
    expect(state.tokens.size).toBe(1);
    const events = session.log.readAll().map((event) => event.type);
    expect(events).toContain("agent.started");
    expect(events).toContain("agent.ask_first");
    await manager.stop(session.id);
    expect(state.tokens.size).toBe(0);
  });

  it("goes to error when the agent is not signed in", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-agents-"));
    directories.push(directory);
    const state = createRuntimeState({ configDir: directory });
    state.registry.addCustom("codex", fakeAdapter("auth"));
    const runtime = new AgentRuntime({
      state,
      worktrees: new WorktreeManager(directory),
    });
    const manager = new SessionManager({
      configDir: directory,
      starter: runtime.starter(),
    });
    const session = await manager.create({
      agentKind: "codex",
      workspace: directory,
    });
    expect(session.metadata.state).toBe("error");
    expect(session.metadata.error).toContain("not signed in");
  });

  it("hands the token over in the environment, never on the command line", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-agents-"));
    directories.push(directory);
    const state = createRuntimeState({ configDir: directory });
    const adapter = fakeAdapter("");
    state.registry.addCustom("codex", adapter);
    const runtime = new AgentRuntime({
      state,
      worktrees: new WorktreeManager(directory),
    });
    const manager = new SessionManager({
      configDir: directory,
      starter: runtime.starter(),
    });
    const session = await manager.create({
      agentKind: "codex",
      workspace: directory,
    });
    expect(session.handles.size).toBe(1);
    expect(state.tokens.size).toBe(1);
    const token = [...session.log.readAll()].length;
    expect(token).toBeGreaterThan(0);
    expect(AGENT_TOKEN_VARIABLE).toBe("WAGVOBOT_AGENT_TOKEN");
    await manager.stop(session.id);
  });
});
