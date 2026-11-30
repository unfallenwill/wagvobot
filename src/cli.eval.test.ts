import {
  copyFileSync,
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
import { buildReport } from "./eval/report.js";
import { readReplayFixture, REPLAY_LIMITS } from "./eval/replay.js";
import { runEval, type EvalRunOptions } from "./eval/runner.js";
import type { EventRecord } from "./runtime/events.js";
import { projectRoot, resolveConfig } from "./config.js";
import {
  runEvalCommand,
  runEvalCompareCommand,
  runEvalJudgeCommand,
  runEvalReportCommand,
  runEvalTimelineCommand,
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
    expect(startHttpServer).toHaveBeenCalledWith(
      CONFIG,
      expect.objectContaining({ signals: false, hostTools: false }),
    );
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

  it("summarises a report without a manifest or a verification", () => {
    const runDirectory = path.join(directory, "run-1");
    mkdirSync(runDirectory, { recursive: true });
    writeFileSync(
      path.join(runDirectory, "report.json"),
      JSON.stringify({
        version: 1,
        runId: "run-1",
        manifest: null,
        verify: null,
        assertions: { passed: 0, failed: 0, results: [] },
        metrics: {
          agentToolCalls: {
            builtinSubagentStarts: 0,
            runtimeCollaborationCalls: 0,
          },
          cost: { tokens: 0, cost: 0, wallClockMs: 0, activeTimeMs: 0 },
        },
      }),
    );
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    runEvalReportCommand(CONFIG, { out: directory }, [
      "eval",
      "report",
      "run-1",
    ]);
    const printed = log.mock.calls.flat().join("\n");
    expect(printed).toContain("verify: skipped");
    expect(printed).not.toContain("task:");
  });

  it("summarises a report whose verification passed", () => {
    const runDirectory = path.join(directory, "run-1");
    mkdirSync(runDirectory, { recursive: true });
    writeFileSync(
      path.join(runDirectory, "report.json"),
      JSON.stringify({
        version: 1,
        runId: "run-1",
        manifest: null,
        verify: { passed: true, timedOut: false, exitCode: 0 },
        assertions: { passed: 0, failed: 0, results: [] },
        metrics: {
          agentToolCalls: {
            builtinSubagentStarts: 0,
            runtimeCollaborationCalls: 0,
          },
          cost: { tokens: 0, cost: 0, wallClockMs: 0, activeTimeMs: 0 },
        },
      }),
    );
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    runEvalReportCommand(CONFIG, { out: directory }, [
      "eval",
      "report",
      "run-1",
    ]);
    expect(log.mock.calls.flat().join("\n")).toContain("verify: passed");
  });
});

describe("the eval compare command", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-compare-cli-"));
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  /**
   * Builds the events of a small run.
   *
   * @param withTeam - Whether the run spawns a child and uses a tool.
   * @returns The records the run is built from.
   */
  function events(withTeam = false): EventRecord[] {
    const base: EventRecord[] = [
      {
        seq: 1,
        ts: "2026-01-01T00:00:00.000Z",
        type: "agent.spawned",
        agent: "/root",
        data: { kind: "scripted" },
      },
      {
        seq: 2,
        ts: "2026-01-01T00:00:01.000Z",
        type: "agent.turn_ended",
        agent: "/root",
        data: { status: "completed" },
      },
    ];
    return withTeam
      ? [
          ...base,
          {
            seq: 3,
            ts: "2026-01-01T00:00:02.000Z",
            type: "agent.spawned",
            agent: "/root/child-1",
            data: { name: "worker" },
          },
          {
            seq: 4,
            ts: "2026-01-01T00:00:03.000Z",
            type: "runtime.tool_called",
            agent: "/root",
            data: { tool: "wait_agent", arguments: {} },
          },
        ]
      : base;
  }

  /**
   * Writes a report built from events into the output root.
   *
   * @param runId - The run the report belongs to.
   * @param withTeam - Whether the run spawns a child.
   * @param passed - Whether the verification passed.
   */
  function writeRun(runId: string, withTeam = false, passed = true): void {
    const runDirectory = path.join(directory, runId);
    mkdirSync(runDirectory, { recursive: true });
    writeFileSync(
      path.join(runDirectory, "report.json"),
      JSON.stringify(
        buildReport(runId, {
          events: events(withTeam),
          manifest: null,
          verify: { passed, timedOut: false, exitCode: passed ? 0 : 1 },
        }),
      ),
    );
  }

  it("reports no differences for two runs of the same trajectory", () => {
    writeRun("run-1");
    writeRun("run-2");
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    runEvalCompareCommand(CONFIG, { out: directory }, [
      "eval",
      "compare",
      "run-1",
      "run-2",
    ]);
    const printed = log.mock.calls.flat().join("\n");
    expect(printed).toContain("eval compare run-1 run-2");
    expect(printed).toContain("no differences");
  });

  it("names the assertions and metrics that differ", () => {
    writeRun("run-1");
    writeRun("run-2", true, false);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    runEvalCompareCommand(CONFIG, { out: directory }, [
      "eval",
      "compare",
      "run-1",
      "run-2",
    ]);
    const printed = log.mock.calls.flat().join("\n");
    expect(printed).toContain("result.verify-passed: pass -> fail");
    expect(printed).toContain("decomposition.spawns: 0 -> 1");
    expect(printed).toContain("coordination.waitAgentCalls: 0 -> 1");
    expect(printed).toContain("tools.calls.wait_agent: (none) -> 1");
  });

  it("refuses a missing or invalid report with a clear error", () => {
    writeRun("run-1");
    expect(() =>
      runEvalCompareCommand(CONFIG, { out: directory }, [
        "eval",
        "compare",
        "run-1",
        "missing",
      ]),
    ).toThrow(/report of run "missing" cannot be used/);
    const runDirectory = path.join(directory, "broken");
    mkdirSync(runDirectory, { recursive: true });
    writeFileSync(path.join(runDirectory, "report.json"), "{");
    expect(() =>
      runEvalCompareCommand(CONFIG, { out: directory }, [
        "eval",
        "compare",
        "broken",
        "run-1",
      ]),
    ).toThrow(/report of run "broken" cannot be used/);
  });

  it("needs two run ids and refuses one that leaves the output root", () => {
    expect(() =>
      runEvalCompareCommand(CONFIG, {}, ["eval", "compare", "run-1"]),
    ).toThrow(/needs two run ids/);
    expect(() =>
      runEvalCompareCommand(CONFIG, {}, ["eval", "compare", "a/b", "run-1"]),
    ).toThrow(/Invalid run id/);
  });
});

