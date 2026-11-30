/**
 * The manifest of one evaluation run (design S-4, FR-E-1).
 *
 * The manifest records what ran and the versions it ran with: the task, the
 * effective limits, the unattended declaration, the runtime, the agent, the
 * effective experiment profile and the start and end times. The profile hash
 * is the one the run actually used, so a run loaded with an explicit
 * `--profile` and a run on the configuration directory's default are told
 * apart (S-8, FR-K-7). The agent entry also records how the run set the
 * agent's own multi-agent feature, so a trajectory can be read as the work of
 * the runtime and not of the agent's sub-agents (D-40).
 *
 * @file The manifest of an evaluation run.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { projectRoot } from "../config.js";
import type { EventRecord } from "../runtime/events.js";
import type { Limits } from "../runtime/types.js";
import type { EvalTask } from "./task.js";

/** The version of the manifest format. */
export const MANIFEST_VERSION = 1;

/** What the manifest says about the profile hash. */
export const PROFILE_HASH_SOURCE =
  "the effective experiment profile the run used";

/**
 * What one run turned out to be.
 */
export type EvalOutcome = "completed" | "timedOut" | "aborted" | "failed";

/**
 * How an evaluation run set an agent's own multi-agent feature (D-40).
 *
 * An evaluation run switches the built-in multi-agent feature off, so that the
 * trajectory shows the collaboration tools of the runtime and not the
 * sub-agents of the agent. The setting is a property of the agent launch, and
 * the manifest records it so that a run can answer whether the feature was
 * off, and how.
 */
export interface BuiltinMultiAgentSetting {
  /** Whether the run switched the agent's own multi-agent feature off. */
  readonly disabled: boolean;
  /** The launch setting that carried the switch. */
  readonly mechanism: string;
  /** The feature names and the value each was given. */
  readonly features: Readonly<Record<string, boolean>>;
}

/**
 * The manifest of one run.
 */
export interface EvalManifest {
  /** The version of the manifest format. */
  readonly manifestVersion: number;
  /** The identifier of the run, which is also the name of its directory. */
  readonly runId: string;
  /** The task the run ran. */
  readonly task: { readonly name: string; readonly title: string };
  /** What is known about the experiment profile. */
  readonly profile: {
    readonly hash: string;
    readonly hashSource: string;
    readonly configurationHash: string;
  };
  /** The runtime that ran the task. */
  readonly runtime: {
    readonly name: "wagvobot";
    readonly version: string;
    readonly node: string;
  };
  /** The agent the task ran with. */
  readonly agent: {
    readonly kind: string;
    readonly driver: string;
    readonly version: string | null;
    /**
     * How the run set the agent's own multi-agent feature (D-40).
     *
     * `null` when the driver runs an agent that has no such feature: the
     * scripted and fake-agent drivers are test seams, not real agents.
     */
    readonly builtinMultiAgent: BuiltinMultiAgentSetting | null;
  };
  /** The limits the session ran with. */
  readonly limits: Limits;
  /** The unattended declaration of the task. */
  readonly unattended: EvalTask["unattended"];
  /** When the turn started. */
  readonly startedAt: string;
  /** When the run ended. */
  readonly endedAt: string;
  /** How long the run took, in milliseconds. */
  readonly durationMs: number;
  /** How the turn ended. */
  readonly outcome: EvalOutcome;
  /** Why the turn ended the way it did, when there is a reason. */
  readonly reason?: string;
  /** The clean copy the run started from and the one it left. */
  readonly workspace: {
    readonly commit: string;
    readonly statusBefore: string;
    readonly statusAfter: string;
  };
  /** How many events the trajectory holds. */
  readonly trajectoryEvents: number;
  /** What the verification command did, when it ran. */
  readonly verify: {
    readonly passed: boolean;
    readonly exitCode: number | null;
    readonly timedOut: boolean;
  } | null;
  /** What the task expected the run to show. */
  readonly expectations: readonly string[];
}

/**
 * Reads the version of the runtime from the package manifest.
 *
 * @returns The version, or "0.0.0" when it cannot be read.
 */
