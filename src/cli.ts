#!/usr/bin/env node
/**
 * WagvobBot command line interface.
 *
 *   wagvobot daemon   start the MCP server as a background daemon and return
 *   wagvobot status   show the PID, endpoint and log file of the daemon
 *   wagvobot stop     stop the daemon and release the port
 *   wagvobot serve    run the MCP server in the foreground
 *
 * The CLI works without a global installation: from the project directory use
 * `node dist/cli.js daemon` (after `npm run build`) or `npm run daemon`.
 *
 * @file The command line interface of the wagvobot MCP server.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { startHttpServer, startStdioServer } from "./main.js";
import { startDaemon, statusDaemon, stopDaemon } from "./daemon.js";
import {
  isEntryModule,
  projectRoot,
  resolveConfig,
  type ConfigOverrides,
  type WagvobotConfig,
} from "./config.js";

const HELP = `WagvobBot — MCP App scaffold

Usage:
  wagvobot daemon [options]     Start the MCP server as a background daemon and return.
  wagvobot status [options]     Show the daemon status (pid, endpoint, log file).
  wagvobot stop [options]       Stop the running daemon and release the port.
  wagvobot serve [options]      Run the MCP server in the foreground (Ctrl+C to stop).

Options:
  --host <host>        Interface to bind to            (default 127.0.0.1, env WAGVOBOT_HOST)
  --port <port>        TCP port                        (default 3001, env WAGVOBOT_PORT)
  --path <path>        HTTP path of the MCP endpoint   (default /mcp, env WAGVOBOT_PATH)
  --state-dir <dir>    Runtime state directory         (default <project>/.wagvobot, env WAGVOBOT_STATE_DIR)
  --stdio              serve over stdio instead of HTTP (serve only)
  -h, --help           show this help
  -v, --version        show the version
`;

/** The command word and the flags of one command line. */
export interface ParsedArgs {
  command: string;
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

  return { command: positional[0] ?? "", flags };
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
  if (typeof flags["state-dir"] === "string")
    overrides.stateDir = flags["state-dir"];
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
 * Runs the command of the command line.
 *
 * @param command - The command word of the command line.
 * @param config - The configuration the command works with.
 * @param flags - The flags of the command line.
 * @returns Nothing; the command does its work.
 * @throws Error when the command is not one of the known ones.
 */
async function dispatch(
  command: string,
  config: WagvobotConfig,
  flags: Record<string, string | boolean>,
): Promise<void> {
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
 * Runs the CLI: resolves the configuration and dispatches the command.
 *
 * @returns Nothing; the command does its work and reports on the console.
 * @throws Error when the command is not one of the known ones.
 */
export async function run(): Promise<void> {
  const { command, flags } = parseArgs(process.argv.slice(2));

  if (handleVersionOrHelp(command, flags)) {
    return;
  }

  const config = resolveConfig(toOverrides(flags));
  await dispatch(command, config, flags);
}

if (isEntryModule(import.meta.url)) {
  run().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[wagvobot] ${message}`);
    process.exitCode = 1;
  });
}
