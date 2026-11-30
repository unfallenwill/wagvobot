import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RandomSource } from "../../runtime/ports/random.js";
import { createVirtualClock } from "../../runtime/testing/virtual-clock.js";
import { Scenario, type ScenarioEvent } from "./harness.js";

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
 * A fresh directory and the two directories a scenario needs.
 *
 * @returns The configuration directory and the workspace.
 */
function scratch(): { configDir: string; workspace: string } {
  const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-ports-"));
  directories.push(directory);
  const workspace = path.join(directory, "workspace");
  mkdirSync(workspace, { recursive: true });
  return { configDir: path.join(directory, "config"), workspace };
}

/**
 * What a scenario of this file needs to start.
 */
interface StartOptions {
  /** The configuration directory of the run. */
  readonly configDir: string;
  /** The working directory of the run. */
  readonly workspace: string;
  /** The clock the scenario runs on, when it has one. */
  readonly clock?: ReturnType<typeof createVirtualClock>;
  /** The source of the random identifiers, when the run fixes one. */
  readonly random?: RandomSource;
}

/**
 * Starts a scenario and opens its session.
 *
 * @param options - The configuration directory, the workspace and the ports.
 * @returns The scenario, with the session opened.
 */
async function start(options: StartOptions): Promise<Scenario> {
  const scenario = await Scenario.start(options);
  scenarios.push(scenario);
  await scenario.open();
  return scenario;
}

/**
 * A random source that answers the same sequence every run.
 *
 * @returns The fixed source.
 */
function fixedRandom(): RandomSource {
  let calls = 0;
  return {
    bytes: (size) => {
      calls += 1;
      return new Uint8Array(size).fill(calls);
    },
    uuid: () => {
      calls += 1;
      return `00000000-0000-4000-8000-${String(calls).padStart(12, "0")}`;
    },
  };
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
 * Waits until the turn of an agent has started.
 *
 * @param scenario - The scenario to watch.
 * @param agentPath - The agent to watch.
 */
async function waitForTurnStart(
  scenario: Scenario,
  agentPath: string,
): Promise<void> {
  await vi.waitFor(() => {
    expect(scenario.types(agentPath)).toContain("agent.turn_started");
  });
}

/**
 * Runs one scripted flow and returns its normalised trajectory.
 *
 * @param configDir - The configuration directory of this run.
 * @param workspace - The working directory of this run.
 * @returns The events, without times, process ids or machine paths.
 */
async function deterministicRun(
  configDir: string,
  workspace: string,
): Promise<readonly ScenarioEvent[]> {
  const scenario = await start({
    configDir,
    workspace,
    clock: createVirtualClock(0),
    random: fixedRandom(),
  });
  // The root waits before the child runs, so the notice reaches the waiting
  // root instead of waking it (FR-K-10.1).
  const waiting = scenario.call("/root", "wait_agent", { timeout_ms: 10_000 });
  await vi.waitFor(() => {
    expect(scenario.session.isWaitingForMail("/root")).toBe(true);
  });
  const spawned = await scenario.call("/root", "spawn_agent", {
    task_name: "child",
    message: "answer the question\n@delay 20",
  });
  expect(spawned.isError).toBe(false);
  await waitForTurns(scenario, "/root/child", 1);
  const answer = await waiting;
  expect(answer.isError).toBe(false);
  return scenario.events();
}

describe("scenario 15: the clock and the random port", () => {
  it("produces the same normalised trajectory twice", async () => {
    const first = scratch();
    const second = scratch();
    const firstEvents = await deterministicRun(
      first.configDir,
      first.workspace,
    );
    const secondEvents = await deterministicRun(
      second.configDir,
      second.workspace,
    );
    expect(firstEvents.length).toBeGreaterThan(0);
    expect(secondEvents).toEqual(firstEvents);
  });

  it("interrupts a turn at the default thirty-minute limit on virtual time", async () => {
    const { configDir, workspace } = scratch();
    const clock = createVirtualClock(0);
    const scenario = await start({ configDir, workspace, clock });
    const at = scenario.events().length;
    // No limits are given: the turn limit is the default of thirty minutes.
    const startedAt = performance.now();
    const spawned = await scenario.call("/root", "spawn_agent", {
      task_name: "child",
      message: "never finish\n@stall",
    });
    expect(spawned.isError).toBe(false);
    await waitForTurnStart(scenario, "/root/child");
    await clock.advance(30 * 60 * 1000);
    await waitForTurns(scenario, "/root/child", 1);
    const ended = scenario
      .events()
      .slice(at)
      .find(
        (event) =>
          event.type === "agent.turn_ended" && event.agent === "/root/child",
      );
    expect(ended?.data).toEqual({
      status: "interrupted",
      reason: "the turn outlived its limit",
    });
    const wallTime = performance.now() - startedAt;
    console.log(
      `virtual thirty-minute turn timeout: ${wallTime.toFixed(1)} ms wall`,
    );
    expect(wallTime).toBeLessThan(1_000);
  });

  it("returns from wait_agent within 200 ms of mail being posted, on the real clock", async () => {
    const { configDir, workspace } = scratch();
    const scenario = await start({ configDir, workspace });
    const waiting = scenario.call("/root", "wait_agent", {
      timeout_ms: 10_000,
    });
    // Let the in-memory tool call reach its wait before the mail is posted.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const postedAt = performance.now();
    scenario.session.postMail(
      "/root",
      "message",
      { from: "/root/child", text: "a note" },
      false,
      "latency_probe",
    );
    const answer = await waiting;
    const latency = performance.now() - postedAt;
    console.log(
      `wait_agent enqueue-to-return latency: ${latency.toFixed(2)} ms`,
    );
    expect(answer.isError).toBe(false);
    expect(answer.structured).toEqual({ senders: ["/root/child"] });
    expect(latency).toBeLessThanOrEqual(200);
  });
});
