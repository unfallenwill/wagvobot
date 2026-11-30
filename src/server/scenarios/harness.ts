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
import type { BoardViewState } from "../../runtime/board.js";
import type { DecisionsView } from "../../runtime/decisions.js";
import type { UsageViewState } from "../../runtime/limits.js";
import type { MailboxViewState } from "../../runtime/mailbox.js";
import { reduce, type KernelState } from "../../runtime/kernel/reduce.js";
import type { TreeViewState } from "../../runtime/tree.js";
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
import { DEFAULT_PROFILE_NAME } from "../../runtime/profile.js";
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
  /**
   * A profile to write into the configuration directory's `profiles/`.
   *
   * The scenario writes it before the state is built, so the state loads it
   * exactly the way a regular run loads a profile from its configuration
   * directory (S-8).
   */
  readonly profile?: unknown;
  /** The name of the profile; `default` when the scenario names none. */
  readonly profileName?: string;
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
 * Sorts values by a text key.
 *
 * @template T - The kind of value to sort.
 * @param values - The values to sort.
 * @param key - The key to sort by.
 * @returns The sorted copy.
 */
function sortedBy<T>(values: Iterable<T>, key: (value: T) => string): T[] {
  return [...values].sort((left, right) => key(left).localeCompare(key(right)));
}

/**
 * A canonical form of a value, with the keys of every object sorted.
 *
 * Two projections that hold the same state produce the same text whether or
 * not their fields were inserted in the same order.
 *
 * @param value - The value to canonicalise.
 * @returns The canonical value.
 */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value !== "object" || value === null) return value;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    result[key] = canonical((value as Record<string, unknown>)[key]);
  }
  return result;
}

/**
 * Every agent node and worktree, with the creation times left out.
 *
 * @param state - The tree the runtime holds.
 * @returns The comparable tree, without creation times.
 */
function treeView(state: TreeViewState): unknown {
  return {
    nodes: sortedBy(state.nodes.values(), (node) => node.path).map((node) => ({
      path: node.path,
      name: node.name,
      parent: node.parent,
      kind: node.kind,
      status: node.status,
      depth: node.depth,
      children: [...node.children],
      ...(node.worktree === undefined
        ? {}
        : { worktree: { ...node.worktree } }),
    })),
    worktrees: sortedBy(state.worktrees, (tree) => tree.path).map((tree) => ({
      branch: tree.branch,
      path: tree.path,
    })),
  };
}

/**
 * Every channel, post, thread and subscription.
 *
 * @param state - The board the runtime holds.
 * @returns The comparable board.
 */
function boardView(state: BoardViewState): unknown {
  return {
    counter: state.counter,
    channels: sortedBy(state.channels.values(), (channel) => channel.name).map(
      (channel) => channel.name,
    ),
    posts: sortedBy(state.posts.values(), (post) =>
      String(post.id).padStart(20, "0"),
    ).map((post) => ({
      id: post.id,
      channel: post.channel,
      thread: post.thread,
      author: post.author,
      body: post.body,
      mentions: [...post.mentions],
      ...(post.system === true ? { system: true } : {}),
      ...(post.sourceSeq === undefined ? {} : { sourceSeq: post.sourceSeq }),
    })),
    threads: sortedBy(state.threads.values(), (thread) =>
      String(thread.root).padStart(20, "0"),
    ).map((thread) => ({ root: thread.root, posts: [...thread.posts] })),
    subscriptions: sortedBy(
      state.subscriptions.entries(),
      ([path]) => path,
    ).map(([path, subscription]) => ({
      path,
      channels: [...subscription.channels].sort(),
      threads: [...subscription.threads].sort((a, b) => a - b),
    })),
  };
}

/**
 * The limits, the usage and the active time at a moment.
 *
 * @param state - The accounting the runtime holds.
 * @param now - The moment the active time is measured to.
 * @returns The comparable accounting.
 */
function usageView(state: UsageViewState, now: number): unknown {
  const active =
    state.running.size === 0 || state.waiting.size > 0
      ? state.activeTimeMs
      : state.runningSince === null
        ? state.activeTimeMs
        : state.activeTimeMs + (now - state.runningSince);
  return {
    limits: { ...state.limits },
    running: [...state.running].sort(),
    waiting: [...state.waiting].sort(),
    activeTimeMs: active,
    usage: sortedBy(state.usage.entries(), ([path]) => path).map(
      ([path, usage]) => ({
        path,
        tokens: usage.tokens,
        cost: usage.cost,
        reported: usage.reported,
        ...(state.contexts.get(path) === undefined
          ? {}
          : { context: { ...(state.contexts.get(path) as object) } }),
      }),
    ),
  };
}

/**
 * The mail each agent still holds.
 *
 * @param state - The mailboxes the runtime holds.
 * @returns The comparable mailboxes.
 */
function mailboxesView(state: ReadonlyMap<string, MailboxViewState>): unknown {
  return sortedBy(state.entries(), ([path]) => path)
    .filter(([, mailbox]) => mailbox.counter > 0 || mailbox.unread.length > 0)
    .map(([path, mailbox]) => ({
      path,
      counter: mailbox.counter,
      unread: mailbox.unread.map((item) => ({
        id: item.id,
        kind: item.kind,
        payload: item.payload,
        atBoundary: item.atBoundary,
        wakes: item.wakes,
        read: item.read,
      })),
    }));
}

