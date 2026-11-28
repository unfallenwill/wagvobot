import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentRuntime } from "./agents.js";
import { matchPermissionOptions } from "./acp/adapter.js";
import {
  AGENT_ENDPOINT_VARIABLE,
  AGENT_TOKEN_VARIABLE,
} from "./agent-environment.js";
import { createProbeCache, writeProbeCache } from "./probe/cache.js";
import type { ProbeReport } from "./probe/types.js";
import { recoverState } from "./recovery.js";
import { SessionManager } from "./session.js";
import { createRuntimeState, type RuntimeState } from "./state.js";
import { WorktreeManager } from "./worktree.js";
import { projectRoot } from "../config.js";
import type { AgentAdapter } from "./types.js";

const ENDPOINT = "http://127.0.0.1:9/agent";
const EXTRA = "The team ships on Fridays.";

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
  const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-collab-"));
  directories.push(directory);
  return directory;
}

/**
 * The adapter of the scripted agent, in the place of a real one.
 *
 * @param mode - The behaviour of the scripted agent.
 * @param trace - Where the agent writes what it receives.
 * @returns The adapter of the scripted agent.
 */
function fakeAdapter(mode: string, trace: string): AgentAdapter {
  return {
    kind: "codex",
    title: "Fake Agent",
    launch: {
      argv: [
        path.join(projectRoot(), "node_modules", ".bin", "tsx"),
        path.join(projectRoot(), "src", "runtime", "testing", "fake-agent.ts"),
        ...(mode ? [mode] : []),
      ],
      env: { WAGVOBOT_FAKE_AGENT_TRACE: trace },
    },
    askFirst: { source: "launch_env", modeId: "default" },
    mapPermission: matchPermissionOptions,
    shutdown: { eofGraceMs: 200, termGraceMs: 500, killGraceMs: 1000 },
    isInstalled: () => true,
  };
}

/**
 * A state whose codex kind is the scripted agent.
 *
 * @param directory - Where the state and the configuration live.
 * @param mode - The behaviour of the scripted agent.
 * @param trace - Where the agent writes what it receives.
 * @returns The state to work on.
 */
function stateWith(
  directory: string,
  mode: string,
  trace: string,
): RuntimeState {
  const configFile = path.join(directory, "config.json");
  writeFileSync(configFile, JSON.stringify({ team: { instructions: EXTRA } }));
  const state = createRuntimeState({
    stateDir: path.join(directory, "state"),
    env: { WAGVOBOT_CONFIG: configFile },
    agentEndpoint: ENDPOINT,
  });
  state.registry.addCustom("codex", fakeAdapter(mode, trace));
  return state;
}

/**
 * Wires the runtime behind the session manager of the state.
 *
 * @param state - The state to wire.
 * @returns The session manager with the starter in place.
 */
function managerOf(state: RuntimeState): SessionManager {
  const runtime = new AgentRuntime({
    state,
    worktrees: new WorktreeManager(state.stateDir),
  });
  state.sessions.setStarter(runtime.starter());
  return state.sessions;
}

/**
 * Reads the messages the fake agent recorded.
 *
 * @param trace - The trace file.
 * @returns The recorded entries.
 */
