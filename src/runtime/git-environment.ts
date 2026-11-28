/**
 * The environment the runtime gives its git commands (FR-W-2, FR-W-3, FR-W-5).
 *
 * Git exports its local variables into the environment of the commands it
 * runs, above all the hooks. A command that targets another repository must
 * not inherit them: a `git -C <temp repo> worktree add ...` started from a
 * pre-commit hook would read the caller's repository (`GIT_DIR=.git`,
 * `GIT_INDEX_FILE=.git/index`) and fail with
 * `fatal: .git/index: index file open failed: Not a directory`.
 *
 * The names are the ones `git rev-parse --local-env-vars` prints. They are
 * read once and cached; when git cannot be asked, {@link FALLBACK_LOCAL_VARIABLES}
 * stands in. `process.env` is never mutated: every call builds a fresh copy.
 *
 * @file The git environment of the runtime.
 */
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * The local git variables, as `git rev-parse --local-env-vars` prints them.
 *
 * This is the documented fallback for the case where git cannot be asked
 * (for example because it is not on `PATH`). It is the list of git 2.43 and
 * later; a newer git may add a name, and the command above picks it up.
 */
export const FALLBACK_LOCAL_VARIABLES: readonly string[] = [
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_OBJECT_DIRECTORY",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_GRAFT_FILE",
  "GIT_INDEX_FILE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_REPLACE_REF_BASE",
  "GIT_PREFIX",
  "GIT_SHALLOW_FILE",
  "GIT_COMMON_DIR",
];

let cachedLocalVariables: readonly string[] | undefined;

/**
 * The names of the variables git sets for the commands it runs.
 *
 * The list is read from `git rev-parse --local-env-vars` and cached. The
 * command describes git itself, not a repository, so it is safe under the
 * very environment this module exists to neutralise.
 *
 * @returns The names of the local git variables.
 */
export function localGitVariables(): readonly string[] {
  if (cachedLocalVariables !== undefined) return cachedLocalVariables;
  try {
    const output = execFileSync("git", ["rev-parse", "--local-env-vars"], {
      encoding: "utf-8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const names = output
      .split("\n")
      .map((name) => name.trim())
      .filter((name) => name.length > 0);
    cachedLocalVariables = names.length > 0 ? names : FALLBACK_LOCAL_VARIABLES;
  } catch {
    cachedLocalVariables = FALLBACK_LOCAL_VARIABLES;
  }
  return cachedLocalVariables;
}

/**
 * The environment of a git command that must not see the caller's repository.
 *
 * @param base - The environment to copy, by default the current one.
 * @returns A fresh environment without the local git variables.
 */
export function gitEnvironment(
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...base };
  for (const name of localGitVariables()) delete environment[name];
  return environment;
}

/**
 * What a git command needs to be told besides its arguments.
 */
export interface GitRunOptions {
  /** The directory the command runs in. */
  readonly cwd?: string;
  /** How long the command may take, in milliseconds. */
  readonly timeout?: number;
}

/**
 * Runs a git command against a workspace, without the caller's git
 * environment.
 *
 * The command is never interpreted by a shell, and its environment is a copy
 * of the current one with the local git variables removed.
 *
 * @param args - The arguments of the command.
 * @param options - The directory and the timeout of the command.
 * @returns The standard output and standard error, as text.
 */
export async function runGit(
  args: readonly string[],
  options: GitRunOptions = {},
): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync("git", [...args], {
    ...options,
    encoding: "utf-8",
    env: gitEnvironment(),
  });
  return { stdout, stderr };
}

/**
 * Runs a git command against a workspace, synchronously and without the
 * caller's git environment.
 *
 * @param args - The arguments of the command.
 * @param options - The directory and the timeout of the command.
 * @returns The standard output, as text.
 */
export function runGitSync(
  args: readonly string[],
  options: GitRunOptions = {},
): string {
  return execFileSync("git", [...args], {
    ...options,
    encoding: "utf-8",
    env: gitEnvironment(),
    stdio: ["ignore", "pipe", "ignore"],
  });
}
