import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import { afterEach, describe, expect, it } from "vitest";
import { AcpConnection } from "./acp/connection.js";
import { FakeAgent } from "./testing/fake-agent.js";
import { findAgentTool } from "./agent-tools.js";
import { matchPermissionOptions } from "./acp/adapter.js";
import { SessionManager } from "./session.js";
import type { AgentToolContext } from "./agent-tools.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("the tools without arguments", () => {
  it("answers instead of throwing", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-tools-"));
    directories.push(directory);
    const manager = new SessionManager({ configDir: directory });
    const session = await manager.create({
      agentKind: "codex",
      workspace: os.tmpdir(),
    });
    const context: AgentToolContext = {
      identity: { sessionId: session.id, agentPath: "/root" },
      session,
      matchPermission: matchPermissionOptions,
    };
    for (const name of [
      "spawn_agent",
      "send_message",
      "followup_task",
      "close_agent",
      "interrupt_agent",
    ]) {
      const answer = await findAgentTool(name)?.call({}, context);
      expect(answer, name).toBeDefined();
      expect(answer?.text.length, name).toBeGreaterThan(0);
    }
  });
});

describe("the connection without a timeout of its own", () => {
  it("waits with the default", async () => {
    const toAgent = new PassThrough();
    const toClient = new PassThrough();
    const fake = new FakeAgent({ mode: "" });
    fake
      .createApp()
      .connect(
        ndJsonStream(
          Writable.toWeb(toClient) as WritableStream<Uint8Array>,
          Readable.toWeb(toAgent) as ReadableStream<Uint8Array>,
        ),
      );
    const connection = new AcpConnection(
      {
        output: Writable.toWeb(toAgent) as WritableStream<Uint8Array>,
        input: Readable.toWeb(toClient) as ReadableStream<Uint8Array>,
      },
      { command: ["fake-agent"], cwd: os.tmpdir() },
    );
    await connection.initialize();
    const session = await connection.newSession({
      cwd: os.tmpdir(),
      mcpServers: [],
    });
    const outcome = await connection.applyAskFirst(session.sessionId, {
      source: "launch_env",
      modeId: "default",
    });
    expect(outcome.verified).toBe(true);
    const withMode = await connection.applyAskFirst(session.sessionId, {
      source: "mode",
      modeId: "plan",
    });
    expect(withMode.applied).toBe(true);
  });
});
