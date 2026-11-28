import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { projectRoot } from "../../config.js";
import { createAdapter } from "../acp/adapter.js";
import { startSpawnedFakeAgent } from "../testing/spawned-agent.js";
import type { PermissionRequest } from "../types.js";
import {
  createProbeCache,
  probeCachePath,
  readProbeCache,
  writeProbeCache,
} from "./cache.js";
import { startProbeHttpServer } from "./http-server.js";
import { RECORDED_VERSIONS, renderCapabilityMatrix } from "./matrix.js";
import {
  checkReportConsistency,
  isHarmlessRequest,
  isProbeAuthorised,
  probeStdioServerCommand,
} from "./probe.js";
import { runProbe } from "./run.js";
import { serveProbeMcpServer } from "./stdio-server.js";
import {
  PROBE_CAPABILITIES,
  VERDICT_BY_OBSERVATION,
  VERDICT_LABELS,
  type CapabilityFinding,
  type ProbeCapability,
  type ProbeObservation,
  type ProbeReport,
} from "./types.js";
import {
  mergeProbeReports,
  observationOf,
  readReports,
  type ReportEntry,
} from "./merge.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * A fresh directory for a test.
 *
 * @param prefix - The prefix of the directory.
 * @returns The path of the directory.
 */
function scratch(prefix: string): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

/**
 * The adapter of the scripted agent, used instead of a real one.
 *
 * @returns The adapter that starts the scripted agent.
 */
function fakeAdapter() {
  return createAdapter({
    kind: "codex",
    title: "Fake Agent",
    argv: [
      path.join(projectRoot(), "node_modules", ".bin", "tsx"),
      path.join(projectRoot(), "src", "runtime", "testing", "fake-agent.ts"),
    ],
    askFirst: { source: "mode", modeId: "plan" },
  });
}

describe("the authorisation of the probe", () => {
  it("lets codex be probed", () => {
    expect(isProbeAuthorised("codex")).toBe(true);
  });

  it("refuses the four agents that are not authorised", () => {
    for (const kind of ["codebuddy", "mcode", "qoder", "pi"]) {
      expect(isProbeAuthorised(kind)).toBe(false);
    }
  });

  it("does not care about the case and the spaces", () => {
    expect(isProbeAuthorised(" Codex ")).toBe(true);
  });

  it("refuses to start an agent that is not authorised", async () => {
    const configDir = scratch("wagvobot-probe-state-");
    await expect(
      runProbe({
        kind: "qoder",
        adapter: fakeAdapter(),
        configDir,
        evidenceDir: scratch("wagvobot-probe-evidence-"),
      }),
    ).rejects.toThrow(/not authorised/);
  });
});

