import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { projectRoot } from "../config.js";
import type { AcpConnectionOptions } from "../runtime/acp/connection.js";
import { AGENT_TOKEN_VARIABLE } from "../runtime/agents.js";
import type { EventRecord } from "../runtime/events.js";
import { systemClock } from "../runtime/port-defaults/index.js";
import {
  DEFAULT_PROFILE,
  loadProfileFile,
  profileHash,
} from "../runtime/profile.js";
import { driverNamed } from "./drivers.js";
import {
  rootTurnOutcome,
  runEval,
  waitForTurn,
  type EvalService,
} from "./runner.js";

const TASKS_ROOT = path.join(projectRoot(), "src", "eval", "tasks");

/**
 * A service that holds no port, for the runs that do not need one.
 *
 * @returns The service the runner closes again.
 */
async function noopService(): Promise<EvalService> {
  return { port: 0, close: async () => undefined };
}

describe("the evaluation runner", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "wagvobot-runner-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("runs a task and writes the evidence files of every run", async () => {
    const driver = await driverNamed("scripted");
    const summary = await runEval({
      tasksRoot: TASKS_ROOT,
      taskName: "two-unrelated-edits",
      repeat: 2,
      outRoot: path.join(root, "eval"),
      driver,
      startService: noopService,
    });
    expect(summary.aborted).toBe(false);
    expect(summary.task).toBe("two-unrelated-edits");
    expect(summary.runs).toHaveLength(2);
    const commits = new Set<string>();
    for (const run of summary.runs) {
      expect(existsSync(path.join(run.directory, "manifest.json"))).toBe(true);
      expect(existsSync(path.join(run.directory, "trajectory.jsonl"))).toBe(
        true,
      );
      expect(existsSync(path.join(run.directory, "verify.json"))).toBe(true);
      expect(existsSync(path.join(run.directory, "assertions.json"))).toBe(
        true,
      );
      expect(existsSync(path.join(run.directory, "metrics.json"))).toBe(true);
      expect(existsSync(path.join(run.directory, "report.json"))).toBe(true);
      const report = JSON.parse(
        readFileSync(path.join(run.directory, "report.json"), "utf-8"),
      ) as {
        version: number;
        assertions: { results: unknown[] };
        metrics: {
          agentToolCalls: {
            builtinSubagentStarts: number;
            runtimeCollaborationCalls: number;
          };
        };
      };
      expect(report.version).toBe(1);
      expect(report.metrics.agentToolCalls.builtinSubagentStarts).toBe(0);
      expect(
        typeof report.metrics.agentToolCalls.runtimeCollaborationCalls,
      ).toBe("number");
      expect(report.assertions.results.length).toBeGreaterThan(0);
      const manifest = JSON.parse(
        readFileSync(path.join(run.directory, "manifest.json"), "utf-8"),
      ) as {
        outcome: string;
        profile: { hash: string };
        agent: { builtinMultiAgent: unknown };
        workspace: { commit: string; statusBefore: string };
        verify: { passed: boolean };
      };
      expect(manifest.outcome).toBe("completed");
      expect(manifest.profile.hash).toBe(profileHash(DEFAULT_PROFILE));
      expect(manifest.agent.builtinMultiAgent).toBeNull();
      expect(manifest.workspace.statusBefore).toBe("");
      expect(manifest.verify.passed).toBe(false);
      commits.add(manifest.workspace.commit);
    }
    expect(commits.size).toBe(1);
    expect(summary.runs[0]?.runId).not.toBe(summary.runs[1]?.runId);
  });

  it("records the hash of an explicit profile path the eval layer loads", async () => {
    const driver = await driverNamed("scripted");
    const file = path.join(root, "repository-profile.json");
    writeFileSync(
      file,
      JSON.stringify({ prompts: { rootOpening: "EVAL PROFILE MARKER" } }),
    );
    const summary = await runEval({
      tasksRoot: TASKS_ROOT,
      taskName: "small-change",
      repeat: 1,
      outRoot: path.join(root, "eval"),
      driver,
      profilePath: file,
      startService: noopService,
    });
    const directory = summary.runs[0]?.directory ?? "";
    const manifest = JSON.parse(
      readFileSync(path.join(directory, "manifest.json"), "utf-8"),
    ) as { profile: { hash: string } };
    expect(manifest.profile.hash).toBe(profileHash(loadProfileFile(file)));
    expect(manifest.profile.hash).not.toBe(profileHash(DEFAULT_PROFILE));
  });

  it("records the unattended decisions in the trajectory", async () => {
    const driver = await driverNamed("scripted");
    const summary = await runEval({
      tasksRoot: TASKS_ROOT,
      taskName: "small-change",
      repeat: 1,
      outRoot: path.join(root, "eval"),
      driver,
      startService: noopService,
    });
    const directory = summary.runs[0]?.directory ?? "";
    const events = readFileSync(
      path.join(directory, "trajectory.jsonl"),
      "utf-8",
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string; data: unknown });
    const decisions = events.filter(
      (event) => event.type === "permission.decided",
    );
    expect(decisions).toHaveLength(3);
    expect(decisions.map((event) => event.data)).toEqual([
      expect.objectContaining({
        rule: "local git",
        option: "allow",
        decidedBy: "unattended policy",
      }),
      expect.objectContaining({
        rule: "outside the working scope",
        option: null,
        decidedBy: "unattended policy",
      }),
      expect.objectContaining({
        rule: "hard guard",
        option: null,
        decidedBy: "unattended policy",
      }),
    ]);
    const question = events.find((event) => event.type === "question.decided");
    expect(question?.data).toMatchObject({
      action: "decline",
      decidedBy: "unattended policy",
    });
  });

  it("times a stalled turn out and still writes the evidence", async () => {
    const driver = await driverNamed("scripted");
    const taskName = makeTask(root, "@stall\n", 200);
    const summary = await runEval({
      tasksRoot: path.join(root, "tasks"),
      taskName,
      repeat: 1,
      outRoot: path.join(root, "eval"),
      driver,
      startService: noopService,
    });
    expect(summary.runs[0]?.outcome).toBe("timedOut");
    const directory = summary.runs[0]?.directory ?? "";
    expect(existsSync(path.join(directory, "manifest.json"))).toBe(true);
    expect(existsSync(path.join(directory, "verify.json"))).toBe(true);
  });

  it("records a turn that failed", async () => {
    const driver = await driverNamed("scripted");
    const taskName = makeTask(root, "@crash\n", 10_000);
    const summary = await runEval({
      tasksRoot: path.join(root, "tasks"),
      taskName,
      repeat: 1,
      outRoot: path.join(root, "eval"),
      driver,
      startService: noopService,
    });
    expect(summary.runs[0]?.outcome).toBe("failed");
    const manifest = JSON.parse(
      readFileSync(
        path.join(summary.runs[0]?.directory ?? "", "manifest.json"),
        "utf-8",
      ),
    ) as { reason?: string };
    expect(manifest.reason).toContain("crashed");
  });

  it("refuses an invalid repeat count and an unavailable parallel run", async () => {
    const driver = await driverNamed("scripted");
    const base = {
      tasksRoot: TASKS_ROOT,
      taskName: "small-change",
      outRoot: path.join(root, "eval"),
      driver,
      startService: noopService,
    };
    await expect(runEval({ ...base, repeat: 0 })).rejects.toThrow(
      /Invalid repeat/,
    );
    await expect(runEval({ ...base, parallel: 2 })).rejects.toThrow(
      /Parallel evaluation/,
    );
    await expect(runEval({ ...base, taskName: "absent" })).rejects.toThrow(
      /There is no task/,
    );
  });

  it("names the two test drivers and refuses an unknown one", async () => {
    const codex = await driverNamed("codex");
    expect(codex.kind).toBe("codex");
    const fake = await driverNamed("fake-agent");
    expect(fake.kind).toBe("fake-agent");
    expect(fake.adapter?.title).toBe("Fake Agent");
    expect(fake.adapter?.isInstalled(process.env)).toBe(true);
    const scripted = await driverNamed("scripted");
    expect(scripted.factory).toBeTypeOf("function");
    expect(scripted.adapter?.title).toBe("Scripted Agent");
    expect(scripted.adapter?.isInstalled(process.env)).toBe(true);
    await expect(driverNamed("nonsense")).rejects.toThrow(
      /Unknown eval driver/,
    );
  });

  it("waits for the turn, the time box or an interrupt", async () => {
    const aborted = new AbortController();
    aborted.abort();
    expect(
      await waitForTurn(Promise.resolve(), 1000, systemClock, aborted.signal),
    ).toBe("aborted");
    expect(
      await waitForTurn(
        Promise.reject(new Error("failed")),
        1000,
        systemClock,
        new AbortController().signal,
      ),
    ).toBe("completed");
    const controller = new AbortController();
    const wait = waitForTurn(
      new Promise<void>(() => undefined),
      60_000,
      systemClock,
      controller.signal,
    );
    controller.abort();
    expect(await wait).toBe("aborted");
  });

  it("reads the outcome of the root turn from its events", () => {
    const event = (
      type: string,
      data: Record<string, unknown>,
    ): EventRecord => ({
      seq: 1,
      ts: "t",
      type,
      agent: "/root",
      data,
    });
    expect(rootTurnOutcome([], "aborted").outcome).toBe("aborted");
    expect(rootTurnOutcome([], "timedOut").outcome).toBe("timedOut");
    expect(rootTurnOutcome([], "completed")).toMatchObject({
      outcome: "failed",
      reason: "the root turn wrote no end event",
    });
    expect(
      rootTurnOutcome(
        [event("agent.turn_ended", { status: "completed" })],
        "completed",
      ).outcome,
    ).toBe("completed");
    expect(
      rootTurnOutcome(
        [event("agent.turn_ended", { status: "crashed", reason: "boom" })],
        "completed",
      ),
    ).toMatchObject({ outcome: "failed", reason: "boom" });
    expect(
      rootTurnOutcome(
        [event("agent.turn_ended", { status: "crashed" })],
        "completed",
      ),
    ).toMatchObject({ outcome: "failed", reason: "the turn ended as crashed" });
    expect(
      rootTurnOutcome([event("agent.turn_ended", {})], "completed"),
    ).toMatchObject({ outcome: "failed", reason: "the turn ended as unknown" });
  });

  it("stops a run on the caller's signal and cleans up", async () => {
    const driver = await driverNamed("scripted");
    const taskName = makeTask(root, "@stall\n", 10_000);
    const controller = new AbortController();
    const run = runEval({
      tasksRoot: path.join(root, "tasks"),
      taskName,
      repeat: 1,
      outRoot: path.join(root, "eval"),
      driver,
      startService: noopService,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 150);
    const summary = await run;
    expect(summary.aborted).toBe(true);
    expect(summary.runs[0]?.outcome).toBe("aborted");
    const directory = summary.runs[0]?.directory ?? "";
    const manifest = JSON.parse(
      readFileSync(path.join(directory, "manifest.json"), "utf-8"),
    ) as { outcome: string };
    expect(manifest.outcome).toBe("aborted");
  });

  it("does nothing when the caller's signal is already aborted", async () => {
    const driver = await driverNamed("scripted");
    const controller = new AbortController();
    controller.abort();
    const summary = await runEval({
      tasksRoot: TASKS_ROOT,
      taskName: "small-change",
      repeat: 1,
      outRoot: path.join(root, "eval"),
      driver,
      startService: noopService,
      signal: controller.signal,
    });
    expect(summary.aborted).toBe(true);
    expect(summary.runs).toHaveLength(0);
  });

  it("finishes when the service and the driver refuse to close", async () => {
    const scripted = await driverNamed("scripted");
    const driver = {
      ...scripted,
      stop: async () => {
        throw new Error("the driver did not stop");
      },
    };
    const summary = await runEval({
      tasksRoot: TASKS_ROOT,
      taskName: "small-change",
      repeat: 1,
      outRoot: path.join(root, "eval"),
      driver,
      startService: async () => ({
        port: 0,
        close: async () => {
          throw new Error("the service did not close");
        },
      }),
      installSignalHandlers: true,
    });
    expect(summary.runs).toHaveLength(1);
  });

  it("reports a root that did not start", async () => {
    const scripted = await driverNamed("scripted");
    const driver = {
      ...scripted,
      factory: async () => {
        throw new Error("the agent did not start");
      },
    };
    await expect(
      runEval({
        tasksRoot: TASKS_ROOT,
        taskName: "small-change",
        repeat: 1,
        outRoot: path.join(root, "eval"),
        driver,
        startService: noopService,
      }),
    ).rejects.toThrow(/did not start/);
  });

  it("runs the task three times by default (A-36)", async () => {
    const driver = await driverNamed("scripted");
    const summary = await runEval({
      tasksRoot: TASKS_ROOT,
      taskName: "small-change",
      outRoot: path.join(root, "eval"),
      driver,
      startService: noopService,
    });
    expect(summary.runs).toHaveLength(3);
  });

  it("gives the agent only the whitelisted environment (A-42)", async () => {
    const scripted = await driverNamed("scripted");
    const factory = scripted.factory;
    if (!factory) throw new Error("the scripted factory is missing");
    let captured: AcpConnectionOptions | undefined;
    const driver = {
      ...scripted,
      factory: async (options: AcpConnectionOptions) => {
        captured = options;
        return factory(options);
      },
    };
    process.env.WAGVOBOT_EVAL_SENTINEL = "secret";
    try {
      await runEval({
        tasksRoot: TASKS_ROOT,
        taskName: "small-change",
        repeat: 1,
        outRoot: path.join(root, "eval"),
        driver,
        startService: noopService,
      });
    } finally {
      delete process.env.WAGVOBOT_EVAL_SENTINEL;
    }
    if (!captured) throw new Error("the agent connection was not built");
    expect(captured.envOnly).toBe(true);
    expect(captured.env?.PATH).toBe(process.env.PATH);
    expect(captured.env?.WAGVOBOT_EVAL_SENTINEL).toBeUndefined();
    expect(captured.env?.[AGENT_TOKEN_VARIABLE]).toBeTypeOf("string");
  });
});

/**
 * Writes a small task with its own scripted prompt.
 *
 * @param root - The temporary root to write under.
 * @param script - The scripted prompt of the task.
 * @param timeBoxMs - How long the run may take.
 * @returns The name of the task.
 */
function makeTask(root: string, script: string, timeBoxMs: number): string {
  const name = "custom";
  const directory = path.join(root, "tasks", name);
  mkdirSync(path.join(directory, "fixture"), { recursive: true });
  writeFileSync(path.join(directory, "fixture", "README.md"), "fixture\n");
  writeFileSync(
    path.join(directory, "task.json"),
    JSON.stringify({
      title: "custom",
      verify: { command: process.execPath, args: ["-e", "process.exit(0)"] },
      timeBoxMs,
    }),
  );
  writeFileSync(path.join(directory, "task.md"), "Do the thing.\n");
  writeFileSync(path.join(directory, "script.md"), script);
  return name;
}
