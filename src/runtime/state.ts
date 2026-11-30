/**
 * The resident state of the runtime (FR-L-1).
 *
 * Every MCP server instance the daemon serves reads and writes the SAME
 * state object: the sessions, their trees, their mailboxes and their limits
 * live here, not in the server tier.
 *
 * @file The resident state of the wagvobot runtime.
 */
import path from "node:path";
import { defaultConfigDir } from "../config.js";
import { createRegistry, type AgentRegistry } from "./acp/registry.js";
import {
  createProbeCache,
  readProbeCache,
  type ProbeCache,
} from "./probe/cache.js";
import {
  globalProcessLimit,
  readUserConfig,
  type UserConfig,
} from "./config-file.js";
import { AgentRuntime, type AgentConnectionFactory } from "./agents.js";
import { SessionManager, type AgentStarter } from "./session.js";
import {
  clockWithNow,
  systemClock,
  systemRandom,
} from "./port-defaults/index.js";
import type { Clock } from "./ports/clock.js";
import type { RandomSource } from "./ports/random.js";
import { TokenStore } from "./tokens.js";
import type { PermissionPolicy } from "./permissions.js";
import {
  coordinationPolicyFor,
  profileHash,
  resolveProfile,
  type Profile,
} from "./profile.js";
import type { CoordinationPolicy } from "./kernel/policy.js";
import { WorktreeManager } from "./worktree.js";

/**
 * The environment variable that points at the configuration directory.
 */
export const CONFIG_DIR_VARIABLE = "WAGVOBOT_CONFIG_DIR";

/**
 * The configuration directory of the runtime, when it is not named.
 *
 * It is the definition of the core tier (FR-L-10), so the daemon and the
 * runtime cannot disagree about where the configuration lives.
 */
export { defaultConfigDir };

/**
 * The configuration directory the runtime works in.
 *
 * @param env - The environment of the process.
 * @returns The path of the configuration directory.
 */
export function resolveConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[CONFIG_DIR_VARIABLE];
  return override && override.trim().length > 0
    ? path.resolve(override.trim())
    : defaultConfigDir();
}

/**
 * How the resident state is set up.
 */
export interface RuntimeStateOptions {
  /** The configuration directory the runtime works in. */
  readonly configDir?: string;
  /** The environment the configuration directory is read from, when `configDir` is not given. */
  readonly env?: NodeJS.ProcessEnv;
  /** The layer that starts the agents, when there is one. */
  readonly starter?: AgentStarter;
  /**
   * The URL of the `/agent` endpoint the agents reach (FR-G-1).
   *
   * The daemon derives it from its host and port. It is optional: building a
   * state without it starts no endpoint, and an agent then gets no
   * collaboration server.
   */
  readonly agentEndpoint?: string;
  /**
   * Whether the runtime starts the agents of a session.
   *
   * The daemon sets it. Building the resident state must not spawn an agent
   * process on its own, so the tests leave it off.
   */
  readonly withAgents?: boolean;
  /** The clock, so that the tests can decide what time it is. */
  readonly now?: () => number;
  /** The clock and timers of the runtime (design S-3). */
  readonly clock?: Clock;
  /** The source of the random identifiers and tokens of the runtime. */
  readonly random?: RandomSource;
  /**
   * How a request the rules do not settle is decided (design S-4).
   *
   * The daemon keeps the default, `interactive`, where the request waits for
   * the user. An evaluation run sets `unattended`, where the policy decides
   * and nobody is asked.
   */
  readonly permissionPolicy?: PermissionPolicy;
  /**
   * Whether an agent is given only the whitelisted environment.
   *
   * The daemon leaves it off, so the agent inherits the environment of the
   * daemon. An evaluation run sets it on (design section 6, A-42).
   */
  readonly cleanEnvironment?: boolean;
  /**
   * Builds the connection to an agent, when the runtime starts them.
   *
   * A scripted run passes a factory that answers with an in-process
   * connection; the daemon passes nothing and the ACP process is used.
   */
  readonly driverFactory?: AgentConnectionFactory;
  /**
   * The manager of the worktrees of the sessions, when the caller brings one.
   *
   * A replay passes a manager that answers from the recording, so that no git
   * command runs (design 4.6). Without it the git-backed manager of the
   * configuration directory is used.
   */
  readonly worktrees?: WorktreeManager;
  /** The experiment profile the state runs with, when the caller built one. */
  readonly profile?: Profile;
  /**
   * The path an evaluation run loads its profile from (A-33).
   *
   * A regular run never sets it, so it reads profiles only from the
   * configuration directory's `profiles/`.
   */
  readonly profilePath?: string;
  /** The name of the profile inside the configuration directory. */
  readonly profileName?: string;
}

/**
 * The resident state of the runtime.
 */
