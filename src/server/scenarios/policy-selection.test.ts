/**
 * The v1 coordination policy selected from a profile (S-9, S-9c).
 *
 * The default policy of S-9b wakes an idle parent and delivers the content of
 * mail (FR-K-10). The v1 policy keeps the behaviour of v1: the waking flag is
 * still recorded, but no turn starts, a turn-ended notice carries no last
 * message, pending mail does not ride on a turn and `wait_agent` answers with
 * the senders alone. These tests pin that behaviour so the parity proof of
 * S-9c cannot rot silently.
 *
 * @file The tests of the selectable v1 coordination policy.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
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

/** The profile that selects the v1 rules. */
const V1_PROFILE = { coordination: "v1" };

/**
 * Starts a scenario in a fresh directory and opens its session.
 *
 * @param options - The parts of the scenario that differ.
 * @returns The scenario, with the session opened.
 */
async function start(
  options: Partial<ScenarioOptions> = {},
): Promise<Scenario> {
  const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-v1-policy-"));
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

/**
 * Waits until a turn of an agent has started the given number of times.
 *
 * @param scenario - The scenario to watch.
 * @param agentPath - The agent to watch.
 * @param times - How many turns must have started.
 */
async function waitForStarts(
  scenario: Scenario,
  agentPath: string,
  times: number,
): Promise<void> {
  await vi.waitFor(() => {
    const started = scenario
      .types(agentPath)
      .filter((type) => type === "agent.turn_started");
    expect(started).toHaveLength(times);
  });
}

/**
 * Gives the runtime a moment to start a turn a wake would have started.
 */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 30));
}

describe("the v1 policy selected from a profile", () => {
  it("does not wake an idle parent and keeps the notice in its mailbox", async () => {
    const scenario = await start({ profile: V1_PROFILE });
    const at = mark(scenario);
    await scenario.call("/root", "spawn_agent", {
      task_name: "child",
      message: "quick",
    });
    await waitForTurns(scenario, "/root/child", 1);
    await settle();
    expect(scenario.session.tree.get("/root")?.status).toBe("completed");
    expect(
      since(scenario, at).filter(
        (event) =>
          event.type === "agent.turn_started" && event.agent === "/root",
      ),
    ).toHaveLength(0);
    expect(
      since(scenario, at).some((event) => event.type === "mail.woken"),
    ).toBe(false);
    const posted = since(scenario, at).find(
      (event) =>
        event.type === "mail.posted" && event.data.kind === "turn_ended",
    );
    expect(posted?.data).toMatchObject({
      recipient: "/root",
      kind: "turn_ended",
      atBoundary: false,
      wakes: true,
      reason: "child_turn_ended",
    });
    const payload = posted?.data.payload as
      { lastMessage?: unknown } | undefined;
    expect(payload?.lastMessage).toBeUndefined();
    expect(
      scenario.session
        .mailbox("/root")
        .peek()
        .some((item) => item.kind === "turn_ended"),
    ).toBe(true);
  });

  it("does not wake an idle target for a task left by followup_task", async () => {
    const scenario = await start({ profile: V1_PROFILE });
    await scenario.call("/root", "spawn_agent", {
      task_name: "child",
      message: "first",
    });
    await waitForTurns(scenario, "/root/child", 1);
    await scenario.hostCall("session_send", {
      session_id: scenario.session.id,
      target: "/root/child",
      text: "busy\n@delay 200",
    });
    await waitForStarts(scenario, "/root/child", 2);
    const at = mark(scenario);
    await scenario.call("/root", "followup_task", {
      target: "/root/child",
      message: "later",
    });
    await waitForTurns(scenario, "/root/child", 2);
    await settle();
    expect(
      since(scenario, at).some((event) => event.type === "mail.woken"),
    ).toBe(false);
    expect(
      since(scenario, at).filter(
        (event) =>
          event.type === "agent.turn_started" && event.agent === "/root/child",
      ),
    ).toHaveLength(0);
    expect(
      scenario.session
        .mailbox("/root/child")
        .peek()
        .some((item) => item.kind === "task"),
    ).toBe(true);
  });

  it("returns the senders alone from wait_agent", async () => {
    const scenario = await start({
      profile: V1_PROFILE,
      limits: { waitAgentMinMs: 1, waitAgentMaxMs: 60_000 },
    });
    await scenario.call("/root", "spawn_agent", {
      task_name: "child",
      message: "slow child\n@delay 150",
    });
    const answer = await scenario.call("/root", "wait_agent", {
      timeout_ms: 5000,
    });
    expect(answer.isError).toBe(false);
    expect(answer.structured).toEqual({ senders: ["the runtime"] });
    expect(answer.text).toBe("Something arrived from the runtime.");
  });

  it("does not carry pending mail on the next turn of an idle agent", async () => {
    const scenario = await start({ profile: V1_PROFILE });
    await scenario.call("/root", "spawn_agent", {
      task_name: "child",
      message: "first",
    });
    await waitForTurns(scenario, "/root/child", 1);
    await scenario.call("/root", "send_message", {
      target: "/root/child",
      message: "queued note",
    });
    const at = mark(scenario);
    await scenario.call("/root", "followup_task", {
      target: "/root/child",
      message: "second task",
    });
    await waitForTurns(scenario, "/root/child", 2);
    const prompt = since(scenario, at).find(
      (event) =>
        event.type === "agent.prompt.sent" && event.agent === "/root/child",
    );
    expect(prompt?.data.text).toBe("second task");
    expect(
      scenario.session
        .mailbox("/root/child")
        .peek()
        .map((item) => item.kind),
    ).toContain("message");
    expect(
      since(scenario, at).some(
        (event) =>
          event.type === "mail.delivered" && event.agent === "/root/child",
      ),
    ).toBe(false);
  });
});

describe("the default policy selected from a profile", () => {
  it("still wakes an idle parent", async () => {
    const scenario = await start();
    const at = mark(scenario);
    await scenario.call("/root", "spawn_agent", {
      task_name: "child",
      message: "quick",
    });
    await waitForTurns(scenario, "/root/child", 1);
    await waitForStarts(scenario, "/root", 1);
    expect(
      since(scenario, at).some(
        (event) =>
          event.type === "agent.turn_started" &&
          event.agent === "/root" &&
          event.data.reason === "mail_woken",
      ),
    ).toBe(true);
  });
});
