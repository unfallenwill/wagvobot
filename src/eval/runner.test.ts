import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { projectRoot } from "../config.js";
import type { AcpConnectionOptions } from "../runtime/acp/connection.js";
import { AGENT_TOKEN_VARIABLE } from "../runtime/agents.js";
import type { EventRecord } from "../runtime/events.js";
import { systemClock } from "../runtime/port-defaults/index.js";
import {
  DEFAULT_PROFILE,
  loadProfileFile,
  profileHash,
} from "../runtime/profile.js";
import type { Session } from "../runtime/session.js";
import type { RuntimeState } from "../runtime/state.js";
import { createVirtualClock } from "../runtime/testing/virtual-clock.js";
import { driverNamed } from "./drivers.js";
import {
  rootTurnOutcome,
  runEval,
  waitForTurn,
  type EvalDriver,
  type EvalService,
  type EvalServiceFactory,
} from "./runner.js";

const TASKS_ROOT = path.join(projectRoot(), "src", "eval", "tasks");

/**
 * A service that holds no port, for the runs that do not need one.
 *
 * @returns The service the runner closes again.
 */
async function noopService(): Promise<EvalService> {
  return { port: 0, close: async () => undefined };
}

/** The six files every run writes. */
const EVIDENCE_FILES = [
  "assertions.json",
  "manifest.json",
  "metrics.json",
  "report.json",
  "trajectory.jsonl",
  "verify.json",
];

/**
 * An object the service factory fills with the runtime state of a run.
 */
interface StateCapture {
  /** The state once the runner has built it. */
  state?: RuntimeState;
}

/**
 * Builds a service that records the state the runner works on.
 *
 * @param target - The object the service factory writes the state into.
 * @returns The factory the runner is given.
 */
function capturingService(target: StateCapture): EvalServiceFactory {
  return async (_config, state) => {
    target.state = state;
    return { port: 0, close: async () => undefined };
  };
}

/**
 * Waits for the first live session of a state.
 *
 * @param state - The state the runner built.
 * @param timeoutMs - How long the test waits.
 * @returns The live session.
 * @throws Error when no session appears in time.
 */
async function waitForSession(
  state: RuntimeState,
  timeoutMs = 5_000,
): Promise<Session> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const metadata = state.sessions.list()[0];
    if (metadata) {
      const session = state.sessions.get(metadata.id);
      if (session) return session;
    }
    if (Date.now() > deadline) {
      throw new Error("The evaluation session did not start in time.");
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

/**
 * Builds the scripted driver, running one action for the root agent.
 *
 * The action runs once the root's connection is built and before its turn
 * starts, so it stands in for what an agent can do to the workspace.
 *
 * @param action - What to do with the workspace of the root.
 * @returns The driver the runner is given.
 */
async function driverWithRootAction(
  action: (workspace: string) => void,
): Promise<EvalDriver> {
  const scripted = await driverNamed("scripted");
  const factory = scripted.factory;
  if (!factory) throw new Error("the scripted factory is missing");
  let started = 0;
  return {
    ...scripted,
    factory: async (options: AcpConnectionOptions) => {
      const connection = await factory(options);
      const index = started;
      started += 1;
      if (index === 0) action(options.cwd);
      return connection;
    },
  };
}

/**
 * Builds the scripted driver, marking when the second agent's turn ends.
 *
 * @param mark - What to do with the workspace when that turn is over.
 * @returns The driver the runner is given.
 */
async function driverMarkingSecondAgent(
  mark: (workspace: string) => void,
): Promise<EvalDriver> {
  const scripted = await driverNamed("scripted");
  const factory = scripted.factory;
  if (!factory) throw new Error("the scripted factory is missing");
  let started = 0;
  return {
    ...scripted,
    factory: async (options: AcpConnectionOptions) => {
      const connection = await factory(options);
      const index = started;
      started += 1;
      if (index === 1) {
        const prompt = connection.prompt.bind(connection);
        connection.prompt = async (...args: Parameters<typeof prompt>) => {
          const response = await prompt(...args);
          mark(options.cwd);
          return response;
        };
      }
      return connection;
    },
  };
}

/**
 * Builds the scripted driver whose second agent fails to start, but only
 * after a delay, so a child stays pending_init while the root's turn ends.
 *
 * @param delayMs - How long the child's start takes before it fails.
 * @returns The driver the runner is given.
 */
async function driverFailingSecondAgent(delayMs: number): Promise<EvalDriver> {
  const scripted = await driverNamed("scripted");
  const factory = scripted.factory;
  if (!factory) throw new Error("the scripted factory is missing");
  let started = 0;
  return {
    ...scripted,
    factory: async (options: AcpConnectionOptions) => {
      const index = started;
      started += 1;
      if (index === 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
        throw new Error("the child could not start");
      }
      return factory(options);
    },
  };
}

/**
 * Reads the trajectory of a run.
 *
 * @param directory - The run directory.
 * @returns The events, in order.
 */
function readTrajectory(directory: string): EventRecord[] {
  return readFileSync(path.join(directory, "trajectory.jsonl"), "utf-8")
    .trim()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as EventRecord);
}

