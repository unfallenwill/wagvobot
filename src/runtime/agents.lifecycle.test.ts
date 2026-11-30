import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionManager } from "./session.js";
import { createScriptedState } from "./testing/scripted-runtime.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * A session with a scripted agent behind it.
 *
 * @param mode - The behaviour of the scripted agent.
 * @returns The manager and the session.
 */
async function sessionWithAgent(mode: string): Promise<{
  manager: SessionManager;
  session: Awaited<ReturnType<SessionManager["create"]>>;
}> {
  const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-turn-"));
  directories.push(directory);
  const { state } = createScriptedState({
    configDir: directory,
    ...(mode ? { mode } : {}),
  });
  const manager = state.sessions;
  const session = await manager.create({
    agentKind: "codex",
    workspace: directory,
  });
  return { manager, session };
}

describe("a turn of an agent", () => {
  it("ends in completed and notifies the parent", async () => {
    const { manager, session } = await sessionWithAgent("");
    const child = await session.spawn("/root", "child", "do the thing");
    expect("path" in child).toBe(true);
    if (!("path" in child)) return;
    const handle = session.handles.get(child.path);
    await handle?.send("hello");
    expect(session.tree.get(child.path)?.status).toBe("completed");
    const events = session.log.readAll().map((event) => event.type);
    expect(events).toContain("agent.turn_ended");
    expect(events).toContain("agent.status_changed");
    await manager.stop(session.id);
  });

  it("announces a settlement once the turn and its effects are over", async () => {
    const { manager, session } = await sessionWithAgent("");
    let calls = 0;
    const statuses: string[] = [];
    const unsubscribe = session.onSettled(() => {
      calls += 1;
      statuses.push(session.tree.get("/root")?.status ?? "missing");
    });
    const running = session.handles.get("/root")?.send("hello");
    // Nothing has settled before the turn ends.
    expect(calls).toBe(0);
    await running;
    expect(calls).toBe(1);
    expect(statuses).toEqual(["completed"]);
    unsubscribe();
    await session.handles.get("/root")?.send("again");
    expect(calls).toBe(1);
    await manager.stop(session.id);
  });

  it("holds the concurrency slot for the whole turn", async () => {
    const { manager, session } = await sessionWithAgent("");
    const child = await session.spawn("/root", "child", "do the thing");
    if (!("path" in child)) return;
    const handle = session.handles.get(child.path);
    const running = handle?.send("hello");
    expect(session.tracker.runningCount).toBe(1);
    await running;
    // The slot of the child is free again; a wake of the idle root may hold
    // one of its own (FR-K-10.1), so the child is what this test pins.
    expect(session.tracker.state.running.has(child.path)).toBe(false);
    await manager.stop(session.id);
  });

  it("lets the root finish a turn without a parent to notify", async () => {
    const { manager, session } = await sessionWithAgent("");
    await session.handles.get("/root")?.send("hello");
    expect(session.tree.get("/root")?.status).toBe("completed");
    await manager.stop(session.id);
  });

  it("interrupts a turn that outlives its limit", async () => {
    const { manager, session } = await sessionWithAgent("");
    const child = await session.spawn("/root", "child", "do the thing");
    if (!("path" in child)) return;
    await vi.waitFor(() => {
      expect(session.tree.get(child.path)?.status).toBe("completed");
    });
    session.apply(
      session.log.append("session.limits_changed", undefined, {
        limits: { ...session.tracker.limits, turnTimeoutMs: 100 },
      }),
    );
    await session.handles.get(child.path)?.send("@stall");
    expect(session.tree.get(child.path)?.status).toBe("interrupted");
    await manager.stop(session.id);
  });

  it("records a turn the agent dies in as crashed", async () => {
    const { manager, session } = await sessionWithAgent("");
    const child = await session.spawn("/root", "child", "do the thing");
    if (!("path" in child)) return;
    await vi.waitFor(() => {
      expect(session.tree.get(child.path)?.status).toBe("completed");
    });
    await session.handles.get(child.path)?.send("@crash");
    expect(session.tree.get(child.path)?.status).toBe("crashed");
    const runtimeThreads = session.board.listThreads("runtime").items;
    expect(
      runtimeThreads.some((thread) => thread.preview.includes("crashed")),
    ).toBe(true);
    await manager.stop(session.id);
  });

  it("records why a prompt that failed returned", async () => {
    const { manager, session } = await sessionWithAgent("");
    const child = await session.spawn("/root", "child", "do the thing");
    if (!("path" in child)) return;
    await vi.waitFor(() => {
      expect(session.tree.get(child.path)?.status).toBe("completed");
    });
    await session.handles.get(child.path)?.send("@crash");
    const returned = session.log
      .readAll()
      .filter(
        (event) =>
          event.type === "agent.prompt.returned" && event.agent === child.path,
      )
      .at(-1);
    expect(returned?.data).toMatchObject({
      reason: "process_exited",
      status: "crashed",
    });
    const exited = session.log
      .readAll()
      .find(
        (event) => event.type === "agent.exited" && event.agent === child.path,
      );
    expect(exited?.data).toMatchObject({ reason: "the process exited" });
    await manager.stop(session.id);
  });

  it("refuses to spawn when the tree is at its depth limit", async () => {
    const { manager, session } = await sessionWithAgent("");
    const child = await session.spawn("/root", "child", "do the thing");
    expect("path" in child).toBe(true);
    if (!("path" in child)) return;
    const tooDeep = await session.spawn(child.path, "grandchild", "more");
    expect("code" in tooDeep).toBe(true);
    if ("code" in tooDeep) expect(tooDeep.code).toBe("depth_exceeded");
    await manager.stop(session.id);
  });

  it("refuses to spawn an agent with a name it cannot use", async () => {
    const { manager, session } = await sessionWithAgent("");
    const refused = await session.spawn("/root", "Not A Name", "do it");
    expect("code" in refused).toBe(true);
    await manager.stop(session.id);
  });
});

describe("the message of the user", () => {
  it("starts a turn in an idle agent", async () => {
    const { manager, session } = await sessionWithAgent("");
    const child = await session.spawn("/root", "child", "do the thing");
    if (!("path" in child)) return;
    const handle = session.handles.get(child.path);
    const running = handle?.send("hello");
    expect(session.tree.get(child.path)?.status).toBe("running");
    await running;
    expect(session.tree.get(child.path)?.status).toBe("completed");
    await manager.stop(session.id);
  });
});
