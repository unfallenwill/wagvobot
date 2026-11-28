/**
 * Daemon lifecycle: start, stop, status.
 *
 * The daemon is spawned fully detached (its own session and process group, no
 * controlling terminal, stdio redirected to a log file), so that it survives
 * the exit of the shell that started it and never keeps that shell open.
 *
 * @file The daemon lifecycle of the wagvobot MCP server.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { projectRoot, type WagvobotConfig } from "./config.js";
import {
  FILE_MODE,
  createPrivateDirectory,
  writeStateFile,
} from "./runtime/events.js";

/**
 * What the pid file of a running daemon records.
 */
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

/**
 * Pid file of the daemon that serves the given port.
 *
 * @param config - The configuration the daemon runs with.
 * @returns Where the daemon records the process id of its group leader.
 */
export function pidFilePath(config: WagvobotConfig): string {
  return path.join(config.configDir, `wagvobot-${config.port}.pid`);
}

/**
 * Log file of the daemon that serves the given port.
 *
 * @param config - The configuration the daemon runs with.
 * @returns Where the daemon writes its log output.
 */
export function logFilePath(config: WagvobotConfig): string {
  return path.join(config.configDir, `wagvobot-${config.port}.log`);
}

/**
 * Reads the pid file of the daemon.
 *
 * @param config - The configuration the daemon runs with.
 * @returns What the pid file records, or null when it is missing or malformed.
 */
