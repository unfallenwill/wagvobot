/**
 * The replay of a scripted multi-agent recording (design S-7, FR-K-6).
 *
 * The trace this test replays is produced in this process by the scripted
 * agent of the scenario harness. It is a SCRIPTED trace, not a real Codex
 * run: no model, no child process and no network take part. It exists to
 * check that the replay drives the children of a recording through the
 * runtime's own spawn path, and that the trace it derives is the one that
 * was recorded.
 *
 * @file The tests of the replay of a scripted multi-agent recording.
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { replayRecording } from "../../eval/replay.js";
import type { EventRecord } from "../../runtime/events.js";
import { Scenario } from "./harness.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * A fresh directory for one test.
 *
 * @returns The path of the directory.
 */
function scratch(): string {
  const directory = mkdtempSync(
    path.join(os.tmpdir(), "wagvobot-replay-multi-"),
  );
  directories.push(directory);
  return directory;
}

/**
 * Waits until the turn of an agent has ended.
 *
 * @param scenario - The scenario to watch.
 * @param agent - The canonical path of the agent.
 * @returns Nothing; the wait ends when the turn ended.
 */
async function waitForTurnEnded(
  scenario: Scenario,
  agent: string,
): Promise<void> {
  await vi.waitFor(() => {
    const ended = scenario.session.log
      .readAll()
      .some(
        (event) => event.type === "agent.turn_ended" && event.agent === agent,
      );
    expect(ended).toBe(true);
  });
}

/**
 * Builds a scripted recording with a root and two children.
 *
 * The root is idle while each child is spawned, so that the recorded order
 * has one turn at a time and the replay reproduces it without relying on how
 * two live agents happened to interleave.
 *
 * @param directory - The directory the scenario and its workspace live in.
 * @returns The scenario, the recorded events and the workspace.
 */
async function buildScriptedRecording(directory: string): Promise<{
  scenario: Scenario;
  events: readonly EventRecord[];
  workspace: string;
}> {
  const workspace = path.join(directory, "workspace");
  const scenario = await Scenario.start({
    configDir: path.join(directory, "config"),
    workspace,
    limits: { concurrency: 2, livingAgents: 4, depth: 1 },
  });
  await scenario.open();
  await scenario.call("/root", "spawn_agent", {
    task_name: "alpha",
    message: "do alpha",
  });
  await waitForTurnEnded(scenario, "/root/alpha");
  await scenario.call("/root", "spawn_agent", {
    task_name: "beta",
    message: "do beta",
  });
  await waitForTurnEnded(scenario, "/root/beta");
  await scenario.session.handles
    .get("/root")
    ?.send("summarise the work", "eval_task");
  await waitForTurnEnded(scenario, "/root");
  return { scenario, events: scenario.session.log.readAll(), workspace };
}

describe("the replay of a scripted multi-agent recording", () => {
  it("replays two children and the parent's turns identically", async () => {
    const directory = scratch();
    const { scenario, events, workspace } =
      await buildScriptedRecording(directory);
    try {
      // The recording really holds two children and parent mail; this is a
      // scripted trace, not a real Codex run.
      const children = new Set(
        events
          .map((event) => event.agent)
          .filter((agent) => agent !== undefined && agent.startsWith("/root/")),
      );
      expect(children).toEqual(new Set(["/root/alpha", "/root/beta"]));
      expect(
        events.filter(
          (event) =>
            event.type === "runtime.tool_called" &&
            event.data.tool === "spawn_agent",
        ),
      ).toHaveLength(2);
      expect(
        events.filter(
          (event) => event.type === "mail.posted" && event.agent === "/root",
        ).length,
      ).toBeGreaterThanOrEqual(2);

      const result = await replayRecording(events, { workspace });
      expect(result.comparison.equal).toBe(true);
      expect(result.comparison.first).toBeUndefined();
      expect(result.produced.length).toBe(events.length);
    } finally {
      await scenario.driver.stopAll();
    }
  }, 30_000);

  it("reports the first differing sequence when two events are swapped", async () => {
    const directory = scratch();
    const { scenario, events, workspace } =
      await buildScriptedRecording(directory);
    try {
      const swapped = [...events];
      const first = swapped.findIndex(
        (event) =>
          event.type === "agent.thought" && event.agent === "/root/alpha",
      );
      expect(first).toBeGreaterThanOrEqual(0);
      expect(swapped[first + 1]?.type).toBe("agent.message.delta");
      [swapped[first], swapped[first + 1]] = [
        swapped[first + 1] as EventRecord,
        swapped[first] as EventRecord,
      ];
      const result = await replayRecording(swapped, {
        workspace,
        expected: events,
      });
      expect(result.comparison.equal).toBe(false);
      expect(result.comparison.first?.seq).toBe(events[first]?.seq);
    } finally {
      await scenario.driver.stopAll();
    }
  }, 30_000);
});
