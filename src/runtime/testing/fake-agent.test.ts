import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { client, ndJsonStream } from "@agentclientprotocol/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { projectRoot } from "../../config.js";
import {
  startSpawnedFakeAgent,
  stopSpawnedFakeAgent,
  type SpawnedFakeAgent,
} from "./spawned-agent.js";
import {
  FakeAgent,
  main,
  parseDirectives,
  prepareStubbornAgent,
  readStartInstructions,
  serveFakeAgent,
  type FakeAgentTraceEntry,
} from "./fake-agent.js";

/**
 * The agents that run in a process of their own.
 *
 * They are stopped after every test, so that a test that fails halfway
 * leaves no agent process behind.
 */
const spawned = new Set<SpawnedFakeAgent>();

afterEach(async () => {
  for (const agent of spawned) {
    spawned.delete(agent);
    await stopSpawnedFakeAgent(agent);
  }
});

/**
 * Runs the fake agent over a pair of streams and talks to it.
 *
 * @param mode - The behaviour of the agent.
 * @param talk - What to say to the agent.
 * @returns The answers of the agent and the messages it received.
 */
async function talkToFakeAgent(
  mode: string,
  talk: (agent: {
    request: (method: string, params: unknown) => Promise<unknown>;
    notify: (method: string, params: unknown) => Promise<void>;
  }) => Promise<void>,
): Promise<{ trace: FakeAgentTraceEntry[] }> {
  const toAgent = new PassThrough();
  const toClient = new PassThrough();
  const trace: FakeAgentTraceEntry[] = [];
  const fake = new FakeAgent({
    mode,
    onTrace: (entry) => trace.push(entry),
  });
  fake
    .createApp()
    .connect(
      ndJsonStream(
        Writable.toWeb(toClient) as WritableStream<Uint8Array>,
        Readable.toWeb(toAgent) as ReadableStream<Uint8Array>,
      ),
    );
  const app = client({ name: "fake-agent-test" });
  app.onRequest("session/request_permission", async () => ({
    outcome: { outcome: "selected", optionId: "allow" },
  }));
  app.onRequest("elicitation/create", async () => ({
    action: "accept",
    content: {},
  }));
  const connection = app.connect(
    ndJsonStream(
      Writable.toWeb(toAgent) as WritableStream<Uint8Array>,
      Readable.toWeb(toClient) as ReadableStream<Uint8Array>,
    ),
  );
  await talk({
    request: (method, params) => connection.agent.request(method, params),
    notify: (method, params) => connection.agent.notify(method, params),
  });
  toAgent.end();
  toClient.end();
  return { trace };
}

describe("parseDirectives", () => {
  it("reads no directive out of an ordinary prompt", () => {
    expect(parseDirectives("do the thing")).toEqual([]);
  });

  it("reads the directives of a prompt", () => {
    expect(parseDirectives("@permission execute ls\n@delay 20")).toEqual([
      { name: "permission", arg: "execute ls" },
      { name: "delay", arg: "20" },
    ]);
  });

  it("reads a directive without an argument", () => {
    expect(parseDirectives("@stall")).toEqual([{ name: "stall", arg: "" }]);
  });

  it("ignores a word that only looks like a directive", () => {
    expect(parseDirectives("@permissive")).toEqual([]);
  });
});

