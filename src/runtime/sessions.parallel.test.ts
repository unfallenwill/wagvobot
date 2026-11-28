import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { matchPermissionOptions } from "./acp/adapter.js";
import { RuntimeFacade } from "./runtime.js";
import { createRuntimeState } from "./state.js";
import { projectRoot } from "../config.js";
import type { AgentAdapter } from "./types.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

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

/**
 * A fresh directory for a test.
 *
 * @returns The path of the directory.
 */
function scratch(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-parallel-"));
  directories.push(directory);
  return directory;
}

describe("two sessions at once (FR-S-3, FR-S-4)", () => {
  it("runs them concurrently without sharing trees, limits or logs", async () => {
    const directory = scratch();
    const configFile = path.join(directory, "config.json");
    writeFileSync(
      configFile,
      JSON.stringify({ limits: { globalProcessLimit: 3 } }),
    );
    const firstWorkspace = path.join(directory, "first");
    const secondWorkspace = path.join(directory, "second");
    mkdirSync(firstWorkspace);
    mkdirSync(secondWorkspace);
    const state = createRuntimeState({
      stateDir: path.join(directory, "state"),
      withAgents: true,
      env: { WAGVOBOT_CONFIG: configFile },
    });
    state.registry.addCustom("codex", fakeAdapter());
    const facade = new RuntimeFacade(state);

    const first = await state.sessions.create({
      agentKind: "codex",
      workspace: firstWorkspace,
      title: "first",
    });
    const second = await state.sessions.create({
      agentKind: "codex",
      workspace: secondWorkspace,
      title: "second",
    });

    // Each session keeps its own limits.
    state.sessions.setLimits(first.id, { concurrency: 2 });
    state.sessions.setLimits(second.id, { concurrency: 1 });
    expect(first.tracker.limits.concurrency).toBe(2);
    expect(second.tracker.limits.concurrency).toBe(1);

    // Both roots run a turn at the same time.
    await Promise.all([
      first.handles.get("/root")?.send("first\n@delay 50"),
      second.handles.get("/root")?.send("second\n@delay 50"),
    ]);
    expect(first.tree.get("/root")?.status).toBe("completed");
    expect(second.tree.get("/root")?.status).toBe("completed");

    // The trees and the logs are separate.
    expect(first.log.file).not.toBe(second.log.file);
    expect(first.tree.list()).toHaveLength(1);
    expect(second.tree.list()).toHaveLength(1);

    // The global process limit spans the sessions (A-1): with two roots alive
    // one more agent fits, and the next session is refused.
    const child = await first.spawn("/root", "child", "do it");
    expect("path" in child).toBe(true);
    const refused = await second.spawn("/root", "child", "do it");
    expect("code" in refused && refused.code).toBe("capacity_exceeded");
    expect(second.tree.get("/root/child")).toBeNull();
    expect(
      second.log
        .readAll()
        .some(
          (event) =>
            event.type === "agent.spawned" && event.agent === "/root/child",
        ),
    ).toBe(false);
    expect(
      first.log
        .readAll()
        .some(
          (event) =>
            event.type === "agent.spawned" && event.agent === "/root/child",
        ),
    ).toBe(true);

    // The list carries the fields of FR-S-3 for both sessions.
    const listed = facade.sessionList();
    const entries = listed.structured.sessions as {
      id: string;
      title: string;
      agentKind: string;
      workspace: string;
      state: string;
      pendingCount: number;
    }[];
    expect(entries.map((entry) => entry.title).sort()).toEqual([
      "first",
      "second",
    ]);
    const firstEntry = entries.find((entry) => entry.id === first.id);
    expect(firstEntry).toMatchObject({
      agentKind: "codex",
      workspace: firstWorkspace,
      pendingCount: 0,
    });

    await vi.waitFor(() => {
      expect(state.sessions.totalAlive()).toBeLessThanOrEqual(3);
    });
    await state.sessions.shutdownAll({ timeoutMs: 5000 });
  }, 30_000);
});
