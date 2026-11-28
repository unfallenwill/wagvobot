import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readUserConfig } from "../config-file.js";
import { SessionManager } from "../session.js";
import { mergeProbeReports, readReports } from "./merge.js";
import { renderCapabilityMatrix } from "./matrix.js";
import type { ProbeReport } from "./types.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * A fresh directory for a test.
 *
 * @returns The path of the directory.
 */
function scratch(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-edge-"));
  directories.push(directory);
  return directory;
}

/**
 * A report of one run.
 *
 * @param signedIn - Whether the agent was signed in.
 * @returns The report of one run.
 */
function report(signedIn: boolean): ProbeReport {
  return {
    kind: "codex",
    signedIn,
    probedAt: "now",
    outcome: "ok",
    findings: [],
    notes: [],
  };
}

describe("the edges of the configuration file", () => {
  it("falls back when the file holds nothing", () => {
    const directory = scratch();
    const file = path.join(directory, "config.json");
    writeFileSync(file, "null");
    const config = readUserConfig({ WAGVOBOT_CONFIG: file });
    expect(config.defaults.agentKind).toBe("codex");
  });
});

describe("the edges of the sessions", () => {
  it("skips a directory that holds no snapshot", async () => {
    const manager = new SessionManager({ stateDir: scratch() });
    await manager.create({ agentKind: "codex", workspace: "/tmp" });
    const orphan = path.join(manager.directory, "s-orphan");
    mkdirSync(orphan, { recursive: true });
    expect(manager.listPersisted()).toHaveLength(1);
  });

  it("deletes a session that is only on disk", async () => {
    const manager = new SessionManager({ stateDir: scratch() });
    expect(await manager.delete("s-nothing")).toBe(false);
  });
});

describe("the edges of the merge", () => {
  it("skips a report file that holds something else", () => {
    const directory = scratch();
    const file = path.join(directory, "run-1.json");
    writeFileSync(file, "{}");
    expect(readReports([file])).toEqual([]);
  });

  it("merges nothing into a report without findings", () => {
    const merged = mergeProbeReports([]);
    expect(merged.report.findings).toHaveLength(8);
  });
});

describe("the edges of the matrix", () => {
  it("says why the probe did not run", async () => {
    const markdown = await renderCapabilityMatrix({
      report: null,
      others: [],
      evidenceDir: "/tmp/reports",
      probeCommand: "npm run probe -- codex",
      note: "the probe was refused",
    });
    expect(markdown).toContain("the probe was refused");
  });

  it("says that the agent was not signed in", async () => {
    const markdown = await renderCapabilityMatrix({
      report: report(false),
      others: [],
      evidenceDir: "/tmp/reports",
      probeCommand: "npm run probe -- codex",
    });
    expect(markdown).toContain("是否已登录：否");
  });
});
