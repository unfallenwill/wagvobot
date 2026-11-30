import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RuntimeFacade } from "../runtime/runtime.js";
import { createRuntimeState } from "../runtime/state.js";
import { HOST_TOOLS } from "./host-tools.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * A facade over a fresh state.
 *
 * @returns The facade over the fresh state.
 */
function facade(): RuntimeFacade {
  const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-edges-"));
  directories.push(directory);
  return new RuntimeFacade(createRuntimeState({ configDir: directory }));
}

describe("the last edges of the tools", () => {
  it("creates a session without a title and without limits", async () => {
    const runtime = facade();
    const create = HOST_TOOLS.find((tool) => tool.name === "session_create");
    const answer = await create?.call(
      { agent_kind: "codex", workspace: os.tmpdir() },
      runtime,
    );
    expect(answer?.isError).toBeUndefined();
  });

  it("closes an agent and interrupts an agent", async () => {
    const runtime = facade();
    const session = await runtime.state.sessions.create({
      agentKind: "codex",
      workspace: os.tmpdir(),
    });
    const action = HOST_TOOLS.find((tool) => tool.name === "agent_action");
    const closed = await action?.call(
      { session_id: session.id, path: "/root", action: "close" },
      runtime,
    );
    expect(String(closed?.text)).toContain("shutdown");
    const interrupted = await action?.call(
      { session_id: session.id, path: "/root", action: "interrupt" },
      runtime,
    );
    expect(String(interrupted?.text)).toContain("interrupted");
  });

  it("reads the events without a cursor", async () => {
    const runtime = facade();
    const session = await runtime.state.sessions.create({
      agentKind: "codex",
      workspace: os.tmpdir(),
    });
    const wait = HOST_TOOLS.find((tool) => tool.name === "events_wait");
    const answer = await wait?.call({ session_id: session.id }, runtime);
    expect(answer?.isError).toBeUndefined();
  });

  it("answers a question without an answer", async () => {
    const runtime = facade();
    const session = await runtime.state.sessions.create({
      agentKind: "codex",
      workspace: os.tmpdir(),
    });
    session.apply(
      session.log.append("question.requested", "/root", {
        message: "t",
        mode: "form",
        pending: true,
        pendingId: 1,
        sessionId: session.id,
        title: "t",
        description: "d",
        context: null,
      }),
    );
    session.holdDecision(1, () => undefined);
    const pending = session.decisions.get(1);
    if (!pending) throw new Error("the question was not folded");
    const respond = HOST_TOOLS.find((tool) => tool.name === "decision_respond");
    const answer = await respond?.call(
      { session_id: session.id, request_id: pending.id },
      runtime,
    );
    expect(answer?.isError).toBeUndefined();
  });

  it("says that nothing waits for the user", async () => {
    const runtime = facade();
    const session = await runtime.state.sessions.create({
      agentKind: "codex",
      workspace: os.tmpdir(),
    });
    const list = HOST_TOOLS.find((tool) => tool.name === "decision_list");
    const answer = await list?.call({ session_id: session.id }, runtime);
    expect(String(answer?.text)).toContain("Nothing waits");
  });

  it("lists the agents without a probe", async () => {
    const runtime = facade();
    const list = HOST_TOOLS.find((tool) => tool.name === "agents_list");
    const answer = await list?.call({}, runtime);
    expect(answer?.isError).toBeUndefined();
  });

  it("reports an event that is not there", async () => {
    const runtime = facade();
    const session = await runtime.state.sessions.create({
      agentKind: "codex",
      workspace: os.tmpdir(),
    });
    const get = HOST_TOOLS.find((tool) => tool.name === "event_get");
    const answer = await get?.call(
      { session_id: session.id, seq: 99 },
      runtime,
    );
    expect(answer?.isError).toBe(true);
  });

  it("sends a message without a target", async () => {
    const runtime = facade();
    const session = await runtime.state.sessions.create({
      agentKind: "codex",
      workspace: os.tmpdir(),
    });
    const send = HOST_TOOLS.find((tool) => tool.name === "session_send");
    const answer = await send?.call(
      { session_id: session.id, text: "hello" },
      runtime,
    );
    expect(answer?.isError).toBeUndefined();
  });
});