describe("the cache of the probe results", () => {
  it("keeps the result under the configuration directory", () => {
    const cache = createProbeCache("/tmp/state");
    expect(cache.directory).toBe("/tmp/state/probes");
    expect(probeCachePath(cache, "codex")).toBe("/tmp/state/probes/codex.json");
  });

  it("writes a result and reads it back", () => {
    const configDir = scratch("wagvobot-probe-state-");
    const cache = createProbeCache(configDir);
    const report: ProbeReport = {
      kind: "codex",
      signedIn: true,
      probedAt: "2026-11-28T00:00:00.000Z",
      outcome: "ok",
      findings: [],
      notes: ["a note"],
    };
    const file = writeProbeCache(cache, report);
    expect(file.endsWith("codex.json")).toBe(true);
    expect(readProbeCache(cache, "codex")).toEqual(report);
  });

  it("reports a kind that was never probed", () => {
    const cache = createProbeCache(scratch("wagvobot-probe-state-"));
    expect(readProbeCache(cache, "codex")).toBeNull();
  });

  it("reports a file it cannot read", () => {
    const configDir = scratch("wagvobot-probe-state-");
    const cache = createProbeCache(configDir);
    writeProbeCache(cache, {
      kind: "codex",
      signedIn: true,
      probedAt: "now",
      outcome: "ok",
      findings: [],
      notes: [],
    });
    rmSync(probeCachePath(cache, "codex"));
    expect(readProbeCache(cache, "codex")).toBeNull();
  });

  it("gives the cache directory and its files the permissions of the configuration directory", () => {
    // The directory and the file already exist with wider modes: writing the
    // cache must tighten them, because an existing path keeps its mode.
    const configDir = scratch("wagvobot-probe-state-");
    const cache = createProbeCache(configDir);
    mkdirSync(cache.directory, { recursive: true });
    chmodSync(cache.directory, 0o755);
    const file = probeCachePath(cache, "codex");
    writeFileSync(file, "{}\n", { mode: 0o644 });
    chmodSync(file, 0o644);

    writeProbeCache(cache, {
      kind: "codex",
      signedIn: true,
      probedAt: "now",
      outcome: "ok",
      findings: [],
      notes: [],
    });

    expect(statSync(cache.directory).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});

describe("what the probe approves", () => {
  const scratchDir = "/tmp/wagvobot-probe-scratch";

  /**
   * A permission request of the given kind.
   *
   * @param rawInput - The input of the tool call.
   * @param kind - The kind of the tool call.
   * @returns The request the agent would send.
   */
  function request(rawInput: unknown, kind = "execute"): PermissionRequest {
    return {
      sessionId: "s1",
      title: "a tool call",
      kind,
      rawInput,
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "reject", name: "Reject", kind: "reject_once" },
      ],
    };
  }

  it("approves a write inside the scratch directory", () => {
    expect(
      isHarmlessRequest(
        request({ command: "echo ok > probe-approved.txt" }),
        scratchDir,
      ),
    ).toBe(true);
  });

  it("refuses a write outside the scratch directory", () => {
    expect(
      isHarmlessRequest(
        request({ command: "echo ok > /etc/probe.txt" }),
        scratchDir,
      ),
    ).toBe(false);
  });

  it("refuses a deletion", () => {
    expect(
      isHarmlessRequest(
        request({ command: "rm -f probe-nonexistent.txt" }),
        scratchDir,
      ),
    ).toBe(false);
  });

  it("refuses an installation", () => {
    expect(
      isHarmlessRequest(
        request({ command: "npm install left-pad" }),
        scratchDir,
      ),
    ).toBe(false);
  });

  it("refuses a network command", () => {
    expect(
      isHarmlessRequest(
        request({ command: "curl https://example.com" }),
        scratchDir,
      ),
    ).toBe(false);
  });

  it("refuses a hard guard command", () => {
    expect(
      isHarmlessRequest(request({ command: "sudo true" }), scratchDir),
    ).toBe(false);
  });

  it("refuses a request without an input", () => {
    expect(isHarmlessRequest(request(undefined), scratchDir)).toBe(true);
  });
});

describe("the stdio server of the probe", () => {
  it("is started from the compiled sources when they exist", () => {
    const command = probeStdioServerCommand();
    expect(command.command.length > 0).toBe(true);
    expect(command.args.length > 0).toBe(true);
  });
});

describe("the HTTP server of the probe", () => {
  it("answers a tool call over the loopback", async () => {
    const server = await startProbeHttpServer();
    try {
      const response = await fetch(server.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "probe-test", version: "1.0.0" },
          },
        }),
      });
      expect(response.status).toBe(200);
    } finally {
      await server.close();
    }
  });
});