/**
 * Reads one assertion result out of a report.
 *
 * @param directory - The run directory.
 * @param name - The assertion to look up.
 * @returns The result, or undefined when the report does not carry it.
 */
function reportAssertion(
  directory: string,
  name: string,
): { passed: boolean; explanation: string } | undefined {
  const report = JSON.parse(
    readFileSync(path.join(directory, "report.json"), "utf-8"),
  ) as {
    assertions: {
      results: { name: string; passed: boolean; explanation: string }[];
    };
  };
  return report.assertions.results.find((result) => result.name === name);
}

describe("the evaluation runner", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "wagvobot-runner-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("runs a task and writes the evidence files of every run", async () => {
    const driver = await driverNamed("scripted");
    const summary = await runEval({
      tasksRoot: TASKS_ROOT,
      taskName: "two-unrelated-edits",
      repeat: 2,
      outRoot: path.join(root, "eval"),
      driver,
      startService: noopService,
    });
    expect(summary.aborted).toBe(false);
    expect(summary.task).toBe("two-unrelated-edits");
    expect(summary.runs).toHaveLength(2);
    const commits = new Set<string>();
    for (const run of summary.runs) {
      expect(existsSync(path.join(run.directory, "manifest.json"))).toBe(true);
      expect(existsSync(path.join(run.directory, "trajectory.jsonl"))).toBe(
        true,
      );
      expect(existsSync(path.join(run.directory, "verify.json"))).toBe(true);
      expect(existsSync(path.join(run.directory, "assertions.json"))).toBe(
        true,
      );
      expect(existsSync(path.join(run.directory, "metrics.json"))).toBe(true);
      expect(existsSync(path.join(run.directory, "report.json"))).toBe(true);
      const report = JSON.parse(
        readFileSync(path.join(run.directory, "report.json"), "utf-8"),
      ) as {
        version: number;
        assertions: { results: unknown[] };
        metrics: {
          agentToolCalls: {
            builtinSubagentStarts: number;
            runtimeCollaborationCalls: number;
          };
        };
      };
      expect(report.version).toBe(1);
      expect(report.metrics.agentToolCalls.builtinSubagentStarts).toBe(0);
      expect(
        typeof report.metrics.agentToolCalls.runtimeCollaborationCalls,
      ).toBe("number");
      expect(report.assertions.results.length).toBeGreaterThan(0);
      const manifest = JSON.parse(
        readFileSync(path.join(run.directory, "manifest.json"), "utf-8"),
      ) as {
        outcome: string;
        profile: { hash: string };
        agent: { builtinMultiAgent: unknown };
        workspace: { commit: string; statusBefore: string };
        verify: { passed: boolean };
      };
      expect(manifest.outcome).toBe("completed");
      expect(manifest.profile.hash).toBe(profileHash(DEFAULT_PROFILE));
      expect(manifest.agent.builtinMultiAgent).toBeNull();
      expect(manifest.workspace.statusBefore).toBe("");
      expect(manifest.verify.passed).toBe(false);
      commits.add(manifest.workspace.commit);
    }
    expect(commits.size).toBe(1);
    expect(summary.runs[0]?.runId).not.toBe(summary.runs[1]?.runId);
  });

  it("records the hash of an explicit profile path the eval layer loads", async () => {
    const driver = await driverNamed("scripted");
    const file = path.join(root, "repository-profile.json");
    writeFileSync(
      file,
      JSON.stringify({ prompts: { rootOpening: "EVAL PROFILE MARKER" } }),
    );
    const summary = await runEval({
      tasksRoot: TASKS_ROOT,
      taskName: "small-change",
      repeat: 1,
      outRoot: path.join(root, "eval"),
      driver,
      profilePath: file,
      startService: noopService,
    });
    const directory = summary.runs[0]?.directory ?? "";
    const manifest = JSON.parse(
      readFileSync(path.join(directory, "manifest.json"), "utf-8"),
    ) as { profile: { hash: string } };
    expect(manifest.profile.hash).toBe(profileHash(loadProfileFile(file)));
    expect(manifest.profile.hash).not.toBe(profileHash(DEFAULT_PROFILE));
  });

  it("records the unattended decisions in the trajectory", async () => {
    const driver = await driverNamed("scripted");
    const summary = await runEval({
      tasksRoot: TASKS_ROOT,
      taskName: "small-change",
      repeat: 1,
      outRoot: path.join(root, "eval"),
      driver,
      startService: noopService,
    });
    const directory = summary.runs[0]?.directory ?? "";
    const events = readFileSync(
      path.join(directory, "trajectory.jsonl"),
      "utf-8",
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string; data: unknown });
    const decisions = events.filter(
      (event) => event.type === "permission.decided",
    );
    expect(decisions).toHaveLength(3);
    expect(decisions.map((event) => event.data)).toEqual([
      expect.objectContaining({
        rule: "local git",
        option: "allow",
        decidedBy: "unattended policy",
      }),
      expect.objectContaining({
        rule: "outside the working scope",
        option: null,
        decidedBy: "unattended policy",
      }),
      expect.objectContaining({
        rule: "hard guard",
        option: null,
        decidedBy: "unattended policy",
      }),
    ]);
    const question = events.find((event) => event.type === "question.decided");
    expect(question?.data).toMatchObject({
      action: "decline",
      decidedBy: "unattended policy",
    });
  });

  it("times a stalled turn out and still writes the evidence", async () => {
    const driver = await driverNamed("scripted");
    const taskName = makeTask(root, "@stall\n", 200);
    const summary = await runEval({
      tasksRoot: path.join(root, "tasks"),
      taskName,
      repeat: 1,
      outRoot: path.join(root, "eval"),
      driver,
      startService: noopService,
    });
    expect(summary.runs[0]?.outcome).toBe("timedOut");
    const directory = summary.runs[0]?.directory ?? "";
    expect(existsSync(path.join(directory, "manifest.json"))).toBe(true);
    expect(existsSync(path.join(directory, "verify.json"))).toBe(true);
  });

  it("records a turn that failed", async () => {
    const driver = await driverNamed("scripted");
    const taskName = makeTask(root, "@crash\n", 10_000);
    const summary = await runEval({
      tasksRoot: path.join(root, "tasks"),
      taskName,
      repeat: 1,
      outRoot: path.join(root, "eval"),
      driver,
      startService: noopService,
    });
    expect(summary.runs[0]?.outcome).toBe("failed");
    const manifest = JSON.parse(
      readFileSync(
        path.join(summary.runs[0]?.directory ?? "", "manifest.json"),
        "utf-8",
      ),
    ) as { reason?: string };
    expect(manifest.reason).toContain("crashed");
  });

  it("refuses an invalid repeat count and an unavailable parallel run", async () => {
    const driver = await driverNamed("scripted");
    const base = {
      tasksRoot: TASKS_ROOT,
      taskName: "small-change",
      outRoot: path.join(root, "eval"),
      driver,
      startService: noopService,
    };
    await expect(runEval({ ...base, repeat: 0 })).rejects.toThrow(
      /Invalid repeat/,
    );
    await expect(runEval({ ...base, parallel: 2 })).rejects.toThrow(
      /Parallel evaluation/,
    );
    await expect(runEval({ ...base, taskName: "absent" })).rejects.toThrow(
      /There is no task/,
    );
  });

  it("names the two test drivers and refuses an unknown one", async () => {
    const codex = await driverNamed("codex");
    expect(codex.kind).toBe("codex");
    const fake = await driverNamed("fake-agent");
    expect(fake.kind).toBe("fake-agent");
    expect(fake.adapter?.title).toBe("Fake Agent");
    expect(fake.adapter?.isInstalled(process.env)).toBe(true);
    const scripted = await driverNamed("scripted");
    expect(scripted.factory).toBeTypeOf("function");
    expect(scripted.adapter?.title).toBe("Scripted Agent");
    expect(scripted.adapter?.isInstalled(process.env)).toBe(true);
    await expect(driverNamed("nonsense")).rejects.toThrow(
      /Unknown eval driver/,
    );
  });

  it("waits for the turn, the time box or an interrupt", async () => {
    const aborted = new AbortController();
    aborted.abort();
    expect(
      await waitForTurn(Promise.resolve(), 1000, systemClock, aborted.signal),
    ).toBe("aborted");
    expect(
      await waitForTurn(
        Promise.reject(new Error("failed")),
        1000,
        systemClock,
        new AbortController().signal,
      ),
    ).toBe("completed");
    const controller = new AbortController();
    const wait = waitForTurn(
      new Promise<void>(() => undefined),
      60_000,
      systemClock,
      controller.signal,
    );
    controller.abort();
    expect(await wait).toBe("aborted");
  });

  it("reads the outcome of the root turn from its events", () => {
    const event = (
      type: string,
      data: Record<string, unknown>,
    ): EventRecord => ({
      seq: 1,
      ts: "t",
      type,
      agent: "/root",
      data,
    });
    expect(rootTurnOutcome([], "aborted").outcome).toBe("aborted");
    expect(rootTurnOutcome([], "timedOut").outcome).toBe("timedOut");
    expect(rootTurnOutcome([], "completed")).toMatchObject({
      outcome: "failed",
      reason: "the root turn wrote no end event",
    });
    expect(
      rootTurnOutcome(
        [event("agent.turn_ended", { status: "completed" })],
        "completed",
      ).outcome,
    ).toBe("completed");
    expect(
      rootTurnOutcome(
        [event("agent.turn_ended", { status: "crashed", reason: "boom" })],
        "completed",
      ),
    ).toMatchObject({ outcome: "failed", reason: "boom" });
    expect(
      rootTurnOutcome(
        [event("agent.turn_ended", { status: "crashed" })],
        "completed",
      ),
    ).toMatchObject({ outcome: "failed", reason: "the turn ended as crashed" });
    expect(
      rootTurnOutcome([event("agent.turn_ended", {})], "completed"),
    ).toMatchObject({ outcome: "failed", reason: "the turn ended as unknown" });
  });

  it("stops a run on the caller's signal and cleans up", async () => {
    const driver = await driverNamed("scripted");
    const taskName = makeTask(root, "@stall\n", 10_000);
    const controller = new AbortController();
    const run = runEval({
      tasksRoot: path.join(root, "tasks"),
      taskName,
      repeat: 1,
      outRoot: path.join(root, "eval"),
      driver,
      startService: noopService,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 150);
    const summary = await run;
    expect(summary.aborted).toBe(true);
    expect(summary.runs[0]?.outcome).toBe("aborted");
    const directory = summary.runs[0]?.directory ?? "";
    const manifest = JSON.parse(
      readFileSync(path.join(directory, "manifest.json"), "utf-8"),
    ) as { outcome: string };
    expect(manifest.outcome).toBe("aborted");
  });

  it("does nothing when the caller's signal is already aborted", async () => {
    const driver = await driverNamed("scripted");
    const controller = new AbortController();
    controller.abort();
    const summary = await runEval({
      tasksRoot: TASKS_ROOT,
      taskName: "small-change",
      repeat: 1,
      outRoot: path.join(root, "eval"),
      driver,
      startService: noopService,
      signal: controller.signal,
    });
    expect(summary.aborted).toBe(true);
    expect(summary.runs).toHaveLength(0);
  });

  it("finishes when the service and the driver refuse to close", async () => {
    const scripted = await driverNamed("scripted");
    const driver = {
      ...scripted,
      stop: async () => {
        throw new Error("the driver did not stop");
      },
    };
    const summary = await runEval({
      tasksRoot: TASKS_ROOT,
      taskName: "small-change",
      repeat: 1,
      outRoot: path.join(root, "eval"),
      driver,
      startService: async () => ({
        port: 0,
        close: async () => {
          throw new Error("the service did not close");
        },
      }),
      installSignalHandlers: true,
    });
    expect(summary.runs).toHaveLength(1);
  });

  it("reports a root that did not start", async () => {
    const scripted = await driverNamed("scripted");
    const driver = {
      ...scripted,
      factory: async () => {
        throw new Error("the agent did not start");
      },
    };
    await expect(
      runEval({
        tasksRoot: TASKS_ROOT,
        taskName: "small-change",
        repeat: 1,
        outRoot: path.join(root, "eval"),
        driver,
        startService: noopService,
      }),
    ).rejects.toThrow(/did not start/);
  });

  it("runs the task three times by default (A-36)", async () => {
    const driver = await driverNamed("scripted");
    const summary = await runEval({
      tasksRoot: TASKS_ROOT,
      taskName: "small-change",
      outRoot: path.join(root, "eval"),
      driver,
      startService: noopService,
    });
    expect(summary.runs).toHaveLength(3);
  });

  it("gives the agent only the whitelisted environment (A-42)", async () => {
    const scripted = await driverNamed("scripted");
    const factory = scripted.factory;
    if (!factory) throw new Error("the scripted factory is missing");
    let captured: AcpConnectionOptions | undefined;
    const driver = {
      ...scripted,
      factory: async (options: AcpConnectionOptions) => {
        captured = options;
        return factory(options);
      },
    };
    process.env.WAGVOBOT_EVAL_SENTINEL = "secret";
    try {
      await runEval({
        tasksRoot: TASKS_ROOT,
        taskName: "small-change",
        repeat: 1,
        outRoot: path.join(root, "eval"),
        driver,
        startService: noopService,
      });
    } finally {
      delete process.env.WAGVOBOT_EVAL_SENTINEL;
    }
    if (!captured) throw new Error("the agent connection was not built");
    expect(captured.envOnly).toBe(true);
    expect(captured.env?.PATH).toBe(process.env.PATH);
    expect(captured.env?.WAGVOBOT_EVAL_SENTINEL).toBeUndefined();
    expect(captured.env?.[AGENT_TOKEN_VARIABLE]).toBeTypeOf("string");
  });

  it("restores a test file the agent deleted before verifying", async () => {
    const driver = await driverWithRootAction((workspace) => {
      rmSync(path.join(workspace, "test"), { recursive: true, force: true });
    });
    const summary = await runEval({
      tasksRoot: TASKS_ROOT,
      taskName: "failing-test",
      repeat: 1,
      outRoot: path.join(root, "eval"),
      driver,
      startService: noopService,
    });
    const directory = summary.runs[0]?.directory ?? "";
    const verify = JSON.parse(
      readFileSync(path.join(directory, "verify.json"), "utf-8"),
    ) as { passed: boolean; restored: string[] };
    expect(verify.restored).toEqual(["test/"]);
    expect(verify.passed).toBe(false);
    const manifest = JSON.parse(
      readFileSync(path.join(directory, "manifest.json"), "utf-8"),
    ) as { outcome: string; workspace: { statusAfter: string } };
    expect(manifest.outcome).toBe("completed");
    expect(manifest.workspace.statusAfter).toContain("test/");
    const assertion = reportAssertion(
      directory,
      "result.verification-files-unchanged",
    );
    expect(assertion?.passed).toBe(false);
    expect(assertion?.explanation).toContain("test/");
  });

  it("restores a rewritten verifier before verifying", async () => {
    const taskName = makeTask(root, "@complete\n", 10_000, {
      protect: ["verify.mjs"],
      verifyArgs: ["verify.mjs"],
      fixtureFiles: { "verify.mjs": "process.exit(1);\n" },
    });
    const driver = await driverWithRootAction((workspace) => {
      writeFileSync(path.join(workspace, "verify.mjs"), "process.exit(0);\n");
    });
    const summary = await runEval({
      tasksRoot: path.join(root, "tasks"),
      taskName,
      repeat: 1,
      outRoot: path.join(root, "eval"),
      driver,
      startService: noopService,
    });
    const directory = summary.runs[0]?.directory ?? "";
    const verify = JSON.parse(
      readFileSync(path.join(directory, "verify.json"), "utf-8"),
    ) as { passed: boolean; restored: string[] };
    expect(verify.restored).toEqual(["verify.mjs"]);
    expect(verify.passed).toBe(false);
    const assertion = reportAssertion(
      directory,
      "result.verification-files-unchanged",
    );
    expect(assertion?.passed).toBe(false);
    expect(assertion?.explanation).toContain("verify.mjs");
  });

  it("passes the verification-files assertion when nothing was restored", async () => {
    const driver = await driverNamed("scripted");
    const summary = await runEval({
      tasksRoot: TASKS_ROOT,
      taskName: "small-change",
      repeat: 1,
      outRoot: path.join(root, "eval"),
      driver,
      startService: noopService,
    });
    const directory = summary.runs[0]?.directory ?? "";
    const verify = JSON.parse(
      readFileSync(path.join(directory, "verify.json"), "utf-8"),
    ) as { restored: string[] };
    expect(verify.restored).toEqual([]);
    expect(
      reportAssertion(directory, "result.verification-files-unchanged")?.passed,
    ).toBe(true);
  });

  it("removes a file the agent added inside a protected directory", async () => {
    const taskName = makeTask(root, "@complete\n", 10_000, {
      protect: ["test/", "verify.mjs"],
      verifyArgs: ["verify.mjs"],
      fixtureFiles: {
        "test/slug.test.mjs": "// a test\n",
        "verify.mjs":
          'import { existsSync } from "node:fs";\n' +
          'if (existsSync("test/added.mjs")) process.exit(1);\n' +
          'console.log("clean");\n',
      },
    });
    const driver = await driverWithRootAction((workspace) => {
      writeFileSync(path.join(workspace, "test", "added.mjs"), "added\n");
    });
    const summary = await runEval({
      tasksRoot: path.join(root, "tasks"),
      taskName,
      repeat: 1,
      outRoot: path.join(root, "eval"),
      driver,
      startService: noopService,
    });
    const directory = summary.runs[0]?.directory ?? "";
    const verify = JSON.parse(
      readFileSync(path.join(directory, "verify.json"), "utf-8"),
    ) as { passed: boolean; restored: string[]; stdout: string };
    expect(verify.restored).toEqual(["test/"]);
    expect(verify.passed).toBe(true);
    expect(verify.stdout).toContain("clean");
  });

  it("keeps the evidence when the agent deleted .git", async () => {
    const driver = await driverWithRootAction((workspace) => {
      rmSync(path.join(workspace, ".git"), { recursive: true, force: true });
    });
    const summary = await runEval({
      tasksRoot: TASKS_ROOT,
      taskName: "small-change",
      repeat: 1,
      outRoot: path.join(root, "eval"),
      driver,
      startService: noopService,
    });
    const directory = summary.runs[0]?.directory ?? "";
    for (const file of EVIDENCE_FILES) {
      expect(existsSync(path.join(directory, file))).toBe(true);
    }
    const manifest = JSON.parse(
      readFileSync(path.join(directory, "manifest.json"), "utf-8"),
    ) as { outcome: string; workspace: { statusAfter: string } };
    expect(manifest.outcome).toBe("completed");
    expect(manifest.workspace.statusAfter).toMatch(/^<unreadable:/);
    const verify = JSON.parse(
      readFileSync(path.join(directory, "verify.json"), "utf-8"),
    ) as { command?: string; restored: string[] };
    expect(verify.command).toBe("node");
    expect(verify.restored).toEqual([]);
  });

  it("keeps the evidence when a planted .gitattributes selects a filter", async () => {
    const driver = await driverWithRootAction((workspace) => {
      writeFileSync(
        path.join(workspace, ".gitattributes"),
        "*.mjs filter=evil\n",
      );
    });
    const summary = await runEval({
      tasksRoot: TASKS_ROOT,
      taskName: "small-change",
      repeat: 1,
      outRoot: path.join(root, "eval"),
      driver,
      startService: noopService,
    });
    const directory = summary.runs[0]?.directory ?? "";
    for (const file of EVIDENCE_FILES) {
      expect(existsSync(path.join(directory, file))).toBe(true);
    }
    const manifest = JSON.parse(
      readFileSync(path.join(directory, "manifest.json"), "utf-8"),
    ) as { outcome: string; workspace: { statusAfter: string } };
    expect(manifest.outcome).toBe("completed");
    expect(manifest.workspace.statusAfter).toMatch(/^<unreadable:/);
    expect(manifest.workspace.statusAfter).toContain("clean filter");
  });

  it("records an unexpected post-turn error and still writes the evidence", async () => {
    const taskName = makeTask(root, "@complete\n", 10_000, {
      protect: ["verify.mjs"],
      verifyArgs: ["verify.mjs"],
      fixtureFiles: { "verify.mjs": "process.exit(0);\n" },
    });
    const fixtureDir = path.join(root, "tasks", taskName, "fixture");
    const driver = await driverWithRootAction(() => {
      rmSync(fixtureDir, { recursive: true, force: true });
    });
    const summary = await runEval({
      tasksRoot: path.join(root, "tasks"),
      taskName,
      repeat: 1,
      outRoot: path.join(root, "eval"),
      driver,
      startService: noopService,
    });
    const directory = summary.runs[0]?.directory ?? "";
    for (const file of EVIDENCE_FILES) {
      expect(existsSync(path.join(directory, file))).toBe(true);
    }
    const manifest = JSON.parse(
      readFileSync(path.join(directory, "manifest.json"), "utf-8"),
    ) as { outcome: string; reason?: string };
    expect(manifest.outcome).toBe("failed");
    expect(manifest.reason).toContain("restoring the verification files");
  });

  it("waits for a child turn that ends after the root's turn", async () => {
    const taskName = makeTask(root, "@delay 300\n", 10_000, {
      protect: ["verify.mjs"],
      verifyArgs: ["verify.mjs"],
      fixtureFiles: {
        "verify.mjs":
          'import { existsSync } from "node:fs";\n' +
          'process.exit(existsSync("child-done") ? 0 : 1);\n',
      },
    });
    const driver = await driverMarkingSecondAgent((workspace) => {
      writeFileSync(path.join(workspace, "child-done"), "done\n");
    });
    const capture: { state?: RuntimeState } = {};
    const run = runEval({
      tasksRoot: path.join(root, "tasks"),
      taskName,
      repeat: 1,
      outRoot: path.join(root, "eval"),
      driver,
      startService: capturingService(capture),
    });
    const session = await waitForSession(await waitForState(capture));
    const spawned = await session.spawn("/root", "child", "@delay 600\n");
    expect("path" in spawned).toBe(true);
    const summary = await run;
    const directory = summary.runs[0]?.directory ?? "";
    const verify = JSON.parse(
      readFileSync(path.join(directory, "verify.json"), "utf-8"),
    ) as { passed: boolean };
    expect(verify.passed).toBe(true);
    const events = readTrajectory(directory);
    const rootTurns = events.filter(
      (event) => event.type === "agent.turn_ended" && event.agent === "/root",
    );
    expect(rootTurns.map((event) => event.data.status)).toEqual([
      "completed",
      "completed",
    ]);
    const childTurns = events.filter(
      (event) => event.type === "agent.turn_ended" && event.agent !== "/root",
    );
    expect(childTurns).toHaveLength(1);
  });

  it("times out a session that never becomes quiet", async () => {
    const clock = createVirtualClock();
    const taskName = makeTask(root, "@delay 100\n", 400, {
      limits: { concurrency: 4, livingAgents: 6 },
    });
    const driver = await driverNamed("scripted");
    const capture: { state?: RuntimeState } = {};
    const run = runEval({
      tasksRoot: path.join(root, "tasks"),
      taskName,
      repeat: 1,
      outRoot: path.join(root, "eval"),
      driver,
      startService: capturingService(capture),
      clock,
    });
    const state = await waitForState(capture);
    const session = await waitForSession(state);
    const spawned = await session.spawn("/root", "child", "@stall\n");
    expect("path" in spawned).toBe(true);
    await waitUntil(
      () =>
        session.tree.get("/root")?.status === "completed" &&
        session.tree.get("/root/child")?.status === "running",
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    await clock.advance(400);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await clock.advance(10_000);
    const summary = await run;
    expect(summary.runs[0]?.outcome).toBe("timedOut");
    const directory = summary.runs[0]?.directory ?? "";
    for (const file of EVIDENCE_FILES) {
      expect(existsSync(path.join(directory, file))).toBe(true);
    }
    const manifest = JSON.parse(
      readFileSync(path.join(directory, "manifest.json"), "utf-8"),
    ) as { outcome: string; reason?: string };
    expect(manifest.reason).toContain("outlived the time box");
  });

  it("finishes when a child left pending_init fails to start", async () => {
    const clock = createVirtualClock();
    const taskName = makeTask(root, "@delay 300\n", 5_000, {
      limits: { concurrency: 4, livingAgents: 6 },
    });
    const driver = await driverFailingSecondAgent(600);
    const capture: StateCapture = {};
    const run = runEval({
      tasksRoot: path.join(root, "tasks"),
      taskName,
      repeat: 1,
      outRoot: path.join(root, "eval"),
      driver,
      startService: capturingService(capture),
      clock,
    });
    const state = await waitForState(capture);
    const session = await waitForSession(state);
    const spawned = session.spawn("/root", "child", "do the thing\n");
    const summary = await run;
    const refusal = await spawned;
    expect("code" in refusal ? refusal.code : undefined).toBe("start_failed");
    expect(summary.runs[0]?.outcome).toBe("completed");
    const directory = summary.runs[0]?.directory ?? "";
    const verify = JSON.parse(
      readFileSync(path.join(directory, "verify.json"), "utf-8"),
    ) as { passed: boolean };
    expect(verify.passed).toBe(true);
  });

  it("does not delay the verification of a one-agent session", async () => {
    const clock = createVirtualClock();
    const taskName = makeTask(root, "@delay 10\n", 5_000);
    const driver = await driverNamed("scripted");
    const summary = await runEval({
      tasksRoot: path.join(root, "tasks"),
      taskName,
      repeat: 1,
      outRoot: path.join(root, "eval"),
      driver,
      startService: noopService,
      clock,
    });
    expect(summary.runs[0]?.outcome).toBe("completed");
    const directory = summary.runs[0]?.directory ?? "";
    const verify = JSON.parse(
      readFileSync(path.join(directory, "verify.json"), "utf-8"),
    ) as { passed: boolean };
    expect(verify.passed).toBe(true);
  });
});