describe("the eval timeline command", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-timeline-cli-"));
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("writes timeline.html into a real recorded run layout", () => {
    const runId = "2026-11-29T14-22-57-433Z-r01-abc";
    const runDirectory = path.join(directory, runId);
    mkdirSync(runDirectory, { recursive: true });
    copyFileSync(
      fileURLToPath(
        new URL(
          "./eval/fixtures/failing-test/trajectory.jsonl",
          import.meta.url,
        ),
      ),
      path.join(runDirectory, "trajectory.jsonl"),
    );
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    runEvalTimelineCommand(CONFIG, { out: directory }, [
      "eval",
      "timeline",
      runId,
    ]);
    const file = path.join(runDirectory, "timeline.html");
    const html = readFileSync(file, "utf-8");
    expect(html).toContain('data-lane="/root"');
    expect(html).not.toMatch(/https?:\/\//i);
    expect(log.mock.calls.flat().join("\n")).toContain(
      `eval timeline ${runId}: wrote ${file}`,
    );
  });

  it("needs a run id and refuses one that leaves the output root", () => {
    expect(() =>
      runEvalTimelineCommand(CONFIG, {}, ["eval", "timeline"]),
    ).toThrow(/needs a run id/);
    expect(() =>
      runEvalTimelineCommand(CONFIG, {}, ["eval", "timeline", "../x"]),
    ).toThrow(/Invalid run id/);
  });

  it("reports a run whose trajectory cannot be read", () => {
    expect(() =>
      runEvalTimelineCommand(CONFIG, { out: directory }, [
        "eval",
        "timeline",
        "missing",
      ]),
    ).toThrow(/trajectory of run "missing" cannot be read/);
  });
});

