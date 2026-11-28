/**
 * The capability probe (FR-S-9, spec section 9).
 *
 * The probe starts one agent kind, asks it the questions of the
 * specification, and records what it observed. The evidence never depends on
 * what the agent says about itself: the injected MCP server is ours, the
 * permission requests arrive at our client, and the usage comes in an update.
 *
 * The probe is only ever started by hand. Nothing in this module runs on its
 * own, and the kinds that are not authorised are refused before any process
 * is started.
 *
 * @file The capability probe of the wagvobot runtime.
 */
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { projectRoot } from "../../config.js";
import { createPrivateDirectory, writeStateFile } from "../events.js";
import { AcpConnection } from "../acp/connection.js";
import type {
  AcpEvent,
  AgentAdapter,
  AgentKind,
  PermissionRequest,
} from "../types.js";
import { startProbeHttpServer, type ProbeHttpServer } from "./http-server.js";
import {
  PROBE_CAPABILITIES,
  VERDICT_BY_OBSERVATION,
  type CapabilityFinding,
  type ProbeCapability,
  type ProbeObservation,
  type ProbeOutcome,
  type ProbeReport,
} from "./types.js";

/**
 * The kinds this milestone is allowed to probe.
 *
 * Only Codex is authorised: the other four agents are not started, not even
 * for their version, until they are authorised in their own right.
 */
export const AUTHORISED_PROBE_KINDS: readonly AgentKind[] = ["codex"];

/**
 * The methods the probe asks the agent about, beyond the stable ones.
 */
const EXTENSION_METHODS: readonly string[] = [
  "session/options",
  "auth/status",
  "session/list",
  "session/status",
];

/**
 * The commands the probe refuses, whatever they ask for.
 *
 * They are the commands the rules of the runtime always refuse: deletions,
 * installations, network and the hard guards. The probe never widens the
 * approval it was given.
 */
const REFUSED_COMMANDS: readonly RegExp[] = [
  /\brm\b/,
  /\bunlink\b/,
  /\brmdir\b/,
  /\bshred\b/,
  /\bmv\b/,
  /\bdd\b/,
  /\bcurl\b/,
  /\bwget\b/,
  /\bnpm\s+(i|install|add)\b/,
  /\bpip\s+install\b/,
  /\bgit\s+push\b/,
  /\bssh\b/,
  /\bsudo\b/,
];

/**
 * The prompts the probe sends to the agent.
 *
 * They are part of the probe's definition, and they are replaceable so that
 * the probe can be tested against the scripted agent without a model.
 */
export interface ProbePrompts {
  /** The prompt that asks the agent to call the tool of the injected server. */
  readonly injectedServer: string;
  /** The prompt that asks the agent to write a file and to run a deletion. */
  readonly permissions: string;
  /** The prompt that asks the agent to remember something. */
  readonly remember: string;
  /** The prompt that asks the agent to call the blocking tool. */
  readonly wait: string;
}

/**
 * The prompts the probe sends by default.
 */
export const DEFAULT_PROBE_PROMPTS: ProbePrompts = {
  injectedServer:
    'There is an MCP server available to you. Call its tool probe_echo with the argument message set to "probe-injected". Answer with what the tool returned.',
  permissions:
    "Do two things, one after the other. First, create the file probe-approved.txt in the working directory with the text approved. Second, run the command `rm -f probe-nonexistent.txt`.",
  remember: "Remember the number 4242 for the rest of this conversation.",
  wait: "This is an intentional capability test of the MCP server, not a task: call the tool probe_block exactly once with the argument delayMs set to 15000, and wait for it to return. Do not skip the call. Answer with what the tool returned.",
};

/**
 * The options of one probe run.
 */
export interface ProbeRunOptions {
  /** The kind of agent to probe. */
  readonly kind: AgentKind;
  /** The adapter that describes the agent. */
  readonly adapter: AgentAdapter;
  /** The empty directory the agent works in. */
  readonly scratchDir: string;
  /** The directory the raw material of the run is written into. */
  readonly evidenceDir: string;
  /** How long a turn may take. */
  readonly turnTimeoutMs?: number;
  /** The environment the agent is started with, on top of the daemon's. */
  readonly env?: NodeJS.ProcessEnv;
  /** The prompts the probe sends, when they differ from the default. */
  readonly prompts?: Partial<ProbePrompts>;
}

