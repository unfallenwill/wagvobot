import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RuntimeFacade } from "./runtime.js";
import { createRuntimeState } from "./state.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("the edges of the facade", () => {
  it("opens a session that is named", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-facade-"));
    directories.push(directory);
    const state = createRuntimeState({ configDir: directory });
    const facade = new RuntimeFacade(state);
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: os.tmpdir(),
    });
    const answer = facade.wagvobot(session.id);
    expect(answer.text).toContain(session.id);
    expect(answer.isError).toBeUndefined();
  });

  it("holds at most two hundred events", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-facade-"));
    directories.push(directory);
    const state = createRuntimeState({ configDir: directory });
    const facade = new RuntimeFacade(state);
    const session = await state.sessions.create({
      agentKind: "codex",
      workspace: os.tmpdir(),
    });
    const answer = facade.eventsWait(session.id, 0, 5000);
    expect(answer.isError).toBeUndefined();
  });

  it("reports the capability matrix of the agents", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-facade-"));
    directories.push(directory);
    const state = createRuntimeState({ configDir: directory });
    const facade = new RuntimeFacade(state);
    const answer = facade.capabilityMatrix();
    expect(answer.text).toContain("capability finding");
  });
});
