/**
 * A resident state with the scripted agent behind it (design 7.2, V-12).
 *
 * The class-B tests only needed an agent to drive the runtime: they do not
 * check signals, process groups, standard error or exit codes. This helper
 * builds the same state the daemon builds, but the agent is the in-process
 * scripted one, so no child process is started (A-43).
 *
 * @file A resident state with the scripted agent behind it.
 */
import { matchPermissionOptions } from "../acp/adapter.js";
import {
  createRuntimeState,
  type RuntimeState,
  type RuntimeStateOptions,
} from "../state.js";
import type { AgentAdapter } from "../types.js";
import {
  createScriptedDriver,
  type ScriptedDriver,
  type ScriptedDriverOptions,
} from "./scripted-driver.js";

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
    kind: "codex",
    title: "Scripted Agent",
    launch: { argv: ["scripted-agent"] },
    askFirst: { source: "launch_env", modeId: "default" },
    mapPermission: matchPermissionOptions,
    shutdown: { eofGraceMs: 100, termGraceMs: 100, killGraceMs: 100 },
    isInstalled: () => true,
  };
}

/**
 * How the scripted state is set up.
 */
export interface ScriptedStateOptions extends ScriptedDriverOptions {
  /** The configuration directory the runtime works in. */
  readonly configDir: string;
  /** Whether the layer that starts the agents is wired; true by default. */
  readonly withAgents?: boolean;
  /** Further options of the resident state. */
  readonly state?: Omit<RuntimeStateOptions, "configDir" | "withAgents">;
}

/**
 * A resident state and the driver behind its agents.
 */
export interface ScriptedState {
  /** The state the runtime reads and writes. */
  readonly state: RuntimeState;
  /** The driver, with the agents it started. */
  readonly driver: ScriptedDriver;
}

/**
 * Builds a state whose agents run in this process.
 *
 * @param options - How the state and the agents behave.
 * @returns The state and the driver.
 */
export function createScriptedState(
  options: ScriptedStateOptions,
): ScriptedState {
  const driver = createScriptedDriver({
    ...(options.mode === undefined ? {} : { mode: options.mode }),
    ...(options.modes === undefined ? {} : { modes: options.modes }),
    ...(options.onTrace === undefined ? {} : { onTrace: options.onTrace }),
  });
  const state = createRuntimeState({
    ...options.state,
    configDir: options.configDir,
    withAgents: options.withAgents !== false,
    driverFactory: driver.factory,
  });
  state.registry.addCustom("codex", scriptedAdapter());
  return { state, driver };
}
