/**
 * The harness of the scenarios (design S-1, A-43).
 *
 * A scenario is one scripted driver, a time-ordered series of inputs and
 * assertions about tool results and the event sequence. The harness builds
 * the parts: a resident state whose agents run through
 * {@link createScriptedDriver}, the MCP server the host talks to and the MCP
 * server the agents of `/agent` talk to, each connected over the SDK's
 * in-memory transport. No HTTP server, no stdio bridge and no child process
 * take part.
 *
 * The harness also normalises the event log for assertions: the timestamp,
 * the process id and the machine paths are removed, so that a scenario pins
 * the type, the agent and the content of an event and nothing that changes
 * between runs.
 *
 * @file The harness of the scenarios.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { matchPermissionOptions } from "../../runtime/acp/adapter.js";
import type { EventRecord } from "../../runtime/events.js";
import { recoverState, type RecoveryReport } from "../../runtime/recovery.js";
import type { Session } from "../../runtime/session.js";
import { createRuntimeState, type RuntimeState } from "../../runtime/state.js";
import type { Clock } from "../../runtime/ports/clock.js";
import type { RandomSource } from "../../runtime/ports/random.js";
import {
  createScriptedDriver,
  type ScriptedDriver,
  type ScriptedDriverOptions,
} from "../../runtime/testing/scripted-driver.js";
import type { AgentAdapter, Limits } from "../../runtime/types.js";
import { createAgentMcpServer } from "../agent-server.js";
import { createHostServer } from "../host-server.js";

/** The kind of agent every scenario runs. */
export const SCENARIO_KIND = "codex";

/**
 * What a scenario needs to start.
 */
export interface ScenarioOptions {
  /** The configuration directory the runtime keeps its state in. */
  readonly configDir: string;
  /** The working directory of the session. */
  readonly workspace: string;
  /** How the scripted agents behave, in start order. */
  readonly driver?: ScriptedDriverOptions;
  /** The configuration file, written before the state is built. */
  readonly config?: unknown;
  /** The limits the session starts with. */
  readonly limits?: Partial<Limits>;
  /** The title of the session. */
  readonly title?: string;
  /** The clock the scenario runs on; the system clock when it is absent. */
  readonly clock?: Clock;
  /** The source of the random identifiers, when the scenario fixes one. */
  readonly random?: RandomSource;
}

/**
 * One answer of an MCP tool, in the shape a scenario asserts.
 */
export interface ToolAnswer {
  /** The structured answer, or an empty object when there is none. */
  readonly structured: Record<string, unknown>;
  /** The text fallback of the answer. */
  readonly text: string;
  /** Whether the tool answered with an error. */
  readonly isError: boolean;
}

/**
 * One event of the log, with everything that changes between runs removed.
 */
export interface ScenarioEvent {
  /** The type of the event. */
  readonly type: string;
  /** The agent the event is about, when it is about one. */
  readonly agent: string | undefined;
  /** What the event carries, normalised. */
  readonly data: Record<string, unknown>;
}

/** The keys that carry a time or a process id, which no scenario pins. */
const VOLATILE_KEYS: ReadonlySet<string> = new Set([
  "ts",
  "pid",
  "pgid",
  "at",
  "time",
  "createdAt",
  "updatedAt",
  "startedAt",
  "lastActivityAt",
]);

/**
 * The adapter of the scripted agent, in the place of a real one.
 *
 * The launch command is never used: the scripted driver answers the start
 * with an in-process connection. It is present because the runtime records
 * the adapter it started, and because the ask-first setting of the adapter
 * decides whether the root may be created without a confirmation.
 *
 * @returns The adapter that stands in for a real agent.
 */
export function scriptedAdapter(): AgentAdapter {
  return {
    kind: SCENARIO_KIND,
    title: "Scripted Agent",
    launch: { argv: ["scripted-agent"] },
    askFirst: { source: "launch_env", modeId: "default" },
    mapPermission: matchPermissionOptions,
    shutdown: { eofGraceMs: 100, termGraceMs: 100, killGraceMs: 100 },
    isInstalled: () => true,
  };
}

/**
 * The answer of an MCP tool in the shape a scenario asserts.
 *
 * @param answer - What the MCP client answered.
 * @returns The structured answer, the text and the error flag.
 */