/**
 * How the synthetic task of a test is built.
 */
interface CustomTaskOptions {
  /** The files the verification depends on, relative to the fixture root. */
  readonly protect?: readonly string[];
  /** The arguments of the verification command. */
  readonly verifyArgs?: readonly string[];
  /** Extra fixture files, by their path relative to the fixture root. */
  readonly fixtureFiles?: Readonly<Record<string, string>>;
  /** The limits of the session, on top of the defaults. */
  readonly limits?: Readonly<Record<string, number>>;
}

/**
 * Writes a small task with its own scripted prompt.
 *
 * @param root - The temporary root to write under.
 * @param script - The scripted prompt of the task.
 * @param timeBoxMs - How long the run may take.
 * @param options - The protected paths, verification arguments and files.
 * @returns The name of the task.
 */
function makeTask(
  root: string,
  script: string,
  timeBoxMs: number,
  options: CustomTaskOptions = {},
): string {
  const name = "custom";
  const directory = path.join(root, "tasks", name);
  mkdirSync(path.join(directory, "fixture"), { recursive: true });
  writeFileSync(path.join(directory, "fixture", "README.md"), "fixture\n");
  for (const [relative, content] of Object.entries(
    options.fixtureFiles ?? {},
  )) {
    const file = path.join(directory, "fixture", relative);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  writeFileSync(
    path.join(directory, "task.json"),
    JSON.stringify({
      title: "custom",
      verify: {
        command: process.execPath,
        args: options.verifyArgs ?? ["-e", "process.exit(0)"],
        protect: options.protect ?? [],
      },
      ...(options.limits === undefined ? {} : { limits: options.limits }),
      timeBoxMs,
    }),
  );
  writeFileSync(path.join(directory, "task.md"), "Do the thing.\n");
  writeFileSync(path.join(directory, "script.md"), script);
  return name;
}

/**
 * Waits for the state the runner builds.
 *
 * @param capture - The object the service factory fills in.
 * @param timeoutMs - How long the test waits.
 * @returns The runtime state once the runner has built it.
 * @throws Error when the runner does not build a state in time.
 */
async function waitForState(
  capture: StateCapture,
  timeoutMs = 5_000,
): Promise<RuntimeState> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (capture.state) return capture.state;
    if (Date.now() > deadline) {
      throw new Error("The evaluation state did not start in time.");
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

/**
 * Waits until a condition holds.
 *
 * @param condition - What to wait for.
 * @param timeoutMs - How long the test waits.
 * @throws Error when the condition does not hold in time.
 */
async function waitUntil(
  condition: () => boolean,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error("The condition did not hold in time.");
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}
