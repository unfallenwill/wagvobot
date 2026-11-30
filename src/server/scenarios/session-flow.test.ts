import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { rootTurnCompleted, rootTurnEnded } from "../../eval/assertions.js";
import {
  Scenario,
  type ScenarioEvent,
  type ScenarioOptions,
} from "./harness.js";

const directories: string[] = [];
const scenarios: Scenario[] = [];

afterEach(async () => {
  for (const scenario of scenarios.splice(0)) {
    await scenario.close();
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * Starts a scenario in a fresh directory.
 *
 * @param options - The parts of the scenario that differ.
 * @returns The scenario, with the session opened.
 */
async function start(
  options: Partial<ScenarioOptions> = {},
): Promise<Scenario> {
  const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-flow-"));
  directories.push(directory);
  const workspace = path.join(directory, "workspace");
  mkdirSync(workspace, { recursive: true });
  const scenario = await Scenario.start({
    configDir: path.join(directory, "config"),
    workspace,
    ...options,
  });
  scenarios.push(scenario);
  await scenario.open();
  return scenario;
}

/**
 * The number of events the log holds now.
 *
 * @param scenario - The scenario to look at.
 * @returns The event count.
 */
function mark(scenario: Scenario): number {
  return scenario.session.log.readAll().length;
}

/**
 * The events written since a mark.
 *
 * @param scenario - The scenario to look at.
 * @param at - The mark.
 * @returns The events after the mark, normalised.
 */
function since(scenario: Scenario, at: number): readonly ScenarioEvent[] {
  return scenario.events().slice(at);
}

/**
 * Waits until a turn of an agent has ended the given number of times.
 *
 * @param scenario - The scenario to watch.
 * @param agentPath - The agent to watch.
 * @param times - How many turns must have ended.
 */
async function waitForTurns(
  scenario: Scenario,
  agentPath: string,
  times: number,
): Promise<void> {
  await vi.waitFor(() => {
    const ended = scenario
      .types(agentPath)
      .filter((type) => type === "agent.turn_ended");
    expect(ended).toHaveLength(times);
  });
}

describe("scenario 1: creating a session", () => {
  it("creates the session and reaches idle", async () => {
    const scenario = await start();
    const metadata = scenario.session.metadata;
    expect(metadata.state).toBe("idle");
    expect(metadata.agentKind).toBe("codex");
    expect(metadata.workspace).toBe(scenario.workspace);
    expect(scenario.types()).toEqual([
      "session.created",
      "board.channel_created",
      "board.channel_created",
      "agent.spawned",
      "board.post_created",
      "agent.started",
      "agent.ask_first_applied",
      "session.state_changed",
    ]);
    const started = scenario.events()[5];
    expect(started?.agent).toBe("/root");
    expect(started?.data).toMatchObject({
      protocolVersion: 1,
      authRequired: false,
      agentInfo: { name: "fake-agent", version: "1.0.0" },
    });
    expect(scenario.session.tree.get("/root")?.status).toBe("completed");
    expect(scenario.state.registry.get("codex")?.isInstalled({})).toBe(true);
  });

  it("reports an agent that is not signed in", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-flow-"));
    directories.push(directory);
    const workspace = path.join(directory, "workspace");
    mkdirSync(workspace, { recursive: true });
    const scenario = await Scenario.start({
      configDir: path.join(directory, "config"),
      workspace,
      driver: { mode: "auth" },
    });
    scenarios.push(scenario);
    const created = await scenario.open();
    expect(created.isError).toBe(false);
    const metadata = created.structured.session as {
      state: string;
      error?: string;
    };
    expect(metadata.state).toBe("error");
    expect(metadata.error).toContain("not signed in");
    expect(scenario.session.metadata.state).toBe("error");
    expect(scenario.types()).toEqual([
      "session.created",
      "board.channel_created",
      "board.channel_created",
      "agent.spawned",
      "board.post_created",
      "agent.started",
      "session.state_changed",
      "session.state_changed",
    ]);
    const asked = scenario.events()[5];
    expect(asked?.data).toMatchObject({ authRequired: true });
  });
});

describe("scenario 2: a user message and the reply", () => {
  it("runs the turn and puts the reply in the log", async () => {
    const scenario = await start();
    const at = mark(scenario);
    const answer = await scenario.hostCall("session_send", {
      session_id: scenario.session.id,
      target: "/root",
      text: "hello",
    });
    expect(answer.isError).toBe(false);
    expect(answer.structured).toEqual({ target: "/root", queued: false });
    await waitForTurns(scenario, "/root", 1);
    expect(since(scenario, at).map((event) => event.type)).toEqual([
      "message.user",
      "mail.posted",
      "agent.status_changed",
      "agent.turn_started",
      "agent.prompt.sent",
      "agent.thought",
      "agent.message.delta",
      "agent.tool_call",
      "agent.tool_call",
      "agent.usage",
      "agent.other",
      "agent.message.delta",
      "agent.prompt.returned",
      "agent.status_changed",
      "agent.message",
      "agent.turn_ended",
    ]);
    const messages = since(scenario, at).filter(
      (event) => event.type === "agent.message",
    );
    expect(messages).toHaveLength(1);
    expect(messages[0]?.agent).toBe("/root");
    expect(messages[0]?.data.text).toBe("Working on: helloImplemented.\n");
    expect(scenario.session.tree.get("/root")?.status).toBe("completed");
    const ended = since(scenario, at).at(-1);
    expect(ended?.data).toMatchObject({
      status: "completed",
      reason: "end_turn",
    });
    // The assertions the evaluation report uses pin the shared property
    // behind these checks (A-37).
    const events = scenario.session.log.readAll();
    expect(rootTurnEnded(events)).toMatchObject({ passed: true });
    expect(rootTurnCompleted(events)).toMatchObject({ passed: true });
  });
});
