import path from "node:path";
import { describe, expect, it } from "vitest";
import { projectRoot } from "../config.js";
import {
  AGENT_BRIDGE_ARGUMENT,
  AGENT_ENDPOINT_VARIABLE,
  AGENT_TOKEN_VARIABLE,
  agentEnvironmentText,
  collaborationMcpServer,
  parentPathOf,
} from "./agent-environment.js";
import { agentDepth, agentToolsFor } from "./agent-tools.js";

describe("the collaboration server", () => {
  it("uses the endpoint and a bearer header when HTTP is advertised", () => {
    const server = collaborationMcpServer({
      endpoint: "http://127.0.0.1:3001/agent",
      token: "secret-token",
      http: true,
    });
    expect(server).toEqual({
      type: "http",
      name: "wagvobot",
      url: "http://127.0.0.1:3001/agent",
      headers: [{ name: "authorization", value: "Bearer secret-token" }],
    });
  });

  it("starts the bridge with the token in the environment, not the arguments", () => {
    const server = collaborationMcpServer({
      endpoint: "http://127.0.0.1:3001/agent",
      token: "secret-token",
      http: false,
    }) as {
      name: string;
      command: string;
      args: string[];
      env: { name: string; value: string }[];
      type?: string;
    };
    expect(server.type).toBeUndefined();
    expect(server.name).toBe("wagvobot");
    expect(path.isAbsolute(server.command)).toBe(true);
    expect(server.args[0]).toBe(path.join(projectRoot(), "dist", "cli.js"));
    expect(server.args[1]).toBe(AGENT_BRIDGE_ARGUMENT);
    expect(server.args).not.toContain("secret-token");
    expect(JSON.stringify(server.args)).not.toContain("secret-token");
    expect(server.env).toEqual([
      {
        name: AGENT_ENDPOINT_VARIABLE,
        value: "http://127.0.0.1:3001/agent",
      },
      { name: AGENT_TOKEN_VARIABLE, value: "secret-token" },
    ]);
  });
});

describe("the environment of an agent", () => {
  const base = {
    path: "/root",
    parent: null,
    workspace: "/work",
    tools: ["spawn_agent", "list_agents"],
    concurrency: 4,
    depthLimit: 1,
  };

  it("describes a root that faces the user", () => {
    const text = agentEnvironmentText(base);
    expect(text).toContain("/root");
    expect(text).toContain("user");
    expect(text).toContain("/work");
    expect(text).toContain("spawn_agent, list_agents");
    expect(text).toContain("4 turn(s)");
    expect(text).toContain("1 level(s)");
  });

  it("describes a child that faces its parent", () => {
    const text = agentEnvironmentText({
      ...base,
      path: "/root/child",
      parent: "/root",
    });
    expect(text).toContain("/root/child");
    expect(text).toContain("the agent at /root");
    expect(text).not.toContain("user directly");
  });

  it("appends the configured paragraph and prescribes no delegation", () => {
    const text = agentEnvironmentText({
      ...base,
      extra: "  The team ships on Fridays.  ",
    });
    expect(text.endsWith("The team ships on Fridays.")).toBe(true);
    expect(text.toLowerCase()).not.toContain("delegate");
  });
});

describe("the parent of a path", () => {
  it("is the path without its last segment", () => {
    expect(parentPathOf("/root")).toBeNull();
    expect(parentPathOf("/root/child")).toBe("/root");
    expect(parentPathOf("/root/child/grandchild")).toBe("/root/child");
  });
});

describe("the depth of an agent", () => {
  it("is measured from the path when the tree is not given", () => {
    expect(agentDepth(undefined, "/root")).toBe(0);
    expect(agentDepth(undefined, "/root/child")).toBe(1);
    expect(agentDepth(undefined, "/root/child/grandchild")).toBe(2);
  });
});

describe("the tools of a depth", () => {
  it("gives every tool below the limit", () => {
    const names = agentToolsFor(0, 1).map((tool) => tool.name);
    expect(names).toContain("spawn_agent");
    expect(names).toContain("close_agent");
    expect(names).toContain("interrupt_agent");
  });

  it("hides the three lifecycle tools at the limit", () => {
    const names = agentToolsFor(1, 1).map((tool) => tool.name);
    expect(names).not.toContain("spawn_agent");
    expect(names).not.toContain("close_agent");
    expect(names).not.toContain("interrupt_agent");
    expect(names).toContain("send_message");
    expect(names).toContain("board_post");
  });
});