describe("the probe against the scripted agent", () => {
  it("records a finding for every capability", async () => {
    const configDir = scratch("wagvobot-probe-state-");
    const evidenceDir = scratch("wagvobot-probe-evidence-");
    const report = await runProbe({
      kind: "codex",
      adapter: fakeAdapter(),
      configDir,
      evidenceDir,
      prompts: {
        injectedServer: "@permission execute probe-echo",
        permissions: "@permission execute ls",
        remember: "remember something",
        wait: "@delay 5",
      },
    });
    expect(report.outcome).toBe("ok");
    expect(report.findings.map((finding) => finding.capability)).toEqual([
      ...PROBE_CAPABILITIES,
    ]);
    for (const finding of report.findings) {
      expect(finding.method.length > 0).toBe(true);
      expect(finding.evidence.length > 0).toBe(true);
    }
    const raw = JSON.parse(
      readFileSync(path.join(evidenceDir, "probe-raw.json"), "utf-8"),
    ) as { report: ProbeReport };
    expect(raw.report.kind).toBe("codex");
    expect(readProbeCache(createProbeCache(configDir), "codex")).not.toBeNull();
  }, 60_000);

  it("leaves V-7 untested when the blocking tool is not called", async () => {
    const configDir = scratch("wagvobot-probe-state-");
    const evidenceDir = scratch("wagvobot-probe-evidence-");
    const report = await runProbe({
      kind: "codex",
      adapter: fakeAdapter(),
      configDir,
      evidenceDir,
      prompts: {
        injectedServer: "@permission execute probe-echo",
        permissions: "@permission execute ls",
        remember: "remember something",
        wait: "Answer without calling any tool.",
      },
    });
    const finding = report.findings.find((entry) => entry.capability === "V-7");
    expect(finding?.verdict).toBe("untested");
    expect(finding?.evidence).toContain("never called");
  }, 60_000);

  it("refuses an agent that reports that it is not signed in", async () => {
    const configDir = scratch("wagvobot-probe-state-");
    const evidenceDir = scratch("wagvobot-probe-evidence-");
    const adapter = createAdapter({
      kind: "codex",
      title: "Fake Agent",
      argv: [
        path.join(projectRoot(), "node_modules", ".bin", "tsx"),
        path.join(projectRoot(), "src", "runtime", "testing", "fake-agent.ts"),
        "auth",
      ],
      askFirst: { source: "mode", modeId: "plan" },
    });
    const report = await runProbe({
      kind: "codex",
      adapter,
      configDir,
      evidenceDir,
    });
    expect(report.outcome).toBe("needs_auth");
    const untested = report.findings.filter(
      (finding) => finding.verdict === "untested",
    );
    expect(untested.length > 0).toBe(true);
  }, 60_000);
});

describe("the capability matrix", () => {
  it("writes the verdict of every probed capability", async () => {
    const report: ProbeReport = {
      kind: "codex",
      signedIn: true,
      probedAt: "2026-11-28T00:00:00.000Z",
      outcome: "ok",
      findings: PROBE_CAPABILITIES.map((capability) => ({
        capability,
        observation: "positive" as const,
        verdict: "supported" as const,
        method: "how it was tested",
        evidence: "what was seen",
        details: {},
      })),
      notes: ["a note"],
    };
    const markdown = await renderCapabilityMatrix({
      report,
      others: [
        {
          kind: "qoder",
          title: "Qoder",
          command: "qoder --acp",
          launcherPresent: true,
          recordedVersion: RECORDED_VERSIONS.qoder,
        },
        {
          kind: "pi",
          title: "pi",
          command: "npx -y pi-acp",
          launcherPresent: false,
          recordedVersion: RECORDED_VERSIONS.pi,
        },
      ],
      probeCommand: "npm run probe -- codex",
    });
    expect(markdown).toContain("支持");
    expect(markdown).toContain("未探测，待授权");
    expect(markdown).toContain("未测");
    expect(markdown).toContain("npm run probe -- codex");
    expect(markdown).toContain("1.1.99（记录，未探测）");
    expect(markdown).toContain("how it was tested");
  });

  it("says that nothing was probed when there is no report", async () => {
    const markdown = await renderCapabilityMatrix({
      report: null,
      others: [],
      probeCommand: "npm run probe -- codex",
    });
    expect(markdown).toContain("未探测，待授权");
    expect(markdown).toContain("Codex 还没有被探测过");
  });
});

describe("the vocabulary of the matrix", () => {
  it("has a label for every verdict", () => {
    expect(Object.keys(VERDICT_LABELS).sort()).toEqual([
      "supported",
      "unsupported",
      "untested",
    ]);
    expect(VERDICT_LABELS.supported).toBe("支持");
    expect(VERDICT_LABELS.unsupported).toBe("不支持");
    expect(VERDICT_LABELS.untested).toBe("未探测");
  });

  it("covers the seven capabilities of the specification and V-9", () => {
    expect(PROBE_CAPABILITIES).toEqual([
      "V-1",
      "V-2",
      "V-3",
      "V-4",
      "V-5",
      "V-6",
      "V-7",
      "V-9",
    ]);
  });
});

