/**
 * The isolated evaluation run (design S-4, FR-E-2, FR-E-3).
 *
 * One run gets its own temporary configuration directory, its own clean copy
 * of the fixture and its own ephemeral loopback port. It never goes through
 * the daemon the user runs, and everything temporary is removed when the run
 * ends. Only the evidence is kept, in the output directory.
 *
 * The service itself is injected: the evaluation layer names the interface
 * and the command line wires the real loopback listener. That keeps the
 * layer free of the server tier and lets the tests run the same runner with a
 * plain listener.
 *
 * @file The isolated evaluation runner.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { endpointUrl, type WagvobotConfig } from "../config.js";
import { whitelistedAgentEnvironment } from "../runtime/acp/agent-env.js";
import type { AgentConnectionFactory } from "../runtime/agents.js";
import type { EventRecord } from "../runtime/events.js";
import { systemClock, systemRandom } from "../runtime/port-defaults/index.js";
import type { Clock, TimerHandle } from "../runtime/ports/clock.js";
import type { RandomSource } from "../runtime/ports/random.js";
import type { AgentHandle, Session } from "../runtime/session.js";
import { createRuntimeState, type RuntimeState } from "../runtime/state.js";
import {
  DEFAULT_LIMITS,
  type AgentAdapter,
  type AgentKind,
} from "../runtime/types.js";
import { verifyEvidence } from "./evidence.js";
import { gitStatus, prepareFixture, restoreProtected } from "./fixture.js";
import {
  buildManifest,
  writeManifest,
  type BuiltinMultiAgentSetting,
  type EvalOutcome,
} from "./manifest.js";
import { buildReport, writeReport } from "./report.js";
import { loadTask, type EvalTask } from "./task.js";
import { writeTrajectory } from "./trajectory.js";
import { runVerification, type VerifyResult } from "./verify.js";

/** The loopback interface every run binds to. */
export const EVAL_HOST = "127.0.0.1";

/** The path the agents reach when the run serves an agent endpoint. */
export const DEFAULT_AGENT_PATH = "/agent";

/** How long a turn is given to end after it was interrupted. */
const INTERRUPT_GRACE_MS = 5_000;

/**
 * A running loopback service of one evaluation run.
 */
export interface EvalService {
  /** The port the service listens on. */
  readonly port: number;
  /** Closes the service and releases the port. */
  close(): Promise<void>;
}

/**
 * Starts the loopback service of one run.
 */
export type EvalServiceFactory = (
  config: WagvobotConfig,
  state: RuntimeState,
) => Promise<EvalService>;

/**
 * The driver of one evaluation run.
 */
export interface EvalDriver {
  /** The kind of agent the session runs. */
  readonly kind: string;
  /** The name of the driver, for the manifest. */
  readonly name: string;
  /** The version of the driver, when it names one. */
  readonly version?: string;
  /** Which prompt is sent: the task description or the scripted one. */
  readonly prompt: "task" | "script";
  /** The factory of the connection, when the driver is not the ACP one. */
  readonly factory?: AgentConnectionFactory;
  /** The adapter to register under the kind, when it is not a built-in. */
  readonly adapter?: AgentAdapter;
  /**
   * How the driver set the agent's own multi-agent feature (D-40).
   *
   * Present only for a driver whose agent has such a feature; the manifest
   * then records it under the agent. A driver that leaves it out records
   * `null`, which says the agent has no built-in multi-agent feature.
   */
  readonly builtinMultiAgent?: BuiltinMultiAgentSetting;
  /** Ends whatever the driver started that the session does not own. */
  readonly stop?: () => Promise<void>;
}

/**
 * What the runner needs to run one task.
 */
