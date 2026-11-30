import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { projectRoot } from "../config.js";

const CWD = projectRoot();
const CLI = path.join(CWD, "src", "cli.ts");

/**
 * A running child of the test.
 */
interface RunningChild {
  /** The process. */
  readonly child: ChildProcess;
  /** Where its output goes. */
  readonly output: { text: string };
  /** All output once the process exited. */
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

/**
 * Starts the CLI in a process of its own.
 *
 * @param args - The arguments of the CLI.
 * @param env - The environment of the process.
 * @returns The child and a promise of its exit.
 */
function startCli(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): RunningChild {
  const child = spawn(process.execPath, ["--import", "tsx", CLI, ...args], {
    cwd: CWD,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const output = { text: "" };
  child.stdout?.on("data", (chunk: Buffer) => {
    output.text += chunk.toString("utf-8");
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    output.text += chunk.toString("utf-8");
  });
  const exit = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  return { child, output, exit };
}

/**
 * Waits for a line of the output that matches a pattern.
 *
 * @param run - The child to watch.
 * @param pattern - The pattern to match.
 * @param timeoutMs - How long to wait.
 * @returns The match.
 * @throws Error when the pattern does not appear in time.
 */
async function waitForOutput(
  run: RunningChild,
  pattern: RegExp,
  timeoutMs = 20_000,
): Promise<RegExpMatchArray> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const match = pattern.exec(run.output.text);
    if (match) return match;
    if (Date.now() > deadline) {
      throw new Error(
        `The output did not match ${String(pattern)}:\n${run.output.text}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/**
 * Waits for a process to exit.
 *
 * @param exit - The exit promise.
 * @param timeoutMs - How long to wait.
 * @returns The exit information.
 * @throws Error when the process does not exit in time.
 */
async function waitForExit(
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>,
  timeoutMs = 20_000,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return Promise.race([
    exit,
    new Promise<never>((_, reject) => {
      setTimeout(
        () => reject(new Error("The process did not exit in time.")),
        timeoutMs,
      );
    }),
  ]);
}

/**
 * Builds the environment of a child, with the runtime variables cleared.
 *
 * @param temporaryDirectory - The directory the child sees as its temporary
 *   directory.
 * @returns The variables the child process starts with.
 */
function childEnvironment(temporaryDirectory: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TMPDIR: temporaryDirectory,
  };
  for (const key of [
    "WAGVOBOT_CONFIG_DIR",
    "WAGVOBOT_PORT",
    "WAGVOBOT_HOST",
    "WAGVOBOT_PATH",
  ]) {
    delete env[key];
  }
  return env;
}

/**
 * Lists the processes that run the repository's fake agent under a directory.
 *
 * The working directory of the fake agent is the workspace of the run, which
 * is under the temporary directory the test gave the runner. Matching on it
 * keeps the agents of other tests out.
 *
 * @param under - The temporary directory the run works under.
 * @returns The process ids.
 */
function fakeAgentPids(under: string): number[] {
  try {
    return execFileSync("ps", ["-eo", "pid=,args="], { encoding: "utf-8" })
      .split("\n")
      .filter((line) => line.includes("src/runtime/testing/fake-agent.ts"))
      .map((line) => Number(line.trim().split(/\s+/)[0]))
      .filter((pid) => {
        if (!Number.isInteger(pid) || pid <= 0) return false;
        try {
          return readlinkSync(`/proc/${pid}/cwd`).startsWith(under);
        } catch {
          return false;
        }
      });
  } catch {
    return [];
  }
}

/**
 * Waits until no process of the set is alive.
 *
 * @param pids - The process ids to watch.
 * @param timeoutMs - How long to wait.
 * @returns Whether all of them are gone.
 */
async function waitForGone(
  pids: readonly number[],
  timeoutMs = 10_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const alive = pids.filter((pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    });
    if (alive.length === 0) return true;
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/**
 * Waits until nothing listens on a loopback port.
 *
 * @param port - The port to try.
 * @param timeoutMs - How long to wait.
 * @returns Whether the port is closed.
 */
async function waitForPortClosed(
  port: number,
  timeoutMs = 10_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const open = await new Promise<boolean>((resolve) => {
      const socket = net.createConnection({ host: "127.0.0.1", port });
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("error", () => resolve(false));
      socket.setTimeout(500);
      socket.once("timeout", () => {
        socket.destroy();
        resolve(false);
      });
    });
    if (!open) return true;
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe("the isolated evaluation run", () => {
  let root: string;
  let daemon: Server | undefined;

  afterEach(() => {
    daemon?.close();
    daemon = undefined;
    rmSync(root, { recursive: true, force: true });
  });

  it("keeps the user configuration directory and the user daemon apart", async () => {
    root = mkdtempSync(path.join(os.tmpdir(), "wagvobot-isolation-"));
    const configDir = path.join(root, "config");
    const childTmp = path.join(root, "tmp");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(childTmp, { recursive: true });
    let requests = 0;
    const server = createServer((_request, response) => {
      requests += 1;
      response.end("daemon");
    });
    daemon = server;
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    const daemonPort =
      typeof address === "object" && address !== null ? address.port : 0;
    const env = childEnvironment(childTmp);
    const run = startCli(
      [
        "eval",
        "run",
        "--task",
        "small-change",
        "--driver",
        "scripted",
        "--repeat",
        "1",
        "--config",
        configDir,
        "--port",
        String(daemonPort),
      ],
      env,
    );
    const match = await waitForOutput(
      run,
      /eval: run (\S+) on 127\.0\.0\.1:(\d+)/,
    );
    const evalPort = Number(match[2]);
    const exit = await waitForExit(run.exit);
    expect(exit.code).toBe(0);
    expect(evalPort).not.toBe(daemonPort);
    expect(requests).toBe(0);
    expect(readdirSync(configDir)).toEqual(["eval"]);
    const runs = readdirSync(path.join(configDir, "eval"));
    expect(runs).toHaveLength(1);
    const directory = path.join(configDir, "eval", runs[0] ?? "");
    expect(readdirSync(directory).sort()).toEqual([
      "assertions.json",
      "manifest.json",
      "metrics.json",
      "report.json",
      "trajectory.jsonl",
      "verify.json",
    ]);
    const manifest = JSON.parse(
      readFileSync(path.join(directory, "manifest.json"), "utf-8"),
    ) as { agent: { kind: string }; workspace: { statusBefore: string } };
    expect(manifest.agent.kind).toBe("scripted");
    expect(manifest.workspace.statusBefore).toBe("");
    expect(
      readdirSync(childTmp).filter((name) => name.startsWith("wagvobot-eval-")),
    ).toEqual([]);
  }, 60_000);

  it("leaves no agent process and releases the port on an interrupt", async () => {
    root = mkdtempSync(path.join(os.tmpdir(), "wagvobot-interrupt-"));
    const configDir = path.join(root, "config");
    const childTmp = path.join(root, "tmp");
    const tasksRoot = path.join(root, "tasks");
    const outRoot = path.join(root, "out");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(childTmp, { recursive: true });
    mkdirSync(tasksRoot, { recursive: true });
    cpSync(
      path.join(CWD, "src", "eval", "tasks", "small-change"),
      path.join(tasksRoot, "stall"),
      { recursive: true },
    );
    writeFileSync(path.join(tasksRoot, "stall", "script.md"), "@stall\n");
    const env = childEnvironment(childTmp);
    const run = startCli(
      [
        "eval",
        "run",
        "--task",
        "stall",
        "--tasks",
        tasksRoot,
        "--driver",
        "fake-agent",
        "--repeat",
        "1",
        "--out",
        outRoot,
        "--config",
        configDir,
      ],
      env,
    );
    const match = await waitForOutput(
      run,
      /eval: run (\S+) on 127\.0\.0\.1:(\d+)/,
    );
    const port = Number(match[2]);
    let ours: number[] = [];
    const deadline = Date.now() + 15_000;
    while (ours.length === 0 && Date.now() < deadline) {
      ours = fakeAgentPids(childTmp);
      if (ours.length === 0) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    expect(ours.length).toBeGreaterThan(0);
    run.child.kill("SIGINT");
    const exit = await waitForExit(run.exit);
    expect(exit.code).toBe(130);
    expect(await waitForGone(ours)).toBe(true);
    expect(await waitForPortClosed(port)).toBe(true);
    expect(
      readdirSync(childTmp).filter((name) => name.startsWith("wagvobot-eval-")),
    ).toEqual([]);
    expect(run.output.text).toContain("eval: aborted");
  }, 60_000);
});