export function readDaemonInfo(config: WagvobotConfig): DaemonInfo | null {
  try {
    const parsed = JSON.parse(
      fs.readFileSync(pidFilePath(config), "utf-8"),
    ) as DaemonInfo;
    if (!parsed || typeof parsed.pid !== "number") return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeDaemonInfo(config: WagvobotConfig, info: DaemonInfo): void {
  createPrivateDirectory(config.configDir);
  writeStateFile(pidFilePath(config), `${JSON.stringify(info, null, 2)}\n`);
}

/**
 * True when a process with that PID exists.
 *
 * @param pid - The process id to look for.
 * @returns Whether the process exists, also when it belongs to another user.
 */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Command line of a process.
 *
 * @param pid - The process id to read the command line of.
 * @returns The command line, or null when it cannot be read.
 */
export function readCmdline(pid: number): string | null {
  try {
    return fs
      .readFileSync(`/proc/${pid}/cmdline`, "utf-8")
      .split("\0")
      .join(" ")
      .trim();
  } catch {
    return null;
  }
}

/**
 * True when something is listening on the given TCP port.
 *
 * @param host - The interface to connect to.
 * @param port - The TCP port to connect to.
 * @returns Whether the connection was accepted.
 */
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

async function waitForEndpoint(
  config: WagvobotConfig,
  timeoutMs: number,
): Promise<boolean> {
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
 *
 * @param pid - The process id of the group leader.
 * @param signal - The signal to send.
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
 * The command and the arguments that start the MCP server.
 *
 * The TypeScript sources are preferred, because they are what the daemon
 * development uses; the compiled server is the fallback for a checkout without
 * the development dependencies.
 */
interface ServerEntry {
  command: string;
  args: string[];
}

/**
 * Picks the entry point the daemon runs.
 *
 * @param root - The root of the project.
 * @returns The command and the arguments that start the server.
 * @throws Error when neither the TypeScript sources nor the compiled server
 *   can be found.
 */
function resolveServerEntry(root: string): ServerEntry {
  const tsxBin = path.join(root, "node_modules", ".bin", "tsx");
  const tsxBinCmd = path.join(root, "node_modules", ".bin", "tsx.cmd");
  const sourceEntry = path.join(root, "src", "main.ts");
  const compiledEntry = path.join(root, "dist", "main.js");

  if (fs.existsSync(tsxBin)) {
    // Preferred: run the TypeScript server with tsx.
    return { command: tsxBin, args: [sourceEntry] };
  }
  if (fs.existsSync(tsxBinCmd)) {
    return { command: tsxBinCmd, args: [sourceEntry] };
  }
  if (fs.existsSync(compiledEntry)) {
    // Fallback: the compiled server (no development dependencies needed).
    return { command: process.execPath, args: [compiledEntry] };
  }
  throw new Error(
    "Cannot start the daemon: neither node_modules/.bin/tsx nor dist/main.js was found. " +
      'Run "npm install" and "npm run build" first.',
  );
}

/**
 * Makes sure that no daemon runs for the port, and clears a stale pid file.
 *
 * @param config - The configuration the daemon runs with.
 * @throws Error when a daemon already runs for the port.
 */
function clearStalePidFile(config: WagvobotConfig): void {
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
}

/**
 * Starts the MCP server as a background daemon and returns once the endpoint
 * accepts connections.
 *
 * @param config - The configuration the daemon runs with.
 * @returns Nothing; the daemon is running when the call returns.
 * @throws Error when a daemon already runs for the port, when no server entry
 *   point can be found, or when the daemon does not become reachable.
 */
export async function startDaemon(config: WagvobotConfig): Promise<void> {
  clearStalePidFile(config);

  const root = projectRoot();
  const { command, args } = resolveServerEntry(root);

  createPrivateDirectory(config.configDir);
  const logFile = logFilePath(config);
  const logFd = fs.openSync(logFile, "a", FILE_MODE);
  // An existing log file keeps the mode it had; the log holds agent output.
  fs.chmodSync(logFile, FILE_MODE);

  let spawnError: Error | undefined;
  const child = spawn(command, args, {
    cwd: root,
    // Own session + own process group: the daemon is independent of the
    // launching shell and of the terminal.
    detached: true,
    // Stdin is closed, stdout/stderr go to the log file, so the daemon never
    // holds the launching terminal open.
    stdio: ["ignore", logFd, logFd],
    env: {
      ...process.env,
      WAGVOBOT_HOST: config.host,
      WAGVOBOT_PORT: String(config.port),
      WAGVOBOT_PATH: config.path,
      WAGVOBOT_CONFIG_DIR: config.configDir,
    },
  });
  child.on("error", (error: Error) => {
    spawnError = error;
  });
  child.unref();
  fs.closeSync(logFd);

  if (typeof child.pid !== "number") {
    throw new Error(
      `Failed to spawn the daemon: ${spawnError?.message ?? "unknown error"}`,
    );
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
 *
 * @param config - The configuration the daemon runs with.
 * @returns Nothing; the daemon is stopped when the call returns.
 * @throws Error when the process does not look like the wagvobot server, or
 *   when it does not stop.
 */
export async function stopDaemon(config: WagvobotConfig): Promise<void> {
  const info = readDaemonInfo(config);
  if (!info) {
    console.log(
      `[wagvobot] no daemon is running for port ${config.port} (no pid file at ${pidFilePath(config)})`,
    );
    return;
  }
  if (!isAlive(info.pid)) {
    fs.rmSync(pidFilePath(config), { force: true });
    console.log(
      `[wagvobot] the daemon was not running any more; removed the stale pid file ${pidFilePath(config)}`,
    );
    return;
  }

  const cmdline = readCmdline(info.pid);
  if (
    cmdline !== null &&
    !cmdline.includes("main.ts") &&
    !cmdline.includes("main.js")
  ) {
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
    throw new Error(
      `The daemon (pid ${info.pid}) did not stop. Check ${info.logFile}.`,
    );
  }

  // Give the operating system a moment to release the socket.
  const deadline = Date.now() + 5_000;
  while (
    Date.now() < deadline &&
    (await canConnect(config.host, config.port))
  ) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  console.log(`[wagvobot] daemon stopped (pid ${info.pid})`);
}

/**
 * Prints the status of the daemon.
 *
 * @param config - The configuration the daemon runs with.
 * @returns Nothing; the status is printed on the console.
 */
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