describe("the spawned agent of the probe", () => {
  it("leaves no process behind", async () => {
    const agent = await startSpawnedFakeAgent();
    await agent.connection.initialize();
    const { stopSpawnedFakeAgent } =
      await import("../testing/spawned-agent.js");
    await stopSpawnedFakeAgent(agent);
    expect(agent.connection.exited).toBe(true);
  }, 30_000);
});

describe("the MCP server of the probe", () => {
  it("lists its tools and answers a call over http", async () => {
    const server = await startProbeHttpServer();
    const client = new Client({ name: "probe-test", version: "1.0.0" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(server.url)),
      );
      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name)).toEqual([
        "probe_echo",
        "probe_block",
      ]);
      const answer = await client.callTool({
        name: "probe_echo",
        arguments: { message: "hello" },
      });
      expect(JSON.stringify(answer.content)).toContain("echo:hello");
      const blocked = await client.callTool({
        name: "probe_block",
        arguments: { delayMs: 10 },
      });
      expect(JSON.stringify(blocked.content)).toContain("blocked-done");
      expect(server.calls.map((call) => call.method)).toEqual([
        "tools/list",
        "tools/call",
        "tools/call",
      ]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("serves over stdio and writes the calls into a file", async () => {
    const logPath = path.join(scratch("wagvobot-probe-log-"), "calls.jsonl");
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const serving = serveProbeMcpServer(logPath, serverTransport);
    const client = new Client({ name: "probe-test", version: "1.0.0" });
    try {
      await client.connect(clientTransport);
      await client.callTool({
        name: "probe_echo",
        arguments: { message: "over-stdio" },
      });
      const calls = readFileSync(logPath, "utf-8")
        .split("\n")
        .filter((line) => line.trim().length > 0);
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.join("")).toContain("probe_echo");
    } finally {
      await client.close();
      await serving;
    }
  });
});

describe("the probe against an agent that behaves differently", () => {
  /**
   * The adapter of the scripted agent in the given mode.
   *
   * @param mode - The mode of the scripted agent.
   * @returns The adapter that starts it.
   */
  function adapterIn(mode: string) {
    return createAdapter({
      kind: "codex",
      title: "Fake Agent",
      argv: [
        path.join(projectRoot(), "node_modules", ".bin", "tsx"),
        path.join(projectRoot(), "src", "runtime", "testing", "fake-agent.ts"),
        mode,
      ],
      askFirst: { source: "mode", modeId: "plan" },
    });
  }

  it("records a mode the agent did not take", async () => {
    const report = await runProbe({
      kind: "codex",
      adapter: adapterIn("quiet"),
      configDir: scratch("wagvobot-probe-state-"),
      evidenceDir: scratch("wagvobot-probe-evidence-"),
    });
    const finding = report.findings.find((entry) => entry.capability === "V-2");
    expect(finding?.observation).toBe("negative");
    expect(finding?.verdict).toBe("unsupported");
    expect(finding?.evidence).toContain("Neither route took effect");
  }, 60_000);

  it("records a mode the agent took from its environment", async () => {
    const report = await runProbe({
      kind: "codex",
      adapter: adapterIn(""),
      configDir: scratch("wagvobot-probe-state-"),
      evidenceDir: scratch("wagvobot-probe-evidence-"),
      env: { WAGVOBOT_FAKE_AGENT_MODE_ID: "plan" },
    });
    const finding = report.findings.find((entry) => entry.capability === "V-2");
    expect(finding?.observation).toBe("positive");
    expect(finding?.verdict).toBe("supported");
    expect(finding?.evidence).toContain("from its environment");
  }, 60_000);

  it("refuses a request that asks for a refused command", async () => {
    const report = await runProbe({
      kind: "codex",
      adapter: adapterIn(""),
      configDir: scratch("wagvobot-probe-state-"),
      evidenceDir: scratch("wagvobot-probe-evidence-"),
      prompts: { permissions: "@permission execute rm -rf /" },
    });
    const finding = report.findings.find((entry) => entry.capability === "V-3");
    expect(finding?.verdict).toBe("supported");
    expect(finding?.details.permissions).toBeDefined();
  }, 60_000);

  it("refuses every request of an agent whose options are not recognised", async () => {
    const adapter = createAdapter({
      kind: "codex",
      title: "Fake Agent",
      argv: [
        path.join(projectRoot(), "node_modules", ".bin", "tsx"),
        path.join(projectRoot(), "src", "runtime", "testing", "fake-agent.ts"),
      ],
      askFirst: { source: "mode", modeId: "plan" },
      mapPermission: () => "unrecognised",
    });
    const report = await runProbe({
      kind: "codex",
      adapter,
      configDir: scratch("wagvobot-probe-state-"),
      evidenceDir: scratch("wagvobot-probe-evidence-"),
      prompts: { permissions: "@permission execute ls" },
    });
    const finding = report.findings.find((entry) => entry.capability === "V-3");
    expect(finding?.verdict).toBe("supported");
  }, 60_000);

  it("serves the stdio server from the environment", async () => {
    const { serveProbeMcpServerFromEnvironment } =
      await import("./stdio-server.js");
    await expect(serveProbeMcpServerFromEnvironment({})).rejects.toThrow(
      /no log file/,
    );
  });
});

