/**
 * The bridge for the agents that only speak a stdio MCP server (FR-G-1).
 *
 * The runtime hands such an agent the command `wagvobot agent-bridge`. The
 * bridge serves the collaboration tools over stdio and forwards every call to
 * the endpoint of the runtime, with the token of the agent.
 *
 * @file The bridge for the agents that only speak stdio.
 */
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import type { Transport } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { AGENT_TOOLS } from "../runtime/agent-tools.js";

/**
 * What the bridge needs to know.
 */
export interface AgentBridgeOptions {
  /** The URL of the endpoint of the runtime. */
  readonly endpoint: string;
  /** The token of the agent. */
  readonly token: string;
  /** The transport the bridge serves over; stdio by default. */
  readonly transport?: Transport;
}

/**
 * Builds the server the bridge serves over stdio.
 *
 * Every tool is forwarded to the endpoint of the runtime, with the token of
 * the agent. When the names the runtime offers are given, only those tools
 * are served: the bridge then shows a depth-limited agent the same set the
 * `/agent` endpoint would, instead of tools it may not call (FR-T-3). The
 * descriptions the runtime reports are used too, so a profile's descriptions
 * reach the agent over this transport as well (S-8).
 *
 * @param client - The client that talks to the runtime.
 * @param names - The tools the runtime offers this agent, when they are known.
 * @param descriptions - The descriptions the runtime reports, by tool name.
 * @returns The server that serves the tools over stdio.
 */
export function createBridgeServer(
  client: Client,
  names?: readonly string[],
  descriptions?: Readonly<Record<string, string>>,
): McpServer {
  const server = new McpServer({
    name: "wagvobot-agent-bridge",
    version: "1.0.0",
  });
  const tools =
    names === undefined
      ? AGENT_TOOLS
      : AGENT_TOOLS.filter((tool) => names.includes(tool.name));
  for (const tool of tools) {
    server.registerTool(
      tool.name,
      {
        description: descriptions?.[tool.name] ?? tool.description,
        inputSchema: tool.inputSchema,
      },
      async (args: Record<string, unknown>) => {
        const answer = await client.callTool(
          {
            name: tool.name,
            arguments: args,
          },
          // `spawn_agent` starts a whole agent process before it answers, and
          // `wait_agent` may legitimately wait for minutes; the client's
          // default request timeout is far shorter than either.
          { timeout: 30 * 60 * 1000 },
        );
        return answer as never;
      },
    );
  }
  return server;
}

/**
 * Runs the bridge.
 *
 * @param options - What the bridge needs to know.
 * @returns Nothing; the bridge serves until its input ends.
 */
export async function runAgentBridge(
  options: AgentBridgeOptions,
): Promise<void> {
  const client = new Client({
    name: "wagvobot-agent-bridge",
    version: "1.0.0",
  });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(options.endpoint), {
      requestInit: {
        headers: { authorization: `Bearer ${options.token}` },
      },
    }),
  );
  const listed = (await client.listTools()).tools;
  const names = listed.map((tool) => tool.name);
  const descriptions: Record<string, string> = {};
  for (const tool of listed) {
    if (typeof tool.description === "string") {
      descriptions[tool.name] = tool.description;
    }
  }
  const server = createBridgeServer(client, names, descriptions);
  await server.connect(options.transport ?? new StdioServerTransport());
}
