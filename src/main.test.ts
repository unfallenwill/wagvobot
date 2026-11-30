import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Response } from "express";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { createHostServer } from "./server/host-server.js";
import { resolveConfig, type WagvobotConfig } from "./config.js";
import { main, startHttpServer, startStdioServer } from "./main.js";
import { createRuntimeState } from "./runtime/state.js";

vi.mock("./server/host-server.js", () => ({ createHostServer: vi.fn() }));
vi.mock("@modelcontextprotocol/server/stdio", () => ({
  StdioServerTransport: vi.fn(),
}));
vi.mock("@modelcontextprotocol/node", () => ({
  NodeStreamableHTTPServerTransport: vi.fn(),
}));
vi.mock("./config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./config.js")>();
  return { ...actual, resolveConfig: vi.fn(actual.resolveConfig) };
});

/** Builds a configuration that asks the operating system for a free port. */
function ephemeralConfig(configDir: string): WagvobotConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    path: "/mcp",
    configDir,
    url: "http://127.0.0.1:0/mcp",
  };
}

/** Reads the port the operating system assigned to a listening server. */
function portOf(server: Server): number {
  const address = server.address();
  return typeof address === "object" && address !== null
    ? (address as AddressInfo).port
    : 0;
}

/**
 * Waits until the server is listening and returns the port it was assigned.
 *
 * `app.listen()` is asynchronous, so the server is not listening yet when
 * `startHttpServer` returns it.
 */
async function waitForListening(server: Server): Promise<number> {
  if (!server.listening) {
    await new Promise<void>((resolve) => {
      server.once("listening", () => resolve());
    });
  }
  return portOf(server);
}

/** Closes a server and waits until it is really closed. */
function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

/**
 * Builds an MCP server stand-in.
 *
 * `close` has to return a promise: the request handler closes the server and
 * the transport when the response ends.
 */
function fakeMcpServer(connect?: () => Promise<void>) {
  return {
    connect: vi.fn(connect ?? (() => Promise.resolve())),
    close: vi.fn(() => Promise.resolve()),
  };
}

let configDir: string;

beforeEach(() => {
  configDir = fs.mkdtempSync(path.join(os.tmpdir(), "wagvobot-main-test-"));
  vi.mocked(createHostServer).mockReset();
  vi.mocked(StdioServerTransport).mockReset();
  vi.mocked(NodeStreamableHTTPServerTransport).mockReset();
  vi.mocked(NodeStreamableHTTPServerTransport).mockImplementation(function () {
    return {
      handleRequest: vi.fn(async (_request: unknown, response: Response) => {
        response.status(200).json({ ok: true });
      }),
      close: vi.fn(() => Promise.resolve()),
    } as never;
  });
  vi.mocked(resolveConfig).mockImplementation((overrides = {}) => ({
    ...ephemeralConfig(configDir),
    ...(overrides as Partial<WagvobotConfig>),
  }));
});