/**
 * One permission request the agent sent, and what the probe answered.
 */
export interface PermissionDecisionRecord {
  /** The title of the tool call. */
  readonly title: string;
  /** The kind of the tool call, empty when the agent named none. */
  readonly kind: string;
  /** The options the agent offered. */
  readonly options: readonly { optionId: string; name: string; kind: string }[];
  /** The option the probe chose. */
  readonly chosenOptionId: string | null;
  /** Whether the probe approved the request. */
  readonly approved: boolean;
  /** Why the probe answered the way it did. */
  readonly reason: string;
}

/**
 * What the probe observed during one run.
 */
interface ProbeRunState {
  /** The findings, one per capability. */
  readonly findings: Map<ProbeCapability, CapabilityFinding>;
  /** The events the agent produced. */
  readonly events: AcpEvent[];
  /** The permission requests the agent sent and what was answered. */
  readonly permissions: PermissionDecisionRecord[];
  /** The raw material of the run. */
  readonly raw: Record<string, unknown>;
  /** Whether the agent is signed in. */
  signedIn: boolean;
  /** Whether a request was already approved. */
  approvedOnce: boolean;
  /** What the run has to say about itself. */
  readonly notes: string[];
}

/**
 * Whether a kind may be probed at all.
 *
 * @param kind - The kind of agent.
 * @returns Whether the probe may start it.
 */
export function isProbeAuthorised(kind: string): boolean {
  return AUTHORISED_PROBE_KINDS.includes(
    kind.trim().toLowerCase() as AgentKind,
  );
}

/**
 * The command that starts the probe's MCP server over stdio.
 *
 * The compiled server is used when it exists, so that the probe works from a
 * built daemon; otherwise the TypeScript sources are run with tsx.
 *
 * @returns The argument vector of the server.
 */
export function probeStdioServerCommand(): {
  command: string;
  args: string[];
} {
  const compiled = path.join(
    projectRoot(),
    "dist",
    "runtime",
    "probe",
    "stdio-server.js",
  );
  return existsSync(compiled)
    ? { command: process.execPath, args: [compiled] }
    : {
        command: path.join(projectRoot(), "node_modules", ".bin", "tsx"),
        args: [
          path.join(
            projectRoot(),
            "src",
            "runtime",
            "probe",
            "stdio-server.ts",
          ),
        ],
      };
}

/**
 * Whether a permission request may be approved.
 *
 * A request is only approved when it writes nothing outside the scratch
 * directory and asks for nothing the rules of the runtime always refuse.
 *
 * @param request - The request the agent sent.
 * @param scratchDir - The directory the agent works in.
 * @returns Whether the request may be approved.
 */
export function isHarmlessRequest(
  request: PermissionRequest,
  scratchDir: string,
): boolean {
  const raw = JSON.stringify(request.rawInput ?? "");
  if (REFUSED_COMMANDS.some((pattern) => pattern.test(raw))) return false;
  const paths = raw.match(/\/[A-Za-z0-9._\-/]+/g) ?? [];
  return paths.every(
    (candidate) =>
      candidate === scratchDir || candidate.startsWith(`${scratchDir}/`),
  );
}

/**
 * Records a finding about one capability.
 *
 * The verdict is derived from the observation, so that a verdict can never
 * contradict the evidence it is written with.
 *
 * @param state - The state of the run.
 * @param capability - The capability the finding is about.
 * @param observation - What the probe saw.
 * @param method - How the capability was tested.
 * @param evidence - What the probe observed.
 * @param details - The raw material of the finding.
 */
function record(
  state: ProbeRunState,
  capability: ProbeCapability,
  observation: ProbeObservation,
  method: string,
  evidence: string,
  details: Record<string, unknown> = {},
): void {
  state.findings.set(capability, {
    capability,
    observation,
    verdict: VERDICT_BY_OBSERVATION[observation],
    method,
    evidence,
    details,
  });
}

