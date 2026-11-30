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
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  type Dirent,
} from "node:fs";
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
 * Whether an attributes file selects a clean filter.
 *
 * A macro attribute may carry the selection, so the pattern is the attribute
 * name and an equals sign, wherever the line puts them.
 *
 * @param file - The attributes file to read.
 * @returns Whether it selects a filter.
 */
function attributesSelectFilter(file: string): boolean {
  if (!existsSync(file)) return false;
  return /\bfilter\s*=/.test(readFileSync(file, "utf-8"));
}

/**
 * Whether a directory tree holds an attributes file that selects a filter.
 *
 * Symbolic links are not followed and a nested `.git` directory is not
 * entered: an agent may plant either, and neither is part of the worktree
 * git reads for attributes.
 *
 * @param directory - The directory to walk.
 * @returns Whether the tree holds such an attributes file.
 */
function treeSelectsFilter(directory: string): boolean {
  return readEntries(directory).some((entry) =>
    entrySelectsFilter(directory, entry),
  );
}

/**
 * Reads the entries of a directory, or nothing when it cannot be read.
 *
 * @param directory - The directory to read.
 * @returns Its entries.
 */
function readEntries(directory: string): Dirent[] {
  try {
    return readdirSync(directory, { withFileTypes: true });
  } catch {
    return [];
  }
}

/**
 * Whether one entry of a tree selects a filter or hides such an entry.
 *
 * @param directory - The directory the entry belongs to.
 * @param entry - The entry to inspect.
 * @returns Whether it selects a filter, directly or below it.
 */
function entrySelectsFilter(directory: string, entry: Dirent): boolean {
  if (entry.isSymbolicLink()) return false;
  const full = path.join(directory, entry.name);
  if (entry.isDirectory()) {
    return entry.name !== ".git" && treeSelectsFilter(full);
  }
  return (
    entry.isFile() &&
    entry.name === ".gitattributes" &&
    attributesSelectFilter(full)
  );
}

/**
 * Refuses a `.git` that is not a real directory.
 *
 * A gitfile or a symbolic link names a git directory somewhere else, which
 * the agent may control even when the worktree is clean.
 *
 * @param directory - The repository about to be read.
 * @throws Error when `.git` exists and is not a directory.
 */
function refuseUnrealGitDirectory(directory: string): void {
  let info;
  try {
    info = lstatSync(path.join(directory, ".git"));
  } catch {
    return;
  }
  if (!info.isDirectory()) {
    throw new Error(
      `The workspace ${directory} has a .git that is not a real directory, so git is not run there.`,
    );
  }
}

/**
 * Refuses a repository whose configuration selects a filter or an include.
 *
 * The worktree configuration is checked as well: `extensions.worktreeConfig`
 * makes `.git/config.worktree` apply, and an included file may carry either
 * section.
 *
 * @param directory - The repository about to be read.
 * @throws Error when a configuration file selects a filter or an include.
 */
