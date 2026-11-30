import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseArgs, readVersion, run, toOverrides } from "./cli.js";
import { startDaemon, statusDaemon, stopDaemon } from "./daemon.js";
import { startHttpServer, startStdioServer } from "./main.js";
import { listAgents, probeKind, writeMatrix, runEvalCommand } from "./cli.js";
import { createAdapter } from "./runtime/acp/adapter.js";
import { createRegistry } from "./runtime/acp/registry.js";
import { createProbeCache, writeProbeCache } from "./runtime/probe/cache.js";
import { projectRoot, resolveConfig } from "./config.js";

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
  "WAGVOBOT_CONFIG_DIR",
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
    expect(parseArgs(["daemon"])).toEqual({
      command: "daemon",
      args: ["daemon"],
      flags: {},
    });
  });

  it("returns an empty command when there is no argument", () => {
    expect(parseArgs([])).toEqual({ command: "", args: [], flags: {} });
  });

  it("reads a flag with a separate value", () => {
    expect(parseArgs(["--host", "0.0.0.0"])).toEqual({
      command: "",
      args: [],
      flags: { host: "0.0.0.0" },
    });
  });

  it("reads a flag with an inline value", () => {
    expect(parseArgs(["--port=4000"])).toEqual({
      command: "",
      args: [],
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
    expect(parseArgs(["daemon", "--config", "/tmp/state"])).toEqual({
      command: "daemon",
      args: ["daemon"],
      flags: { config: "/tmp/state" },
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
        config: "/tmp/state",
      }),
    ).toEqual({
      host: "0.0.0.0",
      port: "4000",
      path: "/custom",
      configDir: "/tmp/state",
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

  it("lists the agent kinds", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    process.argv = [originalArgv[0], "cli.ts", "agents"];
    await run();
    const printed = log.mock.calls.map((call) => String(call[0])).join("\n");
    expect(printed).toContain("codex");
    expect(printed).toContain("Codex");
    expect(printed).toContain("npx -y @agentclientprotocol/codex-acp");
    expect(printed).toContain("installed:");
  });

  it("says that the launcher of a fetched agent is not the agent", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    process.argv = [originalArgv[0], "cli.ts", "agents"];
    await run();
    const printed = log.mock.calls.map((call) => String(call[0])).join("\n");
    expect(printed).toContain(
      "launcher: yes (the agent is fetched on the first run)",
    );
    expect(printed).toContain("no agent is started by this command");
  });

  it("says that no agent kind was probed yet", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    process.argv = [originalArgv[0], "cli.ts", "agents"];
    await run();
    const printed = log.mock.calls.map((call) => String(call[0])).join("\n");
    expect(printed).toContain("probed: never");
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

describe("the probe commands of the CLI", () => {
  /**
   * A registry whose codex is the scripted agent, so that the command can be
   * tested without a real agent.
   *
   * @returns The registry that holds the scripted agent.
   */
  function fakeRegistry() {
    const registry = createRegistry();
    registry.addCustom(
      "codex",
      createAdapter({
        kind: "codex",
        title: "Fake Agent",
        argv: [
          path.join(projectRoot(), "node_modules", ".bin", "tsx"),
          path.join(
            projectRoot(),
            "src",
            "runtime",
            "testing",
            "fake-agent.ts",
          ),
        ],
        askFirst: { source: "mode", modeId: "plan" },
      }),
    );
    return registry;
  }

  it("probes a kind and prints the report", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const configDir = mkdtempSync(path.join(os.tmpdir(), "wagvobot-cli-"));
    try {
      await probeKind(
        "codex",
        { ...resolveConfig(), configDir },
        fakeRegistry(),
      );
      const printed = log.mock.calls.map((call) => String(call[0])).join("\n");
      const report = JSON.parse(printed) as {
        kind: string;
        findings: { capability: string }[];
      };
      expect(report.kind).toBe("codex");
      expect(report.findings.length).toBe(8);
    } finally {
      rmSync(configDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("refuses a kind it does not know", async () => {
    await expect(
      probeKind("nonsense", resolveConfig(), createRegistry()),
    ).rejects.toThrow(/Unknown agent kind/);
  });

  it("writes the capability matrix where it is told to", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-cli-"));
    const file = path.join(directory, "matrix.md");
    try {
      await writeMatrix(
        { out: file, note: "the probe did not run" },
        createRegistry(),
      );
      const written = readFileSync(file, "utf-8");
      expect(written).toContain("未探测");
      expect(written).toContain("the probe did not run");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("the agents command of the CLI", () => {
  it("probes the kind that is named, and refuses an unknown one", async () => {
    await expect(
      listAgents(resolveConfig(), { probe: "nonsense" }, createRegistry()),
    ).rejects.toThrow(/Unknown agent kind/);
  });

  it("says that an agent is not installed", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const originalPath = process.env.PATH;
    try {
      process.env.PATH = "/nowhere";
      await listAgents(resolveConfig(), {}, createRegistry());
      const printed = log.mock.calls.map((call) => String(call[0])).join("\n");
      expect(printed).toContain("installed: no");
    } finally {
      process.env.PATH = originalPath;
    }
  });

  it("shows the cached result of a kind", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-cli-"));
    try {
      writeProbeCache(createProbeCache(directory), {
        kind: "codex",
        signedIn: true,
        probedAt: "2026-11-28T00:00:00.000Z",
        outcome: "ok",
        findings: [],
        notes: [],
      });
      await listAgents(
        { ...resolveConfig(), configDir: directory },
        {},
        createRegistry(),
      );
      const printed = log.mock.calls.map((call) => String(call[0])).join("\n");
      expect(printed).toContain("probed: ok");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("the probe and bridge commands of the CLI", () => {
  it("refuses to probe a kind it does not know", async () => {
    const originalArgv = process.argv;
    try {
      process.argv = [originalArgv[0], "cli.ts", "probe", "nonsense"];
      await expect(run()).rejects.toThrow(/Unknown agent kind/);
    } finally {
      process.argv = originalArgv;
    }
  });

  it("writes the matrix from the reports it is given", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-cli-"));
    const reportFile = path.join(directory, "run-1.json");
    writeFileSync(
      reportFile,
      JSON.stringify({
        kind: "codex",
        signedIn: true,
        probedAt: "now",
        outcome: "ok",
        findings: [],
        notes: [],
      }),
    );
    const originalArgv = process.argv;
    try {
      process.argv = [
        originalArgv[0],
        "cli.ts",
        "matrix",
        "--out",
        path.join(directory, "matrix.md"),
        "--reports",
        reportFile,
      ];
      await run();
      const written = readFileSync(path.join(directory, "matrix.md"), "utf-8");
      expect(written).toContain("探测结果：ok");
    } finally {
      process.argv = originalArgv;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("writes the matrix with a note", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-cli-"));
    const originalArgv = process.argv;
    try {
      process.argv = [
        originalArgv[0],
        "cli.ts",
        "matrix",
        "--out",
        path.join(directory, "matrix.md"),
        "--note",
        "the probe did not run",
      ];
      await run();
      const written = readFileSync(path.join(directory, "matrix.md"), "utf-8");
      expect(written).toContain("the probe did not run");
    } finally {
      process.argv = originalArgv;
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("the commands of the CLI", () => {
  it("runs the bridge command and fails without an endpoint", async () => {
    const originalArgv = process.argv;
    const endpoint = process.env.WAGVOBOT_AGENT_ENDPOINT;
    delete process.env.WAGVOBOT_AGENT_ENDPOINT;
    try {
      process.argv = [originalArgv[0], "cli.ts", "agent-bridge"];
      await expect(run()).rejects.toThrow();
    } finally {
      process.argv = originalArgv;
      if (endpoint !== undefined) {
        process.env.WAGVOBOT_AGENT_ENDPOINT = endpoint;
      }
    }
  });

  it("runs the bridge command with an endpoint", async () => {
    const originalArgv = process.argv;
    const endpoint = process.env.WAGVOBOT_AGENT_ENDPOINT;
    process.env.WAGVOBOT_AGENT_ENDPOINT = "http://127.0.0.1:1/agent";
    try {
      process.argv = [originalArgv[0], "cli.ts", "agent-bridge"];
      await expect(run()).rejects.toThrow();
    } finally {
      process.argv = originalArgv;
      if (endpoint === undefined) {
        delete process.env.WAGVOBOT_AGENT_ENDPOINT;
      } else {
        process.env.WAGVOBOT_AGENT_ENDPOINT = endpoint;
      }
    }
  });

  it("refuses to probe a kind it does not know", async () => {
    const originalArgv = process.argv;
    try {
      process.argv = [originalArgv[0], "cli.ts", "probe", "nonsense"];
      await expect(run()).rejects.toThrow(/Unknown agent kind/);
    } finally {
      process.argv = originalArgv;
    }
  });

  it("lists the sessions of the configuration directory", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-cli-"));
    const originalArgv = process.argv;
    const configDir = process.env.WAGVOBOT_CONFIG_DIR;
    process.env.WAGVOBOT_CONFIG_DIR = directory;
    try {
      process.argv = [originalArgv[0], "cli.ts", "sessions"];
      await run();
      const printed = log.mock.calls.map((call) => String(call[0])).join("\n");
      expect(printed).toContain("no session yet");
    } finally {
      process.argv = originalArgv;
      rmSync(directory, { recursive: true, force: true });
      if (configDir === undefined) {
        delete process.env.WAGVOBOT_CONFIG_DIR;
      } else {
        process.env.WAGVOBOT_CONFIG_DIR = configDir;
      }
    }
  });
});

describe("the matrix command of the CLI", () => {
  it("writes the matrix where it is told to", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-cli-"));
    const originalArgv = process.argv;
    try {
      process.argv = [
        originalArgv[0],
        "cli.ts",
        "matrix",
        "--out",
        path.join(directory, "matrix.md"),
        "--note",
        "the probe did not run",
      ];
      await run();
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining("capability matrix written"),
      );
      const written = readFileSync(path.join(directory, "matrix.md"), "utf-8");
      expect(written).toContain("未探测");
      expect(written).toContain("the probe did not run");
    } finally {
      process.argv = originalArgv;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("refuses a kind that is not known", async () => {
    const originalArgv = process.argv;
    try {
      process.argv = [originalArgv[0], "cli.ts", "probe", "nonsense"];
      await expect(run()).rejects.toThrow(/Unknown agent kind/);
    } finally {
      process.argv = originalArgv;
    }
  });

  it("dispatches an eval command", async () => {
    const originalArgv = process.argv;
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-cli-eval-"));
    try {
      const runDirectory = path.join(directory, "run-1");
      mkdirSync(runDirectory, { recursive: true });
      writeFileSync(
        path.join(runDirectory, "trajectory.jsonl"),
        `${JSON.stringify({
          seq: 1,
          ts: "2026-01-01T00:00:00.000Z",
          type: "agent.spawned",
          agent: "/root",
          data: {},
        })}\n`,
      );
      process.argv = [
        originalArgv[0],
        "cli.ts",
        "eval",
        "timeline",
        "run-1",
        "--out",
        directory,
      ];
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      await run();
      expect(log.mock.calls.flat().join("\n")).toContain("eval timeline run-1");
    } finally {
      process.argv = originalArgv;
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("the eval command of the CLI", () => {
  const config = { ...resolveConfig(), configDir: os.tmpdir() };

  it("refuses an eval subcommand it does not know", async () => {
    await expect(
      runEvalCommand(config, { task: "small-change" }, ["eval", "bogus"]),
    ).rejects.toThrow(/Unknown eval command/);
  });

  it("needs a task", async () => {
    await expect(runEvalCommand(config, {}, ["eval", "run"])).rejects.toThrow(
      /needs --task/,
    );
  });

  it("refuses an unknown driver before running anything", async () => {
    await expect(
      runEvalCommand(config, { task: "small-change", driver: "nonsense" }, [
        "eval",
        "run",
      ]),
    ).rejects.toThrow(/Unknown eval driver/);
  });

  it("refuses an invalid count", async () => {
    await expect(
      runEvalCommand(
        config,
        { task: "small-change", repeat: "0", driver: "codex" },
        ["eval", "run"],
      ),
    ).rejects.toThrow(/Invalid --repeat/);
    await expect(
      runEvalCommand(
        config,
        { task: "small-change", parallel: true, driver: "codex" },
        ["eval", "run"],
      ),
    ).rejects.toThrow(/--parallel needs a value/);
  });
});
