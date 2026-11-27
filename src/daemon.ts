/**
 * Daemon lifecycle: start, stop, status.
 *
 * The daemon is spawned fully detached (its own session and process group, no
 * controlling terminal, stdio redirected to a log file), so that it survives
 * the exit of the shell that started it and never keeps that shell open.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { projectRoot, type WagvobotConfig } from "./config.js";

export interface DaemonInfo {
  /** PID of the detached process-group leader. */
  pid: number;
  host: string;
  port: number;
  path: string;
  url: string;
  pidFile: string;
  logFile: string;
  startedAt: string;
  projectRoot: string;
}

/** Pid file of the daemon that serves the given port. */
export function pidFilePath(config: WagvobotConfig): string {
  return path.join(config.stateDir, `wagvobot-${config.port}.pid`);
}

/** Log file of the daemon that serves the given port. */
export function logFilePath(config: WagvobotConfig): string {
  return path.join(config.stateDir, `wagvobot-${config.port}.log`);
}

export function readDaemonInfo(config: WagvobotConfig): DaemonInfo | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(pidFilePath(config), "utf-8")) as DaemonInfo;
    if (!parsed || typeof parsed.pid !== "number") return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeDaemonInfo(config: WagvobotConfig, info: DaemonInfo): void {
  fs.mkdirSync(config.stateDir, { recursive: true });
  fs.writeFileSync(pidFilePath(config), `${JSON.stringify(info, null, 2)}\n`);
}

/** True when a process with that PID exists. */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Command line of a process, or null when it cannot be read. */
export function readCmdline(pid: number): string | null {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, "utf-8").replace(/\0/g, " ").trim();
  } catch {
    return null;
  }
}

/** True when something is listening on the given TCP port. */
export function canConnect(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    const finish = (result: boolean) => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(1000);
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.once("timeout", () => finish(false));
  });
}

async function waitForEndpoint(config: WagvobotConfig, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await canConnect(config.host, config.port)) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return !isAlive(pid);
}

/**
 * Signals a process group, falling back to the single process.
 *
 * The daemon is the leader of its own process group, so the group signal also
 * reaches the worker process that `tsx` spawns for the TypeScript entry point.
 */
export function signalDaemon(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
    return;
  } catch {
    // No such process group - fall through to the single process.
  }
  try {
    process.kill(pid, signal);
  } catch {
    // The process is already gone.
  }
}

/**
 * Starts the MCP server as a background daemon and returns once the endpoint
 * accepts connections.
 */
export async function startDaemon(config: WagvobotConfig): Promise<void> {
  const existing = readDaemonInfo(config);
  if (existing && isAlive(existing.pid)) {
    throw new Error(
      `A wagvobot daemon is already running for port ${config.port} (pid ${existing.pid}, ${existing.url}). ` +
        `Run "wagvobot stop" first.`,
    );
  }
  if (existing) {
    fs.rmSync(pidFilePath(config), { force: true });
  }

  const root = projectRoot();
  const tsxBin = path.join(root, "node_modules", ".bin", "tsx");
  const tsxBinCmd = path.join(root, "node_modules", ".bin", "tsx.cmd");
  const sourceEntry = path.join(root, "src", "main.ts");
  const compiledEntry = path.join(root, "dist", "main.js");

  let command: string;
  let args: string[];
  if (fs.existsSync(tsxBin)) {
    // Preferred: run the TypeScript server with tsx.
    command = tsxBin;
    args = [sourceEntry];
  } else if (fs.existsSync(tsxBinCmd)) {
    command = tsxBinCmd;
    args = [sourceEntry];
  } else if (fs.existsSync(compiledEntry)) {
    // Fallback: the compiled server (no development dependencies needed).
    command = process.execPath;
    args = [compiledEntry];
  } else {
    throw new Error(
      "Cannot start the daemon: neither node_modules/.bin/tsx nor dist/main.js was found. " +
        'Run "npm install" and "npm run build" first.',
    );
  }

  fs.mkdirSync(config.stateDir, { recursive: true });
  const logFile = logFilePath(config);
  const logFd = fs.openSync(logFile, "a");

  let spawnError: Error | undefined;
  const child = spawn(command, args, {
    cwd: root,
    // Own session + own process group: the daemon is independent of the
    // launching shell and of the terminal.
    detached: true,
    // stdin is closed, stdout/stderr go to the log file, so the daemon never
    // holds the launching terminal open.
    stdio: ["ignore", logFd, logFd],
    env: {
      ...process.env,
      WAGVOBOT_HOST: config.host,
      WAGVOBOT_PORT: String(config.port),
      WAGVOBOT_PATH: config.path,
      WAGVOBOT_STATE_DIR: config.stateDir,
    },
  });
  child.on("error", (error: Error) => {
    spawnError = error;
  });
  child.unref();
  fs.closeSync(logFd);

  if (typeof child.pid !== "number") {
    throw new Error(`Failed to spawn the daemon: ${spawnError?.message ?? "unknown error"}`);
  }

  const info: DaemonInfo = {
    pid: child.pid,
    host: config.host,
    port: config.port,
    path: config.path,
    url: config.url,
    pidFile: pidFilePath(config),
    logFile,
    startedAt: new Date().toISOString(),
    projectRoot: root,
  };
  writeDaemonInfo(config, info);

  const ready = await waitForEndpoint(config, 20_000);
  if (!ready) {
    signalDaemon(info.pid, "SIGTERM");
    fs.rmSync(pidFilePath(config), { force: true });
    throw new Error(
      `The daemon did not become reachable on ${config.url} within 20s. ` +
        `See the log file: ${logFile}`,
    );
  }

  console.log(`[wagvobot] daemon started (pid ${info.pid})`);
  console.log(`[wagvobot] endpoint:  ${info.url}`);
  console.log(`[wagvobot] pid file:  ${info.pidFile}`);
  console.log(`[wagvobot] log file:  ${info.logFile}`);
}