export function runtimeVersion(): string {
  try {
    const manifest = JSON.parse(
      readFileSync(path.join(projectRoot(), "package.json"), "utf-8"),
    ) as { version?: unknown };
    return typeof manifest.version === "string" ? manifest.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/**
 * Hashes the effective experiment configuration of a run.
 *
 * The profile is S-8, so this is what the run actually used: the task, the
 * agent, the limits and the unattended declaration.
 *
 * @param configuration - The parts of the configuration to hash.
 * @returns The sha256 of their JSON form.
 */
export function configurationHash(configuration: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(configuration))
    .digest("hex");
}

/**
 * Reads the version an agent reported when it started.
 *
 * @param events - The events of the session.
 * @returns The version, or null when the agent reported none.
 */
export function agentVersionOf(events: readonly EventRecord[]): string | null {
  for (const event of events) {
    if (event.type !== "agent.started") continue;
    const info = (event.data as { agentInfo?: unknown }).agentInfo;
    if (info === null || typeof info !== "object") continue;
    const version = (info as { version?: unknown }).version;
    if (typeof version === "string") return version;
  }
  return null;
}

/**
 * What the manifest builder needs.
 */
export interface ManifestInput {
  /** The identifier of the run. */
  readonly runId: string;
  /** The task the run ran. */
  readonly task: EvalTask;
  /** The kind of the agent. */
  readonly agentKind: string;
  /** The name of the driver that ran it. */
  readonly driver: string;
  /** The driver version, when the driver names one. */
  readonly driverVersion?: string;
  /**
   * How the run set the agent's own multi-agent feature (D-40).
   *
   * Absent for a driver whose agent has no such feature; the manifest then
   * records `null`.
   */
  readonly builtinMultiAgent?: BuiltinMultiAgentSetting;
  /** The limits the session ran with. */
  readonly limits: Limits;
  /** The hash of the effective experiment profile (S-8, FR-K-7). */
  readonly profileHash: string;
  /** When the run started. */
  readonly startedAt: string;
  /** When the run ended. */
  readonly endedAt: string;
  /** How long the run took, in milliseconds. */
  readonly durationMs: number;
  /** How the turn ended. */
  readonly outcome: EvalOutcome;
  /** Why the turn ended the way it did, when there is a reason. */
  readonly reason?: string;
  /** The clean copy the run started from and the one it left. */
  readonly workspace: {
    readonly commit: string;
    readonly statusBefore: string;
    readonly statusAfter: string;
  };
  /** The events of the trajectory. */
  readonly events: readonly EventRecord[];
  /** What the verification command did, when it ran. */
  readonly verify: EvalManifest["verify"];
}

/**
 * Builds the manifest of one run.
 *
 * @param input - What the run knows.
 * @returns The recorded manifest.
 */
export function buildManifest(input: ManifestInput): EvalManifest {
  const reported = agentVersionOf(input.events);
  const agentVersion = reported ?? input.driverVersion ?? null;
  return {
    manifestVersion: MANIFEST_VERSION,
    runId: input.runId,
    task: { name: input.task.name, title: input.task.title },
    profile: {
      hash: input.profileHash,
      hashSource: PROFILE_HASH_SOURCE,
      configurationHash: configurationHash({
        task: input.task.name,
        agent: {
          kind: input.agentKind,
          driver: input.driver,
          version: agentVersion,
        },
        limits: input.limits,
        unattended: input.task.unattended,
      }),
    },
    runtime: {
      name: "wagvobot",
      version: runtimeVersion(),
      node: process.version,
    },
    agent: {
      kind: input.agentKind,
      driver: input.driver,
      version: agentVersion,
      builtinMultiAgent: input.builtinMultiAgent ?? null,
    },
    limits: input.limits,
    unattended: input.task.unattended,
    startedAt: input.startedAt,
    endedAt: input.endedAt,
    durationMs: input.durationMs,
    outcome: input.outcome,
    ...(input.reason === undefined ? {} : { reason: input.reason }),
    workspace: input.workspace,
    trajectoryEvents: input.events.length,
    verify: input.verify,
    expectations: input.task.expectations,
  };
}

/**
 * Writes a manifest as JSON.
 *
 * @param file - The file to write.
 * @param manifest - The manifest to write.
 */
export function writeManifest(file: string, manifest: EvalManifest): void {
  writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
}