function readTrace(trace: string): { method: string; params: unknown }[] {
  try {
    return readFileSync(trace, "utf-8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { method: string; params: unknown });
  } catch {
    return [];
  }
}

/**
 * The parameters of the last request of a method.
 *
 * @param trace - The trace file.
 * @param method - The method to find.
 * @returns The parameters, or undefined when the method was not sent.
 */
function lastParams(trace: string, method: string): unknown {
  return readTrace(trace)
    .filter((entry) => entry.method === method)
    .at(-1)?.params;
}

/**
 * Concatenates the text of every file the session keeps.
 *
 * @param directory - Where the event log, the records and the snapshot live.
 * @returns The text of its event log, records and snapshot.
 */
function sessionFilesText(directory: string): string {
  return readdirSync(directory)
    .map((name) => {
      const file = path.join(directory, name);
      return statSync(file).isFile() ? readFileSync(file, "utf-8") : "";
    })
    .join("\n");
}

/**
 * Writes a probe report that says the kind can load a session (V-5).
 *
 * @param state - The state whose probe cache is written.
 */
function markResumeSupported(state: RuntimeState): void {
  const report: ProbeReport = {
    kind: "codex",
    version: "1.0.0",
    signedIn: true,
    probedAt: new Date().toISOString(),
    outcome: "ok",
    findings: [
      {
        capability: "V-5",
        observation: "positive",
        verdict: "supported",
        method: "The session was loaded again.",
        evidence: "The agent accepted session/load.",
        details: {},
      },
    ],
    notes: [],
  };
  writeProbeCache(createProbeCache(state.stateDir), report);
}

/** The shape the fake agent records for a session request. */
interface SessionParams {
  readonly mcpServers?: {
    readonly type?: string;
    readonly name: string;
    readonly url?: string;
    readonly headers?: { name: string; value: string }[];
    readonly command?: string;
    readonly args?: string[];
    readonly env?: { name: string; value: string }[];
  }[];
  readonly systemPrompt?: {
    readonly mode: string;
    readonly content: { type: string; text: string }[];
  };
}

/** One server description in a session request. */
type SessionServer = NonNullable<SessionParams["mcpServers"]>[number];

/**
 * The token the server description carries in its environment.
 * @param server - The server description.
 * @returns The token, or an empty string.
 */
function serverToken(server: SessionServer | undefined): string {
  const value = server?.env?.find(
    (entry) => entry.name === AGENT_TOKEN_VARIABLE,
  )?.value;
  return value ?? "";
}

/**
 * Checks the stdio bridge a Codex-shaped agent is given.
 * @param params - The session parameters.
 * @returns The token the bridge carries.
 */
function expectStdioBridge(params: SessionParams): string {
  expect(params.mcpServers).toHaveLength(1);
  const server = params.mcpServers?.[0];
  expect(server).toMatchObject({ name: "wagvobot" });
  expect(server?.type).toBeUndefined();
  expect(path.isAbsolute(server?.command ?? "")).toBe(true);
  expect(server?.args?.[0]).toBe(path.join(projectRoot(), "dist", "cli.js"));
  const token = serverToken(server);
  expect(token).toMatch(/^[0-9a-f]{64}$/);
  expect(server?.args).not.toContain(token);
  expect(server?.headers).toBeUndefined();
  return token;
}

/**
 * The text of the opening prompt.
 * @param params - The recorded session/new parameters.
 * @returns The joined text of the recorded prompt blocks.
 */
function promptText(params: SessionParams): string {
  return (params.systemPrompt?.content ?? [])
    .map((block) => block.text)
    .join("\n");
}

/**
 * Checks the opening prompt of the root.
 * @param params - The session parameters.
 * @param directory - The working directory.
 */
function expectOpeningPrompt(params: SessionParams, directory: string): void {
  expect(params.systemPrompt?.mode).toBe("append");
  const text = promptText(params);
  expect(text).toContain("/root");
  expect(text).toContain("user");
  expect(text).toContain(directory);
  expect(text).toContain("spawn_agent");
  expect(text).toContain("4 turn(s)");
  expect(text).toContain("1 level(s)");
  expect(text).toContain(EXTRA);
}

/**
 * Checks the bridge a loaded session receives.
 * @param params - The session/load parameters.
 */
function expectLoadedBridge(params: SessionParams): void {
  const server = params.mcpServers?.[0];
  expect(server).toMatchObject({ name: "wagvobot" });
  expect(server?.type).toBeUndefined();
  const env = server?.env ?? [];
  expect(
    env.some(
      (entry) =>
        entry.name === AGENT_ENDPOINT_VARIABLE && entry.value === ENDPOINT,
    ),
  ).toBe(true);
}

/**
 * Checks the opening prompt of a loaded session.
 * @param params - The session/load parameters.
 */
function expectLoadedPrompt(params: SessionParams): void {
  expect(params.systemPrompt?.mode).toBe("append");
  const text = promptText(params);
  expect(text).toContain("/root");
  expect(text).toContain(EXTRA);
}

describe("the collaboration server at session creation", () => {
  it("gives a Codex-shaped agent the stdio bridge and the opening prompt", async () => {
    const directory = scratch();
    const trace = path.join(directory, "trace.jsonl");
    const state = stateWith(directory, "prompt", trace);
    const manager = managerOf(state);
    const session = await manager.create({
      agentKind: "codex",
      workspace: directory,
    });

    const params = lastParams(trace, "session/new") as SessionParams;
    const token = expectStdioBridge(params);
    expectOpeningPrompt(params, directory);

    // NFR-8: the token is handed over, but never written down.
    expect(JSON.stringify(session.log.readAll())).not.toContain(token);
    expect(sessionFilesText(session.directory)).not.toContain(token);

    await manager.stop(session.id);
    expect(state.tokens.size).toBe(0);
    expect(JSON.stringify(session.log.readAll())).not.toContain(token);
    expect(sessionFilesText(session.directory)).not.toContain(token);
  }, 20_000);

  it("falls back to the stdio bridge when HTTP is not advertised", async () => {
    const directory = scratch();
    const trace = path.join(directory, "trace.jsonl");
    const state = stateWith(directory, "stdio-only", trace);
    const manager = managerOf(state);
    const session = await manager.create({
      agentKind: "codex",
      workspace: directory,
    });

    const params = lastParams(trace, "session/new") as SessionParams;
    expect(params.systemPrompt).toBeUndefined();
    const server = params.mcpServers?.[0];
    if (!server) throw new Error("the collaboration server was not sent");
    const env = server.env ?? [];
    const args = server.args ?? [];
    expect(server.type).toBeUndefined();
    expect(server.name).toBe("wagvobot");
    expect(path.isAbsolute(server.command ?? "")).toBe(true);
    expect(args.at(-1)).toBe("agent-bridge");
    const token = env.find(
      (entry) => entry.name === AGENT_TOKEN_VARIABLE,
    )?.value;
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(args)).not.toContain(token ?? "");
    expect(env).toContainEqual({
      name: AGENT_ENDPOINT_VARIABLE,
      value: ENDPOINT,
    });
    expect(JSON.stringify(session.log.readAll())).not.toContain(token);
    expect(sessionFilesText(session.directory)).not.toContain(token);

    await manager.stop(session.id);
  }, 20_000);

  it("leaves the system prompt out when the agent did not advertise it", async () => {
    const directory = scratch();
    const trace = path.join(directory, "trace.jsonl");
    const state = stateWith(directory, "", trace);
    const manager = managerOf(state);
    const session = await manager.create({
      agentKind: "codex",
      workspace: directory,
    });

    const params = lastParams(trace, "session/new") as SessionParams;
    expect(params.systemPrompt).toBeUndefined();
    expect(params.mcpServers?.[0]?.name).toBe("wagvobot");
    expect(params.mcpServers?.[0]?.type).toBeUndefined();

    await manager.stop(session.id);
  }, 20_000);
});

describe("the collaboration server when a session is loaded again", () => {
  it("sends the server and the opening prompt on session/load", async () => {
    const directory = scratch();
    const first = stateWith(
      directory,
      "prompt",
      path.join(directory, "first.jsonl"),
    );
    const manager = managerOf(first);
    const session = await manager.create({
      agentKind: "codex",
      workspace: directory,
    });
    await manager.shutdownAll({ timeoutMs: 5000 });

    const secondTrace = path.join(directory, "second.jsonl");
    const second = stateWith(directory, "prompt", secondTrace);
    const secondManager = managerOf(second);
    markResumeSupported(second);
    recoverState(second);
    const restored = second.sessions.get(session.id);
    expect(restored).not.toBeNull();
    expect(restored?.metadata.interrupted).toBe(true);

    const outcome = await secondManager.resume(session.id);
    expect(outcome).toEqual({ resumed: true, mode: "load" });

    const params = lastParams(secondTrace, "session/load") as SessionParams;
    expectLoadedBridge(params);
    expectLoadedPrompt(params);

    await second.sessions.shutdownAll({ timeoutMs: 5000 });
  }, 30_000);
});
