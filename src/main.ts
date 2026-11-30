/**
 * Entry point of the wagvobot MCP server.
 *
 * `tsx src/main.ts` - MCP Streamable HTTP server on the configured endpoint
 * `tsx src/main.ts --stdio` - MCP server over stdio (for hosts that spawn it)
 *
 * The HTTP server runs in STATELESS mode: every request gets its own MCP
 * server instance and its own transport, and no `Mcp-Session-Id` is required.
 * That keeps the server trivially restartable and lets any MCP host connect
 * with a plain HTTP client.
 *
 * @file The entry point of the wagvobot MCP server.
 */
import type { Server } from "node:http";
import { createMcpExpressApp } from "@modelcontextprotocol/express";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import type { McpServer } from "@modelcontextprotocol/server";
import cors from "cors";
import type { Request, Response } from "express";
import { AGENT_PATH, agentEndpointHandler } from "./server/agent-server.js";
import { createHostServer } from "./server/host-server.js";
import {
  endpointUrl,
  isEntryModule,
  resolveConfig,
  type WagvobotConfig,
} from "./config.js";
import { recoverState } from "./runtime/recovery.js";
import { createRuntimeState, type RuntimeState } from "./runtime/state.js";

/**
 * The resident state of the runtime.
 *
 * It is created ONCE per process, and every MCP server instance that is
 * created for an HTTP request reads and writes this same object (FR-L-1).
 */
let residentState: RuntimeState | undefined;

/**
 * The resident state of the runtime.
 *
 * @param config - The configuration the daemon works with.
 * @returns The state, created the first time it is asked for.
 */
function stateOf(config: WagvobotConfig): RuntimeState {
  if (!residentState) {
    residentState = createRuntimeState({
      configDir: config.configDir,
      withAgents: true,
      // The agents reach the same loopback endpoint the daemon serves the
      // host on, one path over (FR-G-1, NFR-2).
      agentEndpoint: endpointUrl(config.host, config.port, AGENT_PATH),
    });
    // The daemon that starts reads the sessions of the last run, marks them
    // interrupted and cleans the processes a crash left behind (FR-L-8,
    // FR-L-9). It never starts an agent.
    recoverState(residentState);
  }
  return residentState;
}

/**
 * How the HTTP server is started.
 */
export interface HttpServerOptions {
  /**
   * The state the server works on.
   *
   * The daemon leaves it out and gets the resident state of the process. An
   * evaluation run passes its own temporary state, so that it never touches
   * the state of the daemon the user runs.
   */
  readonly state?: RuntimeState;
  /**
   * Whether the server handles SIGINT and SIGTERM itself.
   *
   * The daemon does. An evaluation run turns it off, because it has its own
   * shutdown that also removes the temporary directories.
   */
  readonly signals?: boolean;
  /**
   * Whether the server mounts the host endpoint and its tools.
   *
   * The daemon does. An evaluation run turns it off, so that the port it
   * exposes to the evaluated agent serves `/agent` only and the host tools and
   * the UI resource stay unreachable there (design section 6).
   */
  readonly hostTools?: boolean;
  /**
   * What the server does when it reports an error.
   *
   * The daemon leaves it out: the error is logged and the process exits,
   * which is the daemon's behaviour and stays so. An evaluation run sets
   * `"reject"`: `startHttpServer` then rejects when the server cannot
   * listen, so that the failure reaches the run's caller and its `finally`
   * can remove the temporary directories. An error after the server started
   * is logged in either mode.
   */
  readonly serverError?: "exit" | "reject";
}

/**
 * Starts the MCP server with the Streamable HTTP transport, in stateless mode.
 *
 * Returns the HTTP server it created, so that a caller (or a test) can read
 * the port it was assigned and close it again.
 *
 * @param config - The configuration the server runs with.
 * @param options - The state to use, whether the server handles signals, and
 *   who handles a server error.
 * @returns The HTTP server that listens on the configured endpoint.
 */
