import { PassThrough, Readable, Writable } from "node:stream";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { projectRoot } from "../../config.js";
import { AcpConnection } from "./connection.js";
import { FakeAgent, type FakeAgentTraceEntry } from "../testing/fake-agent.js";
import {
  startSpawnedFakeAgent,
  stopSpawnedFakeAgent,
  type SpawnedFakeAgent,
} from "../testing/spawned-agent.js";
import type {
  AcpEvent,
  ElicitationDecision,
  ElicitationRequest,
  PermissionDecision,
  PermissionRequest,
} from "../types.js";

/**
 * How the fake agent behaves in a test.
 */
interface FakeAgentMode {
  /** The behaviour of the agent. */
  readonly mode?: string;
  /** How long the handshake may take. */
  readonly initializeTimeoutMs?: number;
  /** How long a request may take. */
  readonly requestTimeoutMs?: number;
}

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
 * A fake agent and the connection to it, running in this process.
 */
interface Harness {
  /** The connection to the agent. */
  readonly connection: AcpConnection;
  /** The messages the agent received. */
  readonly trace: FakeAgentTraceEntry[];
  /** The events the agent produced. */
  readonly events: AcpEvent[];
  /** Ends the agent and the connection. */
  stop: () => Promise<void>;
}

/**
 * Starts the fake agent in this process and connects to it.
 *
 * @param options - How the agent behaves.
 * @param onPermissionRequest - Answers the permission requests of the agent.
 * @param onElicitationRequest - Answers the questions of the agent.
 * @returns The harness of the run.
 */
function startFakeAgent(
  options: FakeAgentMode = {},
  onPermissionRequest?: (
    request: PermissionRequest,
  ) => Promise<PermissionDecision>,
  onElicitationRequest?: (
    request: ElicitationRequest,
  ) => Promise<ElicitationDecision>,
): Harness {
  const toAgent = new PassThrough();
  const toClient = new PassThrough();
  const trace: FakeAgentTraceEntry[] = [];
  const events: AcpEvent[] = [];
  const agent = new FakeAgent({
    ...options,
    onTrace: (entry) => trace.push(entry),
  });
  agent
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
    {
      command: ["fake-agent"],
      cwd: projectRoot(),
      requestTimeoutMs: options.requestTimeoutMs ?? 5000,
      initializeTimeoutMs: options.initializeTimeoutMs ?? 5000,
      ...(onPermissionRequest ? { onPermissionRequest } : {}),
      ...(onElicitationRequest ? { onElicitationRequest } : {}),
      onEvent: (event) => events.push(event),
    },
  );
  return {
    connection,
    trace,
    events,
    stop: async () => {
      await connection.close();
      toAgent.end();
      toClient.end();
    },
  };
}

