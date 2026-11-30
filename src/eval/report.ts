/**
 * The report of one evaluation run (design FR-E-5, S-10).
 *
 * A run leaves a `report.json` with a numeric version and the fields a reader
 * needs to judge it without opening the trajectory: the manifest, the result
 * of the verification, the assertions and the metrics. The same assertions
 * and metrics are written next to it as `assertions.json` and `metrics.json`,
 * the two files the design lists for a run directory.
 *
 * The version is a constant. It changes only when the shape of the report
 * changes, so a reader can decide whether it understands a report before it
 * uses one.
 *
 * @file The report of an evaluation run.
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  evaluateAssertions,
  summarizeAssertions,
  type AssertionSummary,
} from "./assertions.js";
import type { EvalTrajectory, VerifyEvidence } from "./evidence.js";
import type { EvalManifest } from "./manifest.js";
import { computeMetrics, type EvalMetrics } from "./metrics.js";

/** The version of the report format. */
export const REPORT_VERSION = 1;

/** The name of the report file inside a run directory. */
export const REPORT_FILE = "report.json";

/** The name of the assertions file inside a run directory. */
export const ASSERTIONS_FILE = "assertions.json";

/** The name of the metrics file inside a run directory. */
export const METRICS_FILE = "metrics.json";

/**
 * One observation of a judge, with the events that show it (design FR-E-6).
 */
export interface JudgeFinding {
  /** What the judge observed, in one sentence. */
  readonly finding: string;
  /** The sequence numbers of the events that show the observation. */
  readonly seqs: readonly number[];
}

/**
 * The result of judging one run (design FR-E-6, S-11).
 *
 * The score is an integer on the rubric's scale. Every finding cites event
 * sequence numbers of the run's trajectory, so a reader can check the
 * observation against the recorded events. The score is uncalibrated until
 * V-15, so nothing may treat it as a fact about the runtime yet.
 */
export interface JudgeResult {
  /** The version of the judge result format. */
  readonly version: number;
  /** The identifier of the run the judge read. */
  readonly runId: string;
  /** The name of the rubric the judge applied. */
  readonly rubric: string;
  /** The score on the rubric's scale. */
  readonly score: number;
  /** The observations that support the score. */
  readonly findings: readonly JudgeFinding[];
}

/**
 * The report of one run.
 */
export interface EvalReport {
  /** The version of the report format. */
  readonly version: number;
  /** The identifier of the run. */
  readonly runId: string;
  /** The manifest of the run, when the recording has one. */
  readonly manifest: EvalManifest | null;
  /** What the verification command did, when the run has one. */
  readonly verify: VerifyEvidence | null;
  /** What the assertions found. */
  readonly assertions: AssertionSummary;
  /** The metrics of the run. */
  readonly metrics: EvalMetrics;
  /**
   * The judge result merged by `eval judge --check`, when the run has been
   * judged. The field is optional, so a report written before S-11 and one
   * written without a judge stay readable at version 1.
   */
  readonly judge?: JudgeResult;
}

/**
 * Whether a value is a plain record.
 *
 * @param value - The value to check.
 * @returns Whether it is an object that is not an array or null.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Builds the report of a run.
 *
 * @param runId - The identifier of the run.
 * @param trajectory - The typed trajectory of the run.
 * @returns The versioned report with its assertions and metrics.
 */
export function buildReport(
  runId: string,
  trajectory: EvalTrajectory,
): EvalReport {
  const metrics = computeMetrics(trajectory);
  return {
    version: REPORT_VERSION,
    runId,
    manifest: trajectory.manifest,
    verify: trajectory.verify,
    assertions: summarizeAssertions(evaluateAssertions(trajectory, metrics)),
    metrics,
  };
}

/**
 * Writes a value as formatted JSON.
 *
 * @param file - The file to write.
 * @param value - The value to write.
 */
function writeJson(file: string, value: unknown): void {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Writes the report and the two files the design lists next to it.
 *
 * @param directory - The run directory.
 * @param report - The report to write.
 */
export function writeReport(directory: string, report: EvalReport): void {
  writeJson(path.join(directory, REPORT_FILE), report);
  writeJson(path.join(directory, ASSERTIONS_FILE), {
    version: report.version,
    ...report.assertions,
  });
  writeJson(path.join(directory, METRICS_FILE), report.metrics);
}

/**
 * Reads a report written by {@link writeReport}.
 *
 * @param file - The file to read.
 * @returns The report that was read.
 * @throws Error when the file is not readable, is not a report, or carries a
 *   version this build does not read.
 */
export function readReport(file: string): EvalReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf-8"));
  } catch {
    throw new Error(`The report ${file} cannot be read.`);
  }
  if (!isRecord(parsed) || typeof parsed.version !== "number") {
    throw new Error(`The file ${file} is not an evaluation report.`);
  }
  if (parsed.version !== REPORT_VERSION) {
    throw new Error(
      `The report version ${parsed.version} is not supported; this build reads version ${REPORT_VERSION}.`,
    );
  }
  return parsed as unknown as EvalReport;
}
