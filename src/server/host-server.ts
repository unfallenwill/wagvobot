/**
 * The MCP server of the host: the twenty tools, on the resident state.
 *
 * The server is created per HTTP request (the stateless mode stays), and
 * every instance reads and writes the SAME resident state object (FR-L-1).
 *
 * @file The MCP server of the host.
 */
import { McpServer } from "@modelcontextprotocol/server";
import { RuntimeFacade } from "../runtime/runtime.js";
import type { RuntimeState } from "../runtime/state.js";
import { APP_TOOL_NAME, registerAppEntry } from "../server.js";
import { registerHostTools } from "./host-tools.js";

/**
 * The name the host server registers itself under.
 */
export const HOST_SERVER_NAME = "wagvobot";

/**
 * Builds the MCP server the host talks to.
 *
 * @param state - The resident state of the runtime.
 * @returns The server, with the twenty tools on it.
 */
export function createHostServer(state: RuntimeState): McpServer {
  const server = new McpServer({ name: HOST_SERVER_NAME, version: "1.0.0" });
  const facade = new RuntimeFacade(state);
  // The entry tool is registered by the MCP Apps helper, with the resource
  // URI of the interface; it is kept out of the plain registration so that
  // the server exposes exactly the twenty tools of 6.9, once each.
  registerHostTools(server, facade, { skip: [APP_TOOL_NAME] });
  registerAppEntry(server, facade);
  return server;
}
