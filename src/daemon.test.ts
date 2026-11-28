import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  canConnect,
  isAlive,
  logFilePath,
  pidFilePath,
  readCmdline,
  readDaemonInfo,
  signalDaemon,
  startDaemon,
  statusDaemon,
  stopDaemon,
  type DaemonInfo,
} from "./daemon.js";
import { projectRoot, resolveConfig, type WagvobotConfig } from "./config.js";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
vi.mock("node:net", () => {
  const createConnection = vi.fn();
  return { default: { createConnection }, createConnection };
});

type FakeSocket = EventEmitter & {
  destroy: () => void;
  setTimeout: () => void;
};

type FakeChild = EventEmitter & { pid?: number; unref: () => void };

/** Builds a socket that behaves like a refused or accepted connection. */
function fakeSocket(behaviour: "connect" | "error" | "timeout"): FakeSocket {
  const socket = new EventEmitter() as FakeSocket;
  socket.destroy = () => {};
  socket.setTimeout = () => {};
  setImmediate(() => {
    if (behaviour === "connect") {
      socket.emit("connect");
    } else if (behaviour === "error") {
      socket.emit("error", new Error("connection refused"));
    } else {
      socket.emit("timeout");
    }
  });
  return socket;
}

/** Builds a child process handle that never really starts anything. */
function fakeChild(pid: number): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = pid;
  child.unref = () => {};
  return child;
}

/** Builds an errno-style error such as the ones process.kill throws. */
function errnoError(code: string): NodeJS.ErrnoException {
  const error = new Error(code) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

/**
 * Makes the command-line reader of pid 4242 answer like the given process.
 *
 * The pid is not real. daemon.ts reads /proc for real, and a pid that belongs
 * to a process of the machine running the tests would decide the test, so the
 * reader is replaced for that one path only. Every other file is read for
 * real.
 *
 * @param cmdline - What /proc/4242/cmdline says.
 */
function mockCmdline(cmdline: string): void {
  const real = fs.readFileSync;
  vi.spyOn(fs, "readFileSync").mockImplementation(((
    target: unknown,
    options?: unknown,
  ) =>
    String(target) === "/proc/4242/cmdline"
      ? cmdline
      : real(target as never, options as never)) as never);
}

/**
 * Makes the daemon that is started look healthy: a child process that runs,
 * an endpoint that answers, and a quiet console.
 */
function mockHealthyDaemon(): void {
  vi.mocked(spawn).mockImplementation(() => fakeChild(4242) as never);
  vi.mocked(net.createConnection).mockImplementation(
    () => fakeSocket("connect") as unknown as net.Socket,
  );
  vi.spyOn(console, "log").mockImplementation(() => {});
}

let configDir: string;
let config: WagvobotConfig;

beforeEach(() => {
  configDir = fs.mkdtempSync(path.join(os.tmpdir(), "wagvobot-daemon-test-"));
  config = resolveConfig({ port: 3001, configDir });
  vi.mocked(net.createConnection).mockReset();
  vi.mocked(spawn).mockReset();
});

afterEach(() => {
  fs.rmSync(configDir, { recursive: true, force: true });
  vi.restoreAllMocks();
  process.exitCode = 0;
});

describe("pidFilePath and logFilePath", () => {
  it("name the state files after the port", () => {
    expect(pidFilePath(config)).toBe(path.join(configDir, "wagvobot-3001.pid"));
    expect(logFilePath(config)).toBe(path.join(configDir, "wagvobot-3001.log"));
  });
});

describe("readDaemonInfo", () => {
  it("returns null when the pid file does not exist", () => {
    expect(readDaemonInfo(config)).toBeNull();
  });

  it("returns null when the pid file is malformed", () => {
    fs.writeFileSync(pidFilePath(config), "not json at all");
    expect(readDaemonInfo(config)).toBeNull();
  });

  it("returns null when the pid file has no numeric pid", () => {
    fs.writeFileSync(pidFilePath(config), JSON.stringify({ pid: "nope" }));
    expect(readDaemonInfo(config)).toBeNull();
  });

  it("returns the recorded information", () => {
    const info: DaemonInfo = {
      pid: 4242,
      host: "127.0.0.1",
      port: 3001,
      path: "/mcp",
      url: "http://127.0.0.1:3001/mcp",
      pidFile: pidFilePath(config),
      logFile: logFilePath(config),
      startedAt: "2026-11-27T00:00:00.000Z",
      projectRoot: projectRoot(),
    };
    fs.writeFileSync(pidFilePath(config), JSON.stringify(info));
    expect(readDaemonInfo(config)).toEqual(info);
  });
});

describe("isAlive", () => {
  it("is true for the current process", () => {
    expect(isAlive(process.pid)).toBe(true);
  });

  it("is false for a process that does not exist", () => {
    expect(isAlive(2147483647)).toBe(false);
  });

  it("is true when the process exists but belongs to another user", () => {
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw errnoError("EPERM");
    });
    expect(isAlive(4242)).toBe(true);
  });
});

