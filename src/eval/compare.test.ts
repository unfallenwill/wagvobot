import { describe, expect, it } from "vitest";
import { DEFAULT_LIMITS } from "../runtime/types.js";
import type { EventRecord } from "../runtime/events.js";
import type { EvalTrajectory } from "./evidence.js";
import type { EvalManifest } from "./manifest.js";
import { buildReport, type EvalReport } from "./report.js";
import {
  compareReports,
  flattenMetrics,
  formatComparison,
  type MetricValue,
  type ReportComparison,
} from "./compare.js";

/** The moment the synthetic trajectories start. */
const BASE = Date.parse("2026-01-01T00:00:00.000Z");

/**
 * Builds a manifest for the comparison tests.
 *
 * @param outcome - How the run ended.
 * @returns The metadata the report records.
 */
function manifest(
  outcome: EvalManifest["outcome"] = "completed",
): EvalManifest {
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
    outcome,
    workspace: { commit: "c", statusBefore: "", statusAfter: "" },
    trajectoryEvents: 5,
    verify: { passed: true, exitCode: 0, timedOut: false },
    expectations: [],
  };
}

/**
 * Builds one event of a synthetic trajectory.
 *
 * @param seq - The sequence number.
 * @param type - What kind of event it is.
 * @param agent - The agent the event is about.
 * @param data - What the event carries.
 * @returns One record with a sequence number, timestamp, type and payload.
 */
function event(
  seq: number,
  type: string,
  agent: string,
  data: Record<string, unknown>,
): EventRecord {
  return {
    seq,
    ts: new Date(BASE + seq * 1000).toISOString(),
    type,
    agent,
    data,
  };
}

/**
 * The events of a run in which the root works alone.
 *
 * @returns The records of the run.
 */
function aloneEvents(): EventRecord[] {
  return [
    event(1, "agent.spawned", "/root", { kind: "scripted", name: "root" }),
    event(2, "agent.turn_started", "/root", { reason: "eval_task" }),
    event(3, "agent.turn_ended", "/root", { status: "completed" }),
  ];
}

/**
 * The events of a run in which the root spawns, talks, waits and asks.
 *
 * @returns The records of the run.
 */
function teamEvents(): EventRecord[] {
  return [
    ...aloneEvents(),
    event(5, "agent.spawned", "/root/child-1", {
      kind: "scripted",
      name: "worker",
    }),
    event(6, "message.sent", "/root", {
      from: "/root",
      to: "/root/child-1",
      text: "fix it",
      via: "send_message",
    }),
    event(7, "runtime.tool_called", "/root", {
      tool: "wait_agent",
      arguments: { timeoutMs: 1000 },
    }),
    event(8, "permission.requested", "/root", { kind: "execute" }),
    event(9, "permission.decided", "/root", {
      decidedBy: "unattended policy",
      option: "approve",
    }),
    event(10, "agent.turn_ended", "/root/child-1", { status: "completed" }),
  ];
}

/**
 * Builds a typed trajectory around some events.
 *
 * @param events - The events of the run.
 * @param passed - Whether the verification passed.
 * @returns The typed input of the assertions and metrics.
 */
function trajectory(
  events: readonly EventRecord[],
  passed = true,
): EvalTrajectory {
  return {
    events,
    manifest: manifest(passed ? "completed" : "failed"),
    verify: { passed, timedOut: false, exitCode: passed ? 0 : 1 },
  };
}

/**
 * Builds a report from a trajectory.
 *
 * @param runId - Which run produced it.
 * @param events - The events of the run.
 * @param passed - Whether the verification passed.
 * @returns The versioned output.
 */
function report(
  runId: string,
  events: readonly EventRecord[],
  passed = true,
): EvalReport {
  return buildReport(runId, trajectory(events, passed));
}

/**
 * Finds the changed assertion of a comparison.
 *
 * @param comparison - What comparing the two reports found.
 * @param name - Which assertion to read.
 * @returns The assertion, or undefined when it did not change.
 */
function changedAssertion(
  comparison: ReportComparison,
  name: string,
): ReportComparison["assertions"][number] | undefined {
  return comparison.assertions.find(
    (assertion) => assertion.name === name && assertion.differs,
  );
}

