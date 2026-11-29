import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Scenario } from "./harness.js";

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

describe("the invariant while a decision waits (S-5)", () => {
  it("compares the live queue with the folded queue", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-flow-"));
    directories.push(directory);
    const workspace = path.join(directory, "workspace");
    mkdirSync(workspace, { recursive: true });
    const scenario = await Scenario.start({
      configDir: path.join(directory, "config"),
      workspace,
    });
    scenarios.push(scenario);
    await scenario.open();

    await scenario.hostCall("session_send", {
      session_id: scenario.session.id,
      target: "/root",
      text: "@question",
    });
    await vi.waitFor(() => {
      expect(scenario.session.decisions.size).toBe(1);
    });

    // Every command checks that the live state equals the folded log; this
    // command runs while the question is still in the queue.
    const answer = await scenario.call("/root", "list_agents");
    expect(answer.isError).toBe(false);

    const pending = scenario.session.decisions.list()[0];
    expect(pending?.kind).toBe("question");
    scenario.session.decisions.answer(pending.id, {
      answer: { cache: "redis" },
    });
    await vi.waitFor(() => {
      expect(scenario.session.decisions.size).toBe(0);
      expect(
        scenario.types("/root").filter((type) => type === "agent.turn_ended"),
      ).toHaveLength(1);
    });
    scenario.assertConsistent("the answered question");
  });
});
