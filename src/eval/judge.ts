/**
 * The judge material and the judge result of one evaluation run (design
 * FR-E-6, S-11).
 *
 * The judge is an interface: it reads a rendered trajectory and a rubric, and
 * gives a structured score whose findings cite event sequence numbers. The
 * first implementation runs in a Claude Code session. The evaluation tool
 * prepares three files in the run directory, so a person or a model can judge
 * without opening the raw JSON Lines:
 *
 * - `trajectory.rendered.md`: the events, each under its `#seq`;
 * - `rubric.md`: the rubric, copied verbatim;
 * - `judge.instructions.md`: the shape of `judge.json`, with the run's event
 *   range and an example.
 *
 * The judge writes `judge.json`. `eval judge --check` validates it, rejects a
 * citation of an event the trajectory does not have, and merges the accepted
 * result into `report.json`. The score is uncalibrated until V-15, so it is
 * recorded but is not evidence about the runtime.
 *
 * @file The judge material and result of an evaluation run.
 */
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { TRUNCATED_MARKER, type EventRecord } from "../runtime/events.js";
import {
  readReport,
  type EvalReport,
  type JudgeFinding,
  type JudgeResult,
} from "./report.js";

/** The name of the rendered trajectory inside a run directory. */
export const RENDERED_TRAJECTORY_FILE = "trajectory.rendered.md";

/** The name of the rubric copy inside a run directory. */
export const RUBRIC_FILE = "rubric.md";

/** The name of the judge instructions inside a run directory. */
export const JUDGE_INSTRUCTIONS_FILE = "judge.instructions.md";

/** The name of the judge result inside a run directory. */
export const JUDGE_FILE = "judge.json";

/** The version of the judge result format. */
export const JUDGE_VERSION = 1;

/** The lowest score a rubric of this build accepts. */
export const MIN_SCORE = 1;

/** The highest score a rubric of this build accepts. */
export const MAX_SCORE = 5;

/**
 * How much of one event's data the rendered trajectory shows.
 *
 * A run can carry long prompts or model output. The rendered file is meant to
 * be read whole, so each event keeps at most this many characters of its data
 * and says when it was cut short.
 */
export const MAX_EVENT_DATA_CHARS = 2000;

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
 * Reads a non-empty string.
 *
 * @param value - The value to read.
 * @returns The text, or null when the value is not a non-empty string.
 */
