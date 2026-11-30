import { existsSync, mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startEvalService } from "./cli.js";
import { startHttpServer } from "./main.js";
import { createRuntimeState, type RuntimeState } from "./runtime/state.js";

let server: Server | undefined;
let state: RuntimeState | undefined;
let configDir: string | undefined;

afterEach(async () => {
  if (server !== undefined) {
    const closing = server;
    await new Promise<void>((resolve) => {
      closing.close(() => resolve());
    });
    server = undefined;
  }
  await state?.sessions
    .shutdownAll({ timeoutMs: 1_000 })
    .catch(() => undefined);
  state = undefined;
  if (configDir !== undefined) {
    rmSync(configDir, { recursive: true, force: true });
    configDir = undefined;
  }
});

/**
 * Waits until an HTTP server listens and returns its ephemeral port.
 *
 * @param listening - The server that was started.
 * @returns The port the operating system assigned.
 */
async function portOf(listening: Server): Promise<number> {
  if (!listening.listening) {
    await new Promise<void>((resolve) => {
      listening.once("listening", () => resolve());
    });
  }
  const address = listening.address();
  return typeof address === "object" && address !== null
    ? (address as AddressInfo).port
    : 0;
}

describe("the service of an evaluation run", () => {
  it("serves /agent only, with a token that answers a collaboration tool", async () => {
    configDir = mkdtempSync(path.join(os.tmpdir(), "wagvobot-eval-service-"));
    state = createRuntimeState({ configDir });
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: configDir,
    });
    const token = state.tokens.issue(session.id, "/root");
    server = await startHttpServer(
      {
        host: "127.0.0.1",
        port: 0,
        path: "/mcp",
        configDir,
        url: "http://127.0.0.1:0/mcp",
      },
      { state, signals: false, hostTools: false },
    );
    const port = await portOf(server);
    const base = `http://127.0.0.1:${port}`;

    const host = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {},
      }),
    });
    expect(host.status).toBe(404);

    const anonymous = new Client({ name: "test", version: "1.0.0" });
    try {
      await anonymous.connect(
        new StreamableHTTPClientTransport(new URL(`${base}/agent`)),
      );
      const refused = await anonymous.callTool({
        name: "list_agents",
        arguments: {},
      });
      expect(refused.isError).toBe(true);
      expect(refused.structuredContent).toMatchObject({
        error: "token_not_in_force",
      });
    } finally {
      await anonymous.close();
    }

    const allowed = new Client({ name: "test", version: "1.0.0" });
    try {
      await allowed.connect(
        new StreamableHTTPClientTransport(new URL(`${base}/agent`), {
          requestInit: {
            headers: { authorization: `Bearer ${token}` },
          },
        }),
      );
      const answer = await allowed.callTool({
        name: "list_agents",
        arguments: {},
      });
      expect(answer.isError).not.toBe(true);
      expect(JSON.stringify(answer.content)).toContain("/root");
    } finally {
      await allowed.close();
    }
  });

  it("rejects when the port is already bound and leaves the cleanup to the caller", async () => {
    const exit = vi
      .spyOn(process, "exit")
      .mockImplementation(() => undefined as never);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const boundConfigDir = mkdtempSync(
      path.join(os.tmpdir(), "wagvobot-eval-bind-"),
    );
    const runState = createRuntimeState({ configDir: boundConfigDir });
    const occupied = createServer();
    await new Promise<void>((resolve) => {
      occupied.listen(0, "127.0.0.1", () => resolve());
    });
    const address = occupied.address() as AddressInfo;
    const config = {
      host: "127.0.0.1",
      port: address.port,
      path: "/mcp",
      configDir: boundConfigDir,
      url: `http://127.0.0.1:${String(address.port)}/mcp`,
    };
    const temporary = mkdtempSync(
      path.join(os.tmpdir(), "wagvobot-eval-cleanup-"),
    );
    let cleaned = false;
    try {
      // This is the runner's shape: the cleanup in `finally` must run when
      // the service cannot listen.
      await expect(
        (async () => {
          try {
            await startEvalService(config, runState);
          } finally {
            rmSync(temporary, { recursive: true, force: true });
            cleaned = true;
          }
        })(),
      ).rejects.toThrow();
      expect(cleaned).toBe(true);
      expect(existsSync(temporary)).toBe(false);
      expect(exit).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve) => {
        occupied.close(() => resolve());
      });
      await runState.sessions
        .shutdownAll({ timeoutMs: 1_000 })
        .catch(() => undefined);
      rmSync(boundConfigDir, { recursive: true, force: true });
      error.mockRestore();
      exit.mockRestore();
    }
  });
});
