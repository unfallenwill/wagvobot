#!/usr/bin/env node
/**
 * WagvoBot command line interface.
 *
 *   wagvobot daemon   start the MCP server as a background daemon and return
 *   wagvobot status   show the PID, endpoint and log file of the daemon
 *   wagvobot stop     stop the daemon and release the port
 *   wagvobot serve    run the MCP server in the foreground
 *   wagvobot agents   list the agent kinds and whether they are installed
 *   wagvobot agent-bridge   serve the collaboration tools over stdio to the runtime
 *   wagvobot sessions   list the sessions and their states
 *   wagvobot probe    probe the capabilities of one agent kind
 *   wagvobot matrix   write the capability matrix from the probe results
 *
 * The CLI works without a global installation: from the project directory use
 * `node dist/cli.js daemon` (after `npm run build`) or `npm run daemon`.
 *
 * @file The command line interface of the wagvobot MCP server.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { startHttpServer, startStdioServer } from "./main.js";
import { startDaemon, statusDaemon, stopDaemon } from "./daemon.js";
import { AGENT_PATH } from "./server/agent-server.js";
import { driverNamed } from "./eval/drivers.js";
import {
  REPLAY_LIMITS,
  readReplayFixture,
  replayRecording,
} from "./eval/replay.js";
import { EVAL_HOST, runEval } from "./eval/runner.js";
import { compareReports, formatComparison } from "./eval/compare.js";
import {
  JUDGE_FILE,
  loadJudge,
  writeJudgeResult,
  writeJudgingMaterial,
} from "./eval/judge.js";
import { readReport, REPORT_FILE, type EvalReport } from "./eval/report.js";
import { writeTimeline } from "./eval/timeline.js";
import type { RuntimeState } from "./runtime/state.js";
import type { EventRecord } from "./runtime/events.js";
import { createRegistry, type AgentRegistry } from "./runtime/acp/registry.js";
import { createProbeCache, readProbeCache } from "./runtime/probe/cache.js";
import { mergeProbeReports, readReports } from "./runtime/probe/merge.js";
import {
  RECORDED_VERSIONS,
  renderCapabilityMatrix,
  type RecordedAgent,
} from "./runtime/probe/matrix.js";
import { runProbe } from "./runtime/probe/run.js";
import { runAgentBridge } from "./server/agent-bridge.js";
import { SessionManager } from "./runtime/session.js";
import {
  isEntryModule,
  projectRoot,
  resolveConfig,
  type ConfigOverrides,
  type WagvobotConfig,
} from "./config.js";

const HELP = `WagvoBot — agent-team runtime and MCP App

Usage:
  wagvobot daemon [options]     Start the MCP server as a background daemon and return.
  wagvobot status [options]     Show the daemon status (pid, endpoint, log file).
  wagvobot stop [options]       Stop the running daemon and release the port.
  wagvobot serve [options]      Run the MCP server in the foreground (Ctrl+C to stop).
  wagvobot agents [options]     List the agent kinds and whether they are installed.
  wagvobot probe <kind>        Probe the capabilities of one agent kind and print the JSON result.
  wagvobot matrix               Write docs/capability-matrix.md from the probe results.
  wagvobot agent-bridge         Serve the collaboration tools over stdio, for the agents
                                that only speak a stdio MCP server.
  wagvobot sessions             List the sessions and their states.
  wagvobot eval run [options]   Run an evaluation task, unattended, and leave evidence.
  wagvobot eval replay <file>   Replay a recorded trajectory without an agent.
  wagvobot eval report <runId>  Print the report an evaluation run left behind.
  wagvobot eval compare <runA> <runB>  Show what changed between two runs.
  wagvobot eval timeline <runId>       Write timeline.html into the run directory.
  wagvobot eval judge <runId> --rubric <file>  Prepare the trajectory, rubric and judge instructions.
  wagvobot eval judge <runId> --check          Validate judge.json and merge it into report.json.

Evaluation options (eval run):
  --task <name>        The task to run, from src/eval/tasks      (required)
  --repeat <count>     How often the task is run                 (default 3)
  --parallel <count>   How many runs go at once                  (default 1)
  --out <dir>          Where the evidence is written             (default <config>/eval)
  --driver <name>      codex, scripted or fake-agent             (default codex)
  --profile <file>     An experiment profile to load              (default: the config directory)
  --tasks <dir>        The directory that holds the tasks        (default src/eval/tasks)

Evaluation options (eval report):
  <runId>              The run to read, a directory under the output root
  --out <dir>          The output root the run is under           (default <config>/eval)
  --json               Print the report as JSON rather than as a summary

Evaluation options (eval compare):
  <runA> <runB>        The two runs to compare, directories under the output root
  --out <dir>          The output root the runs are under         (default <config>/eval)

Evaluation options (eval timeline):
  <runId>              The run whose trajectory is rendered, under the output root
  --out <dir>          The output root the run is under           (default <config>/eval)

Evaluation options (eval judge):
  <runId>              The run to judge, a directory under the output root
  --rubric <file>      Copy the rubric and write the judging material (preparation)
  --check              Validate judge.json and merge it into report.json
  --out <dir>          The output root the run is under           (default <config>/eval)

Options:
  --host <host>        Interface to bind to            (default 127.0.0.1, env WAGVOBOT_HOST)
  --port <port>        TCP port                        (default 3001, env WAGVOBOT_PORT)
  --path <path>        HTTP path of the MCP endpoint   (default /mcp, env WAGVOBOT_PATH)
  --config <dir>      Configuration directory         (default ~/.wagvobot, env WAGVOBOT_CONFIG_DIR)
  --stdio              serve over stdio instead of HTTP (serve only)
  --probe <kind>       probe the capabilities of a kind (agents only)
  -h, --help           show this help
  -v, --version        show the version
`;

/** The command word, its arguments and the flags of one command line. */
export interface ParsedArgs {
  command: string;
  args: string[];
  flags: Record<string, string | boolean>;
}

