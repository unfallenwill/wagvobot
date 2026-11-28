import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  collaborationToolName,
  ownCollaborationDecision,
  permissionToolCall,
  withToolCall,
} from "./agents.js";
import { rejectPermissionOptions } from "./acp/adapter.js";
import { codexAdapter } from "./acp/adapters/codex.js";
import {
  readPermissionRequest,
  readablePermissionContent,
} from "./acp/connection.js";
import { SessionManager } from "./session.js";
import type { PermissionRequest } from "./types.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * A fresh directory for a test.
 * @returns The path of the directory.
 */
function scratch(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-correlate-"));
  directories.push(directory);
  return directory;
}

/**
 * A session with no agent process, for the tool-call record.
 * @returns The created record, before any agent is started.
 */
async function session() {
  const manager = new SessionManager({ configDir: scratch() });
  return manager.create({ agentKind: "codex", workspace: "/tmp" });
}

describe("the name of a collaboration tool", () => {
  it("recognises the raw input of the injected server", () => {
    expect(
      collaborationToolName({
        rawInput: { server: "wagvobot", tool: "spawn_agent" },
      }),
    ).toBe("spawn_agent");
  });

  it("recognises the title when the raw input names another server", () => {
    expect(
      collaborationToolName({
        rawInput: { server: "other", tool: "spawn_agent" },
        title: "mcp.wagvobot.wait_agent",
      }),
    ).toBe("wait_agent");
  });

  it("returns null for another tool, another server and another title", () => {
    expect(
      collaborationToolName({
        rawInput: { server: "wagvobot", tool: "not_a_tool" },
      }),
    ).toBeNull();
    expect(
      collaborationToolName({ title: "mcp.wagvobot.not_a_tool" }),
    ).toBeNull();
    expect(collaborationToolName({ title: "exec_command" })).toBeNull();
  });
});

/** A permission request with the two options the adapter recognises. */
const REQUEST: PermissionRequest = {
  sessionId: "s",
  title: "",
  kind: "execute",
  options: [
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "reject", name: "Reject", kind: "reject_once" },
  ],
};

describe("the automatic decision for a collaboration tool", () => {
  it("returns null without a tool call or an adapter", () => {
    expect(
      ownCollaborationDecision(REQUEST, undefined, codexAdapter),
    ).toBeNull();
    expect(
      ownCollaborationDecision(
        REQUEST,
        { title: "mcp.wagvobot.spawn_agent" },
        undefined,
      ),
    ).toBeNull();
  });

  it("returns null for another tool and for unrecognised options", () => {
    expect(
      ownCollaborationDecision(
        REQUEST,
        { title: "exec_command" },
        codexAdapter,
      ),
    ).toBeNull();
    expect(
      ownCollaborationDecision(
        REQUEST,
        { title: "mcp.wagvobot.spawn_agent" },
        { ...codexAdapter, mapPermission: rejectPermissionOptions },
      ),
    ).toBeNull();
  });

  it("approves a collaboration tool once", () => {
    expect(
      ownCollaborationDecision(
        REQUEST,
        { title: "mcp.wagvobot.spawn_agent" },
        codexAdapter,
      ),
    ).toEqual({ name: "spawn_agent", optionId: "allow" });
  });
});

describe("filling a permission request from its tool call", () => {
  it("returns the request unchanged without a tool call", () => {
    expect(withToolCall(REQUEST, undefined)).toBe(REQUEST);
  });

  it("takes the title, name and raw input from the update", () => {
    const filled = withToolCall(REQUEST, {
      title: "git status",
      name: "exec_command",
      rawInput: { command: "git status" },
    });
    expect(filled.title).toBe("git status");
    expect(filled.name).toBe("exec_command");
    expect(filled.rawInput).toEqual({ command: "git status" });
  });

  it("keeps the fields the request already has", () => {
    const own: PermissionRequest = {
      ...REQUEST,
      title: "mine",
      name: "own",
      rawInput: { command: "own" },
    };
    const filled = withToolCall(own, {
      title: "other",
      name: "other",
      rawInput: { command: "other" },
    });
    expect(filled.title).toBe("mine");
    expect(filled.name).toBe("own");
    expect(filled.rawInput).toEqual({ command: "own" });
  });

  it("leaves out a name and an input the update does not have", () => {
    const filled = withToolCall(REQUEST, { title: "git status" });
    expect("name" in filled).toBe(false);
    expect("rawInput" in filled).toBe(false);
  });
});

