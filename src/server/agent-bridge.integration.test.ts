import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import { createRuntimeState } from "../runtime/state.js";
import { agentEndpointHandler } from "./agent-server.js";
import { runAgentBridge } from "./agent-bridge.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("the bridge against the endpoint", () => {
  it("asks the runtime which tools the agent may use", async () => {
    const configDir = mkdtempSync(path.join(os.tmpdir(), "wagvobot-bridge-"));
    directories.push(configDir);
    const state = createRuntimeState({ configDir });
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: "/tmp",
    });
    const token = state.tokens.issue(session.id, "/root");
    const app = express();
    app.use(express.json());
    app.all("/agent", agentEndpointHandler({ state, tokens: state.tokens }));
    const server = await new Promise<ReturnType<typeof app.listen>>(
      (resolve) => {
        const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
      },
    );
    const port = (server.address() as AddressInfo).port;
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const bridge = runAgentBridge({
      endpoint: `http://127.0.0.1:${port}/agent`,
      token,
      transport: serverTransport,
    });
    const client = new Client({ name: "test", version: "1.0.0" });
    try {
      await bridge;
      await client.connect(clientTransport);
      const tools = await client.listTools();
      const names = tools.tools.map((tool) => tool.name);
      expect(names).toContain("list_agents");
      expect(names).toContain("spawn_agent");
      const answer = await client.callTool({
        name: "list_agents",
        arguments: {},
      });
      expect(JSON.stringify(answer.content)).toContain("/root");
    } finally {
      await client.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  }, 20_000);
});
