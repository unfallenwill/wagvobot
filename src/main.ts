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
import { createServer } from "./server.js";
import { isEntryModule, resolveConfig, type WagvobotConfig } from "./config.js";

/**
 * Starts the MCP server with the Streamable HTTP transport, in stateless mode.
 *
 * Returns the HTTP server it created, so that a caller (or a test) can read
 * the port it was assigned and close it again.
 *
 * @param config - The configuration the server runs with.
 * @returns The HTTP server that listens on the configured endpoint.
 */
export async function startHttpServer(config: WagvobotConfig): Promise<Server> {
  // The `createMcpExpressApp` helper adds the JSON body parser and, for
  // loopback binds, DNS-rebinding protection (Host / Origin validation).
  const app = createMcpExpressApp({ host: config.host });
  app.use(cors());

  app.all(config.path, async (req: Request, res: Response) => {
    // One MCP server instance per request (stateless mode).
    const server: McpServer = createServer();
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

  const httpServer = app.listen(config.port, config.host, () => {
    console.log(`[wagvobot] MCP server listening on ${config.url}`);
  });

  httpServer.on("error", (error: NodeJS.ErrnoException) => {
    console.error(`[wagvobot] HTTP server error: ${error.message}`);
    process.exit(1);
  });

  const shutdown = () => {
    console.log("[wagvobot] shutting down…");
    httpServer.close(() => process.exit(0));
    // Force the exit if a connection refuses to drain.
    setTimeout(() => process.exit(0), 3000).unref();
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  return httpServer;
}

/**
 * Starts the MCP server over stdio.
 *
 * @returns Nothing; the server runs until the transport closes.
 */
export async function startStdioServer(): Promise<void> {
  await createServer().connect(new StdioServerTransport());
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