/**
 * Parses the command line arguments.
 *
 * Understands `--flag value`, `--flag=value`, `-h`, `-v` and one leading
 * positional argument, which is the command.
 *
 * @param argv - The arguments, without the executable and the script path.
 * @returns The command and the flags it was called with.
 */
export function parseArgs(argv: string[]): ParsedArgs {
  const flags: Record<string, string | boolean> = {};
  const positional: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token.startsWith("--")) {
      const body = token.slice(2);
      const equals = body.indexOf("=");
      if (equals !== -1) {
        flags[body.slice(0, equals)] = body.slice(equals + 1);
        continue;
      }
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith("-")) {
        flags[body] = next;
        index += 1;
      } else {
        flags[body] = true;
      }
      continue;
    }
    if (token === "-h") {
      flags.help = true;
      continue;
    }
    if (token === "-v") {
      flags.version = true;
      continue;
    }
    positional.push(token);
  }

  return { command: positional[0] ?? "", args: positional, flags };
}

/**
 * Reads the version from the package manifest.
 *
 * @returns The version of the package, or "0.0.0" when it cannot be read.
 */
export function readVersion(): string {
  try {
    const manifest = JSON.parse(
      readFileSync(path.join(projectRoot(), "package.json"), "utf-8"),
    ) as {
      version?: string;
    };
    return manifest.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/**
 * Maps the parsed flags onto the configuration overrides.
 *
 * @param flags - The flags of the command line.
 * @returns The overrides the flags ask for; flags that are not a value are
 *   left out.
 */
export function toOverrides(
  flags: Record<string, string | boolean>,
): ConfigOverrides {
  const overrides: ConfigOverrides = {};
  if (typeof flags.host === "string") overrides.host = flags.host;
  if (typeof flags.port === "string") overrides.port = flags.port;
  if (typeof flags.path === "string") overrides.path = flags.path;
  if (typeof flags["config"] === "string")
    overrides.configDir = flags["config"];
  return overrides;
}

/**
 * Prints the version or the help text, when the command line asks for one.
 *
 * @param command - The command word of the command line.
 * @param flags - The flags of the command line.
 * @returns Whether something was printed.
 */
function handleVersionOrHelp(
  command: string,
  flags: Record<string, string | boolean>,
): boolean {
  if (flags.version === true || command === "version") {
    console.log(readVersion());
    return true;
  }
  if (flags.help === true || command === "help" || command === "") {
    console.log(HELP);
    return true;
  }
  return false;
}

/**
 * Serves the MCP server, over stdio or over HTTP.
 *
 * @param config - The configuration the server runs with.
 * @param flags - The flags of the command line.
 * @returns Nothing; the server runs until it is stopped.
 */
async function serve(
  config: WagvobotConfig,
  flags: Record<string, string | boolean>,
): Promise<void> {
  if (flags.stdio === true) {
    await startStdioServer();
    return;
  }
  await startHttpServer(config);
}

/**
 * Where the probe keeps its evidence and its scratch directories.
 *
 * @returns The directory the evidence is written into, and the directory the
 *   scratch directories are created in.
 */
function probeDirectories(): { evidence: string; scratch: string } {
  return {
    evidence:
      process.env.WAGVOBOT_PROBE_EVIDENCE_DIR ??
      path.join(os.tmpdir(), "wagvobot-probe"),
    scratch: process.env.WAGVOBOT_PROBE_SCRATCH_DIR ?? os.tmpdir(),
  };
}

/**
 * The report files the matrix is built from.
 *
 * @param flags - The flags of the command line.
 * @param evidenceDir - The directory the reports are written into.
 * @returns The files to read.
 */
function reportFiles(
  flags: Record<string, string | boolean>,
  evidenceDir: string,
): string[] {
  const named = flags.reports;
  if (typeof named === "string") {
    return named
      .split(",")
      .map((file) => file.trim())
      .filter(Boolean);
  }
  const directory = path.join(evidenceDir, "reports");
  try {
    return readdirSync(directory)
      .filter((name) => name.endsWith(".json"))
      .sort()
      .map((name) => path.join(directory, name));
  } catch {
    return [];
  }
}

/**
 * The kinds that were not probed, with what is known about them without
 * starting them.
 *
 * @param registry - The registry the agent kinds come from.
 * @returns One record per agent that was not authorised.
 */
function recordedAgents(registry: AgentRegistry): RecordedAgent[] {
  const descriptors = registry.describe(process.env);
  return descriptors
    .filter((descriptor) => descriptor.id !== "codex")
    .map((descriptor) => ({
      kind: descriptor.id,
      title: descriptor.title,
      command: descriptor.launch.argv.join(" "),
      launcherPresent: descriptor.installed,
      recordedVersion: RECORDED_VERSIONS[descriptor.id],
    }));
}

/**
 * Lists the agent kinds and what the machine says about them (FR-X-2).
 *
 * The listing never starts an agent, so it can only say whether the launch
 * command is on the PATH. For the kinds whose command is a launcher that
 * fetches the agent on its first run, that says nothing about the agent
 * itself, and the listing says so.
 *
 * With `--probe <kind>` the named kind is probed instead, and the result is
 * printed. Without it, the cached result of every kind is shown.
 *
 * @param config - The configuration the command works with.
 * @param flags - The flags of the command line.
 * @param registry - The registry the agent kinds come from.
 * @returns Nothing; the list is printed on the console.
 */
export async function listAgents(
  config: WagvobotConfig,
  flags: Record<string, string | boolean>,
  registry: AgentRegistry = createRegistry(),
): Promise<void> {
  const wanted = typeof flags.probe === "string" ? flags.probe : "";
  if (wanted) {
    await probeKind(wanted, config);
    return;
  }
  const descriptors = registry.describe(process.env);
  const cache = createProbeCache(config.configDir);
  const idWidth = Math.max(...descriptors.map((entry) => entry.id.length));
  const titleWidth = Math.max(
    ...descriptors.map((entry) => entry.title.length),
  );
  console.log("[wagvobot] agents:");
  for (const descriptor of descriptors) {
    const id = descriptor.id.padEnd(idWidth);
    const title = descriptor.title.padEnd(titleWidth);
    const state = descriptor.fetched
      ? `launcher: ${descriptor.installed ? "yes" : "no "} (the agent is fetched on the first run)`
      : `installed: ${descriptor.installed ? "yes" : "no "}`;
    const report = readProbeCache(cache, descriptor.id);
    const probed = report
      ? `probed: ${report.outcome} (${report.probedAt})`
      : "probed: never";
    console.log(`  ${id}  ${title}  ${state.padEnd(58)}  ${probed}`);
    console.log(
      `  ${" ".repeat(idWidth + titleWidth + 4)}command: ${descriptor.launch.argv.join(" ")}`,
    );
  }
  console.log(
    "[wagvobot] no agent is started by this command; the probe tells the rest.",
  );
  return;
}

/**
 * Probes one agent kind and prints the result.
 *
 * @param kind - The kind of agent to probe.
 * @param config - The configuration the command works with.
 * @param registry - The registry the agent kinds come from.
 * @returns Nothing; the report is printed on the console.
 */
export async function probeKind(
  kind: string,
  config: WagvobotConfig,
  registry: AgentRegistry = createRegistry(),
): Promise<void> {
  const adapter = registry.get(kind);
  if (!adapter) {
    throw new Error(`Unknown agent kind "${kind}".`);
  }
  const directories = probeDirectories();
  const report = await runProbe({
    kind: adapter.kind,
    adapter,
    configDir: config.configDir,
    evidenceDir: directories.evidence,
    scratchRoot: directories.scratch,
  });
  console.log(JSON.stringify(report, null, 2));
  return;
}

/**
 * Writes the capability matrix from the probe results.
 *
 * @param flags - The flags of the command line.
 * @param registry - The registry the agent kinds come from.
 * @returns Nothing; the document is written into the repository.
 */
export async function writeMatrix(
  flags: Record<string, string | boolean>,
  registry: AgentRegistry = createRegistry(),
): Promise<void> {
  const directories = probeDirectories();
  const files = reportFiles(flags, directories.evidence);
  const merged = mergeProbeReports(readReports(files));
  const report = merged.report;
  const markdown = await renderCapabilityMatrix({
    report,
    runs: [...new Set(merged.findings.map((finding) => finding.run))],
    others: recordedAgents(registry),
    probeCommand: "npm run probe -- codex",
    ...(typeof flags.note === "string" ? { note: flags.note } : {}),
  });
  const file =
    typeof flags.out === "string"
      ? path.resolve(flags.out)
      : path.join(projectRoot(), "docs", "capability-matrix.md");
  writeFileSync(file, markdown);
  console.log(`[wagvobot] capability matrix written: ${file}`);
  return;
}

/**
 * Reads an integer option of the eval command.
 *
 * @param value - The value of the flag.
 * @param fallback - The value to use when the flag is absent.
 * @param name - The name of the flag, for the error message.
 * @returns The integer the flag names.
 * @throws Error when the value is not a positive integer.
 */
function integerOption(
  value: string | boolean | undefined,
  fallback: number,
  name: string,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== "string") {
    throw new Error(`--${name} needs a value.`);
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(
      `Invalid --${name}: ${value} (expected a positive integer).`,
    );
  }
  return parsed;
}

/**
 * Waits until the HTTP server listens.
 *
 * @param server - The server to wait for.
 * @returns Nothing; the server is listening when it returns.
 */
async function waitForListening(
  server: Awaited<ReturnType<typeof startHttpServer>>,
): Promise<void> {
  if (server.listening) return;
  await new Promise<void>((resolve) => {
    server.once("listening", () => resolve());
  });
}

/**
 * Starts the loopback service of one evaluation run.
 *
 * @param runConfig - The configuration of the run.
 * @param state - The temporary state of the run.
 * @returns The running service, with the port it holds.
 * @throws Error when the service cannot listen on the configured port.
 */
export async function startEvalService(
  runConfig: WagvobotConfig,
  state: RuntimeState,
): Promise<{ port: number; close: () => Promise<void> }> {
  const server = await startHttpServer(runConfig, {
    state,
    signals: false,
    hostTools: false,
    // The service belongs to one run, so a server that cannot listen is the
    // run's failure. It reaches the runner as a rejection and the run's
    // `finally` removes its temporary directories; the process stays up.
    serverError: "reject",
  });
  await waitForListening(server);
  return {
    port: runConfig.port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

/**
 * The options of the `eval run` command, once they are validated.
 */
interface EvalCommandOptions {
  /** The task to run. */
  readonly taskName: string;
  /** How often the task is run. */
  readonly repeat: number;
  /** How many runs go at once. */
  readonly parallel: number;
  /** Where the evidence is written. */
  readonly outRoot: string;
  /** The directory that holds the tasks. */
  readonly tasksRoot: string;
  /** The name of the driver. */
  readonly driverName: string;
  /** The profile the run loads from an explicit path, when it names one. */
  readonly profilePath?: string;
}

/**
 * Prints the result of a replay and the limits of a replay.
 *
 * @param summary - What the replay produced.
 */
function printReplaySummary(
  summary: Awaited<ReturnType<typeof replayRecording>>,
): void {
  const { comparison, produced, durationMs } = summary;
  if (comparison.equal) {
    console.log(
      `[wagvobot] replay: ${String(produced.length)} events; the normalised traces are identical (${String(durationMs)} ms).`,
    );
  } else {
    const first = comparison.first;
    console.log(
      `[wagvobot] replay: the normalised traces differ first at seq ${String(first?.seq ?? 0)} (position ${String(first?.index ?? 0)}).`,
    );
    if (first) {
      console.log(`[wagvobot] replay: recorded ${first.expected}`);
      console.log(`[wagvobot] replay: replayed ${first.actual}`);
    }
    process.exitCode = 1;
  }
  console.log("[wagvobot] replay: what a replay cannot do (design 4.6):");
  for (const limit of REPLAY_LIMITS) console.log(`- ${limit}`);
}

/**
 * Runs the `eval replay` command (design S-7, FR-K-6).
 *
 * @param args - The positional arguments of the command line.
 * @throws Error when the fixture is not named or cannot be read.
 */
export async function runReplayCommand(args: readonly string[]): Promise<void> {
  const fixture = args[2];
  if (typeof fixture !== "string" || fixture.length === 0) {
    throw new Error(`The eval replay command needs a fixture path.\n\n${HELP}`);
  }
  const events = readReplayFixture(path.resolve(fixture));
  printReplaySummary(await replayRecording(events));
}

/**
 * Validates a run id.
 *
 * The id is the name of a direct child directory of the output root, so it
 * may not hold a separator or leave the root.
 *
 * @param value - The value to validate.
 * @param complaint - What to say when the value is missing.
 * @returns The validated run id.
 * @throws Error when the id is missing or names something outside the root.
 */
function assertRunId(value: string | undefined, complaint: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${complaint}\n\n${HELP}`);
  }
  if (
    value === "." ||
    value === ".." ||
    value.includes("/") ||
    value.includes("\\") ||
    path.isAbsolute(value)
  ) {
    throw new Error(`Invalid run id "${value}".`);
  }
  return value;
}

/**
 * Reads the run id of the `eval report` command.
 *
 * @param args - The positional arguments of the command line.
 * @returns The validated run id.
 * @throws Error when the id is missing or names something outside the root.
 */
function reportRunId(args: readonly string[]): string {
  return assertRunId(args[2], "The eval report command needs a run id.");
}

/**
 * Reads the two run ids of the `eval compare` command.
 *
 * @param args - The positional arguments of the command line.
 * @returns The two validated run ids.
 * @throws Error when either id is missing or names something outside the root.
 */
function compareRunIds(args: readonly string[]): [string, string] {
  const complaint = "The eval compare command needs two run ids.";
  return [assertRunId(args[2], complaint), assertRunId(args[3], complaint)];
}

/**
 * The output root that holds the run directories.
 *
 * @param config - The configuration the command works with.
 * @param flags - The flags of the command line.
 * @returns The resolved output root.
 */
function evalOutRoot(
  config: WagvobotConfig,
  flags: Record<string, string | boolean>,
): string {
  return typeof flags.out === "string"
    ? path.resolve(flags.out)
    : path.join(config.configDir, "eval");
}

/**
 * The directory of one run.
 *
 * @param config - The configuration the command works with.
 * @param flags - The flags of the command line.
 * @param runId - The validated run id.
 * @returns The path of the run directory.
 */
function evalRunDirectory(
  config: WagvobotConfig,
  flags: Record<string, string | boolean>,
  runId: string,
): string {
  return path.join(evalOutRoot(config, flags), runId);
}

/**
 * Finds the report file of one run.
 *
 * @param config - The configuration the command works with.
 * @param flags - The flags of the command line.
 * @param runId - The validated run id.
 * @returns The path of the report file.
 */
function reportFile(
  config: WagvobotConfig,
  flags: Record<string, string | boolean>,
  runId: string,
): string {
  return path.join(evalRunDirectory(config, flags, runId), REPORT_FILE);
}

/**
 * Reads the report of one run, with an error that names the run.
 *
 * @param config - The configuration the command works with.
 * @param flags - The flags of the command line.
 * @param runId - The validated run id.
 * @returns The report that was read.
 * @throws Error when the report is missing or is not readable.
 */
function readRunReport(
  config: WagvobotConfig,
  flags: Record<string, string | boolean>,
  runId: string,
): EvalReport {
  try {
    return readReport(reportFile(config, flags, runId));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`The report of run "${runId}" cannot be used: ${reason}`);
  }
}

/**
 * Prints the report of one run as a short summary.
 *
 * @param report - The report to print.
 */
function printEvalReport(report: EvalReport): void {
  const metrics = report.metrics;
  console.log(
    `[wagvobot] eval report ${report.runId} (version ${report.version})`,
  );
  if (report.manifest !== null) {
    console.log(
      `  task: ${report.manifest.task.name} — ${report.manifest.task.title}`,
    );
    console.log(`  outcome: ${report.manifest.outcome}`);
  }
  const verify =
    report.verify === null
      ? "skipped"
      : report.verify.passed
        ? "passed"
        : report.verify.timedOut
          ? "timed out"
          : `failed (exit ${String(report.verify.exitCode)})`;
  console.log(`  verify: ${verify}`);
  console.log(
    `  assertions: ${report.assertions.passed} passed, ${report.assertions.failed} failed`,
  );
  for (const result of report.assertions.results) {
    if (!result.passed)
      console.log(`    ${result.name}: ${result.explanation}`);
  }
  console.log(
    `  D-41: built-in subagent starts ${metrics.agentToolCalls.builtinSubagentStarts}; runtime collaboration tool calls ${metrics.agentToolCalls.runtimeCollaborationCalls}`,
  );
  console.log(
    `  cost: ${metrics.cost.tokens} tokens, ${metrics.cost.cost} cost, ` +
      `${metrics.cost.wallClockMs} ms wall-clock, ${metrics.cost.activeTimeMs} ms active`,
  );
}

/**
 * Runs the `eval report` command (design FR-E-5, S-10).
 *
 * @param config - The configuration the command works with.
 * @param flags - The flags of the command line.
 * @param args - The positional arguments of the command line.
 * @throws Error when the run id is invalid or the report cannot be read.
 */
export function runEvalReportCommand(
  config: WagvobotConfig,
  flags: Record<string, string | boolean>,
  args: readonly string[],
): void {
  const runId = reportRunId(args);
  const report = readReport(reportFile(config, flags, runId));
  if (flags.json === true) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  printEvalReport(report);
}

/**
 * Runs the `eval compare` command (design FR-E-5, FR-E-7).
 *
 * @param config - The configuration the command works with.
 * @param flags - The flags of the command line.
 * @param args - The positional arguments of the command line.
 * @throws Error when a run id is invalid or a report cannot be read.
 */
export function runEvalCompareCommand(
  config: WagvobotConfig,
  flags: Record<string, string | boolean>,
  args: readonly string[],
): void {
  const [first, second] = compareRunIds(args);
  const comparison = compareReports(
    readRunReport(config, flags, first),
    readRunReport(config, flags, second),
  );
  console.log(formatComparison(comparison));
}

/**
 * Reads the trajectory of one run, with an error that names the run.
 *
 * @param directory - Where the run's evidence lives.
 * @param runId - The validated run id.
 * @returns The events of the run.
 * @throws Error when the trajectory is missing or is not readable.
 */
function readRunTrajectory(
  directory: string,
  runId: string,
): readonly EventRecord[] {
  try {
    return readReplayFixture(path.join(directory, "trajectory.jsonl"));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `The trajectory of run "${runId}" cannot be read: ${reason}`,
    );
  }
}

/**
 * Runs the `eval timeline` command (design FR-E-5, A-30).
 *
 * @param config - The configuration the command works with.
 * @param flags - The flags of the command line.
 * @param args - The positional arguments of the command line.
 * @throws Error when the run id is invalid or the trajectory cannot be read.
 */
export function runEvalTimelineCommand(
  config: WagvobotConfig,
  flags: Record<string, string | boolean>,
  args: readonly string[],
): void {
  const runId = assertRunId(
    args[2],
    "The eval timeline command needs a run id.",
  );
  const directory = evalRunDirectory(config, flags, runId);
  const events = readRunTrajectory(directory, runId);
  const file = writeTimeline(directory, runId, events);
  console.log(`[wagvobot] eval timeline ${runId}: wrote ${file}`);
}

/**
 * Runs the `eval judge` command (design FR-E-6, S-11).
 *
 * With `--rubric` it writes the three files a judge reads: the rendered
 * trajectory, the rubric and the instructions for `judge.json`. With
 * `--check` it validates the run's `judge.json`, rejects a citation of an
 * event the trajectory does not have, and merges the accepted result into
 * `report.json`.
 *
 * @param config - The configuration the command works with.
 * @param flags - The flags of the command line.
 * @param args - The positional arguments of the command line.
 * @throws Error when the run id is invalid, the trajectory cannot be read,
 *   the flags are missing or contradictory, or the judge cannot be accepted.
 */
export function runEvalJudgeCommand(
  config: WagvobotConfig,
  flags: Record<string, string | boolean>,
  args: readonly string[],
): void {
  const runId = assertRunId(args[2], "The eval judge command needs a run id.");
  const directory = evalRunDirectory(config, flags, runId);
  const rubric =
    typeof flags.rubric === "string" ? path.resolve(flags.rubric) : null;
  if (rubric !== null && flags.check === true) {
    throw new Error(
      "The eval judge command takes --rubric or --check, not both.",
    );
  }
  const events = readRunTrajectory(directory, runId);
  if (rubric !== null) {
    const files = writeJudgingMaterial(directory, runId, events, rubric);
    console.log(
      `[wagvobot] eval judge ${runId}: wrote ${files.rendered}, ${files.rubric} and ${files.instructions}`,
    );
    return;
  }
  if (flags.check !== true) {
    throw new Error("The eval judge command needs --rubric <file> or --check.");
  }
  const judge = loadJudge(path.join(directory, JUDGE_FILE), runId, events);
  const reportPath = reportFile(config, flags, runId);
  try {
    writeJudgeResult(reportPath, judge);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`The report of run "${runId}" cannot be used: ${reason}`);
  }
  console.log(
    `[wagvobot] eval judge ${runId}: accepted score ${String(judge.score)} with ${String(judge.findings.length)} finding(s); merged into ${reportPath}`,
  );
}

/**
 * Reads and validates the options of the `eval run` command.
 *
 * @param config - The configuration the command works with.
 * @param flags - The flags of the command line.
 * @param args - The positional arguments of the command line.
 * @returns The validated options.
 * @throws Error when the command or one of its options is invalid.
 */
function evalCommandOptions(
  config: WagvobotConfig,
  flags: Record<string, string | boolean>,
  args: readonly string[],
): EvalCommandOptions {
  if (args[1] !== "run") {
    throw new Error(`Unknown eval command "${args[1] ?? ""}".\n\n${HELP}`);
  }
  const taskName = typeof flags.task === "string" ? flags.task : "";
  if (taskName.length === 0) {
    throw new Error("The eval command needs --task <name>.");
  }
  return {
    taskName,
    repeat: integerOption(flags.repeat, 3, "repeat"),
    parallel: integerOption(flags.parallel, 1, "parallel"),
    outRoot:
      typeof flags.out === "string"
        ? path.resolve(flags.out)
        : path.join(config.configDir, "eval"),
    tasksRoot:
      typeof flags.tasks === "string"
        ? path.resolve(flags.tasks)
        : path.join(projectRoot(), "src", "eval", "tasks"),
    driverName: typeof flags.driver === "string" ? flags.driver : "codex",
    ...(typeof flags.profile === "string"
      ? { profilePath: path.resolve(flags.profile) }
      : {}),
  };
}

/**
 * Prints what the runs of one invocation left behind.
 *
 * @param summary - What the invocation produced.
 */
function printEvalSummary(summary: Awaited<ReturnType<typeof runEval>>): void {
  for (const run of summary.runs) {
    const verify =
      run.verifyPassed === null
        ? ""
        : run.verifyPassed
          ? " (verify passed)"
          : " (verify failed)";
    console.log(`[wagvobot] eval: ${run.outcome}${verify} ${run.directory}`);
  }
  if (summary.aborted) {
    console.log("[wagvobot] eval: interrupted; the run was cleaned up.");
    process.exitCode = 130;
  }
}

/**
 * Runs the `eval run` command (design S-4, FR-E-2).
 *
 * @param config - The configuration the command works with.
 * @param flags - The flags of the command line.
 * @param args - The positional arguments of the command line.
 * @returns Nothing; the runs and their evidence directories are printed.
 * @throws Error when the command or one of its options is invalid.
 */
export async function runEvalCommand(
  config: WagvobotConfig,
  flags: Record<string, string | boolean>,
  args: readonly string[],
): Promise<void> {
  if (args[1] === "replay") {
    await runReplayCommand(args);
    return;
  }
  if (args[1] === "report") {
    runEvalReportCommand(config, flags, args);
    return;
  }
  if (args[1] === "compare") {
    runEvalCompareCommand(config, flags, args);
    return;
  }
  if (args[1] === "timeline") {
    runEvalTimelineCommand(config, flags, args);
    return;
  }
  if (args[1] === "judge") {
    runEvalJudgeCommand(config, flags, args);
    return;
  }
  const options = evalCommandOptions(config, flags, args);
  const driver = await driverNamed(options.driverName);
  const summary = await runEval({
    tasksRoot: options.tasksRoot,
    taskName: options.taskName,
    repeat: options.repeat,
    parallel: options.parallel,
    outRoot: options.outRoot,
    driver,
    agentPath: AGENT_PATH,
    ...(options.profilePath === undefined
      ? {}
      : { profilePath: options.profilePath }),
    startService: startEvalService,
    installSignalHandlers: true,
    onRun: (info) => {
      console.log(
        `[wagvobot] eval: run ${info.runId} on ${EVAL_HOST}:${info.port} -> ${info.directory}`,
      );
    },
  });
  printEvalSummary(summary);
  return;
}

/**
 * Runs the command of the command line.
 *
 * @param command - The command word of the command line.
 * @param config - The configuration the command works with.
 * @param flags - The flags of the command line.
 * @param args - The arguments of the command.
 * @returns Nothing; the command does its work.
 * @throws Error when the command is not one of the known ones.
 */
async function dispatch(
  command: string,
  config: WagvobotConfig,
  flags: Record<string, string | boolean>,
  args: string[] = [],
): Promise<void> {
  if (AGENT_COMMANDS.has(command)) {
    await dispatchAgentCommand(command, config, flags, args);
    return;
  }
  switch (command) {
    case "daemon":
      await startDaemon(config);
      return;
    case "status":
      await statusDaemon(config);
      return;
    case "stop":
      await stopDaemon(config);
      return;
    case "serve":
      await serve(config, flags);
      return;
    case "eval":
      await runEvalCommand(config, flags, args);
      return;
    default:
      throw new Error(`Unknown command "${command}".\n\n${HELP}`);
  }
}

/**
 * The commands that work with the agents.
 */
const AGENT_COMMANDS = new Set([
  "agents",
  "probe",
  "matrix",
  "agent-bridge",
  "sessions",
]);

/**
 * Lists the sessions and their states (FR-X-2).
 *
 * The metadata snapshots on disk are the durable record, so the listing works
 * whether or not the daemon is running.
 *
 * @param config - The configuration the command works with.
 * @returns Nothing; the list is printed on the console.
 */
async function listSessions(config: WagvobotConfig): Promise<void> {
  const manager = new SessionManager({ configDir: config.configDir });
  const sessions = manager.listPersisted();
  if (sessions.length === 0) {
    console.log("[wagvobot] there is no session yet.");
    return;
  }

  console.log("[wagvobot] sessions:");
  for (const session of sessions) {
    console.log(
      `  ${session.id}  ${session.state}  ${session.agentKind}  ${session.title}`,
    );
  }
  return;
}

/**
 * Runs one of the commands that work with the agents.
 *
 * @param command - The command word.
 * @param config - The configuration the command works with.
 * @param flags - The flags of the command line.
 * @param args - The arguments of the command line.
 * @returns Nothing; the command does its work.
 */
async function dispatchAgentCommand(
  command: string,
  config: WagvobotConfig,
  flags: Record<string, string | boolean>,
  args: string[],
): Promise<void> {
  if (command === "agents") {
    await listAgents(config, flags);
    return;
  }
  if (command === "probe") {
    await probeKind(args[1] ?? "", config);
    return;
  }
  if (command === "matrix") {
    await writeMatrix(flags);
    return;
  }
  if (command === "sessions") {
    await listSessions(config);
    return;
  }
  await runAgentBridge({
    endpoint: process.env.WAGVOBOT_AGENT_ENDPOINT ?? "",
    token: process.env.WAGVOBOT_AGENT_TOKEN ?? "",
  });
}

/**
 * Runs the CLI: resolves the configuration and dispatches the command.
 *
 * @returns Nothing; the command does its work and reports on the console.
 * @throws Error when the command is not one of the known ones.
 */
export async function run(): Promise<void> {
  const { command, args, flags } = parseArgs(process.argv.slice(2));

  if (handleVersionOrHelp(command, flags)) {
    return;
  }

  const config = resolveConfig(toOverrides(flags));
  await dispatch(command, config, flags, args);
}

if (isEntryModule(import.meta.url)) {
  run().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[wagvobot] ${message}`);
    process.exitCode = 1;
  });
}