function nonEmptyText(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Renders the data of one event, cut short when it is long.
 *
 * @param event - The event to render.
 * @returns The formatted data, with the truncation marker when it was cut.
 */
function renderEventData(event: EventRecord): string {
  const json = JSON.stringify(event.data, null, 2);
  return json.length <= MAX_EVENT_DATA_CHARS
    ? json
    : `${json.slice(0, MAX_EVENT_DATA_CHARS)}${TRUNCATED_MARKER}`;
}

/**
 * Renders one event as a Markdown section.
 *
 * @param event - The event to render.
 * @returns The section for the event, with its sequence number in the title.
 */
function renderEvent(event: EventRecord): string {
  const lines = [
    `### #${String(event.seq)} \`${event.type}\``,
    "",
    `- time: \`${event.ts}\``,
  ];
  if (event.agent !== undefined) lines.push(`- agent: \`${event.agent}\``);
  lines.push("- data:", "", "```json", renderEventData(event), "```", "");
  return lines.join("\n");
}

/**
 * Describes the range of event sequence numbers of a run.
 *
 * @param events - The events of the run.
 * @returns The range, or a sentence saying the trajectory is empty.
 */
function eventRange(events: readonly EventRecord[]): string {
  const first = events[0];
  const last = events.at(-1);
  return first === undefined || last === undefined
    ? "the trajectory has no events"
    : `#${String(first.seq)} to #${String(last.seq)}`;
}

/**
 * Renders a trajectory as a Markdown document a person or a model can read.
 *
 * Every event appears under its own `#seq`, which is the number a judge cites
 * in `judge.json`. The document is built from the events alone; it never
 * reads the raw JSON Lines.
 *
 * @param runId - The run the trajectory belongs to.
 * @param events - The events of the run, in order.
 * @returns The complete Markdown document.
 */
export function renderTrajectory(
  runId: string,
  events: readonly EventRecord[],
): string {
  const header = `# Rendered trajectory of run ${runId}

This file was rendered by \`wagvobot eval judge\` from the run's
\`trajectory.jsonl\`. Every event carries its \`#seq\`; \`judge.json\` cites
those numbers. The trajectory has ${String(events.length)} events,
numbered ${eventRange(events)}.

`;
  return header + events.map(renderEvent).join("\n");
}

/**
 * Writes the instructions for the shape of `judge.json`.
 *
 * This text is meant to be read by the judge, which is why it describes the
 * file and the check it will face: the design puts the judge behind an
 * interface and lets the evaluation tool say what it accepts (FR-E-6).
 *
 * @param runId - The run the instructions are for.
 * @param events - The events of the run, for the valid sequence range.
 * @returns The complete Markdown document.
 */
export function buildJudgeInstructions(
  runId: string,
  events: readonly EventRecord[],
): string {
  return `# How to write judge.json

Judge run \`${runId}\` from \`trajectory.rendered.md\` and \`rubric.md\`, then
write \`judge.json\` next to them. The trajectory has ${String(events.length)} events,
numbered ${eventRange(events)}. Do not include tokens, secrets or
machine paths.

## Shape

\`\`\`json
{
  "version": ${String(JUDGE_VERSION)},
  "runId": "${runId}",
  "rubric": "trajectory-judging",
  "score": 3,
  "findings": [
    {
      "finding": "One sentence about what the events show.",
      "seqs": [1, 2]
    }
  ]
}
\`\`\`

- \`version\`: always ${String(JUDGE_VERSION)}.
- \`runId\`: must be \`${runId}\`.
- \`rubric\`: the name of the rubric you applied.
- \`score\`: an integer from ${String(MIN_SCORE)} to ${String(MAX_SCORE)}, using
  the anchors in \`rubric.md\`.
- \`findings\`: at least one observation that supports the score. Each finding
  has one sentence and at least one event sequence number. A cited number must
  be one of the trajectory's events (${eventRange(events)}). Cite what the
  rendered trajectory shows; a finding without a citation cannot be checked.

## Check and merge

Run:

\`\`\`bash
wagvobot eval judge ${runId} --check
\`\`\`

The check rejects a malformed file and names the first citation that the
trajectory does not have. When it accepts the file, it merges the result into
\`report.json\` under \`judge\` and leaves the other report fields alone.

## Calibration

The score is not calibrated until V-15. Record it, but do not use it as a
finding about runtime behaviour.
`;
}

/**
 * Writes the three files a judge reads into the run directory.
 *
 * The rubric is copied byte for byte, so the file the judge reads is the file
 * the repository holds.
 *
 * @param directory - The run directory.
 * @param runId - The run the material is for.
 * @param events - The events of the run, in order.
 * @param rubricFile - The rubric to copy into the run directory.
 * @returns The paths of the rendered trajectory, the rubric and the
 *   instructions, in that order.
 * @throws Error when the rubric cannot be read.
 */
export function writeJudgingMaterial(
  directory: string,
  runId: string,
  events: readonly EventRecord[],
  rubricFile: string,
): { rendered: string; rubric: string; instructions: string } {
  const rendered = path.join(directory, RENDERED_TRAJECTORY_FILE);
  const rubric = path.join(directory, RUBRIC_FILE);
  const instructions = path.join(directory, JUDGE_INSTRUCTIONS_FILE);
  writeFileSync(rendered, renderTrajectory(runId, events));
  try {
    copyFileSync(rubricFile, rubric);
  } catch {
    throw new Error(`The rubric ${rubricFile} cannot be read.`);
  }
  writeFileSync(instructions, buildJudgeInstructions(runId, events));
  return { rendered, rubric, instructions };
}

/**
 * Validates one finding of a judge result.
 *
 * @param value - The finding to validate.
 * @param index - Its position in the findings array, for the error message.
 * @param known - The event sequence numbers the trajectory has.
 * @param runId - The run the finding is about, for the error message.
 * @returns The validated finding.
 * @throws Error when the finding is malformed or cites an unknown event.
 */
function validateFinding(
  value: unknown,
  index: number,
  known: ReadonlySet<number>,
  runId: string,
): JudgeFinding {
  const label = `finding ${String(index + 1)}`;
  if (!isRecord(value)) {
    throw new Error(`judge.json ${label} is not an object.`);
  }
  const finding = nonEmptyText(value.finding);
  if (finding === null) {
    throw new Error(`judge.json ${label} needs a non-empty "finding".`);
  }
  if (!Array.isArray(value.seqs) || value.seqs.length === 0) {
    throw new Error(`judge.json ${label} needs a non-empty "seqs" array.`);
  }
  const seqs: number[] = [];
  for (const seq of value.seqs as readonly unknown[]) {
    if (typeof seq !== "number" || !Number.isInteger(seq)) {
      throw new Error(
        `judge.json ${label} cites "${String(seq)}", which is not an event sequence number.`,
      );
    }
    if (!known.has(seq)) {
      throw new Error(
        `judge.json ${label} cites event sequence ${seq}, which is not in the trajectory of run "${runId}".`,
      );
    }
    if (seqs.includes(seq)) {
      throw new Error(`judge.json ${label} cites event sequence ${seq} twice.`);
    }
    seqs.push(seq);
  }
  return { finding, seqs };
}

/**
 * Validates a parsed `judge.json` against one run's trajectory.
 *
 * @param value - The parsed value to validate.
 * @param runId - The run the judge is for.
 * @param events - The events of the run, whose sequence numbers may be cited.
 * @returns The validated judge result.
 * @throws Error when the shape is wrong or a cited event does not exist.
 */
export function validateJudge(
  value: unknown,
  runId: string,
  events: readonly EventRecord[],
): JudgeResult {
  if (!isRecord(value)) {
    throw new Error("judge.json is not an object.");
  }
  if (value.version !== JUDGE_VERSION) {
    throw new Error(
      `judge.json has version ${String(value.version)}; this build reads version ${String(JUDGE_VERSION)}.`,
    );
  }
  if (value.runId !== runId) {
    throw new Error(
      `judge.json belongs to run "${String(value.runId)}", not "${runId}".`,
    );
  }
  const rubric = nonEmptyText(value.rubric);
  if (rubric === null) {
    throw new Error('judge.json needs a non-empty "rubric".');
  }
  const score = value.score;
  if (
    typeof score !== "number" ||
    !Number.isInteger(score) ||
    score < MIN_SCORE ||
    score > MAX_SCORE
  ) {
    throw new Error(
      `judge.json needs an integer "score" from ${String(MIN_SCORE)} to ${String(MAX_SCORE)}.`,
    );
  }
  if (!Array.isArray(value.findings)) {
    throw new Error('judge.json needs a "findings" array.');
  }
  const known = new Set(events.map((event) => event.seq));
  const findings = (value.findings as readonly unknown[]).map((entry, index) =>
    validateFinding(entry, index, known, runId),
  );
  return { version: JUDGE_VERSION, runId, rubric, score, findings };
}

/**
 * Reads and validates a `judge.json` file.
 *
 * @param file - The file to read.
 * @param runId - The run the judge is for.
 * @param events - The events of the run, whose sequence numbers may be cited.
 * @returns The validated judge result.
 * @throws Error when the file cannot be read or does not validate.
 */
export function loadJudge(
  file: string,
  runId: string,
  events: readonly EventRecord[],
): JudgeResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf-8"));
  } catch {
    throw new Error(`The judge file ${file} cannot be read.`);
  }
  return validateJudge(parsed, runId, events);
}

/**
 * Adds an accepted judge result to a report, leaving the other fields alone.
 *
 * @param report - The report to add the result to.
 * @param judge - The validated judge result.
 * @returns A report with the judge result under `judge`.
 */
export function mergeJudge(report: EvalReport, judge: JudgeResult): EvalReport {
  return { ...report, judge };
}

/**
 * Reads a report, merges a judge result into it and writes it back.
 *
 * Running it again with the same result writes the same bytes, so the merge
 * is idempotent.
 *
 * @param reportFile - The report file to update.
 * @param judge - The validated judge result.
 * @returns The report as it was written.
 * @throws Error when the report cannot be read.
 */
export function writeJudgeResult(
  reportFile: string,
  judge: JudgeResult,
): EvalReport {
  const merged = mergeJudge(readReport(reportFile), judge);
  writeFileSync(reportFile, `${JSON.stringify(merged, null, 2)}\n`);
  return merged;
}
