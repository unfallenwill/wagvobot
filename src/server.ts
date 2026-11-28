/**
 * The MCP App entry of the host server (FR-U-1, FR-H-1).
 *
 * An MCP App is always two linked parts:
 *   1. a tool whose `_meta.ui.resourceUri` points at
 *   2. a resource that serves the bundled single-file HTML interface.
 *
 * The entry tool is named `wagvobot`; it replaced the scaffold's
 * `wagvobot-demo` tool and resource (A-16). The resource is the bundle that
 * `vite build` writes to `dist/mcp-app.html`, and it is served with a content
 * security policy that allows no external origin at all.
 *
 * @file The MCP App entry of the host server.
 */
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import type {
  McpServer,
  ReadResourceResult,
} from "@modelcontextprotocol/server";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { projectRoot } from "./config.js";
import type { RuntimeFacade } from "./runtime/runtime.js";
import { toCallToolResult } from "./server/host-tools.js";

/** Name under which the MCP server registers itself. */
export const SERVER_NAME = "wagvobot";

/** Version of the MCP server. */
export const SERVER_VERSION = "1.0.0";

/** Name of the App entry tool (FR-U-1). */
export const APP_TOOL_NAME = "wagvobot";

/** URI of the UI resource served to the host. */
export const UI_RESOURCE_URI = "ui://wagvobot/mcp-app.html";

/** Location of the bundled single-file UI produced by `vite build`. */
export const UI_HTML_PATH = path.join(projectRoot(), "dist", "mcp-app.html");

/**
 * The content security policy of the UI resource.
 *
 * The interface makes no network request of its own: every call goes through
 * the host bridge, so no external origin is allowed (FR-U-1, NFR-1).
 */
const UI_CSP: { connectDomains: string[]; resourceDomains: string[] } = {
  connectDomains: [],
  resourceDomains: [],
};

/**
 * Registers the App entry tool and the UI resource.
 *
 * @param server - The server to register them on.
 * @param facade - The facade the entry tool works on.
 * @returns The server, with the entry tool and the resource on it.
 */
export function registerAppEntry(
  server: McpServer,
  facade: RuntimeFacade,
): McpServer {
  registerAppTool(
    server,
    APP_TOOL_NAME,
    {
      title: "WagvobBot",
      description:
        "Opens the WagvobBot interface. With a session id it opens that session; without one it lists the sessions and their states. A host without the interface gets the same text answer.",
      inputSchema: z.object({
        session_id: z.string().optional().describe("The session to open."),
      }),
      _meta: { ui: { resourceUri: UI_RESOURCE_URI } },
    },
    async (args) =>
      toCallToolResult(
        facade.wagvobot(
          typeof args.session_id === "string" ? args.session_id : undefined,
        ),
      ),
  );

  registerAppResource(
    server,
    "WagvobBot UI",
    UI_RESOURCE_URI,
    {
      mimeType: RESOURCE_MIME_TYPE,
      description: "Single-file HTML interface of WagvobBot.",
      _meta: { ui: { csp: UI_CSP, prefersBorder: false } },
    },
    async (): Promise<ReadResourceResult> => {
      const html = await fs.readFile(UI_HTML_PATH, "utf-8");
      return {
        contents: [
          {
            uri: UI_RESOURCE_URI,
            mimeType: RESOURCE_MIME_TYPE,
            text: html,
            _meta: { ui: { csp: UI_CSP, prefersBorder: false } },
          },
        ],
      };
    },
  );

  return server;
}
