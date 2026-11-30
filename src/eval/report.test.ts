import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_LIMITS } from "../runtime/types.js";
import { verifyEvidence, type EvalTrajectory } from "./evidence.js";
import type { EvalManifest } from "./manifest.js";
import {
  ASSERTIONS_FILE,
  buildReport,
  METRICS_FILE,
  readReport,
  REPORT_FILE,
  REPORT_VERSION,
  writeReport,
} from "./report.js";
import type { VerifyResult } from "./verify.js";

/** The moment the synthetic trajectory starts. */
const BASE = Date.parse("2026-01-01T00:00:00.000Z");

/**
 * Builds a manifest for the report tests.
 *
 * @returns The manifest with the test defaults.
 */
function manifest(): EvalManifest {
  return {
    manifestVersion: 1,
    runId: "run-1",
    task: { name: "task", title: "Task" },
    profile: { hash: "h", hashSource: "test", configurationHash: "c" },
    runtime: { name: "wagvobot", version: "1.0.0", node: "v24" },
    agent: {
      kind: "scripted",
      driver: "scripted",
      version: "1",
      builtinMultiAgent: null,
    },
    limits: { ...DEFAULT_LIMITS, maxTokens: 1000 },
    unattended: { enabled: true, network: "none" },
    startedAt: new Date(BASE).toISOString(),
    endedAt: new Date(BASE + 5000).toISOString(),
    durationMs: 5000,
    outcome: "completed",
    workspace: { commit: "c", statusBefore: "", statusAfter: "" },
    trajectoryEvents: 5,
    verify: { passed: true, exitCode: 0, timedOut: false },
    expectations: [],
  };
}

/**
 * Builds the typed trajectory of a small clean run.
 *
 * @returns The trajectory of the clean run.
 */
function trajectory(): EvalTrajectory {
  return {
    events: [
      {
        seq: 1,
        ts: new Date(BASE).toISOString(),
        type: "agent.spawned",
        agent: "/root",
        data: { kind: "scripted" },
      },
      {
        seq: 2,
        ts: new Date(BASE + 1000).toISOString(),
        type: "agent.turn_started",
        agent: "/root",
        data: { reason: "eval_task" },
      },
      {
        seq: 3,
        ts: new Date(BASE + 2000).toISOString(),
        type: "runtime.tool_called",
        agent: "/root",
        data: { tool: "list_agents", arguments: {} },
      },
      {
        seq: 4,
        ts: new Date(BASE + 3000).toISOString(),
        type: "agent.usage",
        agent: "/root",
        data: { used: 10, size: 1000 },
      },
      {
        seq: 5,
        ts: new Date(BASE + 4000).toISOString(),
        type: "agent.turn_ended",
        agent: "/root",
        data: { status: "completed" },
      },
    ],
    manifest: manifest(),
    verify: { passed: true, timedOut: false, exitCode: 0 },
  };
}

describe("the report of an evaluation run", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-report-"));
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it("pins the report version", () => {
    expect(REPORT_VERSION).toBe(1);
  });

  it("builds a report with the manifest, verify, assertions and metrics", () => {
    const report = buildReport("run-1", trajectory());
    expect(report.version).toBe(REPORT_VERSION);
    expect(report.runId).toBe("run-1");
    expect(report.manifest?.task.name).toBe("task");
    expect(report.verify).toEqual({
      passed: true,
      timedOut: false,
      exitCode: 0,
    });
    expect(report.assertions.passed + report.assertions.failed).toBe(
      report.assertions.results.length,
    );
    expect(report.assertions.results).toHaveLength(11);
    expect(report.metrics.agentToolCalls.builtinSubagentStarts).toBe(0);
    expect(report.metrics.agentToolCalls.runtimeCollaborationCalls).toBe(1);
  });

  it("writes the report, the assertions and the metrics and reads them back", () => {
    const report = buildReport("run-1", trajectory());
    writeReport(directory, report);
    expect(readReport(path.join(directory, REPORT_FILE))).toEqual(report);
    const assertions = JSON.parse(
      readFileSync(path.join(directory, ASSERTIONS_FILE), "utf-8"),
    ) as { version: number; passed: number; failed: number };
    expect(assertions.version).toBe(REPORT_VERSION);
    expect(assertions.passed).toBe(report.assertions.passed);
    expect(assertions.failed).toBe(report.assertions.failed);
    const metrics = JSON.parse(
      readFileSync(path.join(directory, METRICS_FILE), "utf-8"),
    ) as { agentToolCalls: { builtinSubagentStarts: number } };
    expect(metrics.agentToolCalls.builtinSubagentStarts).toBe(0);
  });

  it("refuses a file that is not an evaluation report", () => {
    const file = path.join(directory, REPORT_FILE);
    writeFileSync(file, "{");
    expect(() => readReport(file)).toThrow(/cannot be read/);
    writeFileSync(file, "{}");
    expect(() => readReport(file)).toThrow(/not an evaluation report/);
    writeFileSync(file, JSON.stringify({ version: 99 }));
    expect(() => readReport(file)).toThrow(/version 99 is not supported/);
    expect(() => readReport(path.join(directory, "missing.json"))).toThrow(
      /cannot be read/,
    );
  });

  it("records an interrupted verification as skipped", () => {
    expect(verifyEvidence(null)).toEqual({
      passed: false,
      timedOut: false,
      exitCode: null,
      skipped: true,
      reason: "the run was interrupted",
      restored: [],
    });
  });

  it("keeps the parts of a verification result the report needs", () => {
    const result: VerifyResult = {
      command: "node",
      args: ["verify.mjs"],
      startedAt: new Date(BASE).toISOString(),
      endedAt: new Date(BASE + 1000).toISOString(),
      durationMs: 1000,
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: "ok",
      stderr: "",
      passed: true,
    };
    expect(verifyEvidence(result)).toEqual({
      passed: true,
      timedOut: false,
      exitCode: 0,
      command: "node",
      args: ["verify.mjs"],
      durationMs: 1000,
      restored: [],
    });
  });
});
