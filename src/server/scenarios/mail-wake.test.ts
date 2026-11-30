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

/**
 * Starts a scenario in a fresh directory and opens its session.
 *
 * @param options - The parts of the scenario that differ.
 * @returns The scenario, with the session opened.
 */
async function start(
  options: Partial<ScenarioOptions> = {},
): Promise<Scenario> {
  const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-wake-"));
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
 * The last input of an agent, as the log records it.
 *
 * @param scenario - The scenario to read.
 * @param agentPath - The canonical path of the agent.
 * @returns The data of the `agent.prompt.sent` event.
 */
function lastPrompt(
  scenario: Scenario,
  agentPath: string,
): Record<string, unknown> | undefined {
  return scenario.session.log
    .readAll()
    .filter(
      (event) =>
        event.type === "agent.prompt.sent" && event.agent === agentPath,
    )
    .at(-1)?.data;
}

describe("a woken agent (FR-K-10)", () => {
  it("returns the content of the mail from wait_agent", async () => {
    const scenario = await start({
      limits: { waitAgentMinMs: 1, waitAgentMaxMs: 60_000 },
    });
    await scenario.call("/root", "spawn_agent", {
      task_name: "child",
      message: "slow\n@delay 250",
    });
    const answer = await scenario.call("/root", "wait_agent", {
      timeout_ms: 5000,
    });
    expect(answer.isError).toBe(false);
    // The structured answer stays the summary of who arrived (FR-T-7).
    expect(answer.structured).toEqual({ senders: ["the runtime"] });
    expect(answer.text).toContain("Something arrived");
    expect(answer.text).toContain("/root/child");
    expect(answer.text).toContain("ended its turn: completed");
    expect(answer.text).toContain(
      "Last message: Working on: slowImplemented.\n",
    );
  });

  it("carries every undelivered piece in the woken input", async () => {
    const scenario = await start();
    await scenario.call("/root", "spawn_agent", {
      task_name: "child",
      message: "first",
    });
    await waitForTurns(scenario, "/root/child", 1);
    await waitForTurns(scenario, "/root", 1);
    // The user writes to the idle child; the copy to the idle root does not
    // wake it (FR-K-10.5).
    await scenario.hostCall("session_send", {
      session_id: scenario.session.id,
      target: "/root/child",
      text: "hello",
    });
    const copy = scenario.session.log
      .readAll()
      .find(
        (event) =>
          event.type === "mail.posted" && event.data.kind === "direct_copy",
      );
    expect(copy?.data).toMatchObject({
      recipient: "/root",
      wakes: false,
      reason: "direct_message_copy",
    });
    // The child's turn end then wakes the root, and the woken input carries
    // both the copy and the notice (FR-K-10.2).
    await waitForTurns(scenario, "/root/child", 2);
    await waitForTurns(scenario, "/root", 2);
    const prompt = lastPrompt(scenario, "/root");
    expect(prompt?.reason).toBe("mail_woken");
    expect(prompt?.text).toContain("copy of a direct message to /root/child");
    expect(prompt?.text).toContain("hello");
    expect(prompt?.text).toContain("/root/child ended its turn: completed");
  });

  it("delivers non-waking mail at the next turn start without waking", async () => {
    const scenario = await start();
    await scenario.call("/root", "spawn_agent", {
      task_name: "child",
      message: "first",
    });
    await waitForTurns(scenario, "/root/child", 1);
    await waitForTurns(scenario, "/root", 1);
    const at = mark(scenario);
    const note = await scenario.call("/root", "send_message", {
      target: "/root/child",
      message: "a note",
    });
    expect(note.isError).toBe(false);
    // A message does not wake the idle child (FR-K-10.5).
    expect(
      since(scenario, at).some((event) => event.type === "mail.woken"),
    ).toBe(false);
    expect(
      since(scenario, at).some((event) => event.type === "agent.turn_started"),
    ).toBe(false);
    // The next turn of the child carries it.
    await scenario.call("/root", "followup_task", {
      target: "/root/child",
      message: "second",
    });
    await waitForTurns(scenario, "/root/child", 2);
    const prompt = lastPrompt(scenario, "/root/child");
    expect(prompt?.reason).toBe("followup_task");
    expect(prompt?.text).toContain("second");
    expect(prompt?.text).toContain("a note");
    const delivered = since(scenario, at).filter(
      (event) =>
        event.type === "mail.delivered" && event.agent === "/root/child",
    );
    expect(
      delivered.some((event) =>
        (event.data.mail as { kind?: string }[]).some(
          (entry) => entry.kind === "message",
        ),
      ),
    ).toBe(true);
  });

  it("opens the woken input with the profile's wake-up paragraph", async () => {
    const scenario = await start({
      profile: { prompts: { wakeUp: "CUSTOM WAKE" } },
    });
    await scenario.call("/root", "spawn_agent", {
      task_name: "child",
      message: "first",
    });
    await waitForTurns(scenario, "/root", 1);
    const prompt = lastPrompt(scenario, "/root");
    expect(prompt?.reason).toBe("mail_woken");
    expect(prompt?.text).toMatch(/^CUSTOM WAKE/);
  });
});
