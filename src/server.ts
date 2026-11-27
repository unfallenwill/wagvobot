/**
 * The MCP server definition.
 *
 * This is a SCAFFOLD: it registers exactly one demo tool plus the UI resource
 * that the tool renders. It contains no business behaviour — that is
 * intentionally out of scope for now.
 *
 * An MCP App is always two linked parts:
 *   1. a tool, whose `_meta.ui.resourceUri` points at
 *   2. a resource that serves the bundled single-file HTML UI.
 *
 * @file The MCP server definition of the wagvobot scaffold.
 */
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import {
  McpServer,
  type CallToolResult,
  type ReadResourceResult,
} from "@modelcontextprotocol/server";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { projectRoot } from "./config.js";

/** Name under which the MCP server registers itself. */
export const SERVER_NAME = "wagvobot";

/** Version of the MCP server. */
export const SERVER_VERSION = "1.0.0";

/** URI of the UI resource served to the host. */
export const UI_RESOURCE_URI = "ui://wagvobot/demo/mcp-app.html";

/** Location of the bundled single-file UI produced by `vite build`. */
export const UI_HTML_PATH = path.join(projectRoot(), "dist", "mcp-app.html");

/**
 * Creates a new MCP server instance with the demo tool and the UI resource.
 *
 * A fresh instance is created for every HTTP request, because the daemon
 * serves MCP Streamable HTTP in stateless mode.
 *
 * @returns A server with the demo tool and the UI resource registered.
 */
export function createServer(): McpServer {
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  // --- 1. the tool -------------------------------------------------------
  registerAppTool(
    server,
    "wagvobot-demo",
    {
      title: "WagvobBot Demo",
      description:
        "Scaffold demo tool. Echoes a message and reports basic server info. " +
        "This repository is a skeleton project.",
      inputSchema: z.object({
        message: z
          .string()
          .optional()
          .describe("Optional text that the demo tool echoes back."),
      }),
      outputSchema: z.object({
        message: z.string(),
        server: z.string(),
        version: z.string(),
        scaffold: z.boolean(),
      }),
      // Links this tool to the UI resource the host renders.
      _meta: { ui: { resourceUri: UI_RESOURCE_URI } },
    },
    async (args): Promise<CallToolResult> => {
      const structured = {
        message: args.message ?? "hello from the wagvobot scaffold",
        server: SERVER_NAME,
        version: SERVER_VERSION,
        scaffold: true,
      };
      return {
        // Text fallback so that non-UI hosts still get a usable answer.
        content: [{ type: "text", text: JSON.stringify(structured) }],
        structuredContent: structured,
      };
    },
  );

  // --- 2. the UI resource ------------------------------------------------
  registerAppResource(
    server,
    "WagvobBot Demo UI",
    UI_RESOURCE_URI,
    {
      mimeType: RESOURCE_MIME_TYPE,
      description: "Single-file HTML UI of the WagvobBot demo tool.",
    },
    async (): Promise<ReadResourceResult> => {
      const html = await fs.readFile(UI_HTML_PATH, "utf-8");
      return {
        contents: [
          {
            uri: UI_RESOURCE_URI,
            mimeType: RESOURCE_MIME_TYPE,
            text: html,
            // The `_meta.ui.csp` field belongs to the CONTENT item, not to the
            // registration config above. The demo makes no network requests,
            // so no origin is allowed.
            _meta: {
              ui: {
                csp: {
                  connectDomains: [],
                  resourceDomains: [],
                },
              },
            },
          },
        ],
      };
    },
  );

  return server;
}
