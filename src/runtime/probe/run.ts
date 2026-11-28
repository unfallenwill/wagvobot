/**
 * The run of the capability probe: the directories, the cache and the report.
 *
 * The probe is triggered by hand only. The kind is checked against the
 * authorised list before anything is started, so that an agent that is not
 * authorised is never executed.
 *
 * @file The run of the capability probe.
 */
import { mkdirSync, mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createPrivateDirectory } from "../events.js";
import type { AgentAdapter, AgentKind } from "../types.js";
import { createProbeCache, writeProbeCache } from "./cache.js";
import { probeAgent, isProbeAuthorised, type ProbePrompts } from "./probe.js";
import type { ProbeReport } from "./types.js";

/**
 * The options of one probe run.
 */
export interface RunProbeOptions {
  /** The kind of agent to probe. */
  readonly kind: AgentKind;
  /** The adapter that describes the agent. */
  readonly adapter: AgentAdapter;
  /** The configuration directory the result is cached in. */
  readonly configDir: string;
  /** The directory the evidence is written into. */
  readonly evidenceDir: string;
  /** The directory the scratch directories are created in. */
  readonly scratchRoot?: string;
  /** The environment the agent is started with. */
  readonly env?: NodeJS.ProcessEnv;
  /** The prompts the probe sends, when they differ from the default. */
  readonly prompts?: Partial<ProbePrompts>;
}

/**
 * Runs the probe for one agent kind.
 *
 * @param options - How the run is set up.
 * @returns The report of the run.
 * @throws Error when the kind is not authorised, or when the probe fails.
 */
export async function runProbe(options: RunProbeOptions): Promise<ProbeReport> {
  if (!isProbeAuthorised(options.kind)) {
    throw new Error(
      `The kind "${options.kind}" is not authorised for probing; only an authorised kind may be started.`,
    );
  }
  createPrivateDirectory(options.evidenceDir);
  const scratchRoot = options.scratchRoot ?? os.tmpdir();
  mkdirSync(scratchRoot, { recursive: true });
  const scratchDir = mkdtempSync(path.join(scratchRoot, "wagvobot-probe-"));
  try {
    const report = await probeAgent({
      kind: options.kind,
      adapter: options.adapter,
      scratchDir,
      evidenceDir: options.evidenceDir,
      env: options.env,
      prompts: options.prompts,
    });
    const cache = createProbeCache(options.configDir);
    writeProbeCache(cache, report);
    return report;
  } finally {
    const { rmSync } = await import("node:fs");
    rmSync(scratchDir, { recursive: true, force: true });
  }
}
