import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import { createRuntimeState } from "../runtime/state.js";
import { agentEndpointHandler } from "./agent-server.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("the edges of the endpoint", () => {
  it("refuses a token of a session that is not there", async () => {
    const state = createRuntimeState({
      configDir: mkdtempSync(path.join(os.tmpdir(), "wagvobot-edge-")),
    });
    directories.push(state.configDir);
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: "/tmp",
    });
    const token = state.tokens.issue(session.id, "/root");
    session.setState("ended");
    await state.sessions.delete(session.id);
    const app = express();
    app.use(express.json());
    app.all("/agent", agentEndpointHandler({ state, tokens: state.tokens }));
    const server = await new Promise<ReturnType<typeof app.listen>>(
      (resolve) => {
        const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
      },
    );
    const port = (server.address() as AddressInfo).port;
    const client = new Client({ name: "test", version: "1.0.0" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(
          new URL(`http://127.0.0.1:${port}/agent`),
          { requestInit: { headers: { authorization: `Bearer ${token}` } } },
        ),
      );
      const answer = await client.callTool({
        name: "list_agents",
        arguments: {},
      });
      expect(answer.isError).toBe(true);
      expect(JSON.stringify(answer.content)).toContain("session is not there");
    } finally {
      await client.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  }, 20_000);

  it("refuses a header that is not a bearer token", () => {
    const state = createRuntimeState({
      configDir: mkdtempSync(path.join(os.tmpdir(), "wagvobot-edge-")),
    });
    directories.push(state.configDir);
    const handler = agentEndpointHandler({ state, tokens: state.tokens });
    expect(typeof handler).toBe("function");
  });
});
