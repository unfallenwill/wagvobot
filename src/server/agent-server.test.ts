import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRuntimeState } from "../runtime/state.js";
import { agentEndpointHandler, tokenFromRequest } from "./agent-server.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * A fresh directory for a test.
 *
 * @returns The path of the directory.
 */
function scratch(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-agent-"));
  directories.push(directory);
  return directory;
}

/**
 * The endpoint, running on an ephemeral port of the loopback.
 *
 * @param instructions - The paragraph appended to the opening, when it is given.
 * @returns The state, the tokens and the URL of the endpoint.
 */
async function startEndpoint(instructions?: string): Promise<{
  state: ReturnType<typeof createRuntimeState>;
  token: string;
  url: string;
  close: () => Promise<void>;
}> {
  const configDir = scratch();
  if (instructions) {
    writeFileSync(
      path.join(configDir, "config.json"),
      JSON.stringify({ team: { instructions } }),
    );
  }
  const state = createRuntimeState({ configDir });
  const session = await state.sessions.create({
    agentKind: "codex",
    workspace: "/tmp",
  });
  const token = state.tokens.issue(session.id, "/root");
  const app = express();
  app.use(express.json());
  app.all("/agent", agentEndpointHandler({ state, tokens: state.tokens }));
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const port = (server.address() as AddressInfo).port;
  return {
    state,
    token,
    url: `http://127.0.0.1:${port}/agent`,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

describe("the token of a request", () => {
  it("is read from the authorization header", () => {
    expect(
      tokenFromRequest({ headers: { authorization: "Bearer abc" } } as never),
    ).toBe("abc");
  });

  it("is not there when the header is not one", () => {
    expect(tokenFromRequest({ headers: {} } as never)).toBeUndefined();
    expect(
      tokenFromRequest({ headers: { authorization: "Basic abc" } } as never),
    ).toBeUndefined();
    expect(
      tokenFromRequest({ headers: { authorization: "Bearer " } } as never),
    ).toBeUndefined();
  });
});

describe("the endpoint of the agents", () => {
  it("carries the budget code in the structured content", async () => {
    const endpoint = await startEndpoint();
    const listed = endpoint.state.sessions.list()[0];
    if (!listed) throw new Error("the endpoint created no session");
    const session = endpoint.state.sessions.get(listed.id);
    if (!session) throw new Error("the endpoint session is missing");
    session.setState("paused");
    const client = new Client({ name: "test", version: "1.0.0" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(endpoint.url), {
          requestInit: {
            headers: { authorization: `Bearer ${endpoint.token}` },
          },
        }),
      );
      const answer = await client.callTool({
        name: "send_message",
        arguments: { target: "/root/child", message: "hello" },
      });
      expect(answer.isError).toBe(true);
      expect(answer.structuredContent).toMatchObject({
        code: "budget_exhausted",
      });
      expect(JSON.stringify(answer.content)).toContain("budget_exhausted");
    } finally {
      await client.close();
      await endpoint.close();
    }
  });

  it("records a tool that throws and answers with an error", async () => {
    const endpoint = await startEndpoint();
    const listed = endpoint.state.sessions.list()[0];
    if (!listed) throw new Error("the endpoint created no session");
    const session = endpoint.state.sessions.get(listed.id);
    if (!session) throw new Error("the endpoint session is missing");
    const spawn = vi
      .spyOn(session, "spawn")
      .mockRejectedValue(new Error("the spawner exploded"));
    const client = new Client({ name: "test", version: "1.0.0" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(endpoint.url), {
          requestInit: {
            headers: { authorization: `Bearer ${endpoint.token}` },
          },
        }),
      );
      const answer = await client.callTool({
        name: "spawn_agent",
        arguments: { task_name: "child", message: "do the thing" },
      });
      expect(answer.isError).toBe(true);
      expect(answer.structuredContent).toMatchObject({
        code: "tool_failed",
        message: "the spawner exploded",
      });
      const events = session.log.readAll();
      const called = events.find(
        (event) =>
          event.type === "runtime.tool_called" &&
          event.data.tool === "spawn_agent",
      );
      const returned = events
        .filter(
          (event) =>
            event.type === "runtime.tool_returned" &&
            event.data.tool === "spawn_agent",
        )
        .at(-1);
      expect(called).toBeDefined();
      expect(returned?.data).toMatchObject({
        tool: "spawn_agent",
        errorCode: "tool_failed",
        isError: true,
        cause: called?.seq,
      });
      expect(JSON.stringify(returned?.data.result)).toContain(
        "the spawner exploded",
      );
      // A rejection that is not an Error is recorded the same way.
      spawn.mockRejectedValue("the spawner vanished");
      const again = await client.callTool({
        name: "spawn_agent",
        arguments: { task_name: "child", message: "do the thing" },
      });
      expect(again.isError).toBe(true);
      expect(again.structuredContent).toMatchObject({
        code: "tool_failed",
        message: "the spawner vanished",
      });
    } finally {
      spawn.mockRestore();
      await client.close();
      await endpoint.close();
    }
  });

  it("refuses a request with a wrong token", async () => {
    const endpoint = await startEndpoint();
    const client = new Client({ name: "test", version: "1.0.0" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(endpoint.url), {
          requestInit: { headers: { authorization: "Bearer wrong" } },
        }),
      );
      const answer = await client.callTool({
        name: "list_agents",
        arguments: {},
      });
      expect(answer.isError).toBe(true);
      expect(JSON.stringify(answer.content)).toContain("token is not in force");
    } finally {
      await client.close();
      await endpoint.close();
    }
  });

  it("serves the tools of a caller with a valid token", async () => {
    const endpoint = await startEndpoint();
    const client = new Client({ name: "test", version: "1.0.0" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(endpoint.url), {
          requestInit: {
            headers: { authorization: `Bearer ${endpoint.token}` },
          },
        }),
      );
      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name)).toContain("list_agents");
      const answer = await client.callTool({
        name: "list_agents",
        arguments: {},
      });
      expect(JSON.stringify(answer.content)).toContain("/root");
      expect(answer.structuredContent).toBeDefined();
    } finally {
      await client.close();
      await endpoint.close();
    }
  });

  it("refuses a request that carries no token", async () => {
    const endpoint = await startEndpoint();
    const client = new Client({ name: "test", version: "1.0.0" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(endpoint.url)),
      );
      const answer = await client.callTool({
        name: "list_agents",
        arguments: {},
      });
      expect(answer.isError).toBe(true);
      expect(JSON.stringify(answer.content)).toContain("token is not in force");
    } finally {
      await client.close();
      await endpoint.close();
    }
  });

  it("does not let a forged author change who wrote a post", async () => {
    const endpoint = await startEndpoint();
    const client = new Client({ name: "test", version: "1.0.0" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(endpoint.url), {
          requestInit: {
            headers: { authorization: `Bearer ${endpoint.token}` },
          },
        }),
      );
      const answer = await client.callTool({
        name: "board_post",
        arguments: {
          text: "a post with a forged author",
          channel: "general",
          author: "/root/somebody-else",
        },
      });
      expect(answer.isError).toBeUndefined();
      // The agent-side server always answers with a structured result
      // (FR-G-3), and the author is the token-bound caller.
      expect(answer.structuredContent).toBeDefined();
      const post = (answer.structuredContent as { post: { author: string } })
        .post;
      expect(post.author).toBe("/root");
    } finally {
      await client.close();
      await endpoint.close();
    }
  });

  it("never writes the token into the event log of the session", async () => {
    const endpoint = await startEndpoint();
    const client = new Client({ name: "test", version: "1.0.0" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(endpoint.url), {
          requestInit: {
            headers: { authorization: `Bearer ${endpoint.token}` },
          },
        }),
      );
      await client.callTool({ name: "list_agents", arguments: {} });
      await client.callTool({
        name: "board_post",
        arguments: { text: "a post", channel: "general" },
      });
      const id = endpoint.state.sessions.list()[0]?.id ?? "";
      const session = endpoint.state.sessions.get(id);
      expect(session).not.toBeNull();
      expect(JSON.stringify(session?.log.readAll())).not.toContain(
        endpoint.token,
      );
      expect(JSON.stringify(session?.metadata)).not.toContain(endpoint.token);
    } finally {
      await client.close();
      await endpoint.close();
    }
  });

  it("does not let a tool argument change the identity of the caller", async () => {
    const endpoint = await startEndpoint();
    const client = new Client({ name: "test", version: "1.0.0" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(endpoint.url), {
          requestInit: {
            headers: { authorization: `Bearer ${endpoint.token}` },
          },
        }),
      );
      const answer = await client.callTool({
        name: "list_agents",
        arguments: { agent_path: "/root/somebody-else" },
      });
      const text = JSON.stringify(answer.content);
      expect(text).toContain("/root");
      expect(text).not.toContain("somebody-else");
    } finally {
      await client.close();
      await endpoint.close();
    }
  });
});

