import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TRUNCATED_MARKER, type EventRecord } from "../runtime/events.js";
import {
  JUDGE_INSTRUCTIONS_FILE,
  JUDGE_VERSION,
  loadJudge,
  MAX_EVENT_DATA_CHARS,
  MAX_SCORE,
  mergeJudge,
  MIN_SCORE,
  RENDERED_TRAJECTORY_FILE,
  RUBRIC_FILE,
  renderTrajectory,
  buildJudgeInstructions,
  validateJudge,
  writeJudgeResult,
  writeJudgingMaterial,
} from "./judge.js";
import {
  buildReport,
  readReport,
  REPORT_FILE,
  writeReport,
  type EvalReport,
} from "./report.js";

/** The moment the synthetic events start. */
const BASE = Date.parse("2026-01-01T00:00:00.000Z");

/**
 * Builds the events of a small run.
 *
 * @returns Four events, the first of which names no agent.
 */
function events(): EventRecord[] {
  return [
    {
      seq: 1,
      ts: new Date(BASE).toISOString(),
      type: "session.created",
      data: { workspace: "<workspace>" },
    },
    {
      seq: 2,
      ts: new Date(BASE + 1000).toISOString(),
      type: "agent.spawned",
      agent: "/root",
      data: { kind: "codex" },
    },
    {
      seq: 3,
      ts: new Date(BASE + 2000).toISOString(),
      type: "runtime.tool_called",
      agent: "/root",
      data: { tool: "spawn_agent", arguments: {} },
    },
    {
      seq: 4,
      ts: new Date(BASE + 3000).toISOString(),
      type: "agent.turn_ended",
      agent: "/root",
      data: { status: "completed" },
    },
  ];
}

/**
 * Builds a valid judge result.
 *
 * @param overrides - Fields that replace the defaults.
 * @returns The judge result.
 */
function validJudge(overrides: Record<string, unknown> = {}): unknown {
  return {
    version: JUDGE_VERSION,
    runId: "run-1",
    rubric: "trajectory-judging",
    score: 3,
    findings: [{ finding: "The root ended its turn.", seqs: [4] }],
    ...overrides,
  };
}

/**
 * Builds the report of the small run.
 *
 * @returns The report with a passing verification.
 */
function report(): EvalReport {
  return buildReport("run-1", {
    events: events(),
    manifest: null,
    verify: { passed: true, timedOut: false, exitCode: 0 },
  });
}

describe("the rendered trajectory", () => {
  it("shows every event under its sequence number", () => {
    const rendered = renderTrajectory("run-1", events());
    expect(rendered).toContain("# Rendered trajectory of run run-1");
    expect(rendered).toContain("has 4 events");
    expect(rendered).toContain("numbered #1 to #4");
    for (const event of events()) {
      expect(rendered).toContain(`### #${String(event.seq)} \`${event.type}\``);
    }
    expect(rendered).toContain("- agent: `/root`");
    expect(rendered).toContain('"tool": "spawn_agent"');
    expect(rendered).not.toContain('"agent":"/root"');
  });

  it("cuts long event data short with the marker", () => {
    const long: EventRecord = {
      seq: 1,
      ts: new Date(BASE).toISOString(),
      type: "agent.prompt.sent",
      agent: "/root",
      data: { text: "x".repeat(MAX_EVENT_DATA_CHARS + 100) },
    };
    const rendered = renderTrajectory("run-1", [long]);
    expect(rendered).toContain(TRUNCATED_MARKER);
    expect(rendered).not.toContain("x".repeat(MAX_EVENT_DATA_CHARS + 1));
  });

  it("renders a trajectory that has no events", () => {
    const rendered = renderTrajectory("run-0", []);
    expect(rendered).toContain("has 0 events");
    expect(rendered).toContain("the trajectory has no events");
  });
});

describe("the judge instructions", () => {
  it("describes the shape, the range and the check", () => {
    const instructions = buildJudgeInstructions("run-1", events());
    expect(instructions).toContain("Judge run `run-1`");
    expect(instructions).toContain("4 events");
    expect(instructions).toContain("numbered #1 to #4");
    expect(instructions).toContain('"version": 1');
    expect(instructions).toContain('"runId": "run-1"');
    expect(instructions).toContain('"score"');
    expect(instructions).toContain('"findings"');
    expect(instructions).toContain(
      `from ${String(MIN_SCORE)} to ${String(MAX_SCORE)}`,
    );
    expect(instructions).toContain("wagvobot eval judge run-1 --check");
    expect(instructions).toContain("V-15");
  });

  it("says so when the trajectory has no events", () => {
    expect(buildJudgeInstructions("run-0", [])).toContain(
      "the trajectory has no events",
    );
  });
});

describe("the judging material", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-judge-"));
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it("writes the rendered trajectory, the rubric and the instructions", () => {
    const rubricSource = path.join(directory, "rubric-source.md");
    const rubricText = "# Rubric\n\nAn anchor.\n";
    writeFileSync(rubricSource, rubricText);
    const runDirectory = path.join(directory, "run-1");
    mkdirSync(runDirectory);
    const files = writeJudgingMaterial(
      runDirectory,
      "run-1",
      events(),
      rubricSource,
    );
    expect(files.rendered).toBe(
      path.join(runDirectory, RENDERED_TRAJECTORY_FILE),
    );
    expect(files.rubric).toBe(path.join(runDirectory, RUBRIC_FILE));
    expect(files.instructions).toBe(
      path.join(runDirectory, JUDGE_INSTRUCTIONS_FILE),
    );
    expect(readFileSync(files.rendered, "utf-8")).toBe(
      renderTrajectory("run-1", events()),
    );
    expect(readFileSync(files.rubric, "utf-8")).toBe(rubricText);
    expect(readFileSync(files.instructions, "utf-8")).toBe(
      buildJudgeInstructions("run-1", events()),
    );
  });

  it("names a rubric it cannot read", () => {
    expect(() =>
      writeJudgingMaterial(
        directory,
        "run-1",
        events(),
        path.join(directory, "missing.md"),
      ),
    ).toThrow(/rubric .* cannot be read/);
  });
});