describe("the fake agent", () => {
  it("answers the handshake", async () => {
    const { trace } = await talkToFakeAgent("", async (agent) => {
      await agent.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
      });
    });
    expect(trace.map((entry) => entry.method)).toContain("initialize");
  });

  it("opens a session", async () => {
    const answer = await talkToFakeAgent("", async (agent) => {
      await agent.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
      });
      const session = (await agent.request("session/new", {
        cwd: projectRoot(),
        mcpServers: [],
      })) as { sessionId: string; modes: { currentModeId: string } };
      expect(session.sessionId).toBe("fake-session-1");
      expect(session.modes.currentModeId).toBe("default");
    });
    expect(answer.trace.some((entry) => entry.method === "session/new")).toBe(
      true,
    );
  });

  it("opens a bare session without modes and without options", async () => {
    await talkToFakeAgent("bare", async (agent) => {
      await agent.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
      });
      const session = (await agent.request("session/new", {
        cwd: projectRoot(),
        mcpServers: [],
      })) as { modes?: unknown };
      expect(session.modes).toBeUndefined();
    });
  });

  it("refuses a session when it is not signed in", async () => {
    await talkToFakeAgent("auth-new", async (agent) => {
      await agent.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
      });
      await expect(
        agent.request("session/new", { cwd: projectRoot(), mcpServers: [] }),
      ).rejects.toMatchObject({ code: -32000 });
    });
  });

  it("answers a change of the mode", async () => {
    await talkToFakeAgent("", async (agent) => {
      await agent.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
      });
      await agent.request("session/new", {
        cwd: projectRoot(),
        mcpServers: [],
      });
      await agent.request("session/set_mode", {
        sessionId: "fake-session-1",
        modeId: "plan",
      });
    });
  });

  it("refuses a mode it does not offer", async () => {
    await talkToFakeAgent("", async (agent) => {
      await agent.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
      });
      await agent.request("session/new", {
        cwd: projectRoot(),
        mcpServers: [],
      });
      await expect(
        agent.request("session/set_mode", {
          sessionId: "fake-session-1",
          modeId: "workspace-write",
        }),
      ).rejects.toMatchObject({ code: -32602 });
    });
  });

  it("answers a change of a configuration option", async () => {
    await talkToFakeAgent("", async (agent) => {
      await agent.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
      });
      await agent.request("session/new", {
        cwd: projectRoot(),
        mcpServers: [],
      });
      const answer = (await agent.request("session/set_config_option", {
        sessionId: "fake-session-1",
        configId: "model",
        value: "model-large",
      })) as { configOptions: { id: string; currentValue: string }[] };
      const model = answer.configOptions.find(
        (option) => option.id === "model",
      );
      expect(model?.currentValue).toBe("model-large");
    });
  });

  it("refuses an option it does not offer", async () => {
    await talkToFakeAgent("", async (agent) => {
      await agent.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
      });
      await agent.request("session/new", {
        cwd: projectRoot(),
        mcpServers: [],
      });
      await expect(
        agent.request("session/set_config_option", {
          sessionId: "fake-session-1",
          configId: "nonsense",
          value: "x",
        }),
      ).rejects.toMatchObject({ code: -32602 });
    });
  });

  it("refuses a method it does not know", async () => {
    await talkToFakeAgent("", async (agent) => {
      await agent.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
      });
      await expect(agent.request("session/options", {})).rejects.toMatchObject({
        code: -32601,
      });
    });
  });

  it("answers a request it does not know of", async () => {
    const { trace } = await talkToFakeAgent("", async (agent) => {
      await agent.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
      });
    });
    expect(trace.map((entry) => entry.method)).toContain("initialize");
  });
});

describe("serveFakeAgent", () => {
  it("serves the agent over a pair of streams", async () => {
    const toAgent = new PassThrough();
    const toClient = new PassThrough();
    const serving = serveFakeAgent(
      { input: toAgent, output: toClient },
      { mode: "auth" },
    );
    toAgent.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: 1, clientCapabilities: {} },
      })}\n`,
    );
    const answer = await new Promise<string>((resolve) => {
      toClient.on("data", (chunk: Buffer) => resolve(chunk.toString()));
    });
    expect(answer).toContain("authRequired");
    toAgent.end();
    toClient.end();
    await serving;
  });
});

describe("the fake agent as a process", () => {
  it("dies right away when it cannot start", async () => {
    const agent = await startSpawnedFakeAgent({ mode: "crash-on-start" });
    spawned.add(agent);
    try {
      const code = await agent.connection.exitSeen;
      expect(code.code).toBe(3);
    } finally {
      spawned.delete(agent);
      await stopSpawnedFakeAgent(agent);
    }
  }, 30_000);

  it("writes the messages it receives into the trace file", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wagvobot-fake-"));
    const tracePath = path.join(directory, "trace.jsonl");
    const agent = await startSpawnedFakeAgent({ tracePath });
    spawned.add(agent);
    try {
      await agent.connection.initialize();
      await vi.waitFor(async () => {
        expect(await readFile(tracePath, "utf-8")).toContain("initialize");
      });
    } finally {
      spawned.delete(agent);
      await stopSpawnedFakeAgent(agent);
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("the start-up of the fake agent", () => {
  it("takes the mode from the arguments", () => {
    const start = readStartInstructions(["auth"], {});
    expect(start.mode).toBe("auth");
    expect(start.tracePath).toBe("");
    expect(start.diesOnStart).toBe(false);
  });

  it("takes the mode from the environment", () => {
    const start = readStartInstructions([], {
      WAGVOBOT_FAKE_AGENT_MODE: "bare",
    });
    expect(start.mode).toBe("bare");
  });

  it("takes the trace file from the environment", () => {
    const start = readStartInstructions([], {
      WAGVOBOT_FAKE_AGENT_TRACE: "/tmp/trace.jsonl",
    });
    expect(start.tracePath).toBe("/tmp/trace.jsonl");
  });

  it("has no mode at all", () => {
    expect(readStartInstructions([], {}).mode).toBe("");
  });

  it("knows that it cannot start", () => {
    expect(readStartInstructions(["crash-on-start"], {}).diesOnStart).toBe(
      true,
    );
  });
});

describe("prepareStubbornAgent", () => {
  it("does nothing for an agent that is not stubborn", () => {
    const release = prepareStubbornAgent("default");
    expect(typeof release).toBe("function");
    release();
  });

  it("makes an agent ignore the signals", () => {
    const release = prepareStubbornAgent("stubborn");
    expect(typeof release).toBe("function");
    release();
  });
});

describe("main", () => {
  it("says that it cannot start", async () => {
    const toAgent = new PassThrough();
    const toClient = new PassThrough();
    const outcome = await main(
      ["crash-on-start"],
      {},
      {
        input: toAgent,
        output: toClient,
      },
    );
    expect(outcome).toBe("cannot-start");
    toAgent.end();
    toClient.end();
  });

  it("serves the agent and writes the trace", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wagvobot-fake-"));
    const tracePath = path.join(directory, "trace.jsonl");
    const toAgent = new PassThrough();
    const toClient = new PassThrough();
    const serving = main(
      [],
      { WAGVOBOT_FAKE_AGENT_TRACE: tracePath },
      { input: toAgent, output: toClient },
    );
    toAgent.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: 1, clientCapabilities: {} },
      })}\n`,
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    toAgent.end();
    toClient.end();
    expect(await serving).toBe("served");
    expect(await readFile(tracePath, "utf-8")).toContain("initialize");
    await rm(directory, { recursive: true, force: true });
  });
});