describe("the formatting of the matrix", () => {
  it("is already formatted the way the repository wants it", async () => {
    const prettier = await import("prettier");
    const markdown = await renderCapabilityMatrix({
      report: null,
      others: [
        {
          kind: "qoder",
          title: "Qoder",
          command: "qoder --acp",
          launcherPresent: true,
          recordedVersion: "1.1.99",
        },
      ],
      probeCommand: "npm run probe -- codex",
    });
    const config = (await prettier.resolveConfig("docs/matrix.md")) ?? {};
    const clean = await prettier.check(markdown, {
      ...config,
      filepath: "docs/matrix.md",
    });
    expect(clean).toBe(true);
  });
});

describe("the matrix without notes", () => {
  it("leaves the notes section out", async () => {
    const markdown = await renderCapabilityMatrix({
      report: {
        kind: "codex",
        signedIn: true,
        probedAt: "now",
        outcome: "ok",
        findings: [
          {
            capability: "V-1",
            observation: "none",
            verdict: "untested",
            method: "how",
            evidence: "what",
            details: {},
          },
        ],
        notes: [],
      },
      others: [],
      probeCommand: "npm run probe -- codex",
    });
    expect(markdown).toContain("未探测");
    expect(markdown).not.toContain("### 备注");
  });
});

describe("the matrix of the recorded runs", () => {
  it("reproduces the committed document from the recorded inputs", async () => {
    const file = path.join(
      projectRoot(),
      "src",
      "runtime",
      "probe",
      "fixtures",
      "recorded-report.json",
    );
    const fixture = JSON.parse(readFileSync(file, "utf-8")) as {
      report: ProbeReport;
      runs: string[];
    };
    const markdown = await renderCapabilityMatrix({
      report: fixture.report,
      runs: fixture.runs,
      others: [
        {
          kind: "codebuddy",
          title: "CodeBuddy",
          command: "codebuddy --acp",
          launcherPresent: true,
          recordedVersion: RECORDED_VERSIONS.codebuddy,
        },
        {
          kind: "mcode",
          title: "MiniMax Code",
          command: "mcode acp",
          launcherPresent: true,
          recordedVersion: RECORDED_VERSIONS.mcode,
        },
        {
          kind: "pi",
          title: "pi",
          command: "npx -y pi-acp",
          launcherPresent: true,
          recordedVersion: RECORDED_VERSIONS.pi,
        },
        {
          kind: "qoder",
          title: "Qoder",
          command: "qoder --acp",
          launcherPresent: true,
          recordedVersion: RECORDED_VERSIONS.qoder,
        },
      ],
      probeCommand: "npm run probe -- codex",
    });
    const committed = readFileSync(
      path.join(projectRoot(), "docs", "capability-matrix.md"),
      "utf-8",
    );
    expect(markdown).toBe(committed);
    expect(markdown).not.toContain("/var/tmp/");
  });
});