/**
 * The decisions that still wait for the user.
 *
 * @param state - The queue.
 * @returns The comparable queue.
 */
function pendingView(state: DecisionsView): unknown {
  return sortedBy(state.items.values(), (item) =>
    String(item.id).padStart(20, "0"),
  ).map((item) => {
    const { at: _at, ...rest } = item as unknown as Record<string, unknown> & {
      at: string;
    };
    void _at;
    return rest;
  });
}

/**
 * The fields of the metadata the invariant compares.
 */
interface MetadataViewState {
  /** The state of the session. */
  readonly state: string;
  /** The title the user gave it. */
  readonly title: string;
  /** The kind of agent the session runs. */
  readonly agentKind: string;
  /** The working directory of the session. */
  readonly workspace: string;
  /** Whether the working directory is a git repository. */
  readonly gitRepository: boolean;
  /** The branch the working directory was on. */
  readonly branch?: string;
  /** Why the session failed, when it failed. */
  readonly error?: string;
  /** Whether the root cannot be governed. */
  readonly unmanaged?: boolean;
  /** Why the root cannot be governed. */
  readonly unmanagedReason?: string;
  /** Whether the daemon stopped while the session was alive. */
  readonly interrupted?: boolean;
  /** How the root was continued the last time it was resumed. */
  readonly resumeMode?: string;
  /** Why the session is paused, when it is. */
  readonly paused?: { reason: string; summary: string };
}

/**
 * The banner fields the interface reads.
 *
 * @param metadata - The fields the session persisted.
 * @returns The comparable metadata, without the times that are never pinned.
 */
function metadataView(metadata: MetadataViewState): unknown {
  return {
    state: metadata.state,
    title: metadata.title,
    agentKind: metadata.agentKind,
    workspace: metadata.workspace,
    gitRepository: metadata.gitRepository,
    ...(metadata.branch === undefined ? {} : { branch: metadata.branch }),
    ...(metadata.error === undefined ? {} : { error: metadata.error }),
    ...(metadata.unmanaged === undefined
      ? {}
      : { unmanaged: metadata.unmanaged }),
    ...(metadata.unmanagedReason === undefined
      ? {}
      : { unmanagedReason: metadata.unmanagedReason }),
    ...(metadata.interrupted === undefined
      ? {}
      : { interrupted: metadata.interrupted }),
    ...(metadata.resumeMode === undefined
      ? {}
      : { resumeMode: metadata.resumeMode }),
    ...(metadata.paused === undefined
      ? {}
      : {
          paused: {
            reason: metadata.paused.reason,
            summary: metadata.paused.summary,
          },
        }),
  };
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
    if (options.profile !== undefined) {
      const profiles = path.join(this.configDir, "profiles");
      mkdirSync(profiles, { recursive: true });
      writeFileSync(
        path.join(
          profiles,
          `${options.profileName ?? DEFAULT_PROFILE_NAME}.json`,
        ),
        JSON.stringify(options.profile),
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
      ...(this.options.profileName
        ? { profileName: this.options.profileName }
        : {}),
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
    this.assertConsistent("session_create");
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
    this.assertConsistent(tool);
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
    this.assertConsistent(`${tool} by ${agentPath}`);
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
   * The state the event log folds to (FR-K-2, S-5).
   *
   * @returns The folded state of the session.
   */
  folded(): KernelState {
    return reduce(this.session.log.readAll());
  }

  /**
   * The live state as the invariant compares it.
   *
   * @param now - The moment the active time is measured to.
   * @returns The deep projection of the live session.
   */
  #liveProjection(now: number): unknown {
    const session = this.session;
    const mailboxes = new Map(
      [...session.mailboxes.entries()].map(([path, mailbox]) => [
        path,
        mailbox.state,
      ]),
    );
    return canonical({
      tree: treeView(session.tree.state),
      board: boardView(session.board.state),
      usage: usageView(session.tracker.state, now),
      mailboxes: mailboxesView(mailboxes),
      pending: pendingView(session.decisions.state),
      metadata: metadataView(session.metadata),
    });
  }

  /**
   * The folded state as the invariant compares it.
   *
   * @param state - The state the log folds to.
   * @param now - The moment the active time is measured to.
   * @returns The deep projection of the folded state.
   */
  #foldedProjection(state: KernelState, now: number): unknown {
    return canonical({
      tree: treeView(state.tree),
      board: boardView(state.board),
      usage: usageView(state.usage, now),
      mailboxes: mailboxesView(state.mailboxes),
      pending: pendingView(state.decisions),
      metadata: metadataView(state.session),
    });
  }

  /**
   * Checks that the live state equals the state the log folds to (S-5).
   *
   * The check runs after every command of the scenario. It is synchronous, so
   * no event can arrive between reading the log and reading the live state.
   *
   * @param label - What the scenario had just done, for the failure message.
   * @throws Error when the two states differ.
   */
  assertConsistent(label: string): void {
    if (!this.session) return;
    const now = this.state.clock.now();
    const live = this.#liveProjection(now);
    const folded = this.#foldedProjection(this.folded(), now);
    const liveText = JSON.stringify(live);
    const foldedText = JSON.stringify(folded);
    if (liveText === foldedText) return;
    throw new Error(
      `The live state and the folded log differ after ${label}.\n` +
        `live:   ${liveText}\n` +
        `folded: ${foldedText}`,
    );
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
    this.assertConsistent("restart");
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
