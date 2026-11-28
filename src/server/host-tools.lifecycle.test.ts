import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { matchPermissionOptions } from "../runtime/acp/adapter.js";
import { RuntimeFacade } from "../runtime/runtime.js";
import { createRuntimeState } from "../runtime/state.js";
import type { AgentAdapter } from "../runtime/types.js";
import { projectRoot } from "../config.js";
import { HOST_TOOLS } from "./host-tools.js";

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
  const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-hostlife-"));
  directories.push(directory);
  return directory;
}

/**
 * The adapter of the scripted agent, in the place of a real one.
 *
 * @returns A stand-in for a real agent.
 */
function fakeAdapter(): AgentAdapter {
  return {
    kind: "codex",
    title: "Fake Agent",
    launch: {
      argv: [
        path.join(projectRoot(), "node_modules", ".bin", "tsx"),
        path.join(projectRoot(), "src", "runtime", "testing", "fake-agent.ts"),
      ],
    },
    askFirst: { source: "launch_env", modeId: "default" },
    mapPermission: matchPermissionOptions,
    shutdown: { eofGraceMs: 200, termGraceMs: 500, killGraceMs: 1000 },
    isInstalled: () => true,
  };
}

describe("the host tools and the lifecycle", () => {
  it("answers a pending permission and releases the blocked turn", async () => {
    const directory = scratch();
    const state = createRuntimeState({
      stateDir: directory,
      withAgents: true,
    });
    state.registry.addCustom("codex", fakeAdapter());
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    const child = await session.spawn("/root", "child", "do it");
    if (!("path" in child)) throw new Error("the child did not start");
    await vi.waitFor(() => {
      expect(session.tree.get(child.path)?.status).toBe("completed");
    });
    const running = session.handles
      .get(child.path)
      ?.send("@permission execute rm -rf build");
    await vi.waitFor(() => {
      expect(session.decisions.size).toBe(1);
    });
    const item = session.decisions.list()[0];
    const respond = HOST_TOOLS.find((tool) => tool.name === "decision_respond");
    const answer = await respond?.call(
      {
        session_id: session.id,
        request_id: item.id,
        option: "allow",
      },
      new RuntimeFacade(state),
    );
    expect(answer?.isError).toBeUndefined();
    await running;
    expect(session.decisions.size).toBe(0);
    expect(session.tree.get(child.path)?.status).toBe("completed");
    await state.sessions.shutdownAll({ timeoutMs: 5000 });
  });

  it("answers an agent question and releases the blocked turn", async () => {
    const directory = scratch();
    const state = createRuntimeState({
      stateDir: directory,
      withAgents: true,
    });
    state.registry.addCustom("codex", fakeAdapter());
    const facade = new RuntimeFacade(state);
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    const child = await session.spawn("/root", "child", "do the thing");
    if (!("path" in child)) throw new Error("the child did not start");
    await vi.waitFor(() => {
      expect(
        session.log
          .readAll()
          .some(
            (event) =>
              event.type === "agent.turn_ended" && event.agent === child.path,
          ),
      ).toBe(true);
    });

    const running = session.handles.get(child.path)?.send("@question");
    await vi.waitFor(() => {
      expect(session.decisions.size).toBe(1);
    });
    const item = session.decisions.list()[0];
    expect(item.kind).toBe("question");
    const respond = HOST_TOOLS.find((tool) => tool.name === "decision_respond");
    const answer = await respond?.call(
      {
        session_id: session.id,
        request_id: item.id,
        answer: { cache: "redis" },
      },
      facade,
    );
    expect(answer?.isError).toBeUndefined();
    await running;

    expect(session.decisions.size).toBe(0);
    expect(session.tree.get(child.path)?.status).toBe("completed");
    const decided = session.log
      .readAll()
      .find((event) => event.type === "question.decided");
    expect(decided?.data).toMatchObject({
      action: "accept",
      content: { cache: "redis" },
    });
    await state.sessions.shutdownAll({ timeoutMs: 5000 });
  });

  it("reports the global limit and the known kinds", async () => {
    const directory = scratch();
    const configFile = path.join(directory, "config.json");
    writeFileSync(
      configFile,
      JSON.stringify({ limits: { globalProcessLimit: 3 } }),
    );
    const state = createRuntimeState({
      stateDir: directory,
      env: { WAGVOBOT_CONFIG: configFile },
    });
    const status = HOST_TOOLS.find((tool) => tool.name === "host_status");
    const answer = await status?.call({}, new RuntimeFacade(state));
    expect(answer?.structured.globalProcessLimit).toBe(3);
    expect(answer?.structured.agentKinds).toEqual(
      expect.arrayContaining(["codex", "codebuddy", "mcode", "pi", "qoder"]),
    );
  });

  it("reports the configured interface locale and defaults to en-US", async () => {
    const directory = scratch();
    const configFile = path.join(directory, "config.json");
    writeFileSync(configFile, JSON.stringify({ ui: { locale: "zh-CN" } }));
    const state = createRuntimeState({
      stateDir: directory,
      env: { WAGVOBOT_CONFIG: configFile },
    });
    const facade = new RuntimeFacade(state);
    const status = HOST_TOOLS.find((tool) => tool.name === "host_status");
    const answer = await status?.call({}, facade);
    expect(answer?.structured.ui).toEqual({ locale: "zh-CN" });
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: directory,
    });
    expect(facade.sessionGet(session.id).structured.ui).toEqual({
      locale: "zh-CN",
    });

    const defaultsFile = path.join(directory, "defaults.json");
    writeFileSync(defaultsFile, JSON.stringify({}));
    const defaults = createRuntimeState({
      stateDir: scratch(),
      env: { WAGVOBOT_CONFIG: defaultsFile },
    });
    expect(new RuntimeFacade(defaults).hostStatus().structured.ui).toEqual({
      locale: "en-US",
    });
  });
});