export interface RuntimeState {
  /** The directory the runtime keeps its state in. */
  readonly configDir: string;
  /** The configuration of the user. */
  readonly config: UserConfig;
  /** The experiment profile the sessions of the state run under (FR-K-7). */
  readonly profile: Profile;
  /** The hash of that profile, recorded in every `session.created`. */
  readonly profileHash: string;
  /** The coordination policy the profile selects (FR-K-7, FR-K-8). */
  readonly coordination: CoordinationPolicy;
  /** The sessions of the runtime. */
  readonly sessions: SessionManager;
  /** The registry of the agent kinds. */
  readonly registry: AgentRegistry;
  /** The cache of the capability probes. */
  readonly probeCache: ProbeCache;
  /** The tokens of the agents that are running. */
  readonly tokens: TokenStore;
  /** The clock every timestamp of the runtime comes from (design S-3). */
  readonly clock: Clock;
  /** The source of the random identifiers and tokens (design S-3). */
  readonly random: RandomSource;
  /**
   * How a request the rules do not settle is decided (design S-4).
   *
   * `interactive` asks the user; `unattended` applies the policy of the
   * evaluation runs and asks nobody.
   */
  readonly permissionPolicy: PermissionPolicy;
  /**
   * Whether an agent is given only the whitelisted environment (A-42).
   *
   * False on the daemon and the interactive path; true in an evaluation run.
   */
  readonly cleanEnvironment: boolean;
  /**
   * The URL of the `/agent` endpoint, when the daemon serves one.
   *
   * It is handed to every agent that advertises the HTTP MCP transport, and
   * to the stdio bridge of every agent that does not (FR-G-1).
   */
  readonly agentEndpoint?: string;
  /** The manager of the worktrees of the sessions (FR-W-2, FR-W-5). */
  readonly worktrees: WorktreeManager;
  /** How many agent processes the whole daemon may run (A-1). */
  readonly globalProcessLimit: number;
}

/**
 * Registers the custom agents the user configured (FR-S-8).
 *
 * A command that is not a non-empty list is skipped: it cannot start an
 * agent, and the user-level file is the only place a custom agent comes from.
 *
 * @param registry - The registry the agents are added to.
 * @param config - The configuration of the user.
 */
function addCustomAgents(registry: AgentRegistry, config: UserConfig): void {
  for (const [name, command] of Object.entries(config.agents)) {
    if (!Array.isArray(command) || command.length === 0) continue;
    registry.addCustom(name, {
      kind: "custom",
      title: name,
      launch: { argv: command },
      askFirst: {
        source: "none",
        reason: "A custom agent declares no ask-before-executing setting.",
      },
      mapPermission: () => "unrecognised",
      shutdown: {
        eofGraceMs: 2000,
        termGraceMs: 10000,
        killGraceMs: 5000,
      },
      isInstalled: () => false,
    });
  }
}

/**
 * The clock the runtime is set up with.
 *
 * A caller that names a clock gets it; a caller that still passes a `now`
 * function keeps its time with the system timers; otherwise the system clock
 * is used.
 *
 * @param options - How the state is set up.
 * @returns The clock of the runtime.
 */
function clockFor(options: RuntimeStateOptions): Clock {
  if (options.clock) return options.clock;
  if (options.now) return clockWithNow(options.now);
  return systemClock;
}

/**
 * The manager of the worktrees of the sessions of a state.
 *
 * A caller that brings its own manager, such as a replay, keeps it; every
 * other caller gets the git-backed manager of the configuration directory.
 *
 * @param options - How the state is set up.
 * @param configDir - The configuration directory of the state.
 * @returns The manager the sessions work with.
 */
function worktreesFor(
  options: RuntimeStateOptions,
  configDir: string,
): WorktreeManager {
  return options.worktrees ?? new WorktreeManager(configDir);
}

/**
 * Builds the resident state of the runtime.
 *
 * @param options - How the state is set up.
 * @returns The state the server tier reads and writes.
 */
export function createRuntimeState(
  options: RuntimeStateOptions = {},
): RuntimeState {
  const env = options.env ?? process.env;
  const configDir = options.configDir ?? resolveConfigDir(env);
  const config = readUserConfig(configDir);
  const profile = resolveProfile({
    configDir,
    profile: options.profile,
    profilePath: options.profilePath,
    profileName: options.profileName,
  });
  const hashOfProfile = profileHash(profile);
  const coordination = coordinationPolicyFor(profile);
  const registry = createRegistry();
  addCustomAgents(registry, config);
  const probeCache = createProbeCache(configDir);
  const worktrees = worktreesFor(options, configDir);
  const clock = clockFor(options);
  const random = options.random ?? systemRandom;
  const supportsResume = (kind: string): boolean => {
    const report = readProbeCache(probeCache, kind);
    return (
      report?.findings.some(
        (finding) =>
          finding.capability === "V-5" && finding.verdict === "supported",
      ) ?? false
    );
  };
  const sessions = new SessionManager({
    configDir,
    ...(options.starter ? { starter: options.starter } : {}),
    clock,
    random,
    resolveKind: (kind) => registry.get(kind),
    globalProcessLimit: globalProcessLimit(config),
    supportsResume,
    worktrees,
    profileHash: hashOfProfile,
    profile,
  });
  const state: RuntimeState = {
    configDir,
    config,
    profile,
    profileHash: hashOfProfile,
    coordination,
    registry,
    probeCache,
    tokens: new TokenStore(random),
    clock,
    random,
    permissionPolicy: options.permissionPolicy ?? "interactive",
    cleanEnvironment: options.cleanEnvironment === true,
    sessions,
    worktrees,
    globalProcessLimit: globalProcessLimit(config),
    ...(options.agentEndpoint ? { agentEndpoint: options.agentEndpoint } : {}),
  };
  // The layer that starts the agents needs the state, and the state holds the
  // manager, so the starter is given after both are built. Building the state
  // never starts an agent by itself: only the daemon asks for the wiring.
  if (options.withAgents) {
    const runtime = new AgentRuntime({
      state,
      worktrees,
      ...(options.driverFactory
        ? { driverFactory: options.driverFactory }
        : {}),
    });
    sessions.setStarter(runtime.starter());
  }
  return state;
}
