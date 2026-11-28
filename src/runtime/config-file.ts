/**
 * The user-level configuration file (FR-X-1, FR-S-8).
 *
 * The file lives at `~/.config/wagvobot/config.json` and is read ONLY from
 * there. A file of the same name inside a repository has no effect: the path
 * is built from the home directory of the user and never from the working
 * directory (NFR-2).
 *
 * The path can be pointed elsewhere with WAGVOBOT_CONFIG, so that the tests
 * can use a file of their own without touching the home directory.
 *
 * @file The user-level configuration file.
 */
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_LIMITS, type Limits } from "./types.js";

/**
 * The environment variable that points at the configuration file.
 */
export const CONFIG_PATH_VARIABLE = "WAGVOBOT_CONFIG";

/**
 * The configuration of the user.
 */
export interface UserConfig {
  /** What a new session starts with. */
  readonly defaults: {
    /** The kind of agent a new session runs. */
    readonly agentKind?: string;
    /** The limits a new session starts with. */
    readonly limits?: Partial<Limits>;
  };
  /**
   * The limits of the whole daemon (A-1).
   *
   * The global process limit lives here and nowhere else: it belongs to the
   * user, not to a session, and a repository file must not be able to raise
   * it (NFR-2).
   */
  readonly limits: {
    /** How many agent processes the daemon may run at once. */
    readonly globalProcessLimit?: number;
  };
  /** The custom agents, by the name the user gave them. */
  readonly agents: Readonly<Record<string, string[]>>;
  /** The rules of the permission engine, by the list they belong to. */
  readonly permissions: {
    /** The rules that let an action through. */
    readonly allow: readonly string[];
    /** The rules that are always asked. */
    readonly ask: readonly string[];
    /** The rules that are always refused. */
    readonly deny: readonly string[];
  };
  /** What the root agent is told about the team. */
  readonly team: {
    /** The paragraph that is appended to the opening message. */
    readonly instructions?: string;
  };
  /** What the interface shows. */
  readonly ui: {
    /** The language the interface uses when the host does not report one. */
    readonly locale?: string;
  };
}

/**
 * The configuration that is in force when the file says nothing.
 */
export const DEFAULT_USER_CONFIG: UserConfig = {
  defaults: { agentKind: "codex", limits: { ...DEFAULT_LIMITS } },
  limits: {},
  agents: {},
  permissions: { allow: [], ask: [], deny: [] },
  team: {},
  ui: {},
};

/**
 * The default spent on the whole daemon's agent process count (A-1).
 */
export const DEFAULT_GLOBAL_PROCESS_LIMIT = 16;

/**
 * The global agent process limit of the daemon (A-1).
 *
 * A value that is not a positive integer is ignored, and the default stands.
 *
 * @param config - The configuration of the user.
 * @returns How many agent processes the daemon may run at once.
 */
export function globalProcessLimit(config: UserConfig): number {
  const value = config.limits?.globalProcessLimit;
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : DEFAULT_GLOBAL_PROCESS_LIMIT;
}

/**
 * The path of the configuration file.
 *
 * The default is the user-level path; WAGVOBOT_CONFIG points it elsewhere.
 * The working directory is never consulted, so a file inside a repository
 * cannot take effect (FR-S-8).
 *
 * @param env - The environment of the process.
 * @returns The path of the configuration file.
 */
export function configFilePath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[CONFIG_PATH_VARIABLE];
  if (override && override.trim().length > 0) {
    return path.resolve(override.trim());
  }
  return path.join(os.homedir(), ".config", "wagvobot", "config.json");
}

/**
 * Reads the configuration of the user.
 *
 * A file that is not there, or that cannot be read, leaves the defaults in
 * force; the file is never created.
 *
 * @param env - The environment of the process.
 * @returns The configuration of the user.
 */
export function readUserConfig(
  env: NodeJS.ProcessEnv = process.env,
): UserConfig {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(readFileSync(configFilePath(env), "utf-8")) as Record<
      string,
      unknown
    >;
  } catch {
    return DEFAULT_USER_CONFIG;
  }
  if (!parsed || typeof parsed !== "object") return DEFAULT_USER_CONFIG;
  return {
    ...DEFAULT_USER_CONFIG,
    ...parsed,
    defaults: {
      ...DEFAULT_USER_CONFIG.defaults,
      ...(parsed.defaults as UserConfig["defaults"]),
    },
    limits: {
      ...DEFAULT_USER_CONFIG.limits,
      ...(parsed.limits as UserConfig["limits"]),
    },
    agents: (parsed.agents as UserConfig["agents"]) ?? {},
    permissions: {
      ...DEFAULT_USER_CONFIG.permissions,
      ...(parsed.permissions as UserConfig["permissions"]),
    },
    team: (parsed.team as UserConfig["team"]) ?? {},
    ui: (parsed.ui as UserConfig["ui"]) ?? {},
  };
}

/**
 * The launch commands of the custom agents of the user.
 *
 * @param config - The configuration of the user.
 * @returns The command of every custom agent, by its name.
 */
export function customAgentCommands(
  config: UserConfig,
): Readonly<Record<string, string[]>> {
  const commands: Record<string, string[]> = {};
  for (const [name, command] of Object.entries(config.agents)) {
    if (
      Array.isArray(command) &&
      command.every((part) => typeof part === "string")
    ) {
      commands[name] = [...command];
    }
  }
  return commands;
}
