/**
 * The registry of the agents the runtime knows (FR-S-8).
 *
 * Five agents ship with WagvobBot. The user may add custom ones in the
 * user-level configuration file; their launch command is read from there
 * only, never from a file inside a repository (NFR-2).
 *
 * The registry never starts an agent and never looks at the sign-in state of
 * one. The only thing it checks is whether the launch command is on the PATH,
 * so that the interface can say which agents are installed.
 *
 * @file The registry of the agents the runtime knows.
 */
import { codebuddyAdapter } from "./adapters/codebuddy.js";
import { codexAdapter } from "./adapters/codex.js";
import { mcodeAdapter } from "./adapters/mcode.js";
import { piAdapter } from "./adapters/pi.js";
import { qoderAdapter } from "./adapters/qoder.js";
import { findExecutable } from "./path.js";
import type { AgentAdapter, AgentDescriptor } from "../types.js";

/**
 * The agents that ship with WagvobBot (FR-D-2).
 *
 * The order is the order of the table in the specification.
 */
export const BUILTIN_ADAPTERS: readonly AgentAdapter[] = [
  codexAdapter,
  codebuddyAdapter,
  mcodeAdapter,
  piAdapter,
  qoderAdapter,
];

/**
 * Finds the built-in adapter of a kind.
 *
 * @param kind - The kind of agent, as the user spelled it.
 * @returns The adapter of the kind, or null when there is no such built-in.
 */
export function builtinAdapter(kind: string): AgentAdapter | null {
  const wanted = kind.trim().toLowerCase();
  return BUILTIN_ADAPTERS.find((adapter) => adapter.kind === wanted) ?? null;
}

/**
 * The registry of the agents the runtime knows.
 *
 * The built-in agents are always there; the custom ones are added from the
 * user-level configuration.
 */
export class AgentRegistry {
  /** The custom agents, by the name the user gave them. */
  readonly #custom = new Map<string, AgentAdapter>();

  /**
   * Adds a custom agent to the registry.
   *
   * @param id - The name the user gave the agent.
   * @param adapter - The adapter that describes it.
   */
  addCustom(id: string, adapter: AgentAdapter): void {
    this.#custom.set(id.trim().toLowerCase(), adapter);
  }

  /**
   * Finds the adapter of a kind.
   *
   * @param kind - The kind of agent, as the user spelled it.
   * @returns The adapter of the kind, or null when the registry has none.
   */
  get(kind: string): AgentAdapter | null {
    const wanted = kind.trim().toLowerCase();
    // A custom agent of the same name wins: the configuration of the user
    // is closer to the intent than the built-in entry.
    return (
      this.#custom.get(wanted) ??
      BUILTIN_ADAPTERS.find((adapter) => adapter.kind === wanted) ??
      null
    );
  }

  /**
   * Every adapter the registry knows.
   *
   * @returns The adapters, the built-in ones first.
   */
  list(): readonly AgentAdapter[] {
    return [...BUILTIN_ADAPTERS, ...this.#custom.values()];
  }

  /**
   * Describes every agent the registry knows.
   *
   * @param env - The environment whose PATH is searched.
   * @returns One descriptor per agent, the built-in ones first.
   */
  describe(env: NodeJS.ProcessEnv = process.env): AgentDescriptor[] {
    const builtins = BUILTIN_ADAPTERS.map((adapter) =>
      describeAdapter(adapter.kind, adapter, env),
    );
    const custom = [...this.#custom.entries()].map(([id, adapter]) =>
      describeAdapter(id, adapter, env),
    );
    return [...builtins, ...custom];
  }
}

/**
 * Describes one agent of the registry.
 *
 * @param id - The id under which the agent is known.
 * @param adapter - The adapter that describes it.
 * @param env - The environment whose PATH is searched.
 * @returns The descriptor of the agent.
 */
function describeAdapter(
  id: string,
  adapter: AgentAdapter,
  env: NodeJS.ProcessEnv,
): AgentDescriptor {
  return {
    id,
    title: adapter.title,
    launch: adapter.launch,
    askFirst: adapter.askFirst,
    installed: adapter.isInstalled(env),
    fetched: adapter.launch.fetched === true,
    ...(adapter.launch.note ? { note: adapter.launch.note } : {}),
  };
}

/**
 * Builds the registry the runtime uses.
 *
 * @returns A registry with the built-in agents in it.
 */
export function createRegistry(): AgentRegistry {
  return new AgentRegistry();
}

/**
 * Whether the launch command of an adapter is on the PATH.
 *
 * @param adapter - The adapter to look at.
 * @param env - The environment whose PATH is searched.
 * @returns Whether the executable of the launch command was found.
 */
export function isLaunchCommandInstalled(
  adapter: AgentAdapter,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const executable = adapter.launch.argv[0];
  if (executable === undefined) return false;
  return findExecutable(executable, env) !== null;
}
