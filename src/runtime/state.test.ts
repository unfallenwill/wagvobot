import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  STATE_DIR_VARIABLE,
  createRuntimeState,
  defaultStateDir,
  resolveStateDir,
} from "./state.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("the state directory", () => {
  it("is the directory of the user by default", () => {
    expect(defaultStateDir()).toContain(
      path.join(".local", "state", "wagvobot"),
    );
  });

  it("can be pointed somewhere else", () => {
    expect(
      resolveStateDir({ [STATE_DIR_VARIABLE]: "/tmp/wagvobot-state" }),
    ).toBe("/tmp/wagvobot-state");
  });

  it("falls back to the directory of the user", () => {
    expect(resolveStateDir({})).toBe(defaultStateDir());
  });
});

describe("the resident state", () => {
  it("gives the probe cache the state directory", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-state-"));
    directories.push(directory);
    const state = createRuntimeState({ stateDir: directory });
    expect(state.probeCache.directory).toBe(path.join(directory, "probes"));
  });

  it("reads the state directory from the environment", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-state-"));
    directories.push(directory);
    const state = createRuntimeState({
      env: { [STATE_DIR_VARIABLE]: directory },
    });
    expect(state.stateDir).toBe(directory);
  });

  it("holds the sessions of the runtime", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-state-"));
    directories.push(directory);
    const state = createRuntimeState({ stateDir: directory });
    expect(state.sessions.directory).toBe(path.join(directory, "sessions"));
  });

  it("holds the configuration of the user", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-state-"));
    directories.push(directory);
    const state = createRuntimeState({
      stateDir: directory,
      env: { WAGVOBOT_CONFIG: "/nowhere/there-is-no-file.json" },
    });
    expect(state.config.defaults.agentKind).toBe("codex");
  });

  it("takes the custom agents of the configuration", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-state-"));
    directories.push(directory);
    const configFile = path.join(directory, "config.json");
    writeFileSync(
      configFile,
      JSON.stringify({ agents: { "my-agent": ["my-agent", "acp"] } }),
    );
    const state = createRuntimeState({
      stateDir: directory,
      env: { WAGVOBOT_CONFIG: configFile },
    });
    expect(state.registry.get("my-agent")?.launch.argv).toEqual([
      "my-agent",
      "acp",
    ]);
  });
});

describe("the edges of the resident state", () => {
  it("skips a custom agent without a command", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-state-"));
    directories.push(directory);
    const configFile = path.join(directory, "config.json");
    writeFileSync(
      configFile,
      JSON.stringify({ agents: { empty: [], good: ["good"] } }),
    );
    const state = createRuntimeState({
      stateDir: directory,
      env: { WAGVOBOT_CONFIG: configFile },
    });
    expect(state.registry.get("empty")).toBeNull();
    expect(state.registry.get("good")?.launch.argv).toEqual(["good"]);
  });

  it("takes the starter and the clock when they are given", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-state-"));
    directories.push(directory);
    const state = createRuntimeState({
      stateDir: directory,
      starter: {
        start: async (intent) => ({
          path: intent.path,
          send: async () => undefined,
          interrupt: async () => undefined,
          close: async () => undefined,
        }),
      },
      now: () => 42,
    });
    expect(state.sessions).toBeDefined();
  });
});