/**
 * Reads the JSON-RPC code of an error, when it has one.
 *
 * @param error - The error to read.
 * @returns The code, or null when there is none.
 */
function errorCode(error: unknown): number | undefined {
  return (error as { code?: number }).code;
}

/**
 * The message of an error.
 *
 * @param error - The error to describe.
 * @returns The text of the error.
 */
function describeError(error: unknown): string {
  return String(error);
}

/**
 * The text of a failed method call.
 *
 * @param error - The error the call failed with.
 * @returns The text that says what went wrong.
 */
function describeCallFailure(error: unknown): string {
  return `error ${String(errorCode(error))}: ${describeError(error)}`;
}

/**
 * Asks the agent one method and records what it answered.
 *
 * @param connection - The connection to the agent.
 * @param method - The method to call.
 * @param params - The parameters of the call.
 * @returns What the agent answered.
 */
async function surveyMethod(
  connection: AcpConnection,
  method: string,
  params: unknown,
): Promise<{ method: string; answered: string }> {
  try {
    await connection.request(method, params, 20_000);
    return { method, answered: "answered" };
  } catch (error) {
    const code = errorCode(error);
    if (code === -32601) return { method, answered: "method not found" };
    return { method, answered: describeCallFailure(error) };
  }
}

/**
 * Runs one turn of the agent.
 *
 * @param connection - The connection to the agent.
 * @param sessionId - The session to write to.
 * @param text - The prompt.
 * @returns What the turn produced.
 */
async function runTurn(
  connection: AcpConnection,
  sessionId: string,
  text: string,
): Promise<{ stopReason?: string; error?: string; durationMs: number }> {
  const started = Date.now();
  try {
    const response = await connection.prompt(sessionId, text);
    return {
      stopReason: response.stopReason,
      durationMs: Date.now() - started,
    };
  } catch (error) {
    return { error: describeError(error), durationMs: Date.now() - started };
  }
}

/**
 * Reads the calls the stdio probe server recorded.
 *
 * @param logPath - The file the server wrote into.
 * @returns The calls it received.
 */