export interface EvalRunOptions {
  /** The directory that holds the task directories. */
  readonly tasksRoot: string;
  /** The name of the task to run. */
  readonly taskName: string;
  /** How often the task is run; three times by default (A-36). */
  readonly repeat?: number;
  /** How many runs go at once; only 1 is available yet (A-36, V-14). */
  readonly parallel?: number;
  /** The directory the evidence is written under. */
  readonly outRoot: string;
  /** The driver that runs the task. */
  readonly driver: EvalDriver;
  /**
   * The profile an evaluation run loads from an explicit path (S-8, A-33).
   *
   * Only the evaluation layer sets it. A regular run never does, so a profile
   * checked into a repository has no effect on it.
   */
  readonly profilePath?: string;
  /** Starts the loopback service of one run. */
  readonly startService: EvalServiceFactory;
  /** The path the agents reach the service on. */
  readonly agentPath?: string;
  /** The clock the run uses; the system clock when it is absent. */
  readonly clock?: Clock;
  /** The random source of the run ids; the system one when it is absent. */
  readonly random?: RandomSource;
  /** Whether the runner turns SIGINT and SIGTERM into a clean stop. */
  readonly installSignalHandlers?: boolean;
  /**
   * An interrupt signal from the caller.
   *
   * When it is given, the runner stops on it instead of installing its own
   * process handlers. The tests use it to stop a run in progress.
   */
  readonly signal?: AbortSignal;
  /** Called when a run has its directory and its port. */
  readonly onRun?: (info: EvalRunInfo) => void;
}

/**
 * What a started run tells the caller.
 */
export interface EvalRunInfo {
  /** The identifier of the run. */
  readonly runId: string;
  /** The directory the evidence goes into. */
  readonly directory: string;
  /** The loopback port of the run. */
  readonly port: number;
  /** The position of the run in the repeat, starting at 1. */
  readonly index: number;
  /** The task the run runs. */
  readonly task: string;
}

/**
 * What one run left behind.
 */
export interface EvalRunRecord {
  /** The identifier of the run. */
  readonly runId: string;
  /** The directory the evidence went into. */
  readonly directory: string;
  /** How the turn ended. */
  readonly outcome: EvalOutcome;
  /** Whether the verification command passed. */
  readonly verifyPassed: boolean | null;
  /** The commit the clean copy started on. */
  readonly commit: string;
}

/**
 * What a whole invocation produced.
 */
export interface EvalRunSummary {
  /** The task that ran. */
  readonly task: string;
  /** One record per run. */
  readonly runs: readonly EvalRunRecord[];
  /** Whether an interrupt stopped the loop. */
  readonly aborted: boolean;
}

/**
 * How the turn of the root ended.
 */
type TurnOutcome = "completed" | "timedOut" | "aborted";

/**
 * Asks the operating system for a free loopback port.
 *
 * The listener is closed again before the run binds its own service. The
 * window between the two is the documented race of a port chosen this way.
 *
 * @returns A port that was free on the loopback interface.
 */
