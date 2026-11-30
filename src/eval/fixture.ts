/**
 * The clean copy of a fixture (design S-4, FR-E-1, FR-E-2).
 *
 * Every run starts from its own copy of the fixture, in a repository that was
 * created for that run alone. The fixture ships without a `.git` directory;
 * the copy gets one here, with a fixed author, committer and date, so that
 * two runs of the same task start on the same commit.
 *
 * The git commands run with the same small environment an evaluation agent
 * gets, plus fixed identity settings: a run inside the repository's own
 * pre-commit hook inherits `GIT_INDEX_FILE` and friends, and the user's
 * settings must not change the result.
 *
 * @file The clean copy of a fixture repository.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { whitelistedAgentEnvironment } from "../runtime/acp/agent-env.js";

/** The author and the committer the fixture commit is made with. */
export const FIXTURE_IDENTITY = {
  name: "wagvobot eval",
  email: "eval@wagvobot.invalid",
} as const;

/** The date of the fixture commit, so that the commit hash is stable. */
export const FIXTURE_DATE = "2000-01-01T00:00:00 +0000";

/**
 * What one clean copy reports about itself.
 */
export interface FixtureCopy {
  /** The workspace the copy was made in. */
  readonly workspace: string;
  /** The commit both runs of the task start on. */
  readonly commit: string;
  /** What `git status --porcelain` said before the turn; empty when clean. */
  readonly statusBefore: string;
}

/**
 * The environment the fixture's git commands run with.
 *
 * It is built the same way as the environment of an evaluation agent: only
 * the whitelisted variables are inherited, so the tokens of the user's
 * terminal never reach git. The global and system configuration are left out,
 * so that a user's commit signing or line-ending settings cannot change the
 * result.
 *
 * @returns The environment of a fixture git command.
 */
export function fixtureGitEnvironment(): NodeJS.ProcessEnv {
  return {
    ...whitelistedAgentEnvironment(process.env),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_AUTHOR_NAME: FIXTURE_IDENTITY.name,
    GIT_AUTHOR_EMAIL: FIXTURE_IDENTITY.email,
    GIT_COMMITTER_NAME: FIXTURE_IDENTITY.name,
    GIT_COMMITTER_EMAIL: FIXTURE_IDENTITY.email,
    GIT_AUTHOR_DATE: FIXTURE_DATE,
    GIT_COMMITTER_DATE: FIXTURE_DATE,
  };
}

/**
 * Refuses a repository whose local settings could make git run a command.
 *
 * The repository belongs to the agent after the turn, so a local setting that
 * runs a program would turn a read-only `git status` into execution. The
 * fsmonitor and the pager are switched off on the command line; a clean filter
 * cannot be switched off that way, so a repository that selects one is refused
 * instead of read.
 *
 * @param directory - The repository about to be read.
 * @throws Error when the repository configures a filter or includes another
 *   configuration file.
 */
function refuseUnsafeGitConfig(directory: string): void {
  const attributes = [
    path.join(directory, ".gitattributes"),
    path.join(directory, ".git", "info", "attributes"),
  ];
  for (const file of attributes) {
    if (!existsSync(file)) continue;
    if (/\bfilter\s*=/.test(readFileSync(file, "utf-8"))) {
      throw new Error(
        `The workspace ${directory} selects a git clean filter, so git is not run there.`,
      );
    }
  }
  const config = path.join(directory, ".git", "config");
  if (!existsSync(config)) return;
  const text = readFileSync(config, "utf-8");
  if (/^\s*\[filter\b/im.test(text) || /^\s*\[include/im.test(text)) {
    throw new Error(
      `The workspace ${directory} configures a git filter or an included configuration, so git is not run there.`,
    );
  }
}

/**
 * Runs one git command in a directory.
 *
 * The fsmonitor and the pager are switched off, so that a repository-local
 * setting cannot make these read-only calls run a command.
 *
 * @param directory - The repository to run in.
 * @param args - The arguments of git.
 * @returns The standard output, trimmed.
 * @throws Error when git fails or the repository configures a filter.
 */
function git(directory: string, args: readonly string[]): string {
  refuseUnsafeGitConfig(directory);
  return execFileSync(
    "git",
    [
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.pager=cat",
      "-c",
      "pager.status=false",
      ...args,
    ],
    {
      cwd: directory,
      env: fixtureGitEnvironment(),
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  ).trim();
}

/**
 * Reads the current commit of a directory.
 *
 * @param directory - The repository to read.
 * @returns The full hash of `HEAD`.
 */
export function currentCommit(directory: string): string {
  return git(directory, ["rev-parse", "HEAD"]);
}

/**
 * Reads the working tree status of a directory.
 *
 * @param directory - The repository to read.
 * @returns `git status --porcelain`; empty when the tree is clean.
 */
export function gitStatus(directory: string): string {
  return git(directory, ["status", "--porcelain"]);
}

/**
 * Copies a fixture into a workspace and makes it a clean repository.
 *
 * @param fixtureDir - The fixture directory of the task.
 * @param workspace - Where the copy is made; it may not exist yet.
 * @returns What the copy reports about itself.
 * @throws Error when the fixture is missing, the workspace exists, or git
 *   fails.
 */
export function prepareFixture(
  fixtureDir: string,
  workspace: string,
): FixtureCopy {
  if (!existsSync(fixtureDir)) {
    throw new Error(`The fixture ${fixtureDir} does not exist.`);
  }
  if (existsSync(workspace)) {
    throw new Error(`The workspace ${workspace} already exists.`);
  }
  mkdirSync(path.dirname(workspace), { recursive: true });
  cpSync(fixtureDir, workspace, { recursive: true });
  git(workspace, ["init", "-q", "-b", "main"]);
  git(workspace, ["add", "-A"]);
  git(workspace, [
    "-c",
    `user.name=${FIXTURE_IDENTITY.name}`,
    "-c",
    `user.email=${FIXTURE_IDENTITY.email}`,
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=/dev/null",
    "commit",
    "-q",
    "-m",
    "fixture",
  ]);
  return {
    workspace,
    commit: currentCommit(workspace),
    statusBefore: gitStatus(workspace),
  };
}
