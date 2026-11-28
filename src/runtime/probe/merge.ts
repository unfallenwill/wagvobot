/**
 * The merge of the reports of several probe runs.
 *
 * The matrix is the account of what is known, not a snapshot of the last run.
 * A run that observed less must not overwrite a run that observed more: for
 * every capability the merged finding carries the strongest observation any
 * run made, and it names the run the evidence came from.
 *
 * @file The merge of the reports of several probe runs.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  OBSERVATION_STRENGTH,
  PROBE_CAPABILITIES,
  VERDICT_BY_OBSERVATION,
  type CapabilityFinding,
  type ProbeCapability,
  type ProbeObservation,
  type ProbeReport,
} from "./types.js";

/**
 * One report and the run it came from.
 */
export interface ReportEntry {
  /** The name of the run, as the reader should see it. */
  readonly run: string;
  /** The report of the run. */
  readonly report: ProbeReport;
}

/**
 * The observation of a finding, when it can be trusted.
 *
 * A report that was made before the findings carried an observation is read
 * from its verdict. Its "untested" is not evidence of anything: the older
 * logic could have missed an observation, which is exactly what happened with
 * the first run of V-1. A "supported" or an "unsupported" of an older run is
 * a genuine observation and is kept.
 *
 * @param finding - The finding to read.
 * @returns The observation, or null when the finding does not carry one.
 */
export function observationOf(
  finding: CapabilityFinding,
): ProbeObservation | null {
  if (finding.observation) return finding.observation;
  if (finding.verdict === "supported") return "positive";
  if (finding.verdict === "unsupported") return "negative";
  return null;
}

/**
 * Reads a report from a file.
 *
 * @param file - The file to read.
 * @returns The report, or null when the file cannot be read.
 */
export function readReportFile(file: string): ProbeReport | null {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf-8")) as ProbeReport;
    return parsed && typeof parsed.kind === "string" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Reads the reports of the runs that are on disk.
 *
 * @param files - The files to read.
 * @returns The reports, with the name of the run they came from.
 */
export function readReports(files: readonly string[]): ReportEntry[] {
  const entries: ReportEntry[] = [];
  for (const file of files) {
    const report = readReportFile(file);
    if (!report) continue;
    entries.push({ run: path.basename(file, ".json"), report });
  }
  return entries;
}

/**
 * The finding of one capability after the merge.
 */
export interface MergedFinding extends CapabilityFinding {
  /** The run the evidence came from. */
  readonly run: string;
  /** The runs whose observation was different, and what they saw. */
  readonly others: readonly { run: string; evidence: string }[];
}

/**
 * Merges the reports of several runs.
 *
 * For every capability the merged finding carries the strongest observation
 * any run made; the runs that observed something different are named, so that
 * a reader sees where the runs disagree.
 *
 * @param entries - The reports, with the name of the run they came from.
 * @returns The merged report.
 */
export function mergeProbeReports(entries: readonly ReportEntry[]): {
  readonly report: ProbeReport;
  readonly findings: readonly MergedFinding[];
} {
  const findings = PROBE_CAPABILITIES.map((capability) =>
    mergeCapability(capability, entries),
  );
  const latest = entries.at(-1)?.report;
  const report: ProbeReport = {
    kind: latest?.kind ?? "codex",
    ...(latest?.version ? { version: latest.version } : {}),
    signedIn: entries.some((entry) => entry.report.signedIn),
    probedAt: latest?.probedAt ?? new Date().toISOString(),
    outcome: latest?.outcome ?? "ok",
    findings,
    notes: [...new Set(entries.flatMap((entry) => entry.report.notes))],
  };
  return { report, findings };
}

/**
 * Merges the findings of one capability.
 *
 * @param capability - The capability to merge.
 * @param entries - The reports, with the name of the run they came from.
 * @returns The merged finding.
 */
function mergeCapability(
  capability: ProbeCapability,
  entries: readonly ReportEntry[],
): MergedFinding {
  const seen = entries
    .map((entry) => ({
      run: entry.run,
      finding: entry.report.findings.find(
        (item) => item.capability === capability,
      ),
    }))
    .filter((item) => item.finding !== undefined)
    .map((item) => ({
      run: item.run,
      finding: item.finding as CapabilityFinding,
      observation: observationOf(item.finding as CapabilityFinding),
    }))
    .filter((item) => item.observation !== null);
  if (seen.length === 0) {
    return {
      capability,
      observation: "none",
      verdict: "untested",
      method: "The probe did not reach this capability.",
      evidence: "No run of the probe reached this capability.",
      details: {},
      run: "none",
      others: [],
    };
  }
  const strongest = Math.max(
    ...seen.map(
      (item) => OBSERVATION_STRENGTH[item.observation as ProbeObservation],
    ),
  );
  const winners = seen.filter(
    (item) =>
      OBSERVATION_STRENGTH[item.observation as ProbeObservation] === strongest,
  );
  const winner = winners.at(-1) as (typeof winners)[number];
  const others = seen
    .filter((item) => item !== winner)
    .filter(
      (item) =>
        OBSERVATION_STRENGTH[item.observation as ProbeObservation] !==
        strongest,
    )
    .map((item) => ({ run: item.run, evidence: item.finding.evidence }));
  const evidence =
    others.length === 0
      ? `${winner.run}: ${winner.finding.evidence}`
      : `${winner.run}: ${winner.finding.evidence} — ${others
          .map((item) => `${item.run}: ${item.evidence}`)
          .join(" — ")}`;
  return {
    capability,
    observation: winner.observation as ProbeObservation,
    verdict: VERDICT_BY_OBSERVATION[winner.observation as ProbeObservation],
    method: winner.finding.method,
    evidence,
    details: winner.finding.details,
    run: winner.run,
    others,
  };
}