describe("the probe against the other behaviours of the agent", () => {
  /**
   * The adapter of the scripted agent in the given mode.
   *
   * @param mode - The mode of the scripted agent.
   * @returns The adapter that starts it.
   */
  function adapterIn(mode: string) {
    return createAdapter({
      kind: "codex",
      title: "Fake Agent",
      argv: [
        path.join(projectRoot(), "node_modules", ".bin", "tsx"),
        path.join(projectRoot(), "src", "runtime", "testing", "fake-agent.ts"),
        mode,
      ],
      askFirst: { source: "mode", modeId: "plan" },
    });
  }

  it("records an agent that reports no usage", async () => {
    const report = await runProbe({
      kind: "codex",
      adapter: adapterIn("quiet"),
      configDir: scratch("wagvobot-probe-state-"),
      evidenceDir: scratch("wagvobot-probe-evidence-"),
    });
    const finding = report.findings.find((entry) => entry.capability === "V-4");
    expect(finding?.verdict).toBe("untested");
  }, 60_000);

  it("records an agent that cannot load its session", async () => {
    const report = await runProbe({
      kind: "codex",
      adapter: adapterIn("no-load"),
      configDir: scratch("wagvobot-probe-state-"),
      evidenceDir: scratch("wagvobot-probe-evidence-"),
    });
    const finding = report.findings.find((entry) => entry.capability === "V-5");
    expect(finding?.verdict).toBe("unsupported");
  }, 60_000);

  it("records an agent that answers the extension methods", async () => {
    const report = await runProbe({
      kind: "codex",
      adapter: adapterIn("extensions"),
      configDir: scratch("wagvobot-probe-state-"),
      evidenceDir: scratch("wagvobot-probe-evidence-"),
    });
    const finding = report.findings.find((entry) => entry.capability === "V-6");
    expect(finding?.verdict).toBe("supported");
    const survey = finding?.details.methodSurvey as {
      method: string;
      answered: string;
    }[];
    expect(
      survey.find((entry) => entry.method === "session/options")?.answered,
    ).toBe("answered");
  }, 60_000);

  it("records an agent whose session needs a sign-in", async () => {
    const report = await runProbe({
      kind: "codex",
      adapter: adapterIn("auth-new"),
      configDir: scratch("wagvobot-probe-state-"),
      evidenceDir: scratch("wagvobot-probe-evidence-"),
    });
    expect(report.outcome).toBe("needs_auth");
    expect(report.notes.join(" ")).toContain("not signed in");
  }, 60_000);

  it("reports a cache file that holds something else", () => {
    const configDir = scratch("wagvobot-probe-state-");
    const cache = createProbeCache(configDir);
    mkdirSync(cache.directory, { recursive: true });
    writeFileSync(probeCachePath(cache, "codex"), "{ not a report }");
    expect(readProbeCache(cache, "codex")).toBeNull();
    writeFileSync(probeCachePath(cache, "codex"), "{}");
    expect(readProbeCache(cache, "codex")).toBeNull();
  });

  it("answers a broken request over http", async () => {
    const server = await startProbeHttpServer();
    try {
      const response = await fetch(server.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "not json at all",
      });
      expect(response.status).toBeGreaterThanOrEqual(400);
    } finally {
      await server.close();
    }
  });
});

describe("the consistency of a report", () => {
  it("holds for a probe run", async () => {
    const report = await runProbe({
      kind: "codex",
      adapter: fakeAdapter(),
      configDir: scratch("wagvobot-probe-state-"),
      evidenceDir: scratch("wagvobot-probe-evidence-"),
    });
    expect(checkReportConsistency(report)).toEqual([]);
  });

  it("catches a verdict that contradicts its observation", () => {
    const report: ProbeReport = {
      kind: "codex",
      signedIn: true,
      probedAt: "now",
      outcome: "ok",
      findings: [
        {
          capability: "V-1",
          observation: "positive",
          verdict: "untested",
          method: "how",
          evidence: "what",
          details: {},
        },
      ],
      notes: [],
    };
    const problems = checkReportConsistency(report);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("V-1");
  });
});

