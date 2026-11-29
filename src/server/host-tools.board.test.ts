import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RuntimeFacade } from "../runtime/runtime.js";
import { createRuntimeState } from "../runtime/state.js";
import { findHostTool } from "./host-tools.js";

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
  const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-board-"));
  directories.push(directory);
  return directory;
}

/**
 * Calls one host tool, which the table is known to hold.
 *
 * @param name - The name of the tool.
 * @param args - The arguments of the call.
 * @param facade - The runtime the host tool works on.
 * @returns The answer of the tool.
 */
async function hostCall(
  name: string,
  args: Record<string, unknown>,
  facade: RuntimeFacade,
) {
  const tool = findHostTool(name);
  if (!tool) throw new Error(`The tool ${name} is not there.`);
  return tool.call(args, facade);
}

describe("the board tools of the host", () => {
  it("posts as the user and reads the post", async () => {
    const directory = scratch();
    const state = createRuntimeState({ configDir: directory });
    const facade = new RuntimeFacade(state);
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: os.tmpdir(),
    });
    const posted = await hostCall(
      "board_post",
      {
        session_id: session.id,
        text: "from the interface",
        channel: "general",
      },
      facade,
    );
    expect(posted.isError).toBeUndefined();
    const post = (posted.structured as { post: { id: number; author: string } })
      .post;
    expect(post.author).toBe("user");
    const full = await hostCall(
      "board_read",
      { session_id: session.id, post_id: post.id },
      facade,
    );
    const body = (full.structured as { post: { body: string } }).post.body;
    expect(body).toBe("from the interface");
  });

  it("notifies the agents a post names", async () => {
    const directory = scratch();
    const state = createRuntimeState({ configDir: directory });
    const facade = new RuntimeFacade(state);
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: os.tmpdir(),
    });
    session.apply(
      session.log.append("agent.spawned", "/root/child", {
        kind: "codex",
        name: "child",
      }),
    );
    const child = { path: "/root/child" };
    const posted = await hostCall(
      "board_post",
      {
        session_id: session.id,
        text: "look at this",
        channel: "general",
        mentions: [child.path],
      },
      facade,
    );
    expect(posted.isError).toBeUndefined();
    expect((posted.structured as { notified: string[] }).notified).toContain(
      child.path,
    );
    expect(
      session
        .mailbox(child.path)
        .peek()
        .some((item) => item.kind === "board"),
    ).toBe(true);

    const malformed = await hostCall(
      "board_post",
      {
        session_id: session.id,
        text: "hello",
        channel: "general",
        mentions: "/root",
      },
      facade,
    );
    expect(malformed.isError).toBe(true);
    const wrongType = await hostCall(
      "board_post",
      {
        session_id: session.id,
        text: "hello",
        channel: "general",
        mentions: [1],
      },
      facade,
    );
    expect(wrongType.isError).toBe(true);
    const unknown = await hostCall(
      "board_post",
      {
        session_id: session.id,
        text: "hello",
        channel: "general",
        mentions: ["/root/nobody"],
      },
      facade,
    );
    expect(unknown.isError).toBe(true);
  });

  it("lists the channels and the threads and searches", async () => {
    const directory = scratch();
    const state = createRuntimeState({ configDir: directory });
    const facade = new RuntimeFacade(state);
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: os.tmpdir(),
    });
    const posted = await hostCall(
      "board_post",
      {
        session_id: session.id,
        text: "from the interface",
        channel: "general",
      },
      facade,
    );
    const threadId = (posted.structured as { post: { id: number } }).post.id;
    const thread = await hostCall(
      "board_read",
      { session_id: session.id, thread_id: threadId },
      facade,
    );
    expect(thread.structured?.view).toBe("thread");
    const channels = await hostCall(
      "board_read",
      { session_id: session.id },
      facade,
    );
    expect(channels.structured?.view).toBe("channels");
    const threads = await hostCall(
      "board_read",
      { session_id: session.id, channel: "general" },
      facade,
    );
    expect(threads.structured?.view).toBe("threads");
    const search = await hostCall(
      "board_read",
      { session_id: session.id, query: "interface" },
      facade,
    );
    expect(search.structured?.view).toBe("search");
  });

  it("answers an error for a missing session or target", async () => {
    const directory = scratch();
    const state = createRuntimeState({ configDir: directory });
    const facade = new RuntimeFacade(state);
    const missing = await hostCall(
      "board_read",
      { session_id: "nope" },
      facade,
    );
    expect(missing.isError).toBe(true);
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: os.tmpdir(),
    });
    const noTarget = await hostCall(
      "board_post",
      { session_id: session.id, text: "hello" },
      facade,
    );
    expect(noTarget.isError).toBe(true);
    const badThread = await hostCall(
      "board_post",
      { session_id: session.id, text: "hello", thread_id: 99 },
      facade,
    );
    expect(badThread.isError).toBe(true);
    const badThreadId = await hostCall(
      "board_post",
      { session_id: session.id, text: "hello", thread_id: 0 },
      facade,
    );
    expect(badThreadId.isError).toBe(true);
    const badPostId = await hostCall(
      "board_read",
      { session_id: session.id, post_id: 0 },
      facade,
    );
    expect(badPostId.isError).toBe(true);
    const badReadThread = await hostCall(
      "board_read",
      { session_id: session.id, thread_id: 0 },
      facade,
    );
    expect(badReadThread.isError).toBe(true);
  });
});
