import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startHttpServer } from "./main.js";
import { driverNamed } from "./eval/drivers.js";
import { REPLAY_LIMITS } from "./eval/replay.js";
import { runEval, type EvalRunOptions } from "./eval/runner.js";
import { projectRoot, resolveConfig } from "./config.js";
import {
  runEvalCommand,
  runEvalReportCommand,
  runReplayCommand,
} from "./cli.js";

vi.mock("./main.js", () => ({
  startHttpServer: vi.fn(),
  startStdioServer: vi.fn(),
}));
vi.mock("./eval/drivers.js", () => ({ driverNamed: vi.fn() }));
vi.mock("./eval/runner.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./eval/runner.js")>();
  return { ...actual, runEval: vi.fn() };
});

const CONFIG = { ...resolveConfig(), configDir: "/virtual/config" };

/**
 * A fake HTTP server, as the CLI uses it.
 */
function fakeServer(listening: boolean) {
  return {
    listening,
    once: (event: string, callback: () => void) => {
      if (event === "listening") queueMicrotask(callback);
    },
    close: (callback: () => void) => callback(),
  };
}

describe("the eval command", () => {
  beforeEach(() => {
    vi.mocked(driverNamed).mockResolvedValue({
      kind: "codex",
      name: "codex",
      prompt: "task",
    });
    vi.mocked(runEval).mockResolvedValue({
      task: "small-change",
      runs: [],
      aborted: false,
    });
    process.exitCode = 0;
  });

  afterEach(() => {
    process.exitCode = 0;
    vi.clearAllMocks();
  });

  it("uses the defaults of the config and the source tree", async () => {
    await runEvalCommand(CONFIG, { task: "small-change" }, ["eval", "run"]);
    const options = vi.mocked(runEval).mock.calls[0]?.[0] as EvalRunOptions;
    expect(driverNamed).toHaveBeenCalledWith("codex");
    expect(options.outRoot).toBe(path.join(CONFIG.configDir, "eval"));
    expect(options.tasksRoot).toBe(
      path.join(projectRoot(), "src", "eval", "tasks"),
    );
    expect(options.repeat).toBe(3);
    expect(options.parallel).toBe(1);
    expect(options.taskName).toBe("small-change");
    expect(options.installSignalHandlers).toBe(true);
  });

  it("honours the flags it is given", async () => {
    await runEvalCommand(
      CONFIG,
      {
        task: "failing-test",
        out: "/virtual/out",
        tasks: "/virtual/tasks",
        driver: "scripted",
        repeat: "2",
        parallel: "1",
        profile: "/virtual/repo/profile.json",
      },
      ["eval", "run"],
    );
    expect(driverNamed).toHaveBeenCalledWith("scripted");
    expect(runEval).toHaveBeenCalledWith(
      expect.objectContaining({
        taskName: "failing-test",
        outRoot: "/virtual/out",
        tasksRoot: "/virtual/tasks",
        repeat: 2,
        parallel: 1,
        agentPath: "/agent",
        profilePath: "/virtual/repo/profile.json",
      }),
    );
  });

  it("starts the loopback service and reports a run", async () => {
    let captured: EvalRunOptions | undefined;
    vi.mocked(runEval).mockImplementation(async (options) => {
      captured = options;
      return { task: "x", runs: [], aborted: false };
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.mocked(startHttpServer).mockResolvedValue(fakeServer(true) as never);
    await runEvalCommand(CONFIG, { task: "x" }, ["eval", "run"]);
    if (!captured) throw new Error("runEval was not called");
    const service = await captured.startService(CONFIG, {} as never);
    expect(service.port).toBe(CONFIG.port);
    await service.close();
    vi.mocked(startHttpServer).mockResolvedValue(fakeServer(false) as never);
    const waiting = await captured.startService(CONFIG, {} as never);
    await waiting.close();
    captured.onRun?.({
      runId: "run-1",
      directory: "/virtual/out/run-1",
      port: 4321,
      index: 1,
      task: "x",
    });
    expect(log).toHaveBeenCalledWith(
      "[wagvobot] eval: run run-1 on 127.0.0.1:4321 -> /virtual/out/run-1",
    );
  });

  it("prints the result of every run and the interrupt", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.mocked(runEval).mockResolvedValue({
      task: "x",
      runs: [
        {
          runId: "a",
          directory: "/a",
          outcome: "completed",
          verifyPassed: true,
          commit: "c",
        },
        {
          runId: "b",
          directory: "/b",
          outcome: "completed",
          verifyPassed: false,
          commit: "c",
        },
        {
          runId: "c",
          directory: "/c",
          outcome: "aborted",
          verifyPassed: null,
          commit: "c",
        },
      ],
      aborted: true,
    });
    await runEvalCommand(CONFIG, { task: "x" }, ["eval", "run"]);
    expect(log).toHaveBeenCalledWith(
      "[wagvobot] eval: completed (verify passed) /a",
    );
    expect(log).toHaveBeenCalledWith(
      "[wagvobot] eval: completed (verify failed) /b",
    );
    expect(log).toHaveBeenCalledWith("[wagvobot] eval: aborted /c");
    expect(log).toHaveBeenCalledWith(
      "[wagvobot] eval: interrupted; the run was cleaned up.",
    );
    expect(process.exitCode).toBe(130);
  });

  it("prints the three limits of a replay", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const fixture = fileURLToPath(
      new URL("./eval/fixtures/failing-test/trajectory.jsonl", import.meta.url),
    );
    await runReplayCommand(["eval", "replay", fixture]);
    const printed = log.mock.calls.flat().join("\n");
    for (const limit of REPLAY_LIMITS) expect(printed).toContain(limit);
    expect(printed).toContain("the normalised traces are identical");
    expect(process.exitCode).toBe(0);
  });

  it("refuses a replay without a fixture path", async () => {
    await expect(runReplayCommand(["eval", "replay"])).rejects.toThrow(
      "needs a fixture path",
    );
  });

  it("reports the first difference of a replayed fixture", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const fixture = fileURLToPath(
      new URL("./eval/fixtures/failing-test/trajectory.jsonl", import.meta.url),
    );
    const lines = readFileSync(fixture, "utf-8").trimEnd().split("\n");
    [lines[13], lines[14]] = [lines[14] as string, lines[13] as string];
    const directory = mkdtempSync(
      path.join(os.tmpdir(), "wagvobot-replay-cli-"),
    );
    try {
      const swapped = path.join(directory, "swapped.jsonl");
      writeFileSync(swapped, `${lines.join("\n")}\n`);
      await runReplayCommand(["eval", "replay", swapped]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
    const printed = log.mock.calls.flat().join("\n");
    expect(printed).toContain("differ first at seq 15");
    expect(process.exitCode).toBe(1);
  });
});

describe("the eval report command", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-report-cli-"));
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
    process.exitCode = 0;
    vi.clearAllMocks();
  });

  /**
   * Writes a minimal report into the output root.
   *
   * @param runId - The run the report belongs to.
   */
  function writeSample(runId: string): void {
    const runDirectory = path.join(directory, runId);
    mkdirSync(runDirectory, { recursive: true });
    writeFileSync(
      path.join(runDirectory, "report.json"),
      JSON.stringify({
        version: 1,
        runId,
        manifest: {
          task: { name: "task", title: "Task" },
          outcome: "completed",
        },
        verify: { passed: false, timedOut: false, exitCode: 1 },
        assertions: {
          passed: 1,
          failed: 1,
          results: [
            {
              name: "result.verify-passed",
              passed: false,
              explanation:
                "The verification command did not pass; fix the task's code before trusting this run.",
            },
            {
              name: "result.root-turn-ended",
              passed: true,
              explanation: "The root agent ended its turn.",
            },
          ],
        },
        metrics: {
          agentToolCalls: {
            builtinSubagentStarts: 2,
            runtimeCollaborationCalls: 0,
          },
          cost: {
            tokens: 10,
            cost: 0.1,
            wallClockMs: 1000,
            activeTimeMs: 900,
          },
        },
      }),
    );
  }

  it("prints a summary of the report", () => {
    writeSample("run-1");
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    runEvalReportCommand(CONFIG, { out: directory }, [
      "eval",
      "report",
      "run-1",
    ]);
    const printed = log.mock.calls.flat().join("\n");
    expect(printed).toContain("eval report run-1 (version 1)");
    expect(printed).toContain("verify: failed (exit 1)");
    expect(printed).toContain("assertions: 1 passed, 1 failed");
    expect(printed).toContain("result.verify-passed:");
    expect(printed).toContain(
      "built-in subagent starts 2; runtime collaboration tool calls 0",
    );
  });

  it("prints the report as JSON when asked", () => {
    writeSample("run-1");
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    runEvalReportCommand(CONFIG, { out: directory, json: true }, [
      "eval",
      "report",
      "run-1",
    ]);
    const parsed = JSON.parse(log.mock.calls[0]?.[0] as string) as {
      runId: string;
      version: number;
    };
    expect(parsed.runId).toBe("run-1");
    expect(parsed.version).toBe(1);
  });

  it("needs a run id and refuses one that leaves the output root", () => {
    expect(() => runEvalReportCommand(CONFIG, {}, ["eval", "report"])).toThrow(
      /needs a run id/,
    );
    for (const bad of ["../x", "a/b", ".", "..", "/abs"]) {
      expect(() =>
        runEvalReportCommand(CONFIG, {}, ["eval", "report", bad]),
      ).toThrow(/Invalid run id/);
    }
  });

  it("reads from the configured output root by default", () => {
    expect(() =>
      runEvalReportCommand(CONFIG, {}, ["eval", "report", "missing"]),
    ).toThrow(/\/virtual\/config\/eval\/missing\/report\.json/);
  });

  it("reports a run whose report cannot be read", () => {
    expect(() =>
      runEvalReportCommand(CONFIG, { out: directory }, [
        "eval",
        "report",
        "missing",
      ]),
    ).toThrow(/cannot be read/);
  });
});
