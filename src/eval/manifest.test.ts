import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { EventRecord } from "../runtime/events.js";
import { DEFAULT_LIMITS } from "../runtime/types.js";
import {
  agentVersionOf,
  buildManifest,
  configurationHash,
  MANIFEST_VERSION,
  PROFILE_HASH_SOURCE,
  runtimeVersion,
  writeManifest,
} from "./manifest.js";
import { loadTask } from "./task.js";
import { projectRoot } from "../config.js";

const TASKS_ROOT = path.join(projectRoot(), "src", "eval", "tasks");

/** The profile hash a test run records. */
const PROFILE_HASH = "a".repeat(64);

/**
 * Builds one event of a trajectory.
 *
 * @param type - What kind of event it is.
 * @param data - What the event carries.
 * @returns The recorded event.
 */
function event(type: string, data: Record<string, unknown> = {}): EventRecord {
  return { seq: 1, ts: "2000-01-01T00:00:00.000Z", type, agent: "/root", data };
}

describe("the manifest of a run", () => {
  let root: string;
  let task: ReturnType<typeof loadTask>;

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "wagvobot-manifest-"));
    task = loadTask(TASKS_ROOT, "small-change");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("records the versions, the task, the limits and the times", () => {
    const manifest = buildManifest({
      runId: "run-1",
      task,
      agentKind: "scripted",
      driver: "scripted",
      driverVersion: "scripted",
      limits: { ...DEFAULT_LIMITS, ...task.limits },
      profileHash: PROFILE_HASH,
      startedAt: "2000-01-01T00:00:00.000Z",
      endedAt: "2000-01-01T00:00:01.000Z",
      durationMs: 1000,
      outcome: "completed",
      workspace: { commit: "abc", statusBefore: "", statusAfter: "" },
      events: [event("agent.started", { agentInfo: { version: "9.9.9" } })],
      verify: { passed: true, exitCode: 0, timedOut: false },
    });
    expect(manifest.manifestVersion).toBe(MANIFEST_VERSION);
    expect(manifest.runId).toBe("run-1");
    expect(manifest.task).toEqual({
      name: "small-change",
      title: "A very small change",
    });
    expect(manifest.profile.hash).toBe(PROFILE_HASH);
    expect(manifest.profile.hashSource).toBe(PROFILE_HASH_SOURCE);
    expect(manifest.profile.configurationHash).toMatch(/^[0-9a-f]{64}$/);
    expect(manifest.runtime.name).toBe("wagvobot");
    expect(manifest.runtime.version).toBe(runtimeVersion());
    expect(manifest.runtime.node).toBe(process.version);
    expect(manifest.agent).toEqual({
      kind: "scripted",
      driver: "scripted",
      version: "9.9.9",
      builtinMultiAgent: null,
    });
    expect(manifest.limits.concurrency).toBe(task.limits.concurrency);
    expect(manifest.unattended).toEqual(task.unattended);
    expect(manifest.startedAt).toBe("2000-01-01T00:00:00.000Z");
    expect(manifest.endedAt).toBe("2000-01-01T00:00:01.000Z");
    expect(manifest.durationMs).toBe(1000);
    expect(manifest.outcome).toBe("completed");
    expect(manifest.trajectoryEvents).toBe(1);
    expect(manifest.verify).toEqual({
      passed: true,
      exitCode: 0,
      timedOut: false,
    });
    expect(manifest.expectations).toEqual(task.expectations);
  });

  it("falls back to the driver version and keeps a reason", () => {
    const manifest = buildManifest({
      runId: "run-2",
      task,
      agentKind: "fake-agent",
      driver: "fake-agent",
      driverVersion: "fake-agent",
      limits: DEFAULT_LIMITS,
      profileHash: PROFILE_HASH,
      startedAt: "a",
      endedAt: "b",
      durationMs: 1,
      outcome: "failed",
      reason: "the agent crashed",
      workspace: { commit: "abc", statusBefore: "", statusAfter: " M x" },
      events: [],
      verify: null,
    });
    expect(manifest.agent.version).toBe("fake-agent");
    expect(manifest.reason).toBe("the agent crashed");
    expect(manifest.verify).toBeNull();
    expect(agentVersionOf([])).toBeNull();
    expect(
      agentVersionOf([event("agent.started", { agentInfo: null })]),
    ).toBeNull();
    expect(
      agentVersionOf([event("agent.started", { agentInfo: 7 })]),
    ).toBeNull();
    expect(
      agentVersionOf([event("agent.started", { agentInfo: { name: "x" } })]),
    ).toBeNull();
  });

  it("records how the run set the agent's own multi-agent feature", () => {
    const manifest = buildManifest({
      runId: "run-codex",
      task,
      agentKind: "codex",
      driver: "codex",
      builtinMultiAgent: {
        disabled: true,
        mechanism: "CODEX_CONFIG",
        features: { multi_agent: false, multi_agent_v2: false },
      },
      limits: DEFAULT_LIMITS,
      profileHash: PROFILE_HASH,
      startedAt: "a",
      endedAt: "b",
      durationMs: 1,
      outcome: "completed",
      workspace: { commit: "abc", statusBefore: "", statusAfter: "" },
      events: [],
      verify: null,
    });
    expect(manifest.agent.builtinMultiAgent).toEqual({
      disabled: true,
      mechanism: "CODEX_CONFIG",
      features: { multi_agent: false, multi_agent_v2: false },
    });
  });

  it("writes the manifest as JSON", () => {
    const manifest = buildManifest({
      runId: "run-3",
      task,
      agentKind: "codex",
      driver: "codex",
      limits: DEFAULT_LIMITS,
      profileHash: PROFILE_HASH,
      startedAt: "a",
      endedAt: "b",
      durationMs: 1,
      outcome: "aborted",
      workspace: { commit: "abc", statusBefore: "", statusAfter: "" },
      events: [],
      verify: null,
    });
    const file = path.join(root, "manifest.json");
    writeManifest(file, manifest);
    expect(JSON.parse(readFileSync(file, "utf-8"))).toMatchObject({
      runId: "run-3",
      outcome: "aborted",
      agent: { kind: "codex", driver: "codex", version: null },
    });
  });

  it("hashes the same configuration to the same value", () => {
    expect(configurationHash({ a: 1, b: [2, 3] })).toBe(
      configurationHash({ a: 1, b: [2, 3] }),
    );
    expect(configurationHash({ a: 1 })).not.toBe(configurationHash({ a: 2 }));
  });
});