describe("readCmdline", () => {
  it("reads the command line of a running process", () => {
    const cmdline = readCmdline(process.pid);
    expect(typeof cmdline).toBe("string");
    expect(cmdline).not.toBeNull();
  });

  it("returns null when the process does not exist", () => {
    expect(readCmdline(2147483647)).toBeNull();
  });
});

describe("canConnect", () => {
  it("is true when the connection is accepted", async () => {
    vi.mocked(net.createConnection).mockImplementation(
      () => fakeSocket("connect") as unknown as net.Socket,
    );
    await expect(canConnect("127.0.0.1", 3001)).resolves.toBe(true);
  });

  it("is false when the connection is refused", async () => {
    vi.mocked(net.createConnection).mockImplementation(
      () => fakeSocket("error") as unknown as net.Socket,
    );
    await expect(canConnect("127.0.0.1", 3001)).resolves.toBe(false);
  });

  it("is false when the connection times out", async () => {
    vi.mocked(net.createConnection).mockImplementation(
      () => fakeSocket("timeout") as unknown as net.Socket,
    );
    await expect(canConnect("127.0.0.1", 3001)).resolves.toBe(false);
  });
});

describe("signalDaemon", () => {
  it("signals the process group", () => {
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    signalDaemon(4242, "SIGTERM");
    expect(kill).toHaveBeenCalledWith(-4242, "SIGTERM");
  });

  it("falls back to the single process when the group is gone", () => {
    const kill = vi.spyOn(process, "kill").mockImplementation((pid: number) => {
      if (pid < 0) throw errnoError("ESRCH");
      return true;
    });
    signalDaemon(4242, "SIGTERM");
    expect(kill).toHaveBeenCalledWith(4242, "SIGTERM");
  });

  it("swallows the error when the process is already gone", () => {
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw errnoError("ESRCH");
    });
    expect(() => signalDaemon(4242, "SIGTERM")).not.toThrow();
  });
});