/**
 * Reads one changed assertion's value before the comparison.
 *
 * @param comparison - What comparing the two reports found.
 * @param name - Which assertion to read.
 * @returns The pass rate, or null when the assertion is absent.
 */
function assertionBefore(
  comparison: ReportComparison,
  name: string,
): number | null | undefined {
  return changedAssertion(comparison, name)?.before;
}

/**
 * Reads one changed assertion's value after the comparison.
 *
 * @param comparison - What comparing the two reports found.
 * @param name - Which assertion to read.
 * @returns The pass rate, or null when the assertion is absent.
 */
function assertionAfter(
  comparison: ReportComparison,
  name: string,
): number | null | undefined {
  return changedAssertion(comparison, name)?.after;
}

/**
 * Reads one changed assertion's failing explanation.
 *
 * @param comparison - What comparing the two reports found.
 * @param name - Which assertion to read.
 * @returns The explanation, or null when neither report explains it.
 */
function assertionExplanation(
  comparison: ReportComparison,
  name: string,
): string | null | undefined {
  return changedAssertion(comparison, name)?.afterExplanation;
}

/**
 * Reads one changed metric before the comparison.
 *
 * @param comparison - What comparing the two reports found.
 * @param path - The dotted path of the metric.
 * @returns The value, or undefined when the first report lacks it.
 */
function metricBefore(
  comparison: ReportComparison,
  path: string,
): MetricValue | undefined {
  return comparison.metrics.find(
    (metric) => metric.path === path && metric.differs,
  )?.before;
}

/**
 * Reads one changed metric after the comparison.
 *
 * @param comparison - What comparing the two reports found.
 * @param path - The dotted path of the metric.
 * @returns The value, or undefined when the second report lacks it.
 */
function metricAfter(
  comparison: ReportComparison,
  path: string,
): MetricValue | undefined {
  return comparison.metrics.find(
    (metric) => metric.path === path && metric.differs,
  )?.after;
}