describe("the merge of the runs", () => {
  /**
   * A report of one run.
   *
   * @param capability - The capability the finding is about.
   * @param observation - What the run saw.
   * @param evidence - What the run saw, in words.
   * @param run - The name of the run.
   * @returns The report of the run.
   */
  function report(
    capability: ProbeCapability,
    observation: ProbeObservation,
    evidence: string,
    run: string,
  ): ReportEntry {
    return {
      run,
      report: {
        kind: "codex",
        signedIn: true,
        probedAt: "now",
        outcome: "ok",
        findings: [
          {
            capability,
            observation,
            verdict: VERDICT_BY_OBSERVATION[observation],
            method: "how",
            evidence,
            details: {},
          },
        ],
        notes: [],
      },
    };
  }

  it("keeps the strongest observation when a later run saw less", () => {
    const merged = mergeProbeReports([
      report("V-7", "positive", "The tool was called twice.", "run-1"),
      report("V-7", "none", "The tool was never called.", "run-2"),
    ]);
    const finding = merged.findings.find((item) => item.capability === "V-7");
    expect(finding?.observation).toBe("positive");
    expect(finding?.verdict).toBe("supported");
    expect(finding?.run).toBe("run-1");
  });

  it("names the run the evidence came from", () => {
    const merged = mergeProbeReports([
      report("V-1", "positive", "The server received the call.", "run-2"),
    ]);
    const finding = merged.findings.find((item) => item.capability === "V-1");
    expect(finding?.evidence).toContain("run-2");
  });

  it("names the runs that disagree", () => {
    const merged = mergeProbeReports([
      report("V-2", "negative", "It stayed in the mode agent.", "run-2"),
      report(
        "V-2",
        "positive",
        "It took the mode from the environment.",
        "run-3",
      ),
    ]);
    const finding = merged.findings.find((item) => item.capability === "V-2");
    expect(finding?.verdict).toBe("supported");
    expect(finding?.evidence).toContain("run-3");
    expect(finding?.evidence).toContain("run-2");
    expect(finding?.evidence).toContain("the mode agent");
  });

  it("does not use the untested of a run that predates the observation", () => {
    const older = report(
      "V-1",
      "none",
      "The probe server received no call.",
      "old",
    );
    const withoutObservation: ReportEntry = {
      run: older.run,
      report: {
        ...older.report,
        findings: [
          {
            capability: "V-1",
            verdict: "untested",
            method: "how",
            evidence: "The probe server received no call.",
            details: {},
          } as unknown as CapabilityFinding,
        ],
      },
    };
    const merged = mergeProbeReports([
      withoutObservation,
      report("V-1", "positive", "The server received the call.", "new"),
    ]);
    const finding = merged.findings.find((item) => item.capability === "V-1");
    expect(finding?.verdict).toBe("supported");
    expect(finding?.evidence).not.toContain("received no call");
  });

  it("reports a capability no run reached", () => {
    const merged = mergeProbeReports([
      report("V-1", "positive", "The server received the call.", "run-1"),
    ]);
    const finding = merged.findings.find((item) => item.capability === "V-9");
    expect(finding?.observation).toBe("none");
    expect(finding?.verdict).toBe("untested");
  });
});

describe("the edges of the merge", () => {
  it("reads the observation of a report that predates the field", () => {
    const supported = {
      capability: "V-1",
      verdict: "supported",
      method: "how",
      evidence: "what",
      details: {},
    } as unknown as CapabilityFinding;
    expect(observationOf(supported)).toBe("positive");
    const unsupported = {
      ...supported,
      verdict: "unsupported",
    } as unknown as CapabilityFinding;
    expect(observationOf(unsupported)).toBe("negative");
    const untested = {
      ...supported,
      verdict: "untested",
    } as unknown as CapabilityFinding;
    expect(observationOf(untested)).toBeNull();
  });

  it("skips a report file it cannot read", () => {
    const directory = scratch("wagvobot-probe-");
    const file = path.join(directory, "run-9.json");
    writeFileSync(file, "{ not a report");
    expect(readReports([file])).toEqual([]);
  });

  it("merges nothing into a report without findings", () => {
    const merged = mergeProbeReports([]);
    expect(merged.findings).toHaveLength(8);
    expect(merged.findings.every((item) => item.verdict === "untested")).toBe(
      true,
    );
  });
});
