import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultConfigDir as coreDefaultConfigDir } from "../config.js";
import {
  CONFIG_DIR_VARIABLE,
  createRuntimeState,
  defaultConfigDir,
  resolveConfigDir,
} from "./state.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("the configuration directory", () => {
  it("is the .wagvobot directory of the user by default", () => {
    expect(defaultConfigDir()).toBe(path.join(os.homedir(), ".wagvobot"));
  });

  it("is the one definition of the core tier", () => {
    expect(defaultConfigDir()).toBe(coreDefaultConfigDir());
  });

  it("can be pointed somewhere else", () => {
    expect(
      resolveConfigDir({ [CONFIG_DIR_VARIABLE]: "/tmp/wagvobot-state" }),
    ).toBe("/tmp/wagvobot-state");
  });

  it("falls back to the directory of the user", () => {
    expect(resolveConfigDir({})).toBe(defaultConfigDir());
  });
});

describe("the resident state", () => {
  it("gives the probe cache the configuration directory", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-state-"));
    directories.push(directory);
    const state = createRuntimeState({ configDir: directory });
    expect(state.probeCache.directory).toBe(path.join(directory, "probes"));
  });

  it("reads the configuration directory from the environment", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-state-"));
    directories.push(directory);
    const state = createRuntimeState({
      env: { [CONFIG_DIR_VARIABLE]: directory },
    });
    expect(state.configDir).toBe(directory);
  });

  it("holds the sessions of the runtime", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-state-"));
    directories.push(directory);
    const state = createRuntimeState({ configDir: directory });
    expect(state.sessions.directory).toBe(path.join(directory, "sessions"));
  });

  it("holds the configuration of the user", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-state-"));
    directories.push(directory);
    const state = createRuntimeState({
      configDir: directory,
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
      configDir: directory,
    });
    expect(state.registry.get("my-agent")?.launch.argv).toEqual([
      "my-agent",
      "acp",
    ]);
    expect(state.registry.get("my-agent")?.mapPermission([])).toBe(
      "unrecognised",
    );
    expect(state.registry.get("my-agent")?.isInstalled({})).toBe(false);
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
      configDir: directory,
    });
    expect(state.registry.get("empty")).toBeNull();
    expect(state.registry.get("good")?.launch.argv).toEqual(["good"]);
  });

  it("takes the starter and the clock when they are given", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-state-"));
    directories.push(directory);
    const state = createRuntimeState({
      configDir: directory,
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

  it("takes the permission policy and the clean environment when they are given", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-state-"));
    directories.push(directory);
    const defaults = createRuntimeState({ configDir: directory });
    expect(defaults.permissionPolicy).toBe("interactive");
    expect(defaults.cleanEnvironment).toBe(false);
    const named = createRuntimeState({
      configDir: directory,
      permissionPolicy: "unattended",
      cleanEnvironment: true,
    });
    expect(named.permissionPolicy).toBe("unattended");
    expect(named.cleanEnvironment).toBe(true);
  });
});
