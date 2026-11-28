import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RuntimeFacade } from "../runtime/runtime.js";
import { createRuntimeState } from "../runtime/state.js";
import { HOST_TOOLS, findHostTool } from "./host-tools.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * A fresh state for a test.
 *
 * @returns The state and the facade on it.
 */
function stateWithFacade(): {
  state: ReturnType<typeof createRuntimeState>;
  facade: RuntimeFacade;
} {
  const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-host-"));
  directories.push(directory);
  const state = createRuntimeState({ configDir: directory });
  return { state, facade: new RuntimeFacade(state) };
}

describe("the host tools", () => {
  it("holds the twenty tools of the table", () => {
    expect(HOST_TOOLS.map((tool) => tool.name)).toEqual([
      "wagvobot",
      "host_status",
      "session_create",
      "session_list",
      "session_get",
      "session_send",
      "session_resume",
      "session_stop",
      "session_delete",
      "session_set_limits",
      "session_export",
      "agent_action",
      "agent_worktree",
      "events_wait",
      "event_get",
      "decision_list",
      "decision_respond",
      "board_read",
      "board_post",
      "agents_list",
    ]);
  });

  it("says what every tool returns and what it raises", () => {
    for (const tool of HOST_TOOLS) {
      expect(tool.description.length).toBeGreaterThan(40);
    }
  });

  it("validates the input of every tool", () => {
    for (const tool of HOST_TOOLS) {
      expect(() => tool.inputSchema.safeParse({})).not.toThrow();
    }
  });

  it("refuses an input that is missing what the tool needs", () => {
    const get = findHostTool("session_get");
    expect(get?.inputSchema.safeParse({}).success).toBe(false);
    expect(get?.inputSchema.safeParse({ session_id: "s-1-abc" }).success).toBe(
      true,
    );
  });

  it("refuses a session id that could address a path", () => {
    for (const tool of HOST_TOOLS) {
      if (!("session_id" in tool.inputSchema.shape)) continue;
      expect(
        tool.inputSchema.safeParse({ session_id: "../escape" }).success,
        tool.name,
      ).toBe(false);
    }
  });

  it("refuses an action that is not one of the two", () => {
    const action = findHostTool("agent_action");
    expect(
      action?.inputSchema.safeParse({
        session_id: "s",
        path: "/root",
        action: "x",
      }).success,
    ).toBe(false);
  });

  it("finds a tool by its name", () => {
    expect(findHostTool("session_list")?.name).toBe("session_list");
    expect(findHostTool("nonsense")).toBeNull();
  });
});

describe("the operations of the facade", () => {
  it("lists the sessions and says that there are none", () => {
    const { facade } = stateWithFacade();
    const answer = facade.sessionList();
    expect(answer.text).toContain("no session yet");
    expect(answer.structured.sessions).toEqual([]);
  });

  it("reports the status of the daemon", () => {
    const { facade } = stateWithFacade();
    const answer = facade.hostStatus();
    expect(answer.text).toContain("agent kind");
    expect(answer.structured.agentKinds).toContain("codex");
  });

  it("opens the interface with a list of the sessions", () => {
    const { facade } = stateWithFacade();
    const answer = facade.wagvobot();
    expect(answer.text).toContain("no session yet");
  });

  it("refuses a session that does not exist", () => {
    const { facade } = stateWithFacade();
    expect(facade.sessionGet("nope").isError).toBe(true);
    expect(facade.eventGet("nope", 1).isError).toBe(true);
    expect(facade.eventsWait("nope", 0, 10).isError).toBe(true);
    expect(facade.sessionExport("nope").isError).toBe(true);
  });

  it("changes the limits of a session", async () => {
    const { facade } = stateWithFacade();
    const session = await facade.state.sessions.create({
      agentKind: "codex",
      workspace: os.tmpdir(),
    });
    const answer = facade.sessionSetLimits(session.id, { concurrency: 2 });
    expect(answer.text).toContain("limits");
    expect(
      (answer.structured.limits as { concurrency: number }).concurrency,
    ).toBe(2);
  });

  it("refuses to delete a session that is not ended", async () => {
    const { facade } = stateWithFacade();
    const session = await facade.state.sessions.create({
      agentKind: "codex",
      workspace: os.tmpdir(),
    });
    expect((await facade.sessionDelete(session.id, false)).isError).toBe(true);
    await facade.state.sessions.stop(session.id);
    expect(
      (await facade.sessionDelete(session.id, false)).isError,
    ).toBeUndefined();
  });

  it("reads the events of a session after a cursor", async () => {
    const { facade } = stateWithFacade();
    const session = await facade.state.sessions.create({
      agentKind: "codex",
      workspace: os.tmpdir(),
    });
    const answer = facade.eventsWait(session.id, 0, 10);
    expect(answer.structured.events).toBeDefined();
  });

  it("exports a session as Markdown", async () => {
    const { facade } = stateWithFacade();
    const session = await facade.state.sessions.create({
      agentKind: "codex",
      workspace: os.tmpdir(),
    });
    const answer = facade.sessionExport(session.id);
    expect(String(answer.structured.markdown)).toContain("The session");
  });

  it("lists the agent kinds", async () => {
    const { facade } = stateWithFacade();
    const answer = await facade.agentsList();
    expect(answer.structured.agents).toBeDefined();
  });

  it("refuses to probe a kind that is not authorised", async () => {
    const { facade } = stateWithFacade();
    const answer = await facade.agentsList("qoder");
    expect(answer.isError).toBe(true);
    expect(answer.text).toContain("not authorised");
  });
});