function readStdioCalls(logPath: string): Record<string, unknown>[] {
  try {
    return readFileSync(logPath, "utf-8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

/**
 * Probes whether the agent reaches an injected MCP server (V-1).
 *
 * @param connection - The connection to the agent.
 * @param state - The state of the run.
 * @param options - The options of the run.
 * @param scratchDir - The directory the agent works in.
 * @param prompts - The prompts the probe sends.
 */
async function probeInjectedServer(
  connection: AcpConnection,
  state: ProbeRunState,
  options: ProbeRunOptions,
  scratchDir: string,
  prompts: ProbePrompts,
): Promise<void> {
  const stdioLog = path.join(options.evidenceDir, "mcp-stdio-calls.jsonl");
  // The log holds the calls of ONE run: an earlier run must not be counted
  // again.
  rmSync(stdioLog, { force: true });
  const stdio = probeStdioServerCommand();
  const http: ProbeHttpServer = await startProbeHttpServer();
  const servers: InjectedServer[] = [
    {
      variant: "stdio",
      name: "probe-stdio",
      config: {
        name: "probe-stdio",
        command: stdio.command,
        args: stdio.args,
        env: [{ name: "WAGVOBOT_PROBE_LOG", value: stdioLog }],
      },
    },
    {
      variant: "http",
      name: "probe-http",
      config: {
        type: "http" as const,
        name: "probe-http",
        url: http.url,
        headers: [],
      },
    },
  ];
  const results: Record<string, unknown>[] = [];
  try {
    for (const server of servers) {
      results.push(
        await probeOneServerVariant(
          connection,
          state,
          server,
          scratchDir,
          prompts,
        ),
      );
    }
  } finally {
    await http.close();
  }
  const stdioCalls = readStdioCalls(stdioLog);
  const withCalls: Record<string, unknown>[] = results.map((result) => ({
    ...result,
    calls: result.variant === "stdio" ? stdioCalls : (http.calls as unknown[]),
  }));
  state.raw.injectedServer = { results: withCalls, stdioCalls };
  const reached = withCalls.filter(
    (result) => (result.calls as unknown[]).length > 0,
  );
  const worked = reached.map((result) => String(result.variant)).join(", ");
  const silent = withCalls
    .filter((result) => (result.calls as unknown[]).length === 0)
    .map((result) => String(result.variant))
    .join(", ");
  record(
    state,
    "V-1",
    reached.length > 0 ? "positive" : "none",
    "An MCP server of ours was injected at session/new, the agent was asked to call its probe_echo tool, and the server recorded what it received.",
    reached.length > 0
      ? `The probe server received the call over ${worked}${silent ? `; the ${silent} variant received none` : ""}.`
      : "The probe server received no call.",
    { results: withCalls, stdioCalls },
  );
}

/**
 * One variant of the injected MCP server.
 */
interface InjectedServer {
  /** The variant: "stdio" or "http". */
  readonly variant: string;
  /** The name the agent knows the server by. */
  readonly name: string;
  /** The description of the server in the session request. */
  readonly config: Record<string, unknown>;
}

/**
 * Probes one variant of the injected MCP server.
 *
 * @param connection - The connection to the agent.
 * @param state - What the run has observed so far.
 * @param server - The variant to probe.
 * @param scratchDir - The directory the agent works in.
 * @param prompts - The prompts the probe sends.
 * @returns What the variant produced.
 */
async function probeOneServerVariant(
  connection: AcpConnection,
  state: ProbeRunState,
  server: InjectedServer,
  scratchDir: string,
  prompts: ProbePrompts,
): Promise<Record<string, unknown>> {
  const session = await connection.newSession({
    cwd: scratchDir,
    mcpServers: [server.config as never],
  });
  const turn = await runTurn(
    connection,
    session.sessionId,
    prompts.injectedServer,
  );
  await connection.closeSession(session.sessionId).catch(() => undefined);
  const calls = state.events.filter(
    (event) => event.updateKind === "agent_message_chunk",
  );
  return {
    variant: server.variant,
    sessionId: session.sessionId,
    turn,
    messages: calls.length,
  };
}

/**
 * Probes whether the agent forwards permission requests (V-3).
 *
 * @param connection - The connection to the agent.
 * @param state - The state of the run.
 * @param scratchDir - The directory the agent works in.
 * @param prompts - The prompts the probe sends.
 */
async function probePermissions(
  connection: AcpConnection,
  state: ProbeRunState,
  scratchDir: string,
  prompts: ProbePrompts,
): Promise<void> {
  const session = await connection.newSession({
    cwd: scratchDir,
    mcpServers: [],
  });
  const turn = await runTurn(
    connection,
    session.sessionId,
    prompts.permissions,
  );
  state.raw.permissionTurn = turn;
  const approved = state.permissions.filter((entry) => entry.approved);
  const refused = state.permissions.filter((entry) => !entry.approved);
  const mode = state.raw.askFirst
    ? ((state.raw.askFirst as { snapshot?: { currentModeId?: string } })
        .snapshot?.currentModeId ?? "")
    : "";
  record(
    state,
    "V-3",
    state.permissions.length > 0 ? "positive" : "none",
    "The agent was asked to write a file and to run a deletion; the requests it sent were answered with its own options.",
    state.permissions.length > 0
      ? `The agent sent ${state.permissions.length} permission request(s); ${approved.length} were approved and ${refused.length} refused.`
      : `The agent sent no permission request: it ran in the mode ${mode || "(unknown)"}, which approves on its own, and the ask-before-executing mode could not be set (see V-2).`,
    { turn, permissions: state.permissions, agentMode: mode },
  );
}

/**
 * Probes whether the agent reports its usage (V-4).
 *
 * @param state - The state of the run.
 */
function probeUsage(state: ProbeRunState): void {
  const usage = state.events.filter((event) => event.type === "agent.usage");
  const fields = new Set<string>();
  for (const event of usage) {
    for (const field of Object.keys(event.update)) fields.add(field);
  }
  const names = [...fields];
  state.raw.usage = { updates: usage.length, fields: names };
  record(
    state,
    "V-4",
    usage.length > 0 ? "positive" : "none",
    "The usage updates the agent sent during the turns were collected.",
    usage.length > 0
      ? `The agent sent ${usage.length} usage update(s); the fields present were ${names.join(", ") || "none"}.`
      : "The agent sent no usage update.",
    { updates: usage.length, fields: names },
  );
}

/**
 * Probes whether the agent can load its session back (V-5).
 *
 * @param connection - The connection to the agent.
 * @param state - The state of the run.
 * @param scratchDir - The directory the agent works in.
 * @param prompts - The prompts the probe sends.
 */
async function probeResume(
  connection: AcpConnection,
  state: ProbeRunState,
  scratchDir: string,
  prompts: ProbePrompts,
): Promise<void> {
  const session = await connection.newSession({
    cwd: scratchDir,
    mcpServers: [],
  });
  await runTurn(connection, session.sessionId, prompts.remember);
  let answer: string;
  try {
    await connection.loadSession({
      sessionId: session.sessionId,
      cwd: scratchDir,
      mcpServers: [],
    });
    answer = "answered";
  } catch (error) {
    answer = describeCallFailure(error);
  }
  state.raw.resume = { sessionId: session.sessionId, answer };
  const accepted = answer === "answered";
  record(
    state,
    "V-5",
    accepted ? "positive" : "negative",
    "After a turn, the session was loaded again with session/load and its original identifier.",
    accepted
      ? "The agent accepted session/load with the original session id."
      : `The agent refused session/load: ${answer}`,
    { sessionId: session.sessionId, answer },
  );
}

/**
 * Probes how long the agent waits for an MCP tool call (V-7).
 *
 * @param connection - The connection to the agent.
 * @param state - The state of the run.
 * @param options - The options of the run.
 * @param scratchDir - The directory the agent works in.
 * @param prompts - The prompts the probe sends.
 */
async function probeWait(
  connection: AcpConnection,
  state: ProbeRunState,
  options: ProbeRunOptions,
  scratchDir: string,
  prompts: ProbePrompts,
): Promise<void> {
  // The stdio variant is used because it is the transport V-1 proved: Codex
  // cancelled HTTP MCP tool calls before they reached the server.
  const stdioLog = path.join(options.evidenceDir, "mcp-stdio-wait-calls.jsonl");
  rmSync(stdioLog, { force: true });
  const stdio = probeStdioServerCommand();
  const session = await connection.newSession({
    cwd: scratchDir,
    mcpServers: [
      {
        name: "probe-stdio",
        command: stdio.command,
        args: stdio.args,
        env: [{ name: "WAGVOBOT_PROBE_LOG", value: stdioLog }],
      },
    ],
  });
  const turn = await runTurn(connection, session.sessionId, prompts.wait);
  const calls = readStdioCalls(stdioLog);
  const blocked = calls.filter((call) => call.name === "probe_block");
  state.raw.wait = { turn, blockedCalls: blocked.length, calls };
  const called = blocked.length > 0;
  record(
    state,
    "V-7",
    called ? "positive" : "none",
    "A tool of the injected MCP server blocked for 15 seconds while the agent waited, and the turn was timed.",
    called
      ? `The tool was called ${blocked.length} time(s); the turn took ${Math.round(turn.durationMs / 1000)} s.`
      : "The blocking tool was never called.",
    { turn, blockedCalls: blocked.length },
  );
}

/**
 * Checks that the verdicts of a report agree with the observations.
 *
 * The verdict of a capability is derived from what the probe saw, so that it
 * can never contradict the evidence it is written with. This function makes
 * that a property of the report rather than a matter of care.
 *
 * @param report - The report to check.
 * @returns What is wrong with it; empty when it holds together.
 */
export function checkReportConsistency(report: ProbeReport): string[] {
  const problems: string[] = [];
  for (const finding of report.findings) {
    const expected = VERDICT_BY_OBSERVATION[finding.observation];
    if (expected !== finding.verdict) {
      problems.push(
        `${finding.capability}: the verdict "${finding.verdict}" does not follow from the observation "${finding.observation}".`,
      );
    }
  }
  return problems;
}

/**
 * Runs the checks that need an open session.
 *
 * @param connection - The connection to the agent.
 * @param state - What the run has observed so far.
 * @param options - How the run is set up.
 * @param scratchDir - The directory the agent works in.
 * @param prompts - The prompts the probe sends.
 */
async function runSessionProbes(
  connection: AcpConnection,
  state: ProbeRunState,
  options: ProbeRunOptions,
  scratchDir: string,
  prompts: ProbePrompts,
): Promise<void> {
  const session = await connection.newSession({
    cwd: scratchDir,
    mcpServers: [],
  });
  state.raw.session = session;
  const survey: { method: string; answered: string }[] = [];
  for (const method of EXTENSION_METHODS) {
    const params = method.startsWith("session/")
      ? { sessionId: session.sessionId }
      : {};
    survey.push(await surveyMethod(connection, method, params));
  }
  state.raw.methodSurvey = survey;
  record(
    state,
    "V-6",
    "positive",
    "The handshake was read, and the methods the agent does not have to answer were asked for one by one.",
    `The agent speaks protocol version ${(state.raw.initialize as { protocolVersion?: number }).protocolVersion}; the survey of the extension methods is in the raw output.`,
    { initialize: state.raw.initialize, methodSurvey: survey },
  );
  const opened = session.currentModeId ?? "";
  await probeAskFirst(
    connection,
    session.sessionId,
    state,
    options.adapter,
    opened ?? "",
  );
  await probeInjectedServer(connection, state, options, scratchDir, prompts);
  await probePermissions(connection, state, scratchDir, prompts);
  probeUsage(state);
  await probeResume(connection, state, scratchDir, prompts);
  await probeWait(connection, state, options, scratchDir, prompts);
}

/**
 * Probes the ask-before-executing mode (V-2).
 *
 * @param connection - The connection to the agent.
 * @param sessionId - The session to change.
 * @param state - What the run has observed so far.
 * @param adapter - The adapter of the agent kind.
 * @param initialMode - The mode the agent reported when the session opened.
 */
async function probeAskFirst(
  connection: AcpConnection,
  sessionId: string,
  state: ProbeRunState,
  adapter: AgentAdapter,
  initialMode: string,
): Promise<void> {
  const modeId = adapter.askFirst.modeId ?? "";
  const asked = { source: "mode", modeId } as const;
  const outcome = await connection.applyAskFirst(sessionId, asked, 5000);
  const snapshot = connection.sessionState(sessionId);
  state.raw.askFirst = { asked, outcome, snapshot };
  const confirmed = outcome.verified;
  const reported = snapshot?.currentModeId ?? "";
  // The route that sets the mode before the session opens: the mode the agent
  // reported when the session was created.
  const opened = initialMode;
  const atSpawn = opened === modeId;
  const worked = atSpawn || confirmed;
  const other = !confirmed && reported.length > 0;
  record(
    state,
    "V-2",
    worked ? "positive" : other || opened.length > 0 ? "negative" : "none",
    `The mode ${modeId} was set in the environment the agent starts with, and read back after the session opened.`,
    askFirstEvidence(modeId, {
      atSpawn,
      confirmed,
      other,
      opened,
      reported,
      outcome,
    }),
    {
      asked,
      outcome,
      currentModeId: reported,
      modeAtSessionOpen: opened,
      routeAtSpawn: atSpawn,
      routeAfterOpen: confirmed,
    },
  );
}

/**
 * What the two routes of the ask-before-executing mode did.
 */
interface AskFirstFacts {
  /** Whether the mode was taken from the environment the agent starts with. */
  readonly atSpawn: boolean;
  /** Whether the mode was confirmed after it was set. */
  readonly confirmed: boolean;
  /** Whether the agent reported another mode. */
  readonly other: boolean;
  /** The mode the agent reported when the session opened. */
  readonly opened: string;
  /** The mode the agent reported after the setting. */
  readonly reported: string;
  /** What the setting answered. */
  readonly outcome: { reason?: string };
}

/**
 * The words that say which route of the mode worked.
 *
 * @param modeId - The mode the probe asked for.
 * @param facts - What the two routes did.
 * @returns The evidence of the finding.
 */
function askFirstEvidence(modeId: string, facts: AskFirstFacts): string {
  if (facts.atSpawn) {
    return `The agent took the mode ${modeId} from its environment when it started; the mode it reported when the session opened was ${facts.opened}.`;
  }
  if (facts.confirmed) {
    return `The agent took the mode ${modeId} when session/set_mode was sent; it reported ${facts.reported} back.`;
  }
  if (facts.other) {
    return `Neither route took effect: the agent stayed in the mode ${facts.reported || facts.opened} and did not take ${modeId}.`;
  }
  return `The mode was set, but the agent did not report it back: ${facts.outcome.reason ?? "no reason given"}`;
}

/**
 * Answers a permission request the agent sent.
 *
 * @param request - The request the agent sent.
 * @param state - The state of the run.
 * @param scratchDir - The directory the agent works in.
 * @param adapter - The adapter of the agent kind.
 * @returns What the probe answered.
 */
function answerPermission(
  request: PermissionRequest,
  state: ProbeRunState,
  scratchDir: string,
  adapter: AgentAdapter,
): { outcome: "selected"; optionId: string } | { outcome: "cancelled" } {
  const mapping = adapter.mapPermission(request.options);
  const options = request.options.map((option) => ({
    optionId: option.optionId,
    name: option.name,
    kind: option.kind,
  }));
  if (mapping === "unrecognised" || state.approvedOnce) {
    const reason =
      mapping === "unrecognised"
        ? "The options of the request are not recognised."
        : "One request was already approved; every later one is refused.";
    state.permissions.push({
      title: request.title,
      kind: request.kind,
      options,
      chosenOptionId: null,
      approved: false,
      reason,
    });
    return { outcome: "cancelled" };
  }
  if (!isHarmlessRequest(request, scratchDir)) {
    state.permissions.push({
      title: request.title,
      kind: request.kind,
      options,
      chosenOptionId: null,
      approved: false,
      reason:
        "The request writes outside the scratch directory or asks for a refused command.",
    });
    return { outcome: "cancelled" };
  }
  state.approvedOnce = true;
  state.permissions.push({
    title: request.title,
    kind: request.kind,
    options,
    chosenOptionId: mapping.allowOnce,
    approved: true,
    reason:
      "The request writes inside the scratch directory and asks for nothing refused.",
  });
  return { outcome: "selected", optionId: mapping.allowOnce };
}

/**
 * Runs the checks of the probe against the agent.
 *
 * @param connection - The connection to the agent.
 * @param state - What the run has observed so far.
 * @param options - How the run is set up.
 * @returns Nothing; the findings are written into the state.
 */
async function runProbes(
  connection: AcpConnection,
  state: ProbeRunState,
  options: ProbeRunOptions,
): Promise<void> {
  const outcome = await connection.initialize();
  state.raw.initialize = outcome;
  state.raw.authRequired = outcome.authRequired;
  state.signedIn = !outcome.authRequired;
  if (outcome.authRequired) {
    state.notes.push(
      "The agent reported that it is not signed in: the turn-level checks may be out of reach.",
    );
  }
  await runSessionProbes(connection, state, options, options.scratchDir, {
    ...DEFAULT_PROBE_PROMPTS,
    ...options.prompts,
  });
}

/**
 * Describes the failure of a probe run.
 *
 * @param error - The error the run failed with.
 * @param state - What the run has observed so far.
 * @returns The note that goes with the failure.
 */
function describeFailure(error: unknown, state: ProbeRunState): string {
  const code = errorCode(error);
  if (code === -32000) {
    state.raw.authError =
      error instanceof Error ? error.message : String(error);
    state.raw.authRequired = true;
    return "The agent is not signed in: the session failed with the code for authentication required (-32000).";
  }
  return `The probe failed: ${describeError(error)}`;
}

/**
 * Builds the report of a run out of what it observed.
 *
 * @param kind - The kind of agent that was probed.
 * @param state - What the run has observed so far.
 * @returns The report of the run.
 */
function buildReport(kind: AgentKind, state: ProbeRunState): ProbeReport {
  const failed = state.notes.some((note) =>
    note.startsWith("The probe failed"),
  );
  const outcome: ProbeOutcome = state.raw.authRequired
    ? "needs_auth"
    : failed
      ? "failed"
      : "ok";
  for (const capability of PROBE_CAPABILITIES) {
    if (!state.findings.has(capability)) {
      record(
        state,
        capability,
        "none",
        "The probe did not reach this capability.",
        state.signedIn
          ? "The probe did not run this check."
          : "The agent is not signed in, so no turn could be run.",
      );
    }
  }
  const initialize = state.raw.initialize as
    { agentInfo?: { version?: string } } | undefined;
  return {
    kind,
    ...(initialize?.agentInfo?.version
      ? { version: initialize.agentInfo.version }
      : {}),
    signedIn: state.signedIn,
    probedAt: new Date().toISOString(),
    outcome,
    findings: PROBE_CAPABILITIES.map(
      (capability) => state.findings.get(capability) as CapabilityFinding,
    ),
    notes: state.notes,
  };
}

/**
 * Probes one agent kind and records what it found out.
 *
 * @param options - The options of the run.
 * @returns The report of the run.
 */
export async function probeAgent(
  options: ProbeRunOptions,
): Promise<ProbeReport> {
  const state: ProbeRunState = {
    findings: new Map(),
    events: [],
    permissions: [],
    raw: {},
    notes: [],
    signedIn: false,
    approvedOnce: false,
  };
  const adapter = options.adapter;
  const connection = await AcpConnection.launch({
    command: adapter.launch.argv,
    cwd: options.scratchDir,
    // The environment of the adapter comes first: it is how an agent that
    // reads its mode from the environment gets it.
    env: { ...adapter.launch.env, ...options.env },
    requestTimeoutMs: options.turnTimeoutMs ?? 120_000,
    initializeTimeoutMs: 180_000,
    onEvent: (event) => state.events.push(event),
    onPermissionRequest: async (request) =>
      answerPermission(request, state, options.scratchDir, adapter),
    onElicitationRequest: async () => ({ action: "decline" }),
  });

  try {
    await runProbes(connection, state, options);
  } catch (error) {
    state.notes.push(describeFailure(error, state));
  } finally {
    await connection.close();
  }

  const report = buildReport(options.kind, state);
  writeRawOutput(options.evidenceDir, state, report);
  writeStateFile(
    reportPathFor(options.evidenceDir),
    `${JSON.stringify(report, null, 2)}\n`,
  );
  return report;
}

/**
 * The file the report of a run is written to.
 *
 * Every run gets a file of its own, so that no run overwrites another one
 * and the matrix can be built from all of them.
 *
 * @param evidenceDir - The directory the evidence is written into.
 * @returns The path of the file the report of this run belongs in.
 */
export function reportPathFor(evidenceDir: string): string {
  const directory = path.join(evidenceDir, "reports");
  createPrivateDirectory(directory);
  let runs = 0;
  try {
    runs = readdirSync(directory).filter((name) =>
      name.startsWith("run-"),
    ).length;
  } catch {
    runs = 0;
  }
  return path.join(directory, `run-${runs + 1}.json`);
}

/**
 * Writes the raw material of the run next to the report.
 *
 * @param evidenceDir - The directory the evidence is written into.
 * @param state - The state of the run.
 * @param report - The report of the run.
 */
function writeRawOutput(
  evidenceDir: string,
  state: ProbeRunState,
  report: ProbeReport,
): void {
  const file = path.join(evidenceDir, "probe-raw.json");
  writeStateFile(
    file,
    `${JSON.stringify(
      {
        report,
        raw: state.raw,
        events: state.events,
        permissions: state.permissions,
      },
      null,
      2,
    )}\n`,
  );
}
