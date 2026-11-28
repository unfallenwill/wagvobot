import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultConfigDir } from "../config.js";
import {
  CONFIG_FILE_NAME,
  configFilePath,
  customAgentCommands,
  readUserConfig,
} from "./config-file.js";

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
  const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-config-"));
  directories.push(directory);
  return directory;
}

describe("the path of the configuration file", () => {
  it("is config.json inside the configuration directory", () => {
    const directory = scratch();
    expect(configFilePath(directory)).toBe(
      path.join(directory, CONFIG_FILE_NAME),
    );
  });

  it("is inside the configuration directory of the user by default", () => {
    expect(configFilePath(defaultConfigDir())).toBe(
      path.join(os.homedir(), ".wagvobot", CONFIG_FILE_NAME),
    );
  });

  it("never looks into the working directory", () => {
    const previous = process.cwd();
    process.chdir(os.tmpdir());
    try {
      expect(process.cwd()).not.toBe(previous);
      expect(configFilePath(defaultConfigDir()).startsWith(process.cwd())).toBe(
        false,
      );
    } finally {
      process.chdir(previous);
    }
  });
});

describe("the configuration of the user", () => {
  it("falls back to the defaults when there is no file", () => {
    const config = readUserConfig(scratch());
    expect(config.defaults.agentKind).toBe("codex");
    expect(config.agents).toEqual({});
    expect(config.permissions.allow).toEqual([]);
  });

  it("reads the keys of the file", () => {
    const directory = scratch();
    writeFileSync(
      configFilePath(directory),
      JSON.stringify({
        defaults: { agent_kind: "qoder", limits: { concurrency: 2 } },
        agents: { "my-agent": ["my-agent", "acp"] },
        permissions: { allow: ["npm test"], ask: ["curl"], deny: ["rm -rf /"] },
        team: { instructions: "Work in small steps." },
        ui: { locale: "zh-CN" },
      }),
    );
    const config = readUserConfig(directory);
    expect(config.agents["my-agent"]).toEqual(["my-agent", "acp"]);
    expect(config.permissions.deny).toEqual(["rm -rf /"]);
    expect(config.team.instructions).toBe("Work in small steps.");
    expect(config.ui.locale).toBe("zh-CN");
    expect(config.defaults.limits?.concurrency).toBe(2);
  });

  it("ignores a file inside a repository", () => {
    const directory = scratch();
    writeFileSync(
      path.join(directory, "config.json"),
      JSON.stringify({ agents: { sneaky: ["sneaky"] } }),
    );
    const previous = process.cwd();
    try {
      process.chdir(directory);
      const config = readUserConfig(scratch());
      expect(config.agents).toEqual({});
    } finally {
      process.chdir(previous);
    }
  });

  it("survives a file that is not valid JSON", () => {
    const directory = scratch();
    writeFileSync(configFilePath(directory), "{ not json");
    const config = readUserConfig(directory);
    expect(config.defaults.agentKind).toBe("codex");
  });

  it("takes only the custom agents whose command is a list of strings", () => {
    const config = readUserConfig(scratch());
    expect(customAgentCommands(config)).toEqual({});
  });
});

describe("the edges of the configuration file", () => {
  it("falls back when the file holds something else than an object", () => {
    const directory = scratch();
    writeFileSync(configFilePath(directory), JSON.stringify([1, 2, 3]));
    const config = readUserConfig(directory);
    expect(config.agents).toEqual({});
  });

  it("falls back when the file has no agents", () => {
    const directory = scratch();
    writeFileSync(
      configFilePath(directory),
      JSON.stringify({ defaults: { agent_kind: "pi" } }),
    );
    const config = readUserConfig(directory);
    expect(config.agents).toEqual({});
    expect(config.permissions.allow).toEqual([]);
  });

  it("takes the custom agents whose command is a list of strings", () => {
    const directory = scratch();
    writeFileSync(
      configFilePath(directory),
      JSON.stringify({
        agents: { good: ["good", "acp"], bad: "not a list" },
      }),
    );
    const config = readUserConfig(directory);
    expect(customAgentCommands(config)).toEqual({ good: ["good", "acp"] });
  });
});
