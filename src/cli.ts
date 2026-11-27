#!/usr/bin/env node
/**
 * wagvobot command line interface.
 *
 *   wagvobot daemon   start the MCP server as a background daemon and return
 *   wagvobot status   show the PID, endpoint and log file of the daemon
 *   wagvobot stop     stop the daemon and release the port
 *   wagvobot serve    run the MCP server in the foreground
 *
 * The CLI works without a global installation: from the project directory use
 * `node dist/cli.js daemon` (after `npm run build`) or `npm run daemon`.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { startHttpServer, startStdioServer } from "./main.js";
import { startDaemon, statusDaemon, stopDaemon } from "./daemon.js";
import { projectRoot, resolveConfig, type ConfigOverrides } from "./config.js";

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

interface ParsedArgs {
  command: string;
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedArgs {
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

function readVersion(): string {
  try {
    const manifest = JSON.parse(readFileSync(path.join(projectRoot(), "package.json"), "utf-8")) as {
      version?: string;
    };
    return manifest.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function toOverrides(flags: Record<string, string | boolean>): ConfigOverrides {
  const overrides: ConfigOverrides = {};
  if (typeof flags.host === "string") overrides.host = flags.host;
  if (typeof flags.port === "string") overrides.port = flags.port;
  if (typeof flags.path === "string") overrides.path = flags.path;
  if (typeof flags["state-dir"] === "string") overrides.stateDir = flags["state-dir"];
  return overrides;
}

async function run(): Promise<void> {
  const { command, flags } = parseArgs(process.argv.slice(2));

  if (flags.version === true || command === "version") {
    console.log(readVersion());
    return;
  }
  if (flags.help === true || command === "help" || command === "") {
    console.log(HELP);
    return;
  }

  const config = resolveConfig(toOverrides(flags));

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
      if (flags.stdio === true) {
        await startStdioServer();
      } else {
        await startHttpServer(config);
      }
      return;
    default:
      throw new Error(`Unknown command "${command}".\n\n${HELP}`);
  }
}

run().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[wagvobot] ${message}`);
  process.exitCode = 1;
});