export async function startHttpServer(
  config: WagvobotConfig,
  options: HttpServerOptions = {},
): Promise<Server> {
  // The `createMcpExpressApp` helper adds the JSON body parser and, for
  // loopback binds, DNS-rebinding protection (Host / Origin validation).
  const app = createMcpExpressApp({ host: config.host });
  app.use(cors());

  const state = options.state ?? stateOf(config);

  if (options.hostTools !== false) {
    app.all(config.path, async (req: Request, res: Response) => {
      // One MCP server instance per request (stateless mode); every instance
      // reads and writes the same resident state.
      const server: McpServer = createHostServer(state);
      const transport = new NodeStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });

      res.on("close", () => {
        transport.close().catch(() => {});
        server.close().catch(() => {});
      });

      try {
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
      } catch (error) {
        console.error("[wagvobot] MCP request failed:", error);
        if (!res.headersSent) {
          res.status(500).json({
            jsonrpc: "2.0",
            error: { code: -32603, message: "Internal server error" },
            id: null,
          });
        }
      }
    });
  }

  // The endpoint the agents reach, next to the one of the host and on the
  // loopback address only (FR-G-1, NFR-2).
  app.all(AGENT_PATH, agentEndpointHandler({ state, tokens: state.tokens }));

  const httpServer = app.listen(config.port, config.host, () => {
    // An evaluation run serves the agents only, so its log names that endpoint.
    console.log(
      options.hostTools === false
        ? `[wagvobot] agent server listening on ${endpointUrl(config.host, config.port, AGENT_PATH)}`
        : `[wagvobot] MCP server listening on ${config.url}`,
    );
  });

  if (options.serverError === "reject") {
    await waitForServerListening(httpServer);
  } else {
    httpServer.on("error", (error: NodeJS.ErrnoException) => {
      console.error(`[wagvobot] HTTP server error: ${error.message}`);
      process.exit(1);
    });
  }

  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    console.log("[wagvobot] shutting down…");
    // The agents are asked to leave first, within one bounded window
    // (FR-L-7); only then is the endpoint closed and the process allowed to
    // exit.
    void state.sessions
      .shutdownAll({ timeoutMs: 8000, reason: "daemon_stop" })
      .catch((error: unknown) => {
        console.error("[wagvobot] the agents did not stop cleanly:", error);
      })
      .finally(() => {
        httpServer.close(() => process.exit(0));
        // Force the exit if a connection refuses to drain.
        setTimeout(() => process.exit(0), 3000).unref();
      });
  };

  if (options.signals !== false) {
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  }

  return httpServer;
}

/**
 * Waits until a server listens, rejecting when it cannot start.
 *
 * The error handler stays attached after the server is listening: an error
 * that arrives later is logged rather than left unhandled, which would take
 * the process down. Only an error before the server listens rejects the
 * promise the caller awaits.
 *
 * @param server - The server to wait for.
 * @returns Nothing; the server is listening when it returns.
 * @throws Error when the server reports an error before it listens.
 */
async function waitForServerListening(server: Server): Promise<void> {
  let listening = server.listening;
  await new Promise<void>((resolve, reject) => {
    server.on("error", (error: NodeJS.ErrnoException) => {
      console.error(`[wagvobot] HTTP server error: ${error.message}`);
      if (listening) return;
      reject(error);
    });
    if (listening) {
      resolve();
      return;
    }
    server.once("listening", () => {
      listening = true;
      resolve();
    });
  });
}

/**
 * Starts the MCP server over stdio.
 *
 * @returns Nothing; the server runs until the transport closes.
 */
export async function startStdioServer(): Promise<void> {
  const config = resolveConfig();
  await createHostServer(stateOf(config)).connect(new StdioServerTransport());
}

/**
 * Entry point of the server: serves over stdio or over Streamable HTTP.
 *
 * Returns the HTTP server when it starts one, so that a caller can close it.
 *
 * @returns The HTTP server, or undefined when the server runs over stdio.
 */
export async function main(): Promise<Server | undefined> {
  const config = resolveConfig();
  if (process.argv.includes("--stdio")) {
    await startStdioServer();
    return undefined;
  }
  return startHttpServer(config);
}

if (isEntryModule(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