afterEach(() => {
  fs.rmSync(configDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("startHttpServer", () => {
  it("listens on an ephemeral port and returns the http server", async () => {
    vi.mocked(createHostServer).mockReturnValue(fakeMcpServer() as never);
    const server = await startHttpServer(ephemeralConfig(configDir));
    expect(await waitForListening(server)).toBeGreaterThan(0);
    await closeServer(server);
  });

  it("answers a request through the MCP transport", async () => {
    vi.mocked(createHostServer).mockReturnValue(fakeMcpServer() as never);
    const server = await startHttpServer(ephemeralConfig(configDir));
    const port = await waitForListening(server);

    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {},
      }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    await closeServer(server);
  });

  it("exits when the HTTP server fails", async () => {
    vi.mocked(createHostServer).mockReturnValue(fakeMcpServer() as never);
    const exit = vi
      .spyOn(process, "exit")
      .mockImplementation(() => undefined as never);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const server = await startHttpServer(ephemeralConfig(configDir));
    await waitForListening(server);

    server.emit("error", new Error("the port is taken"));

    expect(error).toHaveBeenCalledWith(
      "[wagvobot] HTTP server error: the port is taken",
    );
    expect(exit).toHaveBeenCalledWith(1);
    await closeServer(server);
  });

  it("closes the server when the process is asked to stop", async () => {
    vi.mocked(createHostServer).mockReturnValue(fakeMcpServer() as never);
    const exit = vi
      .spyOn(process, "exit")
      .mockImplementation(() => undefined as never);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    let shutdown: (() => void) | undefined;
    vi.spyOn(process, "on").mockImplementation(((
      event: string,
      listener: () => void,
    ) => {
      if (event === "SIGINT" || event === "SIGTERM") shutdown = listener;
      return process;
    }) as never);
    vi.useFakeTimers();

    try {
      const server = await startHttpServer(ephemeralConfig(configDir));
      await waitForListening(server);
      expect(shutdown).toBeDefined();
      const closed = new Promise<void>((resolve) => {
        server.once("close", () => resolve());
      });

      shutdown?.();

      expect(log).toHaveBeenCalledWith("[wagvobot] shutting down…");
      await closed;
      expect(exit).toHaveBeenCalledWith(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses a state it is given and leaves the signal handling to the caller", async () => {
    vi.mocked(createHostServer).mockReturnValue(fakeMcpServer() as never);
    const state = createRuntimeState({ configDir, withAgents: false });
    const on = vi.spyOn(process, "on");
    const server = await startHttpServer(ephemeralConfig(configDir), {
      state,
      signals: false,
    });
    expect(await waitForListening(server)).toBeGreaterThan(0);
    expect(on).not.toHaveBeenCalledWith("SIGINT", expect.any(Function));
    await closeServer(server);
  });

  it("answers with a JSON-RPC error when the transport fails", async () => {
    vi.mocked(createHostServer).mockReturnValue(
      fakeMcpServer(() =>
        Promise.reject(new Error("the transport failed")),
      ) as never,
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
    const server = await startHttpServer(ephemeralConfig(configDir));
    const port = await waitForListening(server);
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {},
      }),
    });
    expect(response.status).toBe(500);
    const body = (await response.json()) as {
      error: { code: number };
    };
    expect(body.error.code).toBe(-32603);
    await closeServer(server);
  });
});

describe("startStdioServer", () => {
  it("connects the server to the stdio transport", async () => {
    const server = fakeMcpServer();
    vi.mocked(createHostServer).mockReturnValue(server as never);
    await startStdioServer();
    expect(StdioServerTransport).toHaveBeenCalledTimes(1);
    expect(server.connect).toHaveBeenCalledTimes(1);
  });
});

describe("main", () => {
  const originalArgv = process.argv;

  afterEach(() => {
    process.argv = originalArgv;
  });

  it("serves over stdio when --stdio is given", async () => {
    const server = fakeMcpServer();
    vi.mocked(createHostServer).mockReturnValue(server as never);
    process.argv = [originalArgv[0], "main.ts", "--stdio"];
    await main();
    expect(StdioServerTransport).toHaveBeenCalledTimes(1);
    expect(server.connect).toHaveBeenCalledTimes(1);
  });

  it("serves over http otherwise", async () => {
    vi.mocked(createHostServer).mockReturnValue(fakeMcpServer() as never);
    process.argv = [originalArgv[0], "main.ts"];
    const server = await main();
    expect(server).toBeDefined();
    const httpServer = server as Server;
    await waitForListening(httpServer);
    await closeServer(httpServer);
  });
});

describe("the entry point", () => {
  const originalArgv = process.argv;

  afterEach(() => {
    process.argv = originalArgv;
    delete process.env.WAGVOBOT_PORT;
    vi.resetModules();
  });

  it("exits when the server cannot start", async () => {
    const exit = vi
      .spyOn(process, "exit")
      .mockImplementation(() => undefined as never);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    process.argv = [
      originalArgv[0],
      fileURLToPath(new URL("./main.ts", import.meta.url)),
    ];
    process.env.WAGVOBOT_PORT = "0";
    vi.mocked(resolveConfig).mockImplementation(() => {
      throw new Error("the configuration is not usable");
    });
    vi.resetModules();

    await import("./main.js");

    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
    expect(error).toHaveBeenCalled();
  });
});