function toolAnswer(
  answer: Awaited<ReturnType<Client["callTool"]>>,
): ToolAnswer {
  const text = answer.content
    .map((block) =>
      typeof block === "object" &&
      block !== null &&
      "text" in block &&
      typeof (block as { text: unknown }).text === "string"
        ? (block as { text: string }).text
        : "",
    )
    .join("\n");
  const structured =
    typeof answer.structuredContent === "object" &&
    answer.structuredContent !== null
      ? (answer.structuredContent as Record<string, unknown>)
      : {};
  return { structured, text, isError: answer.isError === true };
}

/**
 * A client or a server, as far as closing it is concerned.
 */
interface Closeable {
  /** Closes the client or the server. */
  close(): Promise<void>;
}

/**
 * Closes a client or a server that may already be closed.
 *
 * @param closeable - The client or server to close.
 */
async function closeQuietly(closeable: Closeable): Promise<void> {
  try {
    await closeable.close();
  } catch {
    // A client or server that is already gone has nothing left to close.
  }
}

/**
 * Replaces the machine paths a scenario knows with readable placeholders.
 *
 * @param value - The value to normalise.
 * @param replacements - The path and the placeholder, longest path first.
 * @returns The value with the placeholders in place and the volatile keys gone.
 */
function normalise(
  value: unknown,
  replacements: readonly (readonly [string, string])[],
): unknown {
  if (typeof value === "string") {
    return replacements.reduce(
      (text, [from, to]) => text.split(from).join(to),
      value,
    );
  }
  if (Array.isArray(value)) {
    return value.map((entry) => normalise(entry, replacements));
  }
  if (typeof value !== "object" || value === null) return value;
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (VOLATILE_KEYS.has(key)) continue;
    result[key] = normalise(entry, replacements);
  }
  return result;
}

/**
 * One scenario: the state, the driver, the two MCP servers and the session.
 */
export class Scenario {
  /** The resident state of the runtime. */
  state: RuntimeState;
  /** The session the scenario drives. */
  session!: Session;
  /** The driver behind the agents of the state. */
  driver: ScriptedDriver;
  /** The directory the runtime keeps its state in. */
  readonly configDir: string;
  /** The working directory of the session. */
  readonly workspace: string;
  /** What the scenario was started with. */
  readonly options: ScenarioOptions;
  /** The MCP client of the host. */
  #host!: Client;
  /** The MCP servers that were built, so that they can be closed. */
  readonly #servers: McpServer[] = [];
  /** The MCP clients of the agents, by their canonical path. */
  readonly #agents = new Map<string, Client>();

  /**
   * Builds the harness around a configuration directory and a workspace.
   *
   * @param options - What the scenario needs to start.
   */
  private constructor(options: ScenarioOptions) {
    this.options = options;
    this.configDir = options.configDir;
    this.workspace = options.workspace;
    mkdirSync(this.configDir, { recursive: true });
    if (options.config !== undefined) {
      writeFileSync(
        path.join(this.configDir, "config.json"),
        JSON.stringify(options.config),
      );
    }
    this.driver = createScriptedDriver(options.driver ?? {});
    this.state = this.#buildState();
  }

  /**
   * Starts a scenario.
   *
   * @param options - What the scenario needs to start.
   * @returns The harness, with the host server connected.
   */
  static async start(options: ScenarioOptions): Promise<Scenario> {
    const scenario = new Scenario(options);
    await scenario.#connectHost();
    return scenario;
  }