describe("startDaemon", () => {
  it("spawns the server detached with the wagvobot environment", async () => {
    mockHealthyDaemon();

    await startDaemon(config);

    expect(spawn).toHaveBeenCalledTimes(1);
    const [command, args, options] = vi.mocked(spawn).mock.calls[0];
    expect(command).toBe(
      path.join(projectRoot(), "node_modules", ".bin", "tsx"),
    );
    expect(args).toEqual([path.join(projectRoot(), "src", "main.ts")]);
    expect(options?.detached).toBe(true);
    expect(options?.stdio).toEqual([
      "ignore",
      expect.any(Number),
      expect.any(Number),
    ]);
    const env = options?.env ?? {};
    expect(env.WAGVOBOT_PORT).toBe("3001");
    expect(env.WAGVOBOT_PATH).toBe("/mcp");
    expect(env.WAGVOBOT_CONFIG_DIR).toBe(configDir);
  });

  it("writes the pid file of the started daemon", async () => {
    mockHealthyDaemon();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await startDaemon(config);

    const info = readDaemonInfo(config);
    expect(info?.pid).toBe(4242);
    expect(info?.url).toBe("http://127.0.0.1:3001/mcp");
    expect(fs.existsSync(logFilePath(config))).toBe(true);
    expect(log).toHaveBeenCalled();
  });

  it("gives the configuration directory and its files the permissions of the configuration directory", async () => {
    // The directory and the files already exist with wider modes: the daemon
    // must tighten them, because an existing path keeps the mode it had.
    fs.chmodSync(configDir, 0o755);
    fs.writeFileSync(pidFilePath(config), "{}\n", { mode: 0o644 });
    fs.writeFileSync(logFilePath(config), "an old log line\n", { mode: 0o644 });
    fs.chmodSync(pidFilePath(config), 0o644);
    fs.chmodSync(logFilePath(config), 0o644);
    mockHealthyDaemon();

    await startDaemon(config);

    expect(fs.statSync(configDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(pidFilePath(config)).mode & 0o777).toBe(0o600);
    expect(fs.statSync(logFilePath(config)).mode & 0o777).toBe(0o600);
  });

  it("uses the tsx.cmd binary when the tsx binary is missing", async () => {
    vi.spyOn(fs, "existsSync").mockImplementation((target) =>
      String(target).endsWith("tsx.cmd"),
    );
    mockHealthyDaemon();

    await startDaemon(config);

    const [command] = vi.mocked(spawn).mock.calls[0];
    expect(command).toContain("tsx.cmd");
  });

  it("uses the compiled server when no tsx binary exists", async () => {
    vi.spyOn(fs, "existsSync").mockImplementation((target) =>
      String(target).endsWith("main.js"),
    );
    mockHealthyDaemon();

    await startDaemon(config);

    const [command, args] = vi.mocked(spawn).mock.calls[0];
    expect(command).toBe(process.execPath);
    expect(args).toEqual([path.join(projectRoot(), "dist", "main.js")]);
  });

  it("fails when there is no server to start", async () => {
    vi.spyOn(fs, "existsSync").mockReturnValue(false);

    await expect(startDaemon(config)).rejects.toThrow(
      /Cannot start the daemon/,
    );
    expect(spawn).not.toHaveBeenCalled();
  });

  it("fails when the daemon cannot be spawned", async () => {
    const child = fakeChild(4242);
    child.pid = undefined;
    vi.mocked(spawn).mockImplementation(() => child as never);

    await expect(startDaemon(config)).rejects.toThrow(
      /Failed to spawn the daemon/,
    );

    child.emit("error", new Error("the spawn failed"));
  });

  it("refuses to start a second daemon for the same port", async () => {
    const info: DaemonInfo = {
      pid: process.pid,
      host: "127.0.0.1",
      port: 3001,
      path: "/mcp",
      url: "http://127.0.0.1:3001/mcp",
      pidFile: pidFilePath(config),
      logFile: logFilePath(config),
      startedAt: "2026-11-27T00:00:00.000Z",
      projectRoot: projectRoot(),
    };
    fs.writeFileSync(pidFilePath(config), JSON.stringify(info));
    await expect(startDaemon(config)).rejects.toThrow(/already running/);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("removes a stale pid file before starting", async () => {
    fs.writeFileSync(pidFilePath(config), JSON.stringify({ pid: 2147483647 }));
    vi.mocked(spawn).mockImplementation(() => fakeChild(4242) as never);
    vi.mocked(net.createConnection).mockImplementation(
      () => fakeSocket("connect") as unknown as net.Socket,
    );
    vi.spyOn(console, "log").mockImplementation(() => {});

    await startDaemon(config);

    expect(readDaemonInfo(config)?.pid).toBe(4242);
  });

  it("fails when the daemon does not become reachable", async () => {
    vi.mocked(spawn).mockImplementation(() => fakeChild(4242) as never);
    vi.mocked(net.createConnection).mockImplementation(
      () => fakeSocket("error") as unknown as net.Socket,
    );
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(process, "kill").mockImplementation(() => true);

    // The reachability poll waits 100 ms between the attempts and gives up
    // after 20 s. The clock is moved forward instead of really waiting, so
    // that the test stays fast; the timeout itself is unchanged.
    const baseTime = Date.now();
    let clockOffset = 0;
    vi.spyOn(Date, "now").mockImplementation(() => {
      clockOffset += 10_000;
      return baseTime + clockOffset;
    });

    await expect(startDaemon(config)).rejects.toThrow(
      /did not become reachable/,
    );
    expect(fs.existsSync(pidFilePath(config))).toBe(false);
  });
});

describe("stopDaemon", () => {
  it("does nothing when there is no pid file", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await stopDaemon(config);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("no daemon is running"),
    );
  });

  it("removes a stale pid file", async () => {
    fs.writeFileSync(pidFilePath(config), JSON.stringify({ pid: 2147483647 }));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await stopDaemon(config);
    expect(fs.existsSync(pidFilePath(config))).toBe(false);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("stale pid file"));
  });

  it("refuses to stop a process that is not the wagvobot server", async () => {
    fs.writeFileSync(pidFilePath(config), JSON.stringify({ pid: 4242 }));
    vi.spyOn(process, "kill").mockImplementation(() => true);
    mockCmdline("claude -c");
    await expect(stopDaemon(config)).rejects.toThrow(/Refusing to stop pid/);
  });

  it("signals the daemon with SIGTERM and removes the pid file", async () => {
    fs.writeFileSync(pidFilePath(config), JSON.stringify({ pid: 4242 }));
    mockCmdline("/usr/bin/node /repo/src/main.ts");
    let aliveChecks = 0;
    const kill = vi
      .spyOn(process, "kill")
      .mockImplementation((_pid: number, signal?: string | number) => {
        if (signal === 0) {
          aliveChecks += 1;
          if (aliveChecks === 1) return true;
          throw errnoError("ESRCH");
        }
        return true;
      });
    vi.mocked(net.createConnection).mockImplementation(
      () => fakeSocket("error") as unknown as net.Socket,
    );
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await stopDaemon(config);

    expect(fs.existsSync(pidFilePath(config))).toBe(false);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("daemon stopped"));
    expect(kill).toHaveBeenCalledWith(-4242, "SIGTERM");
    expect(kill).not.toHaveBeenCalledWith(-4242, "SIGKILL");
  });

  it("escalates to SIGKILL when SIGTERM does not stop the daemon", async () => {
    fs.writeFileSync(pidFilePath(config), JSON.stringify({ pid: 4242 }));
    mockCmdline("/usr/bin/node /repo/src/main.ts");
    let alive = true;
    const signals: (string | number | undefined)[] = [];
    vi.spyOn(process, "kill").mockImplementation(
      (_pid: number, signal?: string | number) => {
        if (signal === 0) {
          if (alive) return true;
          throw errnoError("ESRCH");
        }
        signals.push(signal);
        if (signal === "SIGKILL") alive = false;
        return true;
      },
    );
    vi.mocked(net.createConnection).mockImplementation(
      () => fakeSocket("error") as unknown as net.Socket,
    );
    vi.spyOn(console, "log").mockImplementation(() => {});

    // The two exit waits are moved past their deadline instead of really
    // waiting 10s and 5s; the windows themselves are unchanged.
    const baseTime = Date.now();
    let clockOffset = 0;
    vi.spyOn(Date, "now").mockImplementation(() => {
      clockOffset += 20_000;
      return baseTime + clockOffset;
    });

    await stopDaemon(config);

    expect(signals).toContain("SIGTERM");
    expect(signals).toContain("SIGKILL");
    expect(signals.indexOf("SIGTERM")).toBeLessThan(signals.indexOf("SIGKILL"));
    expect(fs.existsSync(pidFilePath(config))).toBe(false);
  });
});

describe("statusDaemon", () => {
  it("reports that nothing is running when there is no pid file", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await statusDaemon(config);
    expect(log).toHaveBeenCalledWith("[wagvobot] status: not running");
    expect(process.exitCode).toBe(1);
  });

  it("reports a running daemon", async () => {
    fs.writeFileSync(
      pidFilePath(config),
      JSON.stringify({ pid: process.pid, url: "http://127.0.0.1:3001/mcp" }),
    );
    vi.mocked(net.createConnection).mockImplementation(
      () => fakeSocket("connect") as unknown as net.Socket,
    );
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await statusDaemon(config);
    expect(log).toHaveBeenCalledWith("[wagvobot] status: running");
    expect(process.exitCode).toBe(0);
  });

  it("reports a stopped daemon", async () => {
    fs.writeFileSync(
      pidFilePath(config),
      JSON.stringify({ pid: 2147483647, url: "http://127.0.0.1:3001/mcp" }),
    );
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await statusDaemon(config);
    expect(log).toHaveBeenCalledWith("[wagvobot] status: not running");
    expect(process.exitCode).toBe(1);
  });
});