describe("the eval judge command", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-judge-cli-"));
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  /**
   * Writes a real recorded trajectory into a run directory.
   *
   * @param runId - The run the directory belongs to.
   * @returns The run directory and the events it holds.
   */
  function recordedRun(runId: string): {
    runDirectory: string;
    events: readonly EventRecord[];
  } {
    const runDirectory = path.join(directory, runId);
    mkdirSync(runDirectory, { recursive: true });
    const fixture = fileURLToPath(
      new URL("./eval/fixtures/failing-test/trajectory.jsonl", import.meta.url),
    );
    copyFileSync(fixture, path.join(runDirectory, "trajectory.jsonl"));
    return { runDirectory, events: readReplayFixture(fixture) };
  }

  /**
   * Writes a judge file for the recorded run.
   *
   * @param runDirectory - Where the run's evidence lives.
   * @param runId - The run the judge is for.
   * @param seqs - The events the single finding cites.
   * @param score - The score to write.
   */
  function writeJudge(
    runDirectory: string,
    runId: string,
    seqs: readonly number[],
    score = 4,
  ): void {
    writeFileSync(
      path.join(runDirectory, "judge.json"),
      JSON.stringify({
        version: 1,
        runId,
        rubric: "trajectory-judging",
        score,
        findings: [{ finding: "The run ended.", seqs }],
      }),
    );
  }

  /**
   * Writes a report for the recorded run.
   *
   * @param runDirectory - Where the run's evidence lives.
   * @param runId - The run the report belongs to.
   * @param events - The events the report is built from.
   */
  function writeRunReport(
    runDirectory: string,
    runId: string,
    events: readonly EventRecord[],
  ): void {
    writeFileSync(
      path.join(runDirectory, "report.json"),
      JSON.stringify(
        buildReport(runId, {
          events,
          manifest: null,
          verify: { passed: true, timedOut: false, exitCode: 0 },
        }),
      ),
    );
  }

  it("prepares the three files a judge reads", () => {
    const runId = "2026-11-29T14-22-57-433Z-r01-abc";
    const { runDirectory, events } = recordedRun(runId);
    const rubric = path.join(directory, "rubric.md");
    writeFileSync(rubric, "# Rubric\n");
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    runEvalCommand(CONFIG, { out: directory, rubric }, [
      "eval",
      "judge",
      runId,
    ]);
    const rendered = readFileSync(
      path.join(runDirectory, "trajectory.rendered.md"),
      "utf-8",
    );
    expect(rendered).toContain(`### #${String(events[0]?.seq)} `);
    expect(readFileSync(path.join(runDirectory, "rubric.md"), "utf-8")).toBe(
      "# Rubric\n",
    );
    expect(
      readFileSync(path.join(runDirectory, "judge.instructions.md"), "utf-8"),
    ).toContain("wagvobot eval judge");
    expect(log.mock.calls.flat().join("\n")).toContain(
      `eval judge ${runId}: wrote`,
    );
  });

  it("validates judge.json and merges it into the report", () => {
    const runId = "run-1";
    const { runDirectory, events } = recordedRun(runId);
    writeRunReport(runDirectory, runId, events);
    writeJudge(runDirectory, runId, [
      events[0]?.seq ?? 1,
      events.at(-1)?.seq ?? 1,
    ]);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    runEvalJudgeCommand(CONFIG, { out: directory, check: true }, [
      "eval",
      "judge",
      runId,
    ]);
    const report = JSON.parse(
      readFileSync(path.join(runDirectory, "report.json"), "utf-8"),
    ) as { judge?: { score: number; findings: unknown[] } };
    expect(report.judge?.score).toBe(4);
    expect(report.judge?.findings).toHaveLength(1);
    expect(log.mock.calls.flat().join("\n")).toContain(
      `eval judge ${runId}: accepted score 4 with 1 finding(s)`,
    );
  });

  it("rejects a citation the trajectory does not have and leaves the report", () => {
    const runId = "run-1";
    const { runDirectory, events } = recordedRun(runId);
    writeRunReport(runDirectory, runId, events);
    const before = readFileSync(
      path.join(runDirectory, "report.json"),
      "utf-8",
    );
    writeJudge(runDirectory, runId, [9999]);
    expect(() =>
      runEvalJudgeCommand(CONFIG, { out: directory, check: true }, [
        "eval",
        "judge",
        runId,
      ]),
    ).toThrow(/cites event sequence 9999/);
    expect(readFileSync(path.join(runDirectory, "report.json"), "utf-8")).toBe(
      before,
    );
  });

  it("names a missing judge file and a missing report", () => {
    const runId = "run-1";
    const { runDirectory } = recordedRun(runId);
    expect(() =>
      runEvalJudgeCommand(CONFIG, { out: directory, check: true }, [
        "eval",
        "judge",
        runId,
      ]),
    ).toThrow(/judge file .* cannot be read/);
    writeJudge(runDirectory, runId, [1]);
    expect(() =>
      runEvalJudgeCommand(CONFIG, { out: directory, check: true }, [
        "eval",
        "judge",
        runId,
      ]),
    ).toThrow(/report of run "run-1" cannot be used/);
  });

  it("needs one of the two modes and refuses both", () => {
    const runId = "run-1";
    recordedRun(runId);
    expect(() =>
      runEvalJudgeCommand(CONFIG, { out: directory }, ["eval", "judge", runId]),
    ).toThrow(/needs --rubric <file> or --check/);
    expect(() =>
      runEvalJudgeCommand(
        CONFIG,
        { out: directory, rubric: "/virtual/rubric.md", check: true },
        ["eval", "judge", runId],
      ),
    ).toThrow(/takes --rubric or --check, not both/);
  });

  it("names a rubric it cannot read", () => {
    const runId = "run-1";
    recordedRun(runId);
    expect(() =>
      runEvalJudgeCommand(
        CONFIG,
        { out: directory, rubric: path.join(directory, "missing.md") },
        ["eval", "judge", runId],
      ),
    ).toThrow(/rubric .* cannot be read/);
  });

  it("needs a run id and refuses one that leaves the output root", () => {
    expect(() => runEvalJudgeCommand(CONFIG, {}, ["eval", "judge"])).toThrow(
      /needs a run id/,
    );
    expect(() =>
      runEvalJudgeCommand(CONFIG, {}, ["eval", "judge", "../x"]),
    ).toThrow(/Invalid run id/);
  });
});
