/**
 * The HTTP variant of the probe's MCP server.
 *
 * The server runs in the probe's own process, so the requests it receives are
 * recorded in memory and can be read straight away.
 *
 * @file The HTTP variant of the probe's MCP server.
 */
import type { Server } from "node:http";
import { createMcpExpressApp } from "@modelcontextprotocol/express";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import type { Request, Response } from "express";
import { createProbeMcpServer, type ProbeServerCall } from "./test-server.js";

/**
 * The HTTP server the probe hands to the agent.
 */
export interface ProbeHttpServer {
  /** The URL the agent is given. */
  readonly url: string;
  /** The requests the server received. */
  readonly calls: ProbeServerCall[];
  /** Stops the server. */
  close: () => Promise<void>;
}

/**
 * Starts the probe's MCP server on an ephemeral port of the loopback.
 *
 * @returns The server and the URL the agent is given.
 */
export async function startProbeHttpServer(): Promise<ProbeHttpServer> {
  const calls: ProbeServerCall[] = [];
  const record = (call: ProbeServerCall): void => {
    calls.push(call);
  };
  const app = createMcpExpressApp({ host: "127.0.0.1" });
  app.all("/mcp", async (req: Request, res: Response) => {
    const server = createProbeMcpServer(record);
    const transport = new NodeStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    res.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });

  const httpServer: Server = await new Promise((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const port = (httpServer.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    calls,
    close: async () => {
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
      });
    },
  };
}