export function reservePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, EVAL_HOST, () => {
      const address = server.address();
      const port =
        typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/**
 * Builds the identifier of a run.
 *
 * @param timestamp - The time the run started, from the clock.
 * @param suffix - A random suffix, so that repeats stay unique.
 * @param index - The position of the run, starting at zero.
 * @returns A directory name that is safe on every file system.
 */
function runIdFor(timestamp: string, suffix: string, index: number): string {
  const stamp = timestamp
    .replace(/[^0-9A-Za-z]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const clean = suffix.replace(/[^0-9A-Za-z]/g, "").slice(0, 8);
  return `${stamp}-r${String(index + 1).padStart(2, "0")}-${clean}`;
}

/**
 * Waits for the turn, a time box or an interrupt, whichever comes first.
 *
 * @param turn - The promise the handle returned.
 * @param timeBoxMs - How long the turn may take.
 * @param clock - The clock the time box is scheduled on.
 * @param signal - The signal an interrupt arrives on.
 * @returns How the wait ended.
 */
export function waitForTurn(
  turn: Promise<void>,
  timeBoxMs: number,
  clock: Clock,
  signal: AbortSignal,
): Promise<TurnOutcome> {
  return new Promise((resolve) => {
    let timer!: TimerHandle;
    const finish = (outcome: TurnOutcome): void => {
      clock.cancel(timer);
      signal.removeEventListener("abort", onAbort);
      resolve(outcome);
    };
    const onAbort = (): void => finish("aborted");
    if (signal.aborted) {
      resolve("aborted");
      return;
    }
    timer = clock.schedule(() => finish("timedOut"), timeBoxMs);
    signal.addEventListener("abort", onAbort, { once: true });
    void turn.then(
      () => finish("completed"),
      () => finish("completed"),
    );
  });
}

/**
 * The message of a thrown value, for the evidence.
 *
 * @param error - What was thrown.
 * @returns Its message, or the value as text.
 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Reads the time, falling back when the clock itself failed.
 *
 * @param clock - The clock to read.
 * @param fallback - The value to use when the clock throws.
 * @returns The timestamp, or the fallback.
 */
function safeTimestamp(clock: Clock, fallback: string): string {
  try {
    return clock.timestamp();
  } catch {
    return fallback;
  }
}

/**
 * Measures the elapsed time, falling back to zero.
 *
 * @param clock - The clock to read.
 * @param startedMs - When the run started.
 * @returns The elapsed milliseconds, or zero when the clock throws.
 */
function safeElapsed(clock: Clock, startedMs: number): number {
  try {
    return Math.max(0, clock.now() - startedMs);
  } catch {
    return 0;
  }
}

/**
 * Whether no agent of the session is running or starting a turn.
 *
 * The runtime calls its settled listeners only after everything a turn set in
 * motion has finished, so this question has an exact answer at that moment.
 *
 * @param session - The session to inspect.
 * @returns Whether the session is quiet.
 */
function sessionIsQuiet(session: Session): boolean {
  if (session.tracker.runningCount > 0) return false;
  return !session.tree
    .list()
    .some(
      (node) => node.status === "running" || node.status === "pending_init",
    );
}

/**
 * Waits until the session is quiet, a window closes or an interrupt arrives.
 *
 * The wait subscribes to the runtime's settled seam. The root's own turn has
 * already ended when the runner gets here, so it checks once as well; after
 * that only a settlement can make the session quiet. The window is on the
 * clock port, so a virtual clock drives the bound.
 *
 * @param session - The session to wait for.
 * @param windowMs - How long the wait may take.
 * @param clock - The clock the window is scheduled on.
 * @param signal - The signal an interrupt arrives on.
 * @returns How the wait ended.
 */
function waitForQuiet(
  session: Session,
  windowMs: number,
  clock: Clock,
  signal: AbortSignal,
): Promise<TurnOutcome> {
  return new Promise((resolve) => {
    let done = false;
    let timer: TimerHandle | undefined;
    let unsubscribe: (() => void) | undefined;
    const finish = (outcome: TurnOutcome): void => {
      if (done) return;
      done = true;
      unsubscribe?.();
      if (timer !== undefined) clock.cancel(timer);
      signal.removeEventListener("abort", onAbort);
      resolve(outcome);
    };
    const onAbort = (): void => finish("aborted");
    if (signal.aborted) {
      resolve("aborted");
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    unsubscribe = session.onSettled(() => {
      if (sessionIsQuiet(session)) finish("completed");
    });
    if (sessionIsQuiet(session)) {
      finish("completed");
      return;
    }
    timer = clock.schedule(() => finish("timedOut"), Math.max(0, windowMs));
  });
}

/**
 * Interrupts every running agent and gives it a moment to stop.
 *
 * @param session - The session to stop.
 * @param clock - The clock of the grace window.
 */
async function haltSession(session: Session, clock: Clock): Promise<void> {
  await Promise.all(
    [...session.handles.values()].map((running) =>
      running.interrupt().catch(() => undefined),
    ),
  );
  await waitForQuiet(
    session,
    INTERRUPT_GRACE_MS,
    clock,
    new AbortController().signal,
  );
}

/**
 * Reads the working tree status, saying so when it cannot be read.
 *
 * The workspace belongs to the agent after the turn, so a git failure there
 * must not discard the evidence: the run goes on with the reason recorded.
 *
 * @param workspace - The workspace to read.
 * @returns The porcelain status, or a marker that names the failure.
 */
function statusAfterTurn(workspace: string): string {
  try {
    return gitStatus(workspace);
  } catch (error) {
    return `<unreadable: ${messageOf(error)}>`;
  }
}

/**
 * How the turn of the root ended.
 */
interface TurnResult {
  /** How the run ended. */
  readonly outcome: EvalOutcome;
  /** Why it ended that way, when there is a reason. */
  readonly reason?: string;
}

/**
 * The end event of the last turn the root ran.
 *
 * @param events - The events of the session.
 * @returns The last root turn-end event, or undefined when there is none.
 */
function lastRootTurnEnded(
  events: readonly EventRecord[],
): EventRecord | undefined {
  let ended: EventRecord | undefined;
  for (const event of events) {
    if (event.type === "agent.turn_ended" && event.agent === "/root") {
      ended = event;
    }
  }
  return ended;
}

/**
 * Turns the events of the session into the outcome of the run.
 *
 * The handle of a turn resolves even when the turn failed or crashed, so the
 * end event is what says how it went. A turn that the time box or an
 * interrupt ended is reported as such, whatever the agent then recorded.
 *
 * @param events - The events of the session.
 * @param wait - How the wait for the turn ended.
 * @returns The outcome of the run and its reason.
 */
export function rootTurnOutcome(
  events: readonly EventRecord[],
  wait: TurnOutcome,
): TurnResult {
  if (wait === "aborted") {
    return { outcome: "aborted", reason: "the run was interrupted" };
  }
  if (wait === "timedOut") {
    return { outcome: "timedOut", reason: "the turn outlived the time box" };
  }
  const ended = lastRootTurnEnded(events);
  if (ended === undefined) {
    return { outcome: "failed", reason: "the root turn wrote no end event" };
  }
  const status = (ended.data as { status?: unknown }).status;
  const reason = (ended.data as { reason?: unknown }).reason;
  if (status === "completed") return { outcome: "completed" };
  return {
    outcome: "failed",
    reason:
      typeof reason === "string" && reason.length > 0
        ? reason
        : `the turn ended as ${String(status ?? "unknown")}`,
  };
}

/**
 * The clock, the random source and the agent path of one invocation.
 */
interface RunSettings {
  /** The clock the runs use. */
  readonly clock: Clock;
  /** The random source of the run ids. */
  readonly random: RandomSource;
  /** The path the agents reach the service on. */
  readonly agentPath: string;
}

/**
 * Resolves the settings of an invocation.
 *
 * @param options - What the runner was given.
 * @returns The clock, the random source and the agent path.
 */
function runSettings(options: EvalRunOptions): RunSettings {
  return {
    clock: options.clock ?? systemClock,
    random: options.random ?? systemRandom,
    agentPath: options.agentPath ?? DEFAULT_AGENT_PATH,
  };
}

/**
 * Builds the configuration of one run.
 *
 * @param configDir - The temporary configuration directory of the run.
 * @param port - The loopback port of the run.
 * @returns The configuration the service and the state work with.
 */
function configFor(configDir: string, port: number): WagvobotConfig {
  return {
    host: EVAL_HOST,
    port,
    path: "/mcp",
    configDir,
    url: endpointUrl(EVAL_HOST, port, "/mcp"),
  };
}

/**
 * Builds the temporary state of one run.
 *
 * @param config - The configuration of the run.
 * @param options - What the runner was given.
 * @param settings - The clock, the random source and the agent path.
 * @returns The state the run works on.
 */
function createRunState(
  config: WagvobotConfig,
  options: EvalRunOptions,
  settings: RunSettings,
): RuntimeState {
  const state = createRuntimeState({
    configDir: config.configDir,
    withAgents: true,
    agentEndpoint: endpointUrl(EVAL_HOST, config.port, settings.agentPath),
    permissionPolicy: "unattended",
    cleanEnvironment: true,
    clock: settings.clock,
    random: settings.random,
    ...(options.profilePath === undefined
      ? {}
      : { profilePath: options.profilePath }),
    ...(options.driver.factory
      ? { driverFactory: options.driver.factory }
      : {}),
  });
  if (options.driver.adapter) {
    state.registry.addCustom(options.driver.kind, options.driver.adapter);
  }
  return state;
}

/**
 * The root handle of a session.
 *
 * @param session - The session of the run.
 * @returns The handle the runtime drives the root through.
 * @throws Error when the root did not start.
 */
function rootHandle(session: Session): AgentHandle {
  const handle = session.handles.get("/root");
  if (!handle) {
    throw new Error("The root agent of the evaluation run did not start.");
  }
  return handle;
}

/**
 * What one turn and its verification produced.
 */
interface TurnEvidence {
  /** When the turn started. */
  readonly startedAt: string;
  /** When the turn ended. */
  readonly endedAt: string;
  /** How long the turn and the verification took. */
  readonly durationMs: number;
  /** The events of the trajectory. */
  readonly events: readonly EventRecord[];
  /** What the verification command did, when it ran. */
  readonly verify: VerifyResult | null;
  /** Why the verification did not run, when it did not. */
  readonly verifySkipReason?: string;
  /** What `git status` said after the turn and before the verification. */
  readonly statusAfter: string;
  /** The protected paths the agent changed and the runner restored. */
  readonly restored: readonly string[];
  /** How the turn ended. */
  readonly result: TurnResult;
}

/**
 * Runs one turn and the verification command that follows it.
 *
 * @param task - The task that names the prompt, the time box and the verify
 *   command.
 * @param options - What the runner was given.
 * @param session - The session the turn belongs to.
 * @param handle - The handle of the root.
 * @param workspace - The clean copy the task runs in.
 * @param clock - The clock the turn and the verification use.
 * @param signal - The signal an interrupt arrives on.
 * @returns What the turn and the verification produced.
 */
async function executeTurn(
  task: EvalTask,
  options: EvalRunOptions,
  session: Session,
  handle: AgentHandle,
  workspace: string,
  clock: Clock,
  signal: AbortSignal,
): Promise<TurnEvidence> {
  const startedAt = clock.timestamp();
  const startedMs = clock.now();
  const awaited = await runToQuiet(
    task,
    options,
    session,
    handle,
    clock,
    startedMs,
    signal,
  );
  const endedAt = safeTimestamp(clock, startedAt);
  const events = session.log.readAll();
  const statusAfter = statusAfterTurn(workspace);
  const restored = restoreAfterTurn(task, workspace);
  const verified =
    awaited.wait === "aborted"
      ? { verify: null }
      : await verifyAfterTurn(task, workspace, clock);
  const failure = awaited.failure ?? restored.failure ?? verified.failure;
  const result = turnResult(events, awaited.wait, failure);
  return {
    startedAt,
    endedAt,
    durationMs: safeElapsed(clock, startedMs),
    events,
    verify: verified.verify,
    verifySkipReason:
      verified.verify === null
        ? skipReasonOf(awaited.wait, verified.failure)
        : undefined,
    statusAfter,
    restored: restored.restored,
    result,
  };
}

/**
 * Says why the verification did not run.
 *
 * @param wait - How the wait ended.
 * @param failure - Why the command could not run, when it could not.
 * @returns The reason the evidence records.
 */
function skipReasonOf(wait: TurnOutcome, failure: string | undefined): string {
  if (wait === "aborted") return "the run was interrupted";
  return failure ?? "the verification did not run";
}

/**
 * What waiting for the turn and the quiet session produced.
 */
interface AwaitedTurn {
  /** How the wait ended. */
  readonly wait: TurnOutcome;
  /** Why the wait failed unexpectedly, when it did. */
  readonly failure?: string;
}

/**
 * Runs the root turn and waits until the whole session is quiet.
 *
 * The turn and the quiet wait share the task's time box; when it runs out the
 * running agents are interrupted, as the time-out path does.
 *
 * @param task - The task that names the prompt and the time box.
 * @param options - What the runner was given.
 * @param session - The session the turn belongs to.
 * @param handle - The handle of the root.
 * @param clock - The clock the time box is scheduled on.
 * @param startedMs - When the turn started, in milliseconds.
 * @param signal - The signal an interrupt arrives on.
 * @returns How the wait ended and whether it failed unexpectedly.
 */
async function runToQuiet(
  task: EvalTask,
  options: EvalRunOptions,
  session: Session,
  handle: AgentHandle,
  clock: Clock,
  startedMs: number,
  signal: AbortSignal,
): Promise<AwaitedTurn> {
  try {
    const prompt =
      options.driver.prompt === "script" ? task.script : task.prompt;
    const turn: Promise<void> = handle.send(prompt, "eval_task");
    const first = await waitForTurn(turn, task.timeBoxMs, clock, signal);
    if (first !== "completed") {
      await haltSession(session, clock);
      return { wait: first };
    }
    const remaining = Math.max(0, task.timeBoxMs - (clock.now() - startedMs));
    const wait = await waitForQuiet(session, remaining, clock, signal);
    if (wait !== "completed") await haltSession(session, clock);
    return { wait };
  } catch (error) {
    return { wait: "completed", failure: messageOf(error) };
  }
}

/**
 * Builds the outcome of the run from its last state and any late failure.
 *
 * A time box or an interrupt decides the outcome even when a later step also
 * failed: the requirement that a run which never becomes quiet is a time-out
 * would otherwise be lost. A completed wait that a late step broke becomes a
 * failure that names the error.
 *
 * @param events - The events of the session.
 * @param wait - How the wait ended.
 * @param failure - The unexpected failure after the turn, when there was one.
 * @returns The outcome and its reason.
 */
function turnResult(
  events: readonly EventRecord[],
  wait: TurnOutcome,
  failure: string | undefined,
): TurnResult {
  const outcome = rootTurnOutcome(events, wait);
  if (failure === undefined) return outcome;
  if (outcome.outcome === "timedOut" || outcome.outcome === "aborted") {
    return outcome;
  }
  return { outcome: "failed", reason: failure };
}

/**
 * Restores the protected paths after the turn.
 *
 * @param task - The task that names the fixture and the protected paths.
 * @param workspace - The workspace the agent worked in.
 * @returns The paths that were restored, and the failure when one occurred.
 */
function restoreAfterTurn(
  task: EvalTask,
  workspace: string,
): { restored: string[]; failure?: string } {
  try {
    return {
      restored: restoreProtected(
        task.fixtureDir,
        workspace,
        task.verify.protect,
      ),
    };
  } catch (error) {
    return {
      restored: [],
      failure: `restoring the verification files failed: ${messageOf(error)}`,
    };
  }
}

/**
 * Runs the verification command after the turn.
 *
 * @param task - The task that names the command and the time box.
 * @param workspace - The workspace the command runs in.
 * @param clock - The clock the time box is scheduled on.
 * @returns What the command did, and the failure when it could not run.
 */
async function verifyAfterTurn(
  task: EvalTask,
  workspace: string,
  clock: Clock,
): Promise<{ verify: VerifyResult | null; failure?: string }> {
  try {
    const verify = await runVerification({
      command: task.verify.command,
      args: task.verify.args,
      cwd: workspace,
      env: whitelistedAgentEnvironment(process.env),
      timeoutMs: task.timeBoxMs,
      clock,
    });
    return { verify };
  } catch (error) {
    return {
      verify: null,
      failure: `the verification could not run: ${messageOf(error)}`,
    };
  }
}

/**
 * Runs one task once, in its own temporary directory and on its own port.
 *
 * @param task - The task to run.
 * @param options - What the runner was given.
 * @param index - The position of the run, starting at zero.
 * @param signal - The signal an interrupt arrives on.
 * @returns What the run left behind.
 */
async function runOnce(
  task: EvalTask,
  options: EvalRunOptions,
  index: number,
  signal: AbortSignal,
): Promise<EvalRunRecord> {
  const settings = runSettings(options);
  const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), "wagvobot-eval-"));
  const configDir = path.join(temporaryRoot, "config");
  const workspace = path.join(temporaryRoot, "workspace");
  let service: EvalService | undefined;
  let state: RuntimeState | undefined;
  try {
    mkdirSync(configDir, { recursive: true });
    const fixture = prepareFixture(task.fixtureDir, workspace);
    const port = await reservePort();
    const config = configFor(configDir, port);
    state = createRunState(config, options, settings);
    const runId = runIdFor(
      settings.clock.timestamp(),
      settings.random.uuid(),
      index,
    );
    const directory = path.join(options.outRoot, runId);
    mkdirSync(directory, { recursive: true });
    service = await options.startService(config, state);
    options.onRun?.({
      runId,
      directory,
      port,
      index: index + 1,
      task: task.name,
    });
    const session = await state.sessions.create({
      agentKind: options.driver.kind as AgentKind,
      workspace,
      title: task.title,
      limits: task.limits,
    });
    const evidence = await executeTurn(
      task,
      options,
      session,
      rootHandle(session),
      workspace,
      settings.clock,
      signal,
    );
    writeEvidence(directory, {
      runId,
      task,
      driver: options.driver,
      ...evidence,
      commit: fixture.commit,
      statusBefore: fixture.statusBefore,
      limits: { ...DEFAULT_LIMITS, ...task.limits },
      profileHash: state.profileHash,
    });
    return {
      runId,
      directory,
      outcome: evidence.result.outcome,
      verifyPassed: evidence.verify === null ? null : evidence.verify.passed,
      commit: fixture.commit,
    };
  } finally {
    await state?.sessions
      .shutdownAll({ timeoutMs: 5_000 })
      .catch(() => undefined);
    await options.driver.stop?.().catch(() => undefined);
    await service?.close().catch(() => undefined);
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
}

/**
 * What the evidence of one run is built from.
 */
interface EvidenceInput {
  /** The identifier of the run. */
  readonly runId: string;
  /** The task that ran. */
  readonly task: EvalTask;
  /** The driver that ran it. */
  readonly driver: EvalDriver;
  /** The events of the trajectory. */
  readonly events: readonly EventRecord[];
  /** What the verification command did, when it ran. */
  readonly verify: VerifyResult | null;
  /** Why the verification did not run, when it did not. */
  readonly verifySkipReason?: string;
  /** How the turn ended. */
  readonly result: TurnResult;
  /** When the run started. */
  readonly startedAt: string;
  /** When the run ended. */
  readonly endedAt: string;
  /** How long the run took, in milliseconds. */
  readonly durationMs: number;
  /** The commit the clean copy started on. */
  readonly commit: string;
  /** What `git status` said before the turn. */
  readonly statusBefore: string;
  /** What `git status` said after the turn and before the verification. */
  readonly statusAfter: string;
  /** The protected paths the agent changed and the runner restored. */
  readonly restored: readonly string[];
  /** The limits the session ran with. */
  readonly limits: Parameters<typeof buildManifest>[0]["limits"];
  /** The hash of the profile the run used (S-8). */
  readonly profileHash: string;
}

/**
 * Writes the three files of one run.
 *
 * @param directory - The directory of the run.
 * @param input - What the run knows.
 */
function writeEvidence(directory: string, input: EvidenceInput): void {
  const manifest = buildManifest({
    runId: input.runId,
    task: input.task,
    agentKind: input.driver.kind,
    driver: input.driver.name,
    ...(input.driver.version === undefined
      ? {}
      : { driverVersion: input.driver.version }),
    builtinMultiAgent: input.driver.builtinMultiAgent,
    limits: input.limits,
    profileHash: input.profileHash,
    startedAt: input.startedAt,
    endedAt: input.endedAt,
    durationMs: input.durationMs,
    outcome: input.result.outcome,
    ...(input.result.reason === undefined
      ? {}
      : { reason: input.result.reason }),
    workspace: {
      commit: input.commit,
      statusBefore: input.statusBefore,
      statusAfter: input.statusAfter,
    },
    events: input.events,
    verify:
      input.verify === null
        ? null
        : {
            passed: input.verify.passed,
            exitCode: input.verify.exitCode,
            timedOut: input.verify.timedOut,
          },
  });
  writeManifest(path.join(directory, "manifest.json"), manifest);
  writeTrajectory(path.join(directory, "trajectory.jsonl"), input.events);
  writeVerify(
    path.join(directory, "verify.json"),
    input.verify,
    input.restored,
    input.verifySkipReason,
  );
  writeReport(
    directory,
    buildReport(input.runId, {
      events: input.events,
      manifest,
      verify: verifyEvidence(
        input.verify,
        input.restored,
        input.verifySkipReason,
      ),
    }),
  );
}

/**
 * Writes what the verification command did, or that it was skipped.
 *
 * The restored paths are written either way: an interrupted run still says
 * which protected files the agent had changed before it was interrupted.
 *
 * @param file - The file to write.
 * @param verify - The result, or null when the run was interrupted.
 * @param restored - The protected paths the runner restored.
 * @param reason - Why the verification did not run, when it did not.
 */
function writeVerify(
  file: string,
  verify: VerifyResult | null,
  restored: readonly string[],
  reason?: string,
): void {
  const body =
    verify === null
      ? {
          skipped: true,
          reason: reason ?? "the run was interrupted",
          restored,
        }
      : { ...verify, restored };
  writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`);
}

/**
 * Validates the repeat count of an invocation.
 *
 * @param value - The repeat count the caller asked for.
 * @returns The repeat count to use.
 * @throws Error when it is not a positive integer.
 */
function repeatCount(value: number | undefined): number {
  const repeat = value ?? 3;
  if (!Number.isInteger(repeat) || repeat < 1) {
    throw new Error(`Invalid repeat count: ${String(value)}.`);
  }
  return repeat;
}

/**
 * Checks that the parallel count is the one this step supports.
 *
 * @param value - The parallel count the caller asked for.
 * @throws Error when it is not 1.
 */
function assertParallel(value: number | undefined): void {
  if ((value ?? 1) !== 1) {
    throw new Error(
      "Parallel evaluation runs are not available yet (V-14); use --parallel 1.",
    );
  }
}

/**
 * The interrupt signal of an invocation and the way to stop listening.
 */
interface InterruptControl {
  /** The signal the runs stop on. */
  readonly signal: AbortSignal;
  /** Removes the process handlers, when they were installed. */
  cleanup(): void;
}

/**
 * Builds the interrupt signal of an invocation.
 *
 * A caller that passes a signal keeps control of it; otherwise the runner
 * installs its own SIGINT and SIGTERM handlers when it is asked to.
 *
 * @param options - What the runner was given.
 * @returns The signal and the cleanup of the handlers.
 */
function interruptControl(options: EvalRunOptions): InterruptControl {
  const controller = new AbortController();
  const signal = options.signal ?? controller.signal;
  const install =
    options.installSignalHandlers === true && options.signal === undefined;
  const onSignal = (): void => controller.abort();
  if (install) {
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  }
  return {
    signal,
    cleanup: () => {
      if (install) {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
      }
    },
  };
}

/**
 * Runs the task the requested number of times.
 *
 * @param task - The task to run.
 * @param options - What the runner was given.
 * @param repeat - How often to run it.
 * @param signal - The signal an interrupt arrives on.
 * @returns One record per run.
 */
async function runLoop(
  task: EvalTask,
  options: EvalRunOptions,
  repeat: number,
  signal: AbortSignal,
): Promise<EvalRunRecord[]> {
  const runs: EvalRunRecord[] = [];
  for (let index = 0; index < repeat; index += 1) {
    if (signal.aborted) break;
    runs.push(await runOnce(task, options, index, signal));
  }
  return runs;
}

/**
 * Runs a task one or more times, each in an isolated run.
 *
 * @param options - What to run and how.
 * @returns What the invocation produced.
 * @throws Error when the task, the repeat count or the parallel count is
 *   invalid.
 */
export async function runEval(
  options: EvalRunOptions,
): Promise<EvalRunSummary> {
  const repeat = repeatCount(options.repeat);
  assertParallel(options.parallel);
  const task = loadTask(options.tasksRoot, options.taskName);
  mkdirSync(options.outRoot, { recursive: true });
  const control = interruptControl(options);
  try {
    const runs = await runLoop(task, options, repeat, control.signal);
    return {
      task: task.name,
      runs,
      aborted: control.signal.aborted,
    };
  } finally {
    control.cleanup();
  }
}