  /**
   * Builds a state with the scripted driver behind its agents.
   *
   * @returns The state the scenario drives.
   */
  #buildState(): RuntimeState {
    const state = createRuntimeState({
      configDir: this.configDir,
      withAgents: true,
      driverFactory: this.driver.factory,
      ...(this.options.clock ? { clock: this.options.clock } : {}),
      ...(this.options.random ? { random: this.options.random } : {}),
    });
    state.registry.addCustom(SCENARIO_KIND, scriptedAdapter());
    return state;
  }

  /**
   * Connects the MCP client of the host to the host server.
   */
  async #connectHost(): Promise<void> {
    const server = createHostServer(this.state);
    this.#servers.push(server);
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    this.#host = new Client({ name: "scenario-host", version: "1.0.0" });
    await this.#host.connect(clientTransport);
  }

  /**
   * Creates the session through the host `session_create` tool.
   *
   * @returns The answer of the tool.
   * @throws Error when the tool created no session.
   */
  async open(): Promise<ToolAnswer> {
    const answer = await this.hostCall("session_create", {
      agent_kind: SCENARIO_KIND,
      workspace: this.workspace,
      ...(this.options.limits ? { limits: this.options.limits } : {}),
      ...(this.options.title ? { title: this.options.title } : {}),
    });
    const metadata = answer.structured.session as { id?: unknown } | undefined;
    const id = typeof metadata?.id === "string" ? metadata.id : undefined;
    const session = id ? this.state.sessions.get(id) : null;
    if (!session) {
      throw new Error(`The session was not created: ${answer.text}`);
    }
    this.session = session;
    return answer;
  }

  /**
   * Calls one of the host tools.
   *
   * @param tool - The name of the tool.
   * @param args - The arguments of the call.
   * @returns The answer of the tool.
   */
  async hostCall(
    tool: string,
    args: Record<string, unknown> = {},
  ): Promise<ToolAnswer> {
    const answer = await this.#host.callTool({ name: tool, arguments: args });
    return toolAnswer(answer);
  }

  /**
   * The MCP client that acts as one agent of the tree.
   *
   * The token is issued for the same session and path the runtime issued one
   * for; the identity comes from the token, so the calls are the calls of
   * that agent.
   *
   * @param agentPath - The canonical path of the agent.
   * @returns The client of the agent.
   */
  async clientFor(agentPath: string): Promise<Client> {
    const known = this.#agents.get(agentPath);
    if (known) return known;
    const token = this.state.tokens.issue(this.session.id, agentPath);
    const server = createAgentMcpServer(
      { state: this.state, tokens: this.state.tokens },
      token,
    );
    this.#servers.push(server);
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({
      name: `scenario-agent-${agentPath}`,
      version: "1.0.0",
    });
    await client.connect(clientTransport);
    this.#agents.set(agentPath, client);
    return client;
  }

  /**
   * Calls one collaboration tool as one agent of the tree.
   *
   * @param agentPath - The canonical path of the agent.
   * @param tool - The name of the tool.
   * @param args - The arguments of the call.
   * @returns The answer of the tool.
   */
  async call(
    agentPath: string,
    tool: string,
    args: Record<string, unknown> = {},
  ): Promise<ToolAnswer> {
    const client = await this.clientFor(agentPath);
    const answer = await client.callTool({ name: tool, arguments: args });
    return toolAnswer(answer);
  }

  /**
   * The event log of the session, normalised for assertions.
   *
   * @returns The events, without times, process ids or machine paths.
   */
  events(): readonly ScenarioEvent[] {
    const replacements: (readonly [string, string])[] = [
      [this.session.id, "<session>"],
      [this.configDir, "<config>"],
      [this.workspace, "<workspace>"],
    ].sort((left, right) => right[0].length - left[0].length) as [
      string,
      string,
    ][];
    return this.session.log.readAll().map((event: EventRecord) => ({
      type: event.type,
      agent: event.agent,
      data: normalise(event.data, replacements) as Record<string, unknown>,
    }));
  }

  /**
   * The types of the events, in order.
   *
   * @param agentPath - The agent to look at; every agent when it is absent.
   * @returns The event types.
   */
  types(agentPath?: string): readonly string[] {
    return this.events()
      .filter((event) => agentPath === undefined || event.agent === agentPath)
      .map((event) => event.type);
  }

  /**
   * Stops the daemon and starts it again on the same configuration directory.
   *
   * The restart is what proves that the tree, the usage and the unread mail
   * survive: the first state is stopped, a second one is built and
   * `recoverState` folds the event log back into it.
   *
   * @returns What the recovery reported.
   */
  async restart(): Promise<RecoveryReport> {
    const id = this.session.id;
    await this.state.sessions.shutdownAll({ timeoutMs: 2000 });
    await this.#closeClients();
    this.driver = createScriptedDriver(this.options.driver ?? {});
    this.state = this.#buildState();
    const report = recoverState(this.state);
    await this.#connectHost();
    const session = this.state.sessions.get(id);
    if (!session) throw new Error("The session did not survive the restart.");
    this.session = session;
    return report;
  }

  /**
   * Closes every client the scenario holds.
   */
  async #closeClients(): Promise<void> {
    for (const client of this.#agents.values()) {
      await closeQuietly(client);
    }
    this.#agents.clear();
    await closeQuietly(this.#host);
    for (const server of this.#servers.splice(0)) {
      await closeQuietly(server);
    }
  }

  /**
   * Stops every agent and closes every client.
   */
  async close(): Promise<void> {
    await this.state.sessions.shutdownAll({ timeoutMs: 2000 });
    await this.driver.stopAll();
    await this.#closeClients();
  }
}