function refuseUnsafeConfigSections(directory: string): void {
  const configs = [
    path.join(directory, ".git", "config"),
    path.join(directory, ".git", "config.worktree"),
  ];
  for (const file of configs) {
    if (!existsSync(file)) continue;
    if (!/^\s*\[\s*(?:filter|include)/im.test(readFileSync(file, "utf-8")))
      continue;
    throw new Error(
      `The workspace ${directory} configures a git filter or an included configuration, so git is not run there.`,
    );
  }
}

/**
 * Refuses an attributes file anywhere in the worktree that selects a filter.
 *
 * The fsmonitor and the pager can be switched off on the command line; a
 * clean filter cannot, so a repository that selects one is refused instead of
 * read. Both the root attributes file and every subdirectory are read.
 *
 * @param directory - The repository about to be read.
 * @throws Error when an attributes file selects a filter.
 */
function refuseFilterAttributes(directory: string): void {
  const info = path.join(directory, ".git", "info", "attributes");
  if (!attributesSelectFilter(info) && !treeSelectsFilter(directory)) return;
  throw new Error(
    `The workspace ${directory} selects a git clean filter, so git is not run there.`,
  );
}

/**
 * Refuses a repository whose settings could make git run a program.
 *
 * The repository belongs to the agent after the turn, so a local setting that
 * runs a program would turn a read-only `git status` into execution.
 *
 * @param directory - The repository about to be read.
 * @throws Error when the repository could make git run a command.
 */
function refuseUnsafeGitConfig(directory: string): void {
  refuseUnrealGitDirectory(directory);
  refuseUnsafeConfigSections(directory);
  refuseFilterAttributes(directory);
}

/**
 * Runs one git command in a directory.
 *
 * Every optional lock is switched off, so `status` does not refresh the index
 * and run its hook, and the hooks path is pointed at the null device, so no
 * hook of the repository or of a local setting can run. The fsmonitor and the
 * pager are switched off for the same reason.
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
      "--no-optional-locks",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.pager=cat",
      "-c",
      "pager.status=false",
      "-c",
      `core.hooksPath=${os.devNull}`,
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

/**
 * Whether two entries have the same kind, names and bytes.
 *
 * A symbolic link, a file where a directory belongs and an extra file all
 * count as different, so a restored copy has exactly the fixture's shape.
 *
 * @param source - The entry in the fixture.
 * @param target - The entry in the workspace.
 * @returns Whether the two are the same.
 */
function sameEntry(source: string, target: string): boolean {
  let sourceInfo;
  let targetInfo;
  try {
    sourceInfo = statSync(source);
    targetInfo = lstatSync(target);
  } catch {
    return false;
  }
  if (targetInfo.isSymbolicLink()) return false;
  if (sourceInfo.isDirectory() !== targetInfo.isDirectory()) return false;
  if (sourceInfo.isDirectory()) return sameDirectory(source, target);
  if (!sourceInfo.isFile() || !targetInfo.isFile()) return false;
  if (sourceInfo.size !== targetInfo.size) return false;
  try {
    return readFileSync(source).equals(readFileSync(target));
  } catch {
    return false;
  }
}

/**
 * Whether two directories hold exactly the same files and bytes.
 *
 * @param source - The directory in the fixture.
 * @param target - The directory in the workspace.
 * @returns Whether they are the same.
 */
function sameDirectory(source: string, target: string): boolean {
  let sourceEntries;
  let targetEntries;
  try {
    sourceEntries = readdirSync(source, { withFileTypes: true });
    targetEntries = readdirSync(target, { withFileTypes: true });
  } catch {
    return false;
  }
  if (sourceEntries.length !== targetEntries.length) return false;
  const targetNames = new Set(targetEntries.map((entry) => entry.name));
  for (const entry of sourceEntries) {
    if (!targetNames.has(entry.name)) return false;
    const same = sameEntry(
      path.join(source, entry.name),
      path.join(target, entry.name),
    );
    if (!same) return false;
  }
  return true;
}

/**
 * Makes a path the runner's own again before it is removed.
 *
 * The workspace belongs to the run, but the agent may have left a directory
 * it cannot enter, and such a directory cannot be removed as it is.
 *
 * @param target - The path about to be removed.
 */
function makeRemovable(target: string): void {
  try {
    chmodSync(target, 0o700);
  } catch {
    // There is nothing to open: the path is gone, or it is not this user's.
  }
}

/**
 * Restores the paths the verification depends on in a workspace.
 *
 * A path that differs from the fixture is removed and copied again, so that a
 * file the agent added inside a protected directory is gone too. A path that
 * still matches the fixture is left untouched.
 *
 * @param fixtureDir - The fixture directory the task was loaded from.
 * @param workspace - The clean copy the agent worked in.
 * @param protect - The paths, relative to the fixture root, that are restored.
 * @returns The paths that were restored, in the order they were given.
 * @throws Error when a protected path cannot be read, removed or copied.
 */
export function restoreProtected(
  fixtureDir: string,
  workspace: string,
  protect: readonly string[],
): string[] {
  const restored: string[] = [];
  for (const relative of protect) {
    const source = path.resolve(fixtureDir, relative);
    const target = path.resolve(workspace, relative);
    if (sameEntry(source, target)) continue;
    makeRemovable(target);
    rmSync(target, { recursive: true, force: true });
    mkdirSync(path.dirname(target), { recursive: true });
    cpSync(source, target, { recursive: true, force: true });
    restored.push(relative);
  }
  return restored;
}
