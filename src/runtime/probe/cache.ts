/**
 * The cache of the probe results (FR-S-9).
 *
 * The results are cached by the agent's version under the configuration directory, not
 * in the repository. The configuration directory is injected, so that the runtime
 * core can wire it to the real one (FR-L-10) without this module changing.
 *
 * The probe is only ever triggered by hand: nothing here runs on its own.
 *
 * @file The cache of the probe results.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { createPrivateDirectory, writeStateFile } from "../events.js";
import type { ProbeReport } from "./types.js";

/**
 * Where the probe results are kept.
 */
export interface ProbeCache {
  /** The directory the results are written into. */
  readonly directory: string;
}

/**
 * Builds the cache of the probe results.
 *
 * @param configDir - The configuration directory of the runtime.
 * @returns The cache that keeps the results under it.
 */
export function createProbeCache(configDir: string): ProbeCache {
  return { directory: path.join(configDir, "probes") };
}

/**
 * The file one agent kind is cached in.
 *
 * @param cache - The cache the result belongs to.
 * @param kind - The kind of agent.
 * @returns The path of the file the result is kept in.
 */
export function probeCachePath(cache: ProbeCache, kind: string): string {
  return path.join(cache.directory, `${kind}.json`);
}

/**
 * Reads the cached result of an agent kind.
 *
 * @param cache - The cache the result belongs to.
 * @param kind - The kind of agent.
 * @returns The cached result, or null when there is none or it cannot be read.
 */
export function readProbeCache(
  cache: ProbeCache,
  kind: string,
): ProbeReport | null {
  try {
    const parsed = JSON.parse(
      readFileSync(probeCachePath(cache, kind), "utf-8"),
    ) as ProbeReport;
    return parsed && typeof parsed.kind === "string" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Writes the result of an agent kind into the cache.
 *
 * @param cache - The cache the result belongs to.
 * @param report - The result to write.
 * @returns The path of the file the result was written to.
 */
export function writeProbeCache(
  cache: ProbeCache,
  report: ProbeReport,
): string {
  createPrivateDirectory(cache.directory);
  const file = probeCachePath(cache, report.kind);
  writeStateFile(file, `${JSON.stringify(report, null, 2)}\n`);
  return file;
}
