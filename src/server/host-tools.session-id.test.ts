import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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
 * A fresh directory for a test.
 *
 * @returns The path of the directory.
 */
function scratch(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-session-id-"));
  directories.push(directory);
  return directory;
}

/**
 * The ids that try to address another path.
 */
const BAD_IDS = [
  "",
  "..",
  "../victim",
  "../../etc/passwd",
  "/etc/passwd",
  "s-1-a/b",
  "s-1-..",
  "nope",
];

describe("the session id of the host tools", () => {
  it("refuses a traversal id on every tool that takes one", async () => {
    const facade = new RuntimeFacade(
      createRuntimeState({ configDir: scratch() }),
    );
    for (const tool of HOST_TOOLS) {
      if (!("session_id" in tool.inputSchema.shape)) continue;
      for (const id of BAD_IDS) {
        const answer = await tool.call({ session_id: id }, facade);
        expect(answer.isError, `${tool.name} ${id}`).toBe(true);
        expect(answer.text).toContain("not valid");
      }
      const wrongType = await tool.call({ session_id: 42 }, facade);
      expect(wrongType.isError, tool.name).toBe(true);
      expect(wrongType.text).toContain("not valid");
    }
  });

  it("requires an id on a tool that does not take an optional one", async () => {
    const facade = new RuntimeFacade(
      createRuntimeState({ configDir: scratch() }),
    );
    const required = await findHostTool("session_get")?.call({}, facade);
    expect(required?.isError).toBe(true);
    expect(required?.text).toContain("nothing");
    const optional = await findHostTool("wagvobot")?.call({}, facade);
    expect(optional?.isError).toBeUndefined();
  });

  it("accepts the id of a session that exists", async () => {
    const state = createRuntimeState({ configDir: scratch() });
    const facade = new RuntimeFacade(state);
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: os.tmpdir(),
    });
    const answer = await findHostTool("session_get")?.call(
      { session_id: session.id },
      facade,
    );
    expect(answer?.isError).toBeUndefined();
  });

  it("removes nothing when session_delete is given a traversal id", async () => {
    const directory = scratch();
    const facade = new RuntimeFacade(
      createRuntimeState({ configDir: directory }),
    );
    const victim = path.join(directory, "victim");
    mkdirSync(victim, { recursive: true });
    const keep = path.join(victim, "keep.txt");
    writeFileSync(keep, "keep\n");
    for (const id of [
      "../victim",
      path.join(directory, "victim"),
      "s-1-../../victim",
    ]) {
      const answer = await findHostTool("session_delete")?.call(
        { session_id: id, force: true },
        facade,
      );
      expect(answer?.isError).toBe(true);
    }
    expect(existsSync(keep)).toBe(true);
  });
});
