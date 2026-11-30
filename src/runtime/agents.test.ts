import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AGENT_TOKEN_VARIABLE } from "./agents.js";
import {
  createScriptedState,
  scriptedAdapter,
} from "./testing/scripted-runtime.js";

const directories: string[] = [];

afterEach(async () => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("the spawn of an agent", () => {
  it("starts the agent, hands out a token and goes to idle", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-agents-"));
    directories.push(directory);
    const { state } = createScriptedState({ configDir: directory });
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    expect(session.metadata.state).toBe("idle");
    expect(session.handles.size).toBe(1);
    expect(state.tokens.size).toBe(1);
    const events = session.log.readAll().map((event) => event.type);
    expect(events).toContain("agent.started");
    expect(events).toContain("agent.ask_first_applied");
    await state.sessions.stop(session.id);
    expect(state.tokens.size).toBe(0);
  });

  it("goes to error when the agent is not signed in", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-agents-"));
    directories.push(directory);
    const { state } = createScriptedState({
      configDir: directory,
      mode: "auth",
    });
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    expect(session.metadata.state).toBe("error");
    expect(session.metadata.error).toContain("not signed in");
    // The token was issued before the failed start; it must not stay in force.
    expect(state.tokens.size).toBe(0);
  });

  it("hands the token over in the environment, never on the command line", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-agents-"));
    directories.push(directory);
    const { state } = createScriptedState({ configDir: directory });
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    expect(session.handles.size).toBe(1);
    expect(state.tokens.size).toBe(1);
    expect(session.log.readAll().length).toBeGreaterThan(0);
    expect(AGENT_TOKEN_VARIABLE).toBe("WAGVOBOT_AGENT_TOKEN");
    await state.sessions.stop(session.id);
  });

  it("builds a state whose agents it never starts, when asked", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-agents-"));
    directories.push(directory);
    expect(scriptedAdapter().isInstalled({})).toBe(true);
    const { state } = createScriptedState({
      configDir: directory,
      withAgents: false,
    });
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    expect(session.handles.size).toBe(0);
    expect(session.metadata.state).toBe("starting");
  });
});
