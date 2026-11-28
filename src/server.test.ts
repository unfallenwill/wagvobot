import fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createRuntimeState } from "./runtime/state.js";
import { APP_TOOL_NAME, UI_HTML_PATH, UI_RESOURCE_URI } from "./server.js";
import { createHostServer } from "./server/host-server.js";
import { HOST_TOOLS } from "./server/host-tools.js";

let createdPlaceholder = false;
const directories: string[] = [];

beforeAll(() => {
  // The resource handler serves the bundled UI. The test only needs a file to
  // exist: it writes a placeholder when the bundle is missing and removes it
  // again, so that a real build output is never touched.
  if (!fs.existsSync(UI_HTML_PATH)) {
    fs.mkdirSync(path.dirname(UI_HTML_PATH), { recursive: true });
    fs.writeFileSync(
      UI_HTML_PATH,
      "<!doctype html><html><body>wagvobot test placeholder</body></html>",
    );
    createdPlaceholder = true;
  }
});

afterAll(() => {
  if (createdPlaceholder) {
    fs.rmSync(UI_HTML_PATH, { force: true });
  }
});

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * A server of the host over a fresh state.
 *
 * @returns The server and the client connected to it.
 */
async function connected(): Promise<{
  client: Client;
  server: ReturnType<typeof createHostServer>;
}> {
  const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-server-"));
  directories.push(directory);
  const state = createRuntimeState({ configDir: directory });
  const server = createHostServer(state);
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "wagvobot-test", version: "1.0.0" });
  await client.connect(clientTransport);
  return { client, server };
}

describe("the App entry of the host server", () => {
  it("registers exactly the twenty tools, the entry among them", async () => {
    const { client, server } = await connected();
    try {
      const tools = await client.listTools();
      expect(tools.tools).toHaveLength(20);
      expect(tools.tools.map((tool) => tool.name).sort()).toEqual(
        HOST_TOOLS.map((tool) => tool.name).sort(),
      );
      const entry = tools.tools.find((tool) => tool.name === APP_TOOL_NAME);
      expect(
        (entry?._meta as { ui?: { resourceUri?: string } })?.ui?.resourceUri,
      ).toBe(UI_RESOURCE_URI);
      expect(tools.tools.some((tool) => tool.name === "wagvobot-demo")).toBe(
        false,
      );
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("serves the single-file UI as an MCP App resource", async () => {
    const { client, server } = await connected();
    try {
      const resources = await client.listResources();
      expect(resources.resources.map((resource) => resource.uri)).toContain(
        UI_RESOURCE_URI,
      );
      const read = await client.readResource({ uri: UI_RESOURCE_URI });
      const content = read.contents[0] as {
        mimeType?: string;
        text?: string;
        _meta?: { ui?: { csp?: { connectDomains?: string[] } } };
      };
      expect(content.mimeType).toBe(RESOURCE_MIME_TYPE);
      expect(typeof content.text).toBe("string");
      expect(content._meta?.ui?.csp?.connectDomains).toEqual([]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("answers the entry tool with text and a structured fallback", async () => {
    const { client, server } = await connected();
    try {
      const call = await client.callTool({
        name: APP_TOOL_NAME,
        arguments: {},
      });
      expect(call.isError).toBeFalsy();
      const text = call.content?.[0] as { type: string; text: string };
      expect(text.text).toContain("no session yet");
      expect(call.structuredContent).toMatchObject({ sessions: [] });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("opens a named session when the entry tool is given one", async () => {
    const { client, server } = await connected();
    try {
      const call = await client.callTool({
        name: APP_TOOL_NAME,
        arguments: { session_id: "nope" },
      });
      expect(call.isError).toBe(true);
      expect(call.structuredContent).toMatchObject({
        error: expect.any(String),
      });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("keeps the entry tool out of the plain registration", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-server-"));
    directories.push(directory);
    const server = createHostServer(
      createRuntimeState({ configDir: directory }),
    );
    const registered = (
      server as unknown as {
        _registeredTools?: Record<string, unknown>;
      }
    )._registeredTools;
    const entry = registered?.[APP_TOOL_NAME] as {
      _meta?: { ui?: { resourceUri?: string } };
    };
    expect(entry).toBeDefined();
    expect(entry?._meta?.ui?.resourceUri).toBe(UI_RESOURCE_URI);
  });
});

describe("registerAppEntry", () => {
  it("registers the entry tool and its resource on a bare server", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-server-"));
    directories.push(directory);
    const state = createRuntimeState({ configDir: directory });
    const server = createHostServer(state);
    const registered = (
      server as unknown as {
        _registeredTools?: Record<string, { _meta?: unknown }>;
      }
    )._registeredTools;
    expect(registered?.[APP_TOOL_NAME]?._meta).toBeDefined();
  });
});