describe("the environment of the caller", () => {
  it("tells the root whom it faces and which tools it has", async () => {
    const endpoint = await startEndpoint("The team ships on Fridays.");
    const client = new Client({ name: "test", version: "1.0.0" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(endpoint.url), {
          requestInit: {
            headers: { authorization: `Bearer ${endpoint.token}` },
          },
        }),
      );
      const instructions = client.getInstructions() ?? "";
      expect(instructions).toContain("/root");
      expect(instructions).toContain("user");
      expect(instructions).toContain("/tmp");
      expect(instructions).toContain("spawn_agent");
      expect(instructions).toContain("4 turn(s)");
      expect(instructions).toContain("1 level(s)");
      expect(instructions).toContain("The team ships on Fridays.");
      expect(instructions.toLowerCase()).not.toContain("delegate");

      const tools = await client.listTools();
      const names = tools.tools.map((tool) => tool.name);
      expect(names).toContain("spawn_agent");
      expect(names).toContain("close_agent");
      expect(names).toContain("interrupt_agent");
    } finally {
      await client.close();
      await endpoint.close();
    }
  });

  it("tells a child whom it faces and hides the lifecycle tools at the limit", async () => {
    const endpoint = await startEndpoint();
    const id = endpoint.state.sessions.list()[0]?.id ?? "";
    const session = endpoint.state.sessions.get(id);
    expect(session).not.toBeNull();
    session?.apply(
      session.log.append("agent.spawned", "/root/child", {
        kind: "codex",
        name: "child",
      }),
    );
    const childToken = endpoint.state.tokens.issue(id, "/root/child");
    const client = new Client({ name: "test", version: "1.0.0" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(endpoint.url), {
          requestInit: {
            headers: { authorization: `Bearer ${childToken}` },
          },
        }),
      );
      const instructions = client.getInstructions() ?? "";
      expect(instructions).toContain("/root/child");
      expect(instructions).toContain("the agent at /root");
      expect(instructions).not.toContain("user directly");

      const tools = await client.listTools();
      const names = tools.tools.map((tool) => tool.name);
      expect(names).not.toContain("spawn_agent");
      expect(names).not.toContain("close_agent");
      expect(names).not.toContain("interrupt_agent");
      expect(names).toContain("send_message");
      expect(names).toContain("board_post");

      const refused = await client
        .callTool({
          name: "spawn_agent",
          arguments: { task_name: "nobody", message: "do it" },
        })
        .then((answer) => answer.isError === true)
        .catch(() => true);
      expect(refused).toBe(true);
    } finally {
      await client.close();
      await endpoint.close();
    }
  });
});