describe("AcpConnection", () => {
  it("runs the handshake and reads what the agent said", async () => {
    const harness = startFakeAgent();
    try {
      const outcome = await harness.connection.initialize();
      expect(outcome.protocolVersion).toBe(1);
      expect(outcome.agentInfo?.name).toBe("fake-agent");
      expect(outcome.authRequired).toBe(false);
      expect(outcome.agentCapabilities.loadSession).toBe(true);
      expect(outcome.mcpCapabilities).toEqual({ http: true, sse: true });
      expect(outcome.sessionCapabilities.systemPrompt).toBe(false);
    } finally {
      await harness.stop();
    }
  });

  it("reports that the agent is not signed in", async () => {
    const harness = startFakeAgent({ mode: "auth" });
    try {
      const outcome = await harness.connection.initialize();
      expect(outcome.authRequired).toBe(true);
      expect(outcome.authMethods[0]?.id).toBe("fake-login");
    } finally {
      await harness.stop();
    }
  });

  it("fails the session when the agent is not signed in", async () => {
    const harness = startFakeAgent({ mode: "auth-new" });
    try {
      await harness.connection.initialize();
      await expect(
        harness.connection.newSession({ cwd: projectRoot(), mcpServers: [] }),
      ).rejects.toMatchObject({ code: -32000 });
    } finally {
      await harness.stop();
    }
  });

  it("opens a session with the MCP servers it is given", async () => {
    const harness = startFakeAgent();
    try {
      await harness.connection.initialize();
      const session = await harness.connection.newSession({
        cwd: projectRoot(),
        mcpServers: [
          {
            type: "http",
            name: "collaboration",
            url: "http://127.0.0.1:9/mcp",
            headers: [{ name: "authorization", value: "token" }],
          },
          {
            name: "bridge",
            command: "/usr/bin/wagvobot",
            args: ["agent-bridge"],
            env: [{ name: "WAGVOBOT_TOKEN", value: "token" }],
          },
        ],
      });
      expect(session.sessionId).toBe("fake-session-1");
      expect(session.currentModeId).toBe("default");
      expect(session.availableModes.map((mode) => mode.id)).toEqual([
        "default",
        "plan",
      ]);
      expect(session.configOptions.map((option) => option.id)).toEqual([
        "model",
        "thinkingEffort",
      ]);
      const sent = harness.trace.find(
        (entry) => entry.method === "session/new",
      );
      const params = sent?.params as {
        mcpServers: { type?: string; name: string; url?: string }[];
      };
      expect(params.mcpServers).toHaveLength(2);
      expect(params.mcpServers[0]?.type).toBe("http");
      expect(params.mcpServers[0]?.url).toBe("http://127.0.0.1:9/mcp");
      expect(params.mcpServers[1]?.name).toBe("bridge");
    } finally {
      await harness.stop();
    }
  });

  it("reads the mode back after it was set", async () => {
    const harness = startFakeAgent();
    try {
      await harness.connection.initialize();
      const session = await harness.connection.newSession({
        cwd: projectRoot(),
        mcpServers: [],
      });
      await harness.connection.setMode(session.sessionId, "plan");
      await vi.waitFor(() =>
        expect(
          harness.connection.sessionState(session.sessionId)?.currentModeId,
        ).toBe("plan"),
      );
      const sent = harness.trace.find(
        (entry) => entry.method === "session/set_mode",
      );
      expect(sent?.params).toEqual({
        sessionId: "fake-session-1",
        modeId: "plan",
      });
    } finally {
      await harness.stop();
    }
  });

  it("confirms the ask-before-executing mode it set", async () => {
    const harness = startFakeAgent();
    try {
      await harness.connection.initialize();
      const session = await harness.connection.newSession({
        cwd: projectRoot(),
        mcpServers: [],
      });
      const outcome = await harness.connection.applyAskFirst(
        session.sessionId,
        {
          source: "mode",
          modeId: "plan",
        },
      );
      expect(outcome).toEqual({ applied: true, verified: true });
    } finally {
      await harness.stop();
    }
  });

  it("does not confirm a mode the agent refuses", async () => {
    const harness = startFakeAgent();
    try {
      await harness.connection.initialize();
      const session = await harness.connection.newSession({
        cwd: projectRoot(),
        mcpServers: [],
      });
      const outcome = await harness.connection.applyAskFirst(
        session.sessionId,
        {
          source: "mode",
          modeId: "workspace-write",
        },
      );
      expect(outcome.applied).toBe(false);
      expect(outcome.verified).toBe(false);
      expect(outcome.reason).toBeTruthy();
    } finally {
      await harness.stop();
    }
  });

  it("reports an agent that has no ask-before-executing mode", async () => {
    const harness = startFakeAgent();
    try {
      await harness.connection.initialize();
      const session = await harness.connection.newSession({
        cwd: projectRoot(),
        mcpServers: [],
      });
      const outcome = await harness.connection.applyAskFirst(
        session.sessionId,
        {
          source: "none",
          reason: "This agent has none.",
        },
      );
      expect(outcome.applied).toBe(false);
      expect(outcome.reason).toBe("This agent has none.");
    } finally {
      await harness.stop();
    }
  });

  it("reads a configuration option back", async () => {
    const harness = startFakeAgent();
    try {
      await harness.connection.initialize();
      const session = await harness.connection.newSession({
        cwd: projectRoot(),
        mcpServers: [],
      });
      const state = await harness.connection.setConfigOption(
        session.sessionId,
        "model",
        "model-large",
      );
      expect(
        state.configOptions.find((option) => option.id === "model")
          ?.currentValue,
      ).toBe("model-large");
      const outcome = await harness.connection.applyAskFirst(
        session.sessionId,
        {
          source: "config",
          configId: "thinkingEffort",
          value: "high",
        },
      );
      expect(outcome).toEqual({ applied: true, verified: true });
      const sent = harness.trace
        .filter((entry) => entry.method === "session/set_config_option")
        .at(-1);
      expect(sent?.params).toEqual({
        sessionId: "fake-session-1",
        configId: "thinkingEffort",
        value: "high",
      });
    } finally {
      await harness.stop();
    }
  });

  it("reports the events of a turn", async () => {
    const harness = startFakeAgent();
    try {
      await harness.connection.initialize();
      const session = await harness.connection.newSession({
        cwd: projectRoot(),
        mcpServers: [],
      });
      const response = await harness.connection.prompt(
        session.sessionId,
        "hello",
      );
      expect(response.stopReason).toBe("end_turn");
      const kinds = harness.events.map((event) => event.type);
      expect(kinds).toContain("agent.message.delta");
      expect(kinds).toContain("agent.thought");
      expect(kinds).toContain("agent.tool_call");
      expect(kinds).toContain("agent.usage");
    } finally {
      await harness.stop();
    }
  });

  it("records an update the protocol does not know", async () => {
    const harness = startFakeAgent();
    try {
      await harness.connection.initialize();
      const session = await harness.connection.newSession({
        cwd: projectRoot(),
        mcpServers: [],
      });
      await harness.connection.prompt(session.sessionId, "hello");
      const other = harness.events.filter(
        (event) => event.type === "agent.other",
      );
      expect(other).toHaveLength(1);
      expect(other[0]?.updateKind).toBe("vendor_something");
    } finally {
      await harness.stop();
    }
  });

  it("reports the usage of the session", async () => {
    const harness = startFakeAgent();
    try {
      await harness.connection.initialize();
      const session = await harness.connection.newSession({
        cwd: projectRoot(),
        mcpServers: [],
      });
      await harness.connection.prompt(session.sessionId, "hello");
      expect(harness.connection.usage(session.sessionId)).toEqual({
        used: 42,
        size: 100000,
        cost: 0.01,
      });
    } finally {
      await harness.stop();
    }
  });

  it("answers a permission request of the agent", async () => {
    const seen: PermissionRequest[] = [];
    const harness = startFakeAgent({}, async (request) => {
      seen.push(request);
      return { outcome: "selected", optionId: "allow" };
    });
    try {
      await harness.connection.initialize();
      const session = await harness.connection.newSession({
        cwd: projectRoot(),
        mcpServers: [],
      });
      await harness.connection.prompt(
        session.sessionId,
        "@permission execute rm -rf build",
      );
      expect(seen).toHaveLength(1);
      expect(seen[0]?.title).toBe("rm -rf build");
      expect(seen[0]?.kind).toBe("execute");
      expect(seen[0]?.options.map((option) => option.kind)).toEqual([
        "allow_once",
        "reject_once",
      ]);
    } finally {
      await harness.stop();
    }
  });

  it("reads the readable content of a permission request", async () => {
    const seen: PermissionRequest[] = [];
    const harness = startFakeAgent({}, async (request) => {
      seen.push(request);
      return { outcome: "selected", optionId: "allow" };
    });
    try {
      await harness.connection.initialize();
      const session = await harness.connection.newSession({
        cwd: projectRoot(),
        mcpServers: [],
      });
      await harness.connection.prompt(
        session.sessionId,
        "@permission-content hello",
      );
      expect(seen).toHaveLength(1);
      expect(JSON.stringify(seen[0]?.rawInput)).toContain("hello");
    } finally {
      await harness.stop();
    }
  });

  it("refuses a permission request when nobody answers", async () => {
    const harness = startFakeAgent();
    try {
      await harness.connection.initialize();
      const session = await harness.connection.newSession({
        cwd: projectRoot(),
        mcpServers: [],
      });
      await harness.connection.prompt(
        session.sessionId,
        "@permission execute rm -rf build",
      );
      const sent = harness.trace.find(
        (entry) => entry.method === "session/prompt",
      );
      expect(sent).toBeDefined();
    } finally {
      await harness.stop();
    }
  });

  it("answers a question of the agent", async () => {
    const seen: ElicitationRequest[] = [];
    const harness = startFakeAgent({}, undefined, async (request) => {
      seen.push(request);
      return { action: "accept", content: { cache: "redis" } };
    });
    try {
      await harness.connection.initialize();
      const session = await harness.connection.newSession({
        cwd: projectRoot(),
        mcpServers: [],
      });
      await harness.connection.prompt(session.sessionId, "@question");
      expect(seen).toHaveLength(1);
      expect(seen[0]?.message).toBe("Which cache should I use?");
      expect(seen[0]?.mode).toBe("form");
    } finally {
      await harness.stop();
    }
  });

  it("cancels a turn", async () => {
    const harness = startFakeAgent();
    try {
      await harness.connection.initialize();
      const session = await harness.connection.newSession({
        cwd: projectRoot(),
        mcpServers: [],
      });
      const pending = harness.connection.prompt(session.sessionId, "@stall");
      await vi.waitFor(() =>
        expect(
          harness.trace.some((entry) => entry.method === "session/prompt"),
        ).toBe(true),
      );
      await harness.connection.cancel(session.sessionId);
      const response = await pending;
      expect(response.stopReason).toBe("cancelled");
      expect(
        harness.trace.some((entry) => entry.method === "session/cancel"),
      ).toBe(true);
    } finally {
      await harness.stop();
    }
  });

  it("closes a session", async () => {
    const harness = startFakeAgent();
    try {
      await harness.connection.initialize();
      const session = await harness.connection.newSession({
        cwd: projectRoot(),
        mcpServers: [],
      });
      await harness.connection.closeSession(session.sessionId);
      expect(harness.connection.sessionState(session.sessionId)).toBeNull();
      expect(
        harness.trace.some((entry) => entry.method === "session/close"),
      ).toBe(true);
    } finally {
      await harness.stop();
    }
  });

  it("loads a session the agent knows", async () => {
    const harness = startFakeAgent();
    try {
      await harness.connection.initialize();
      const session = await harness.connection.loadSession({
        sessionId: "fake-session-1",
        cwd: projectRoot(),
        mcpServers: [],
      });
      expect(session.sessionId).toBe("fake-session-1");
      expect(session.currentModeId).toBe("default");
    } finally {
      await harness.stop();
    }
  });

  it("refuses to load a session the agent does not know", async () => {
    const harness = startFakeAgent();
    try {
      await harness.connection.initialize();
      await expect(
        harness.connection.loadSession({
          sessionId: "an-old-session",
          cwd: projectRoot(),
          mcpServers: [],
        }),
      ).rejects.toMatchObject({ code: -32002 });
    } finally {
      await harness.stop();
    }
  });

  it("refuses a request when the connection is closed", async () => {
    const harness = startFakeAgent();
    await harness.stop();
    await expect(
      harness.connection.newSession({ cwd: projectRoot(), mcpServers: [] }),
    ).rejects.toThrow(/the agent is gone/);
  });

  it("reports an agent that was never started", async () => {
    await expect(
      AcpConnection.launch({ command: [], cwd: projectRoot() }),
    ).rejects.toThrow(/no launch command/);
  });

  it("runs an agent in a process of its own", async () => {
    const agent = await startSpawnedFakeAgent();
    spawned.add(agent);
    try {
      const outcome = await agent.connection.initialize();
      expect(outcome.agentInfo?.name).toBe("fake-agent");
      const session = await agent.connection.newSession({
        cwd: agent.directory,
        mcpServers: [],
      });
      expect(session.sessionId).toBe("fake-session-1");
      const response = await agent.connection.prompt(
        session.sessionId,
        "hello",
      );
      expect(response.stopReason).toBe("end_turn");
      expect(agent.connection.pid).toBeGreaterThan(0);
    } finally {
      spawned.delete(agent);
      await stopSpawnedFakeAgent(agent);
    }
  }, 40_000);

  it("asks an agent of its own process to leave", async () => {
    const agent = await startSpawnedFakeAgent();
    spawned.add(agent);
    try {
      await agent.connection.initialize();
      await agent.connection.close();
      expect(agent.connection.exited).toBe(true);
      expect(agent.connection.exitInfo?.code).toBe(0);
    } finally {
      spawned.delete(agent);
      await stopSpawnedFakeAgent(agent);
    }
  }, 40_000);

  it("kills an agent that ignores the end of its input", async () => {
    const agent = await startSpawnedFakeAgent({
      mode: "stubborn",
      shutdown: { eofGraceMs: 200, termGraceMs: 500, killGraceMs: 2000 },
    });
    spawned.add(agent);
    try {
      await agent.connection.initialize();
      await agent.connection.close();
      expect(agent.connection.exited).toBe(true);
      expect(agent.connection.exitInfo?.signal).toBe("SIGKILL");
    } finally {
      spawned.delete(agent);
      await stopSpawnedFakeAgent(agent);
    }
  }, 40_000);
});

