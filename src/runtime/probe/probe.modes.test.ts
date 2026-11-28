import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { matchPermissionOptions } from "../acp/adapter.js";
import { probeAgent } from "./probe.js";
import { projectRoot } from "../../config.js";
import type { AgentAdapter } from "../types.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * The adapter of the scripted agent, in the place of a real one.
 *
 * @param mode - The behaviour of the scripted agent.
 * @returns The adapter that stands in for a real agent.
 */
function fakeAdapter(mode: string): AgentAdapter {
  return {
    kind: "codex",
    title: "Fake Agent",
    launch: {
      argv: [
        path.join(projectRoot(), "node_modules", ".bin", "tsx"),
        path.join(projectRoot(), "src", "runtime", "testing", "fake-agent.ts"),
        ...(mode ? [mode] : []),
      ],
    },
    askFirst: { source: "launch_env", modeId: "default" },
    mapPermission: matchPermissionOptions,
    shutdown: { eofGraceMs: 200, termGraceMs: 500, killGraceMs: 1000 },
    isInstalled: () => true,
  };
}

describe("the probe against the scripted agent", () => {
  it("records what the agent answers", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-probe-"));
    directories.push(directory);
    const report = await probeAgent({
      kind: "codex",
      adapter: fakeAdapter("extensions"),
      scratchDir: directory,
      evidenceDir: directory,
    });
    expect(report.findings).toHaveLength(8);
    const finding = report.findings.find((entry) => entry.capability === "V-6");
    const details = finding?.details as
      { methodSurvey: { method: string; answered: string }[] } | undefined;
    const survey = details?.methodSurvey ?? [];
    expect(
      survey.find((entry) => entry.method === "session/options")?.answered,
    ).toBe("answered");
    expect(
      survey.find((entry) => entry.method === "session/list")?.answered,
    ).toBe("method not found");
  });

  it("records an agent that needs a sign-in", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-probe-"));
    directories.push(directory);
    const report = await probeAgent({
      kind: "codex",
      adapter: fakeAdapter("auth-new"),
      scratchDir: directory,
      evidenceDir: directory,
    });
    expect(report.outcome).toBe("needs_auth");
    expect(report.notes.join(" ")).toContain("not signed in");
  });
});