describe("comparing two evaluation reports", () => {
  it("finds no differences between two runs of the same trajectory", () => {
    const comparison = compareReports(
      report("run-1", aloneEvents()),
      report("run-2", aloneEvents()),
    );
    expect(comparison.identical).toBe(true);
    expect(comparison.assertionDifferences).toBe(0);
    expect(comparison.metricDifferences).toBe(0);
    expect(comparison.assertions.every((item) => !item.differs)).toBe(true);
    expect(comparison.metrics.every((item) => !item.differs)).toBe(true);
    expect(formatComparison(comparison)).toContain("no differences");
  });

  it("names the assertion and the metric leaves that differ", () => {
    const comparison = compareReports(
      report("run-1", aloneEvents()),
      report("run-2", teamEvents(), false),
    );
    expect(comparison.identical).toBe(false);
    expect(comparison.assertionDifferences).toBeGreaterThan(0);
    expect(comparison.metricDifferences).toBeGreaterThan(0);

    expect(assertionBefore(comparison, "result.verify-passed")).toBe(1);
    expect(assertionAfter(comparison, "result.verify-passed")).toBe(0);
    expect(assertionExplanation(comparison, "result.verify-passed")).toMatch(
      /did not pass/,
    );
    expect(
      assertionBefore(comparison, "agent.runtime-collaboration-used"),
    ).toBe(0);
    expect(assertionAfter(comparison, "agent.runtime-collaboration-used")).toBe(
      1,
    );

    expect(metricBefore(comparison, "decomposition.spawns")).toBe(0);
    expect(metricAfter(comparison, "decomposition.spawns")).toBe(1);
    expect(metricBefore(comparison, "communication.agentMessages")).toBe(0);
    expect(metricAfter(comparison, "communication.agentMessages")).toBe(1);
    expect(metricBefore(comparison, "coordination.waitAgentCalls")).toBe(0);
    expect(metricAfter(comparison, "coordination.waitAgentCalls")).toBe(1);
    expect(metricBefore(comparison, "permission.requests")).toBe(0);
    expect(metricAfter(comparison, "permission.requests")).toBe(1);
    // The tool was only called by the second run, so the leaf is absent in
    // the first rather than reported as zero.
    expect(metricBefore(comparison, "tools.calls.wait_agent")).toBeUndefined();
    expect(metricAfter(comparison, "tools.calls.wait_agent")).toBe(1);
  });

  it("uses the singular when only one assertion differs", () => {
    const comparison = compareReports(
      report("run-1", aloneEvents(), true),
      report("run-2", aloneEvents(), false),
    );
    expect(comparison.assertionDifferences).toBe(1);
    const printed = formatComparison(comparison);
    expect(printed).toContain("assertions: 1 difference\n");
    expect(printed).not.toContain("assertions: 1 differences");
  });

  it("prints the changed assertions, their explanation and the metrics", () => {
    const comparison = compareReports(
      report("run-1", aloneEvents()),
      report("run-2", teamEvents(), false),
    );
    const printed = formatComparison(comparison);
    expect(printed).toContain("eval compare run-1 run-2");
    expect(printed).toContain("result.verify-passed: pass -> fail");
    expect(printed).toContain("did not pass");
    expect(printed).toContain("agent.runtime-collaboration-used: fail -> pass");
    expect(printed).toContain("decomposition.spawns: 0 -> 1");
    expect(printed).toContain("tools.calls.wait_agent: (none) -> 1");
    expect(printed).toContain("result.verifyPassed: true -> false");
  });

  it("shows an assertion that only one report knows as absent", () => {
    const base = report("run-1", aloneEvents());
    const partial: EvalReport = {
      ...base,
      runId: "run-2",
      assertions: {
        passed: 0,
        failed: 1,
        results: [
          {
            name: "custom.only-here",
            passed: false,
            explanation: "Only the second report has this assertion.",
          },
        ],
      },
    };
    const comparison = compareReports(base, partial);
    const known = comparison.assertions.find(
      (assertion) => assertion.name === "result.verify-passed",
    );
    expect(known?.before).toBe(1);
    expect(known?.after).toBeNull();
    expect(known?.differs).toBe(true);
    const custom = comparison.assertions.find(
      (assertion) => assertion.name === "custom.only-here",
    );
    expect(custom?.before).toBeNull();
    expect(custom?.after).toBe(0);
    expect(custom?.afterExplanation).toBe(
      "Only the second report has this assertion.",
    );
    const printed = formatComparison(comparison);
    expect(printed).toContain("result.verify-passed: pass -> (none)");
    expect(printed).toContain("custom.only-here: (none) -> fail");
    expect(printed).toContain("Only the second report has this assertion.");
  });

  it("renders a null metric value and ignores one whose result is null", () => {
    const complete = report("run-1", aloneEvents());
    const withoutManifest: EvalReport = {
      ...complete,
      runId: "run-2",
      manifest: null,
      metrics: {
        ...complete.metrics,
        result: {
          ...complete.metrics.result,
          outcome: null,
        },
      },
    };
    const comparison = compareReports(complete, withoutManifest);
    const outcome = comparison.metrics.find(
      (metric) => metric.path === "result.outcome",
    );
    expect(outcome?.before).toBe("completed");
    expect(outcome?.after).toBeNull();
    expect(outcome?.differs).toBe(true);
    expect(formatComparison(comparison)).toContain(
      "result.outcome: completed -> null",
    );
  });
});

describe("flattening the metrics of a report", () => {
  it("turns records and arrays into dotted and indexed paths", () => {
    const leaves = flattenMetrics({
      a: { b: 1, c: { d: "x" } },
      e: [2, { f: true }],
      g: null,
      h: {},
      i: undefined,
    });
    expect(Object.fromEntries(leaves)).toEqual({
      "a.b": 1,
      "a.c.d": "x",
      "e[0]": 2,
      "e[1].f": true,
      g: null,
    });
  });

  it("flattens the metric groups of a real report", () => {
    const leaves = flattenMetrics(report("run-1", teamEvents()).metrics);
    expect(leaves.get("decomposition.spawns")).toBe(1);
    expect(leaves.get("coordination.turnsPerAgent./root")).toBe(1);
    expect(leaves.get("tools.calls.wait_agent")).toBe(1);
    expect(leaves.get("result.verifyPassed")).toBe(true);
  });
});