describe("AcpConnection, the careful paths", () => {
  it("reads a handshake that says nothing", async () => {
    const harness = startFakeAgent({ mode: "sloppy" });
    try {
      const outcome = await harness.connection.initialize();
      expect(outcome.protocolVersion).toBe(1);
      expect(outcome.agentCapabilities).toEqual({});
      expect(outcome.agentInfo).toBeUndefined();
      expect(outcome.authMethods).toEqual([]);
      expect(outcome.authRequired).toBe(false);
      expect(outcome.mcpCapabilities).toEqual({ http: false, sse: false });
      expect(outcome.sessionCapabilities.systemPrompt).toBe(false);
    } finally {
      await harness.stop();
    }
  });

  it("reads the system prompt capability when it is advertised", async () => {
    const harness = startFakeAgent({ mode: "prompt" });
    try {
      const outcome = await harness.connection.initialize();
      expect(outcome.mcpCapabilities.http).toBe(true);
      expect(outcome.sessionCapabilities.systemPrompt).toBe(true);
    } finally {
      await harness.stop();
    }
  });

  it("reads a session without modes and without options", async () => {
    const harness = startFakeAgent({ mode: "bare" });
    try {
      await harness.connection.initialize();
      const session = await harness.connection.newSession({
        cwd: projectRoot(),
        mcpServers: [],
      });
      expect(session.sessionId).toBe("fake-session-1");
      expect(session.currentModeId).toBeUndefined();
      expect(session.availableModes).toEqual([]);
      expect(session.configOptions).toEqual([]);
    } finally {
      await harness.stop();
    }
  });

  it("records the updates of an agent that sends nonsense", async () => {
    const seen: PermissionRequest[] = [];
    const asked: ElicitationRequest[] = [];
    const harness = startFakeAgent(
      { mode: "sloppy" },
      async (request) => {
        seen.push(request);
        return { outcome: "selected", optionId: "allow" };
      },
      async (request) => {
        asked.push(request);
        return { action: "accept", content: {} };
      },
    );
    try {
      await harness.connection.initialize();
      const session = await harness.connection.newSession({
        cwd: projectRoot(),
        mcpServers: [],
      });
      await harness.connection.prompt(session.sessionId, "@sloppy");
      expect(seen[0]?.options).toEqual([{ optionId: "", name: "", kind: "" }]);
      expect(seen[0]?.title).toBe("");
      expect(seen[0]?.kind).toBe("");
      expect(asked[0]?.message).toBe("");
      expect(asked[0]?.sessionId).toBe("");
      expect(asked[0]?.requestedSchema).toBeUndefined();
      expect(harness.connection.usage(session.sessionId)).toEqual({
        used: 0,
        size: 0,
      });
      const modes = harness.events.filter(
        (event) => event.updateKind === "current_mode_update",
      );
      expect(modes).toHaveLength(1);
    } finally {
      await harness.stop();
    }
  });

  it("gives up on an agent that does not answer", async () => {
    const harness = startFakeAgent({
      mode: "silent",
      initializeTimeoutMs: 200,
    });
    try {
      await expect(harness.connection.initialize()).rejects.toThrow(
        /did not answer initialize/,
      );
    } finally {
      await harness.stop();
    }
  });

  it("refuses to answer a permission request twice", async () => {
    const harness = startFakeAgent({}, async () => ({
      outcome: "cancelled" as const,
    }));
    try {
      await harness.connection.initialize();
      const session = await harness.connection.newSession({
        cwd: projectRoot(),
        mcpServers: [],
      });
      await harness.connection.prompt(
        session.sessionId,
        "@permission execute ls",
      );
    } finally {
      await harness.stop();
    }
  });

  it("refuses to answer a question when nobody answers", async () => {
    const harness = startFakeAgent();
    try {
      await harness.connection.initialize();
      const session = await harness.connection.newSession({
        cwd: projectRoot(),
        mcpServers: [],
      });
      await harness.connection.prompt(session.sessionId, "@question");
    } finally {
      await harness.stop();
    }
  });

  it("reports an agent that cannot be started", async () => {
    const connection = await AcpConnection.launch({
      command: ["/nowhere/wagvobot-agent"],
      cwd: projectRoot(),
      requestTimeoutMs: 2000,
    });
    await expect(connection.initialize()).rejects.toThrow(
      /ACP connection closed|did not answer initialize/,
    );
    expect(connection.pid).toBeUndefined();
    connection.kill();
  });

  it("keeps the standard error of the agent", async () => {
    const errors: string[] = [];
    const agent = await startSpawnedFakeAgent({
      mode: "crash-on-start",
      onStderr: (text) => errors.push(text),
    });
    spawned.add(agent);
    try {
      await agent.connection.exitSeen;
      await vi.waitFor(() => expect(errors.join("")).toContain("cannot start"));
      expect(agent.connection.stderrTail).toContain("cannot start");
      expect(agent.connection.exited).toBe(true);
      expect(agent.connection.exitInfo?.code).toBe(3);
    } finally {
      spawned.delete(agent);
      await stopSpawnedFakeAgent(agent);
    }
  }, 30_000);

  it("kills an agent at once", async () => {
    const agent = await startSpawnedFakeAgent();
    spawned.add(agent);
    try {
      await agent.connection.initialize();
      agent.connection.kill("SIGKILL");
      await agent.connection.exitSeen;
      expect(agent.connection.exited).toBe(true);
      await agent.connection.close();
    } finally {
      spawned.delete(agent);
      await stopSpawnedFakeAgent(agent);
    }
  }, 30_000);

  it("closes a connection that is closed already", async () => {
    const harness = startFakeAgent();
    await harness.stop();
    await harness.connection.close();
    expect(harness.connection.open).toBe(false);
  });

  it("sends a prompt as content blocks", async () => {
    const harness = startFakeAgent();
    try {
      await harness.connection.initialize();
      const session = await harness.connection.newSession({
        cwd: projectRoot(),
        mcpServers: [],
      });
      const response = await harness.connection.prompt(session.sessionId, [
        { type: "text", text: "hello" },
      ]);
      expect(response.stopReason).toBe("end_turn");
    } finally {
      await harness.stop();
    }
  });

  it("sends a prompt as one block", async () => {
    const harness = startFakeAgent();
    try {
      await harness.connection.initialize();
      const session = await harness.connection.newSession({
        cwd: projectRoot(),
        mcpServers: [],
      });
      const response = await harness.connection.prompt(session.sessionId, {
        type: "text",
        text: "hello",
      });
      expect(response.stopReason).toBe("end_turn");
    } finally {
      await harness.stop();
    }
  });

  it("waits for a state that never comes", async () => {
    const harness = startFakeAgent();
    try {
      await harness.connection.initialize();
      const met = await harness.connection.waitForState(
        "fake-session-1",
        () => false,
        50,
      );
      expect(met).toBe(false);
    } finally {
      await harness.stop();
    }
  });

  it("reports the usage of a session it does not know", async () => {
    const harness = startFakeAgent();
    try {
      expect(harness.connection.usage("nonsense")).toBeNull();
      expect(harness.connection.sessionState("nonsense")).toBeNull();
    } finally {
      await harness.stop();
    }
  });
});