describe("the judge result", () => {
  it("accepts a valid result", () => {
    expect(validateJudge(validJudge(), "run-1", events())).toEqual({
      version: JUDGE_VERSION,
      runId: "run-1",
      rubric: "trajectory-judging",
      score: 3,
      findings: [{ finding: "The root ended its turn.", seqs: [4] }],
    });
  });

  it("refuses a value that is not an object", () => {
    expect(() => validateJudge([], "run-1", events())).toThrow(
      /is not an object/,
    );
  });

  it("refuses an unsupported version", () => {
    expect(() =>
      validateJudge(validJudge({ version: 99 }), "run-1", events()),
    ).toThrow(/version 99; this build reads version 1/);
  });

  it("refuses a result from another run", () => {
    expect(() =>
      validateJudge(validJudge({ runId: "run-2" }), "run-1", events()),
    ).toThrow(/belongs to run "run-2", not "run-1"/);
  });

  it("refuses a missing rubric", () => {
    expect(() =>
      validateJudge(validJudge({ rubric: "" }), "run-1", events()),
    ).toThrow(/non-empty "rubric"/);
  });

  it("refuses a score outside the scale", () => {
    for (const score of [0, 6, 1.5, "3"]) {
      expect(() =>
        validateJudge(validJudge({ score }), "run-1", events()),
      ).toThrow(/integer "score" from 1 to 5/);
    }
  });

  it("refuses missing findings", () => {
    expect(() =>
      validateJudge(validJudge({ findings: undefined }), "run-1", events()),
    ).toThrow(/"findings" array/);
  });

  it("refuses a finding that is not an object", () => {
    expect(() =>
      validateJudge(validJudge({ findings: [null] }), "run-1", events()),
    ).toThrow(/finding 1 is not an object/);
  });

  it("refuses a finding without a sentence", () => {
    expect(() =>
      validateJudge(
        validJudge({ findings: [{ finding: "", seqs: [1] }] }),
        "run-1",
        events(),
      ),
    ).toThrow(/finding 1 needs a non-empty "finding"/);
  });

  it("refuses a finding without citations", () => {
    expect(() =>
      validateJudge(
        validJudge({ findings: [{ finding: "A fact.", seqs: [] }] }),
        "run-1",
        events(),
      ),
    ).toThrow(/finding 1 needs a non-empty "seqs" array/);
  });

  it("refuses a citation that is not an event number", () => {
    expect(() =>
      validateJudge(
        validJudge({ findings: [{ finding: "A fact.", seqs: ["one"] }] }),
        "run-1",
        events(),
      ),
    ).toThrow(/"one", which is not an event sequence number/);
  });

  it("refuses a citation the trajectory does not have, naming it", () => {
    expect(() =>
      validateJudge(
        validJudge({ findings: [{ finding: "A fact.", seqs: [4, 99] }] }),
        "run-1",
        events(),
      ),
    ).toThrow(
      /cites event sequence 99, which is not in the trajectory of run "run-1"/,
    );
  });

  it("refuses a citation that repeats", () => {
    expect(() =>
      validateJudge(
        validJudge({ findings: [{ finding: "A fact.", seqs: [4, 4] }] }),
        "run-1",
        events(),
      ),
    ).toThrow(/cites event sequence 4 twice/);
  });
});

describe("loading a judge file", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-judge-file-"));
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it("reads and validates a file", () => {
    const file = path.join(directory, "judge.json");
    writeFileSync(file, JSON.stringify(validJudge()));
    expect(loadJudge(file, "run-1", events()).score).toBe(3);
  });

  it("names a file it cannot read", () => {
    expect(() =>
      loadJudge(path.join(directory, "missing.json"), "run-1", events()),
    ).toThrow(/judge file .* cannot be read/);
    const broken = path.join(directory, "broken.json");
    writeFileSync(broken, "{");
    expect(() => loadJudge(broken, "run-1", events())).toThrow(
      /cannot be read/,
    );
  });
});

describe("merging a judge result into the report", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-judge-merge-"));
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it("keeps the report fields and adds the judge result", () => {
    const original = report();
    const judge = validateJudge(validJudge(), "run-1", events());
    const merged = mergeJudge(original, judge);
    expect(merged.runId).toBe("run-1");
    expect(merged.verify).toEqual(original.verify);
    expect(merged.assertions).toEqual(original.assertions);
    expect(merged.metrics).toEqual(original.metrics);
    expect(merged.judge).toEqual(judge);
  });

  it("writes the merged report and repeats the same bytes", () => {
    const file = path.join(directory, REPORT_FILE);
    writeReport(directory, report());
    const judge = validateJudge(validJudge(), "run-1", events());
    const merged = writeJudgeResult(file, judge);
    const first = readFileSync(file, "utf-8");
    writeJudgeResult(file, judge);
    expect(readFileSync(file, "utf-8")).toBe(first);
    expect(readReport(file)).toEqual(merged);
    expect(readReport(file).judge?.score).toBe(3);
  });

  it("names a report it cannot read", () => {
    expect(() =>
      writeJudgeResult(
        path.join(directory, "missing.json"),
        validateJudge(validJudge(), "run-1", events()),
      ),
    ).toThrow(/cannot be read/);
  });
});