describe("the readable content of a permission request", () => {
  it("joins text and nested content blocks", () => {
    expect(
      readablePermissionContent([
        { type: "text", text: "a" },
        { type: "content", content: { type: "text", text: "b" } },
      ]),
    ).toBe("a\nb");
  });

  it("ignores other blocks, an empty list and a value that is not a list", () => {
    expect(
      readablePermissionContent([{ type: "image", data: "x" }]),
    ).toBeUndefined();
    expect(readablePermissionContent([])).toBeUndefined();
    expect(readablePermissionContent("text")).toBeUndefined();
  });

  it("reads a request that only names its tool-call id", () => {
    const request = readPermissionRequest({
      sessionId: "s",
      toolCall: { toolCallId: "t", kind: "execute" },
    });
    expect(request).toMatchObject({
      sessionId: "s",
      toolCallId: "t",
      title: "",
      kind: "execute",
    });
    expect(request.rawInput).toBeUndefined();
  });

  it("falls back to the tool name for the title and keeps the raw input", () => {
    const request = readPermissionRequest({
      sessionId: "s",
      toolCall: {
        name: "mcp.wagvobot.spawn_agent",
        kind: "execute",
        rawInput: { command: "x" },
      },
    });
    expect(request.name).toBe("mcp.wagvobot.spawn_agent");
    expect(request.title).toBe("mcp.wagvobot.spawn_agent");
    expect(request.rawInput).toEqual({ command: "x" });
  });

  it("handles a request without a tool call", () => {
    expect(readPermissionRequest({ sessionId: "s" })).toEqual({
      sessionId: "s",
      title: "",
      kind: "",
    });
  });
});

describe("the tool call of a permission request", () => {
  it("finds the update by its tool-call id", async () => {
    const created = await session();
    created.log.append("agent.tool_call", "/root", {
      toolCallId: "a",
      status: "in_progress",
      title: "first",
    });
    created.log.append("agent.tool_call", "/root", {
      toolCallId: "b",
      status: "pending",
      title: "second",
    });
    expect(permissionToolCall(created, "/root", "a")?.title).toBe("first");
    expect(permissionToolCall(created, "/root", "b")?.title).toBe("second");
  });

  it("uses the latest active update when no id is given", async () => {
    const created = await session();
    created.log.append("agent.tool_call", "/root", {
      toolCallId: "a",
      status: "completed",
      title: "old",
    });
    created.log.append("agent.tool_call", "/root", {
      toolCallId: "b",
      status: "in_progress",
      title: "active",
    });
    expect(permissionToolCall(created, "/root")?.title).toBe("active");
  });

  it("returns an inactive update only when no id is given", async () => {
    const created = await session();
    created.log.append("agent.tool_call", "/root", {
      toolCallId: "a",
      status: "completed",
      title: "old",
    });
    expect(permissionToolCall(created, "/root")?.title).toBe("old");
  });

  it("returns undefined when nothing matches", async () => {
    const created = await session();
    expect(permissionToolCall(created, "/root", "missing")).toBeUndefined();
    created.log.append("agent.tool_call", "/root", {
      toolCallId: "a",
      status: "in_progress",
    });
    expect(permissionToolCall(created, "/root", "other")).toBeUndefined();
    expect(permissionToolCall(created, "/root/child")).toBeUndefined();
  });
});