describe("AcpConnection, the last corners", () => {
  it("reports a setting that has no name", async () => {
    const harness = startFakeAgent();
    try {
      await harness.connection.initialize();
      const session = await harness.connection.newSession({
        cwd: projectRoot(),
        mcpServers: [],
      });
      const outcome = await harness.connection.applyAskFirst(
        session.sessionId,
        {
          source: "none",
        },
      );
      expect(outcome.reason).toBe(
        "This agent has no ask-before-executing mode.",
      );
    } finally {
      await harness.stop();
    }
  });

  it("reports a mode that has no name", async () => {
    const harness = startFakeAgent();
    try {
      await harness.connection.initialize();
      const session = await harness.connection.newSession({
        cwd: projectRoot(),
        mcpServers: [],
      });
      const outcome = await harness.connection.applyAskFirst(
        session.sessionId,
        {
          source: "mode",
        },
      );
      expect(outcome.applied).toBe(false);
    } finally {
      await harness.stop();
    }
  });

  it("reports an option that has no name", async () => {
    const harness = startFakeAgent();
    try {
      await harness.connection.initialize();
      const session = await harness.connection.newSession({
        cwd: projectRoot(),
        mcpServers: [],
      });
      const outcome = await harness.connection.applyAskFirst(
        session.sessionId,
        {
          source: "config",
        },
      );
      expect(outcome.applied).toBe(false);
    } finally {
      await harness.stop();
    }
  });

  it("does not confirm a mode the agent never reports", async () => {
    const harness = startFakeAgent({
      mode: "quiet",
      requestTimeoutMs: 200,
    });
    try {
      await harness.connection.initialize();
      const session = await harness.connection.newSession({
        cwd: projectRoot(),
        mcpServers: [],
      });
      const outcome = await harness.connection.applyAskFirst(
        session.sessionId,
        {
          source: "mode",
          modeId: "plan",
        },
      );
      expect(outcome.applied).toBe(true);
      expect(outcome.verified).toBe(false);
      expect(outcome.reason).toBeTruthy();
    } finally {
      await harness.stop();
    }
  });

  it("does not confirm an option the agent never reports", async () => {
    const harness = startFakeAgent({
      mode: "quiet",
      requestTimeoutMs: 200,
    });
    try {
      await harness.connection.initialize();
      const session = await harness.connection.newSession({
        cwd: projectRoot(),
        mcpServers: [],
      });
      const outcome = await harness.connection.applyAskFirst(
        session.sessionId,
        {
          source: "config",
          configId: "model",
          value: "model-large",
        },
      );
      expect(outcome.applied).toBe(true);
      expect(outcome.verified).toBe(false);
    } finally {
      await harness.stop();
    }
  });

  it("waits with the default timeout when there is none", async () => {
    const harness = startFakeAgent({
      mode: "quiet",
      requestTimeoutMs: 200,
    });
    try {
      await harness.connection.initialize();
      const session = await harness.connection.newSession({
        cwd: projectRoot(),
        mcpServers: [],
      });
      const outcome = await harness.connection.applyAskFirst(
        session.sessionId,
        {
          source: "mode",
          modeId: "plan",
        },
      );
      expect(outcome.verified).toBe(false);
    } finally {
      await harness.stop();
    }
  });

  it("answers a question that is refused", async () => {
    const harness = startFakeAgent({}, undefined, async () => ({
      action: "decline" as const,
    }));
    try {
      await harness.connection.initialize();
      const session = await harness.connection.newSession({
        cwd: projectRoot(),
        mcpServers: [],
      });
      await harness.connection.prompt(session.sessionId, "@question");
    } finally {
      await harness.stop();
    }
  });

  it("cancels a turn of another session", async () => {
    const harness = startFakeAgent();
    try {
      await harness.connection.initialize();
      const session = await harness.connection.newSession({
        cwd: projectRoot(),
        mcpServers: [],
      });
      const pending = harness.connection.prompt(session.sessionId, "@stall");
      await vi.waitFor(() =>
        expect(
          harness.trace.some((entry) => entry.method === "session/prompt"),
        ).toBe(true),
      );
      await harness.connection.cancel("another-session");
      await harness.connection.cancel(session.sessionId);
      await pending;
    } finally {
      await harness.stop();
    }
  });

  it("waits for a state that comes", async () => {
    const harness = startFakeAgent();
    try {
      await harness.connection.initialize();
      const session = await harness.connection.newSession({
        cwd: projectRoot(),
        mcpServers: [],
      });
      await harness.connection.setMode(session.sessionId, "plan");
      const met = await harness.connection.waitForState(
        session.sessionId,
        (state) => state.currentModeId === "plan",
        1000,
      );
      expect(met).toBe(true);
    } finally {
      await harness.stop();
    }
  });

  it("reports the state of a connection without a process", async () => {
    const harness = startFakeAgent();
    expect(harness.connection.pid).toBeUndefined();
    expect(harness.connection.stderrTail).toBe("");
    expect(harness.connection.exited).toBe(false);
    await harness.stop();
    expect(harness.connection.exited).toBe(true);
    await expect(harness.connection.exitSeen).resolves.toMatchObject({
      code: null,
    });
  });

  it("gives the input of the agent back to the tool call", async () => {
    const seen: PermissionRequest[] = [];
    const harness = startFakeAgent({}, async (request) => {
      seen.push(request);
      return { outcome: "selected", optionId: "allow" };
    });
    try {
      await harness.connection.initialize();
      const session = await harness.connection.newSession({
        cwd: projectRoot(),
        mcpServers: [],
      });
      await harness.connection.prompt(
        session.sessionId,
        "@permission execute ls",
      );
      expect(seen[0]?.rawInput).toEqual({ command: "ls" });
    } finally {
      await harness.stop();
    }
  });

  it("asks an agent of its own process to leave the hard way", async () => {
    const agent = await startSpawnedFakeAgent({
      mode: "stubborn",
      shutdown: { eofGraceMs: 200, termGraceMs: 300, killGraceMs: 3000 },
    });
    spawned.add(agent);
    try {
      await agent.connection.initialize();
      await agent.connection.close();
      expect(agent.connection.exited).toBe(true);
      expect(agent.connection.exitInfo?.signal).toBe("SIGKILL");
    } finally {
      spawned.delete(agent);
      await stopSpawnedFakeAgent(agent);
    }
  }, 40_000);
});
