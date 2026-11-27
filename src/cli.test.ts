import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseArgs, readVersion, run, toOverrides } from "./cli.js";
import { startDaemon, statusDaemon, stopDaemon } from "./daemon.js";
import { startHttpServer, startStdioServer } from "./main.js";

vi.mock("./daemon.js", () => ({
  startDaemon: vi.fn(),
  statusDaemon: vi.fn(),
  stopDaemon: vi.fn(),
}));
vi.mock("./main.js", () => ({
  startHttpServer: vi.fn(),
  startStdioServer: vi.fn(),
}));

const ENV_KEYS = [
  "WAGVOBOT_HOST",
  "WAGVOBOT_PORT",
  "WAGVOBOT_PATH",
  "WAGVOBOT_STATE_DIR",
];

const savedEnv: Record<string, string | undefined> = {};
const originalArgv = process.argv;

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  vi.mocked(startDaemon).mockReset();
  vi.mocked(statusDaemon).mockReset();
  vi.mocked(stopDaemon).mockReset();
  vi.mocked(startHttpServer).mockReset();
  vi.mocked(startStdioServer).mockReset();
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
  process.argv = originalArgv;
  vi.restoreAllMocks();
});

describe("parseArgs", () => {
  it("reads the command from the first positional argument", () => {
    expect(parseArgs(["daemon"])).toEqual({ command: "daemon", flags: {} });
  });

  it("returns an empty command when there is no argument", () => {
    expect(parseArgs([])).toEqual({ command: "", flags: {} });
  });

  it("reads a flag with a separate value", () => {
    expect(parseArgs(["--host", "0.0.0.0"])).toEqual({
      command: "",
      flags: { host: "0.0.0.0" },
    });
  });

  it("reads a flag with an inline value", () => {
    expect(parseArgs(["--port=4000"])).toEqual({
      command: "",
      flags: { port: "4000" },
    });
  });

  it("reads a flag without a value as true", () => {
    expect(parseArgs(["--stdio"]).flags.stdio).toBe(true);
    expect(parseArgs(["--port"]).flags.port).toBe(true);
  });

  it("does not take the next flag as a value", () => {
    expect(parseArgs(["--port", "--stdio"]).flags.port).toBe(true);
  });

  it("reads the short help and version flags", () => {
    expect(parseArgs(["-h"]).flags.help).toBe(true);
    expect(parseArgs(["-v"]).flags.version).toBe(true);
  });

  it("reads a command together with its flags", () => {
    expect(parseArgs(["daemon", "--state-dir", "/tmp/state"])).toEqual({
      command: "daemon",
      flags: { "state-dir": "/tmp/state" },
    });
  });
});

describe("toOverrides", () => {
  it("maps the known flags onto the configuration overrides", () => {
    expect(
      toOverrides({
        host: "0.0.0.0",
        port: "4000",
        path: "/custom",
        "state-dir": "/tmp/state",
      }),
    ).toEqual({
      host: "0.0.0.0",
      port: "4000",
      path: "/custom",
      stateDir: "/tmp/state",
    });
  });

  it("ignores flags that are not a value", () => {
    expect(toOverrides({ host: true, stdio: true })).toEqual({});
  });
});

describe("readVersion", () => {
  it("reads the version from the package manifest", () => {
    expect(readVersion()).toBe("1.0.0");
  });
});

describe("run", () => {
  it("starts the daemon", async () => {
    process.argv = [originalArgv[0], "cli.ts", "daemon"];
    await run();
    expect(startDaemon).toHaveBeenCalledTimes(1);
    expect(startDaemon).toHaveBeenCalledWith(
      expect.objectContaining({ host: "127.0.0.1", port: 3001, path: "/mcp" }),
    );
  });

  it("shows the status", async () => {
    process.argv = [originalArgv[0], "cli.ts", "status"];
    await run();
    expect(statusDaemon).toHaveBeenCalledTimes(1);
  });

  it("stops the daemon", async () => {
    process.argv = [originalArgv[0], "cli.ts", "stop"];
    await run();
    expect(stopDaemon).toHaveBeenCalledTimes(1);
  });

  it("serves over http", async () => {
    process.argv = [originalArgv[0], "cli.ts", "serve"];
    await run();
    expect(startHttpServer).toHaveBeenCalledTimes(1);
    expect(startStdioServer).not.toHaveBeenCalled();
  });

  it("serves over stdio when --stdio is given", async () => {
    process.argv = [originalArgv[0], "cli.ts", "serve", "--stdio"];
    await run();
    expect(startStdioServer).toHaveBeenCalledTimes(1);
    expect(startHttpServer).not.toHaveBeenCalled();
  });

  it("prints the version", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    process.argv = [originalArgv[0], "cli.ts", "--version"];
    await run();
    expect(log).toHaveBeenCalledWith("1.0.0");
  });

  it("prints the help without a command", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    process.argv = [originalArgv[0], "cli.ts"];
    await run();
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("wagvobot daemon"),
    );
  });

  it("rejects an unknown command", async () => {
    process.argv = [originalArgv[0], "cli.ts", "nonsense"];
    await expect(run()).rejects.toThrow(/Unknown command/);
  });
});

describe("the entry point", () => {
  const originalArgv = process.argv;

  afterEach(() => {
    process.argv = originalArgv;
    process.exitCode = 0;
    vi.resetModules();
  });

  it("reports an unknown command when the module is the entry point", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    process.argv = [
      originalArgv[0],
      fileURLToPath(new URL("./cli.ts", import.meta.url)),
      "nonsense",
    ];
    vi.resetModules();

    await import("./cli.js");

    await vi.waitFor(() => expect(error).toHaveBeenCalled());
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("Unknown command"),
    );
    expect(process.exitCode).toBe(1);
  });
});
