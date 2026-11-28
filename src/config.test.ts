import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_HOST,
  DEFAULT_PATH,
  DEFAULT_PORT,
  DEFAULT_CONFIG_DIR_NAME,
  defaultConfigDir,
  endpointUrl,
  isEntryModule,
  osTempDir,
  projectRoot,
  resolveConfig,
} from "./config.js";

const ENV_KEYS = [
  "WAGVOBOT_HOST",
  "WAGVOBOT_PORT",
  "WAGVOBOT_PATH",
  "WAGVOBOT_CONFIG_DIR",
];

const savedEnv: Record<string, string | undefined> = {};

describe("resolveConfig", () => {
  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = savedEnv[key];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  it("falls back to the built-in defaults", () => {
    const config = resolveConfig();
    expect(config.host).toBe(DEFAULT_HOST);
    expect(config.port).toBe(DEFAULT_PORT);
    expect(config.path).toBe(DEFAULT_PATH);
    expect(config.configDir).toBe(defaultConfigDir());
    expect(config.url).toBe(
      `http://${DEFAULT_HOST}:${DEFAULT_PORT}${DEFAULT_PATH}`,
    );
  });

  it("prefers the environment over the defaults", () => {
    process.env.WAGVOBOT_HOST = "0.0.0.0";
    process.env.WAGVOBOT_PORT = "4242";
    process.env.WAGVOBOT_PATH = "/custom";
    process.env.WAGVOBOT_CONFIG_DIR = "/tmp/wagvobot-state";
    const config = resolveConfig();
    expect(config.host).toBe("0.0.0.0");
    expect(config.port).toBe(4242);
    expect(config.path).toBe("/custom");
    expect(config.configDir).toBe("/tmp/wagvobot-state");
    expect(config.url).toBe("http://0.0.0.0:4242/custom");
  });

  it("prefers the overrides over the environment", () => {
    process.env.WAGVOBOT_HOST = "0.0.0.0";
    process.env.WAGVOBOT_PORT = "4242";
    process.env.WAGVOBOT_PATH = "/custom";
    const config = resolveConfig({
      host: "127.0.0.2",
      port: "5555",
      path: "/override",
      configDir: "/tmp/override",
    });
    expect(config.host).toBe("127.0.0.2");
    expect(config.port).toBe(5555);
    expect(config.path).toBe("/override");
    expect(config.configDir).toBe("/tmp/override");
    expect(config.url).toBe("http://127.0.0.2:5555/override");
  });

  it("accepts a numeric port override", () => {
    expect(resolveConfig({ port: 8080 }).port).toBe(8080);
  });

  it("resolves the configuration directory to an absolute path", () => {
    const config = resolveConfig({ configDir: "relative/state" });
    expect(path.isAbsolute(config.configDir)).toBe(true);
    expect(config.configDir.endsWith(path.join("relative", "state"))).toBe(
      true,
    );
  });

  it("rejects a port that is not an integer", () => {
    expect(() => resolveConfig({ port: "abc" })).toThrow(/Invalid port/);
    expect(() => resolveConfig({ port: 1.5 })).toThrow(/Invalid port/);
  });

  it("rejects a port outside of the valid range", () => {
    expect(() => resolveConfig({ port: 0 })).toThrow(/Invalid port/);
    expect(() => resolveConfig({ port: 65536 })).toThrow(/Invalid port/);
    expect(() => resolveConfig({ port: -1 })).toThrow(/Invalid port/);
  });

  it("rejects a path that does not start with a slash", () => {
    expect(() => resolveConfig({ path: "mcp" })).toThrow(/Invalid path/);
  });
});

describe("endpointUrl", () => {
  it("builds the url of a plain host", () => {
    expect(endpointUrl("127.0.0.1", 3001, "/mcp")).toBe(
      "http://127.0.0.1:3001/mcp",
    );
  });

  it("wraps an IPv6 host in brackets", () => {
    expect(endpointUrl("::1", 3001, "/mcp")).toBe("http://[::1]:3001/mcp");
  });
});

describe("projectRoot", () => {
  it("is the directory that holds the src folder", () => {
    expect(projectRoot()).toBe(
      path.dirname(path.dirname(fileURLToPath(import.meta.url))),
    );
    // The name of the checkout is not part of the contract: the suite has to
    // pass in a folder that is called something else.
    expect(existsSync(path.join(projectRoot(), "src"))).toBe(true);
    expect(existsSync(path.join(projectRoot(), "package.json"))).toBe(true);
  });
});

describe("defaultConfigDir", () => {
  it("is the .wagvobot folder inside the home directory of the user", () => {
    expect(defaultConfigDir()).toBe(
      path.join(os.homedir(), DEFAULT_CONFIG_DIR_NAME),
    );
  });

  it("is not inside the project root", () => {
    const root = projectRoot();
    expect(defaultConfigDir().startsWith(`${root}${path.sep}`)).toBe(false);
  });

  it("is the configuration directory of the configuration from any working directory", () => {
    const previous = process.cwd();
    const saved = process.env.WAGVOBOT_CONFIG_DIR;
    delete process.env.WAGVOBOT_CONFIG_DIR;
    process.chdir(os.tmpdir());
    try {
      expect(process.cwd()).not.toBe(previous);
      expect(resolveConfig({}).configDir).toBe(
        path.resolve(defaultConfigDir()),
      );
    } finally {
      process.chdir(previous);
      if (saved !== undefined) process.env.WAGVOBOT_CONFIG_DIR = saved;
    }
  });
});

describe("isEntryModule", () => {
  const originalArgv = process.argv;

  afterEach(() => {
    process.argv = originalArgv;
  });

  it("is true for the module the process was started with", () => {
    process.argv = [originalArgv[0], fileURLToPath(import.meta.url)];
    expect(isEntryModule(import.meta.url)).toBe(true);
  });

  it("is false for another module", () => {
    process.argv = [originalArgv[0], "/somewhere/else/main.js"];
    expect(isEntryModule(import.meta.url)).toBe(false);
  });

  it("is false when the process has no entry point", () => {
    process.argv = [originalArgv[0]];
    expect(isEntryModule(import.meta.url)).toBe(false);
  });
});

describe("osTempDir", () => {
  it("is the temporary directory of the operating system", () => {
    expect(osTempDir()).toBe(os.tmpdir());
  });
});