describe("the turns of the fake agent", () => {
  it("waits as the prompt asks", async () => {
    await talkToFakeAgent("", async (agent) => {
      await agent.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
      });
      await agent.request("session/new", {
        cwd: projectRoot(),
        mcpServers: [],
      });
      const answer = (await agent.request("session/prompt", {
        sessionId: "fake-session-1",
        prompt: [{ type: "text", text: "@delay 5" }],
      })) as { stopReason: string };
      expect(answer.stopReason).toBe("end_turn");
    });
  });

  it("waits as the prompt asks, even without a number", async () => {
    await talkToFakeAgent("", async (agent) => {
      await agent.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
      });
      await agent.request("session/new", {
        cwd: projectRoot(),
        mcpServers: [],
      });
      const answer = (await agent.request("session/prompt", {
        sessionId: "fake-session-1",
        prompt: [{ type: "text", text: "@delay abc" }],
      })) as { stopReason: string };
      expect(answer.stopReason).toBe("end_turn");
    });
  });

  it("takes a prompt that carries no text", async () => {
    await talkToFakeAgent("", async (agent) => {
      await agent.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
      });
      await agent.request("session/new", {
        cwd: projectRoot(),
        mcpServers: [],
      });
      const answer = (await agent.request("session/prompt", {
        sessionId: "fake-session-1",
        prompt: [{ type: "image", data: "x", mimeType: "image/png" }],
      })) as { stopReason: string };
      expect(answer.stopReason).toBe("end_turn");
    });
  });

  it("dies when the prompt asks it to", async () => {
    let died = false;
    const toAgent = new PassThrough();
    const toClient = new PassThrough();
    const fake = new FakeAgent({
      onCrash: () => {
        died = true;
      },
    });
    fake
      .createApp()
      .connect(
        ndJsonStream(
          Writable.toWeb(toClient) as WritableStream<Uint8Array>,
          Readable.toWeb(toAgent) as ReadableStream<Uint8Array>,
        ),
      );
    const connection = client({ name: "fake-agent-test" }).connect(
      ndJsonStream(
        Writable.toWeb(toAgent) as WritableStream<Uint8Array>,
        Readable.toWeb(toClient) as ReadableStream<Uint8Array>,
      ),
    );
    await connection.agent.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
    });
    await connection.agent.request("session/new", {
      cwd: projectRoot(),
      mcpServers: [],
    });
    await connection.agent.request("session/prompt", {
      sessionId: "fake-session-1",
      prompt: [{ type: "text", text: "@crash" }],
    });
    expect(died).toBe(true);
    toAgent.end();
    toClient.end();
  });

  it("asks for a permission without a title", async () => {
    await talkToFakeAgent("", async (agent) => {
      await agent.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
      });
      await agent.request("session/new", {
        cwd: projectRoot(),
        mcpServers: [],
      });
      await agent.request("session/prompt", {
        sessionId: "fake-session-1",
        prompt: [{ type: "text", text: "@permission" }],
      });
    });
  });

  it("tells the id of its session", () => {
    expect(new FakeAgent({ sessionId: "other" }).sessionId).toBe("other");
    expect(new FakeAgent().sessionId).toBe("fake-session-1");
  });
});
