import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it } from "vitest";
import { createRuntimeState } from "../runtime/state.js";
import { createHostServer } from "./host-server.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("the server of the host", () => {
  it("answers a call over the MCP transport", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-host-"));
    directories.push(directory);
    const state = createRuntimeState({ configDir: directory });
    const server = createHostServer(state);
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test", version: "1.0.0" });
    try {
      await client.connect(clientTransport);
      const answer = await client.callTool({
        name: "host_status",
        arguments: {},
      });
      expect(JSON.stringify(answer.content)).toContain("agent kind");
      const failed = await client.callTool({
        name: "session_get",
        arguments: { session_id: "nope" },
      });
      expect(failed.isError).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("shows what the last probe found", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-host-"));
    directories.push(directory);
    const state = createRuntimeState({ configDir: directory });
    const cache = path.join(directory, "probes");
    mkdirSync(cache, { recursive: true });
    writeFileSync(
      path.join(cache, "codex.json"),
      JSON.stringify({
        kind: "codex",
        signedIn: true,
        probedAt: "now",
        outcome: "ok",
        findings: [],
        notes: [],
      }),
    );
    const { RuntimeFacade } = await import("../runtime/runtime.js");
    const answer = await new RuntimeFacade(state).agentsList();
    const agents = answer.structured.agents as {
      kind: string;
      probed: string;
    }[];
    expect(agents.find((agent) => agent.kind === "codex")?.probed).toBe("ok");
  });
});