/**
 * Stops a running daemon: the process group is terminated, the pid file is
 * removed and the port is released.
 */
export async function stopDaemon(config: WagvobotConfig): Promise<void> {
  const info = readDaemonInfo(config);
  if (!info) {
    console.log(`[wagvobot] no daemon is running for port ${config.port} (no pid file at ${pidFilePath(config)})`);
    return;
  }
  if (!isAlive(info.pid)) {
    fs.rmSync(pidFilePath(config), { force: true });
    console.log(`[wagvobot] the daemon was not running any more; removed the stale pid file ${pidFilePath(config)}`);
    return;
  }

  const cmdline = readCmdline(info.pid);
  if (cmdline !== null && !cmdline.includes("main.ts") && !cmdline.includes("main.js")) {
    throw new Error(
      `Refusing to stop pid ${info.pid}: the process does not look like the wagvobot server ("${cmdline}").`,
    );
  }

  signalDaemon(info.pid, "SIGTERM");
  let stopped = await waitForExit(info.pid, 10_000);
  if (!stopped) {
    signalDaemon(info.pid, "SIGKILL");
    stopped = await waitForExit(info.pid, 5_000);
  }

  fs.rmSync(pidFilePath(config), { force: true });

  if (!stopped) {
    throw new Error(`The daemon (pid ${info.pid}) did not stop. Check ${info.logFile}.`);
  }

  // Give the operating system a moment to release the socket.
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline && (await canConnect(config.host, config.port))) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  console.log(`[wagvobot] daemon stopped (pid ${info.pid})`);
}

/** Prints the status of the daemon. */
export async function statusDaemon(config: WagvobotConfig): Promise<void> {
  const info = readDaemonInfo(config);
  if (!info) {
    console.log("[wagvobot] status: not running");
    console.log(`[wagvobot]   expected pid file: ${pidFilePath(config)}`);
    process.exitCode = 1;
    return;
  }
  const alive = isAlive(info.pid);
  const reachable = alive ? await canConnect(config.host, config.port) : false;
  console.log(`[wagvobot] status: ${alive ? "running" : "not running"}`);
  console.log(`[wagvobot]   pid:      ${info.pid}`);
  console.log(`[wagvobot]   endpoint: ${info.url}`);
  console.log(`[wagvobot]   reachable: ${reachable ? "yes" : "no"}`);
  console.log(`[wagvobot]   pid file: ${info.pidFile}`);
  console.log(`[wagvobot]   log file: ${info.logFile}`);
  console.log(`[wagvobot]   started:  ${info.startedAt}`);
  if (!alive) {
    process.exitCode = 1;
  }
}
