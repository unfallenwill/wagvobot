import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RuntimeFacade } from "../runtime/runtime.js";
import { createRuntimeState } from "../runtime/state.js";
import { HOST_TOOLS } from "./host-tools.js";
import { createHostServer } from "./host-server.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("every host tool answers", () => {
  it("answers with a text and a structured result", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-tools-"));
    directories.push(directory);
    const state = createRuntimeState({ configDir: directory });
    const facade = new RuntimeFacade(state);
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: os.tmpdir(),
    });
    const sessionId = session.id;
    const argumentsFor: Record<string, Record<string, unknown>> = {
      wagvobot: {},
      host_status: {},
      session_create: { agent_kind: "codex", workspace: os.tmpdir() },
      session_list: {},
      session_get: { session_id: sessionId },
      session_send: { session_id: sessionId, text: "hello" },
      session_resume: { session_id: sessionId },
      session_stop: { session_id: sessionId },
      session_delete: { session_id: sessionId, force: true },
      session_set_limits: { session_id: sessionId, limits: { concurrency: 2 } },
      session_export: { session_id: sessionId },
      agent_action: {
        session_id: sessionId,
        path: "/root",
        action: "interrupt",
      },
      agent_worktree: { session_id: sessionId, path: "/root", action: "keep" },
      events_wait: { session_id: sessionId, after: 0, limit: 10 },
      event_get: { session_id: sessionId, seq: 1 },
      decision_list: { session_id: sessionId },
      decision_respond: {
        session_id: sessionId,
        request_id: 1,
        option: "allow_once",
      },
      board_read: { session_id: sessionId },
      board_post: { session_id: sessionId, text: "hello" },
      agents_list: {},
    };
    for (const tool of HOST_TOOLS) {
      const answer = await tool.call(argumentsFor[tool.name] ?? {}, facade);
      expect(typeof answer.text, tool.name).toBe("string");
      expect(answer.text.length, tool.name).toBeGreaterThan(0);
      expect(answer.structured, tool.name).toBeDefined();
    }
  });

  it("registers the twenty tools on the server of the host", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-host-"));
    directories.push(directory);
    const state = createRuntimeState({ configDir: directory });
    const server = createHostServer(state);
    const registered = (
      server as unknown as {
        _registeredTools?: Record<string, unknown>;
      }
    )._registeredTools;
    expect(Object.keys(registered ?? {}).sort()).toEqual(
      HOST_TOOLS.map((tool) => tool.name).sort(),
    );
  });

  it("answers a tool that throws with a structured error", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-host-"));
    directories.push(directory);
    const state = createRuntimeState({ configDir: directory });
    const server = createHostServer(state);
    const tool = HOST_TOOLS.find((entry) => entry.name === "host_status");
    if (!tool) throw new Error("the host status tool is missing");
    const call = vi
      .spyOn(tool, "call")
      .mockRejectedValue(new Error("the status broke"));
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
      expect(answer.isError).toBe(true);
      expect(answer.structuredContent).toMatchObject({
        error: "tool_failed",
        message: "the status broke",
      });
      // A rejection that is not an Error is answered the same way.
      call.mockRejectedValue("the status vanished");
      const again = await client.callTool({
        name: "host_status",
        arguments: {},
      });
      expect(again.isError).toBe(true);
      expect(again.structuredContent).toMatchObject({
        error: "tool_failed",
        message: "the status vanished",
      });
    } finally {
      call.mockRestore();
      await client.close();
      await server.close();
    }
  });

  it("returns structured content as well as text over the transport", async () => {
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
      expect(answer.structuredContent).toBeDefined();
      expect(answer.structuredContent).toMatchObject({ version: "1.0.0" });
      expect(JSON.stringify(answer.content)).toContain("agent kind");
    } finally {
      await client.close();
      await server.close();
    }
  });
});
