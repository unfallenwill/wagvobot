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
    evidenceDir: path.join(directories.evidence, "reports"),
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
