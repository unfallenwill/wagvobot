/**
 * The stdio entry point of the probe's MCP server.
 *
 * The agent spawns this server itself, so it writes the requests it receives
 * into a file the probe reads afterwards. The file is named by an environment
 * variable, because the agent passes the environment to the server it spawns.
 *
 * @file The stdio entry point of the probe's MCP server.
 */
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import type { Transport } from "@modelcontextprotocol/server";
import { isEntryModule } from "../../config.js";
import { appendStateLine } from "../events.js";
import { createProbeMcpServer } from "./test-server.js";

/**
 * Serves the probe's MCP server.
 *
 * @param logPath - The file the received requests are written into.
 * @param transport - The transport to serve over; stdio when none is given.
 * @returns Nothing; the server serves until its transport ends.
 */
export async function serveProbeMcpServer(
  logPath: string,
  transport: Transport = new StdioServerTransport(),
): Promise<void> {
  const server = createProbeMcpServer((call) => {
    appendStateLine(logPath, `${JSON.stringify(call)}\n`);
  });
  await server.connect(transport);
}

/**
 * Serves the probe's MCP server from the environment.
 *
 * @param env - The environment of the process.
 * @returns Nothing; the server serves until its input ends.
 * @throws Error when no log file was named.
 */
export async function serveProbeMcpServerFromEnvironment(
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const logPath = env.WAGVOBOT_PROBE_LOG ?? "";
  if (!logPath) {
    throw new Error("no log file was named");
  }
  await serveProbeMcpServer(logPath);
}

if (isEntryModule(import.meta.url)) {
  serveProbeMcpServerFromEnvironment(process.env).catch((error: unknown) => {
    process.stderr.write(`probe stdio server: ${String(error)}\n`);
    process.exit(3);
  });
}
