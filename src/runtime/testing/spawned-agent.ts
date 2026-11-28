/**
 * Starting the fake agent in a process of its own, and stopping it again.
 *
 * The tests of the ACP client layer need an agent that really runs in
 * another process, so that the spawning, the standard error and the signals
 * are exercised for real.
 *
 * The teardown of this module is the guarantee that the suite leaves no
 * process behind: the input of the agent ends, then SIGTERM goes to the whole
 * process group, then SIGKILL. An agent that ignores SIGTERM is killed, and
 * everything it started goes with it.
 *
 * @file Starting the fake agent in a process of its own.
 */
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { projectRoot } from "../../config.js";
import { AcpConnection } from "../acp/connection.js";
import type { ShutdownPlan } from "../types.js";

/** The agent that runs in a process of its own. */
export interface SpawnedFakeAgent {
  /** The connection to the agent. */
  readonly connection: AcpConnection;
  /** The directory the agent works in; it is removed with the agent. */
  readonly directory: string;
  /** The mode the agent runs in. */
  readonly mode: string;
}

/**
 * The options of a spawned agent.
 */
export interface SpawnedFakeAgentOptions {
  /** The mode the agent runs in. */
  readonly mode?: string;
  /** How long a request may take. */
  readonly requestTimeoutMs?: number;
  /** How long the handshake may take. */
  readonly initializeTimeoutMs?: number;
  /** The windows the agent is given to leave. */
  readonly shutdown?: ShutdownPlan;
  /** Called with every piece of standard error the agent writes. */
  readonly onStderr?: (text: string) => void;
  /** The file the agent writes the messages it receives into. */
  readonly tracePath?: string;
}

/**
 * The path of the TypeScript runner of the repository.
 *
 * @returns The path of the tsx binary.
 */
function tsxBinary(): string {
  return path.join(projectRoot(), "node_modules", ".bin", "tsx");
}

/**
 * The path of the fake agent.
 *
 * @returns The path of the entry point of the fake agent.
 */
function fakeAgentEntry(): string {
  return path.join(projectRoot(), "src", "runtime", "testing", "fake-agent.ts");
}

/**
 * Starts the fake agent in a process of its own.
 *
 * The agent works in a directory of its own, which is removed when the agent
 * is stopped.
 *
 * @param options - How the process is started and how long it may take.
 * @returns The running process and the connection to it.
 */
export async function startSpawnedFakeAgent(
  options: SpawnedFakeAgentOptions = {},
): Promise<SpawnedFakeAgent> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "wagvobot-fake-"));
  const mode = options.mode ?? "";
  const connection = await AcpConnection.launch({
    command: [tsxBinary(), fakeAgentEntry(), ...(mode ? [mode] : [])],
    cwd: directory,
    requestTimeoutMs: options.requestTimeoutMs ?? 20_000,
    initializeTimeoutMs: options.initializeTimeoutMs ?? 30_000,
    ...(options.shutdown ? { shutdown: options.shutdown } : {}),
    ...(options.onStderr ? { onStderr: options.onStderr } : {}),
    ...(options.tracePath
      ? { env: { WAGVOBOT_FAKE_AGENT_TRACE: options.tracePath } }
      : {}),
  });
  return { connection, directory, mode };
}

/**
 * Stops an agent that runs in a process of its own.
 *
 * The agent is asked to leave, then the process group is signalled, then the
 * group is killed. Nothing is left behind, whatever the agent does.
 *
 * @param agent - The running process and the directory it works in.
 * @returns Nothing; the agent and its directory are gone.
 */
export async function stopSpawnedFakeAgent(
  agent: SpawnedFakeAgent,
): Promise<void> {
  const { connection } = agent;
  if (!connection.exited) {
    await connection.close();
  }
  if (!connection.exited) {
    connection.kill("SIGKILL");
  }
  await connection.exitSeen;
  await rm(agent.directory, { recursive: true, force: true });
}
