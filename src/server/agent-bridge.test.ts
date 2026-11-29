import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { createBridgeServer } from "./agent-bridge.js";

describe("the bridge of the agents", () => {
  it("forwards every tool to the runtime", async () => {
    const forwarded: { name: string; arguments?: Record<string, unknown> }[] =
      [];
    const stub = {
      callTool: async (params: {
        name: string;
        arguments?: Record<string, unknown>;
      }) => {
        forwarded.push(params);
        return { content: [{ type: "text", text: "the answer" }] };
      },
    } as unknown as Client;
    const server = createBridgeServer(stub);
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test", version: "1.0.0" });
    try {
      await client.connect(clientTransport);
      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name)).toContain("list_agents");
      const answer = await client.callTool({
        name: "list_agents",
        arguments: { a: 1 },
      });
      expect(forwarded[0]?.name).toBe("list_agents");
      // The arguments are checked against the schema of the tool, so an
      // argument the tool does not know is dropped.
      expect(forwarded[0]?.arguments).toEqual({});
      expect(JSON.stringify(answer.content)).toContain("the answer");
    } finally {
      await client.close();
    }
  }, 20_000);

  it("serves only the tools the runtime offers", async () => {
    const stub = {
      callTool: async () => ({
        content: [{ type: "text", text: "the answer" }],
      }),
    } as unknown as Client;
    const server = createBridgeServer(stub, ["list_agents", "board_post"]);
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test", version: "1.0.0" });
    try {
      await client.connect(clientTransport);
      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name)).toEqual([
        "list_agents",
        "board_post",
      ]);
    } finally {
      await client.close();
    }
  }, 20_000);

  it("uses the descriptions the runtime reports for the tools", async () => {
    const stub = {
      callTool: async () => ({
        content: [{ type: "text", text: "the answer" }],
      }),
    } as unknown as Client;
    const server = createBridgeServer(stub, ["list_agents"], {
      list_agents: "PROFILE DESCRIPTION",
    });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test", version: "1.0.0" });
    try {
      await client.connect(clientTransport);
      const tools = await client.listTools();
      expect(tools.tools[0]?.description).toBe("PROFILE DESCRIPTION");
    } finally {
      await client.close();
    }
  }, 20_000);
});
