/**
 * The environment an evaluation agent is given (design section 6, A-42).
 *
 * An evaluation run must not hand the user's terminal environment, and the
 * tokens in it, to an agent. The runtime builds the agent environment from a
 * provisional whitelist instead. The exact set Codex needs, and how its login
 * credentials travel, is V-11 and is still unverified; this module is the
 * mechanism and a deliberately small default.
 *
 * The daemon and the interactive path keep the full environment: the clean
 * environment is opt-in through the resident state.
 *
 * @file The whitelisted environment of an evaluation agent.
 */

/** The variables an evaluation agent may inherit from the parent process. */
export const AGENT_ENV_WHITELIST: readonly string[] = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LANGUAGE",
  "TERM",
  "USER",
  "LOGNAME",
  "SHELL",
];

/** The whitelist as a set, for the lookup. */
const AGENT_ENV_KEYS: ReadonlySet<string> = new Set(AGENT_ENV_WHITELIST);

/**
 * Copies only the whitelisted variables out of an environment.
 *
 * The `LC_*` family is kept as a whole, because it names the locale in more
 * detail than `LANG` does.
 *
 * @param source - The environment to read.
 * @returns A new environment with only the whitelisted variables.
 */
export function whitelistedAgentEnvironment(
  source: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (AGENT_ENV_KEYS.has(key) || key.startsWith("LC_")) clean[key] = value;
  }
  return clean;
}

/**
 * Builds the environment a launched agent process runs with.
 *
 * `envOnly` is false on the daemon and the interactive path, where the agent
 * inherits the environment of the daemon; it is true in an evaluation run,
 * where the environment is exactly the one the caller built.
 *
 * @param env - The environment the caller built.
 * @param envOnly - Whether it is the only environment the process may see.
 * @returns The environment of the process.
 */
export function launchEnvironment(
  env: NodeJS.ProcessEnv | undefined,
  envOnly: boolean | undefined,
): NodeJS.ProcessEnv {
  if (envOnly === true) return { ...env };
  return { ...process.env, ...env };
}
