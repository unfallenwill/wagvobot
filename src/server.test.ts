import fs from "node:fs";
import path from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createServer,
  SERVER_NAME,
  SERVER_VERSION,
  UI_HTML_PATH,
  UI_RESOURCE_URI,
} from "./server.js";

let createdPlaceholder = false;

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

describe("createServer", () => {
  it("serves the demo tool and its UI resource", async () => {
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "wagvobot-test", version: "1.0.0" });
    const server = createServer();
    await Promise.all([
      client.connect(clientTransport),
      server.connect(serverTransport),
    ]);

    const tools = await client.listTools();
    expect(tools.tools).toHaveLength(1);
    expect(tools.tools[0].name).toBe("wagvobot-demo");
    expect(
      (tools.tools[0]._meta as { ui?: { resourceUri?: string } })?.ui
        ?.resourceUri,
    ).toBe(UI_RESOURCE_URI);

    const resources = await client.listResources();
    expect(resources.resources).toHaveLength(1);
    expect(resources.resources[0].uri).toBe(UI_RESOURCE_URI);

    const call = await client.callTool({
      name: "wagvobot-demo",
      arguments: { message: "ping" },
    });
    const structured = call.structuredContent as {
      message: string;
      server: string;
      version: string;
      scaffold: boolean;
    };
    expect(structured).toEqual({
      message: "ping",
      server: SERVER_NAME,
      version: SERVER_VERSION,
      scaffold: true,
    });

    const text = call.content?.[0];
    expect(text?.type).toBe("text");
    expect(JSON.parse((text as { text: string }).text)).toEqual(structured);

    const read = await client.readResource({ uri: UI_RESOURCE_URI });
    const content = read.contents[0] as { mimeType?: string; text?: string };
    expect(content.mimeType).toBe(RESOURCE_MIME_TYPE);
    expect(typeof content.text).toBe("string");

    await client.close();
    await server.close();
  });

  it("falls back to a default message when the tool is called without one", async () => {
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "wagvobot-test", version: "1.0.0" });
    const server = createServer();
    await Promise.all([
      client.connect(clientTransport),
      server.connect(serverTransport),
    ]);

    const call = await client.callTool({
      name: "wagvobot-demo",
      arguments: {},
    });
    const structured = call.structuredContent as { message: string };
    expect(structured.message).toBe("hello from the wagvobot scaffold");

    await client.close();
    await server.close();
  });
});
