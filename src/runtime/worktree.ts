/**
 * The worktrees the runtime creates for the agents that work in one
 * (FR-W-2, FR-W-3, FR-W-5, FR-W-6, A-20).
 *
 * The branch and the directory are created under the configuration directory, and the
 * branch name carries the session and the task name. The runtime never merges
 * anything: the root reviews and merges with its own tools (FR-W-4).
 *
 * @file The worktrees of the runtime.
 */
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { createPrivateDirectory } from "./events.js";
import { runGit } from "./git-environment.js";

/**
 * One worktree of the runtime.
 */
export interface WorktreeInfo {
  /** The name of the branch the worktree is on. */
  readonly branch: string;
  /** Where the worktree lives. */
  readonly path: string;
  /** The task the worktree belongs to. */
  readonly taskName: string;
  /** The session the worktree belongs to. */
  readonly sessionId: string;
  /** The directory the worktree was made from. */
  readonly workspace: string;
  /** The commit of the workspace the worktree was created from (FR-W-3). */
  readonly startCommit?: string;
}

/**
 * What the cleanup of a worktree did.
 */
export interface WorktreeCleanup {
  /** Whether the directory was removed. */
  readonly removed: boolean;
  /** Whether the branch was kept. */
  readonly branchKept: boolean;
  /** The files that were still changed, when nothing was removed. */
  readonly changedFiles: readonly string[];
  /** Why nothing was removed. */
  readonly reason?: string;
}

/**
 * The manager of the worktrees.
 */
export class WorktreeManager {
  /** The configuration directory the worktrees live under. */
  readonly #configDir: string;

  /**
   * Builds the manager.
   *
   * @param configDir - The configuration directory of the runtime.
   */
  constructor(configDir: string) {
    this.#configDir = configDir;
  }

  /**
   * The directory the worktrees of a session live in.
   *
   * @param sessionId - The identifier the session is known by.
   * @returns The path of the directory.
   */
  directoryFor(sessionId: string): string {
    return path.join(this.#configDir, "worktrees", sessionId);
  }

  /**
   * Creates the worktree of a task.
   *
   * @param sessionId - The identifier the session is known by.
   * @param taskName - The task the worktree belongs to.
   * @param workspace - The directory the worktree is made from.
   * @returns The worktree that was created.
   * @throws Error when the workspace is not a git repository, or when git
   *   refuses to create the worktree.
   */
  async create(
    sessionId: string,
    taskName: string,
    workspace: string,
  ): Promise<WorktreeInfo> {
    if (!(await this.isGitRepository(workspace))) {
      throw new Error(
        `The working directory is not a git repository: ${workspace}`,
      );
    }
    const branch = `wagvobot/${sessionId}/${taskName}`;
    const directory = path.join(this.directoryFor(sessionId), taskName);
    createPrivateDirectory(path.dirname(directory));
    createPrivateDirectory(directory);
    const { stdout } = await runGit(["-C", workspace, "rev-parse", "HEAD"]);
    const startCommit = stdout.trim();
    await runGit(["-C", workspace, "worktree", "add", "-b", branch, directory]);
    return {
      branch,
      path: directory,
      taskName,
      sessionId,
      workspace,
      ...(startCommit.length > 0 ? { startCommit } : {}),
    };
  }

  /**
   * Whether a directory is a git repository.
   *
   * @param workspace - The directory to look at.
   * @returns Whether the directory is inside a git repository.
   */
  async isGitRepository(workspace: string): Promise<boolean> {
    try {
      const { stdout } = await runGit([
        "-C",
        workspace,
        "rev-parse",
        "--is-inside-work-tree",
      ]);
      return stdout.trim() === "true";
    } catch {
      return false;
    }
  }

  /**
   * The files that changed in a worktree, relative to its starting point.
   *
   * @param worktree - The worktree to look at.
   * @returns The paths of the files that changed.
   */
  async changedFiles(worktree: WorktreeInfo): Promise<string[]> {
    try {
      const { stdout } = await runGit([
        "-C",
        worktree.path,
        "status",
        "--porcelain",
      ]);
      return stdout
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => line.slice(3).trim());
    } catch {
      return [];
    }
  }

  /**
   * The files a worktree changed relative to the commit it started from
   * (FR-W-3).
   *
   * Both the committed changes since the start commit and the files that are
   * still untracked are reported: the handoff describes everything the agent
   * did, not only what it left uncommitted.
   *
   * @param worktree - The worktree to look at.
   * @returns The paths of the changed files, sorted and without duplicates.
   */
  async changedSinceStart(worktree: WorktreeInfo): Promise<string[]> {
    if (!worktree.startCommit) return this.changedFiles(worktree);
    const files = new Set<string>();
    try {
      const { stdout } = await runGit([
        "-C",
        worktree.path,
        "diff",
        "--name-only",
        worktree.startCommit,
      ]);
      for (const line of stdout.split("\n")) {
        if (line.trim().length > 0) files.add(line.trim());
      }
    } catch {
      return this.changedFiles(worktree);
    }
    try {
      const { stdout } = await runGit([
        "-C",
        worktree.path,
        "ls-files",
        "--others",
        "--exclude-standard",
      ]);
      for (const line of stdout.split("\n")) {
        if (line.trim().length > 0) files.add(line.trim());
      }
    } catch {
      // The untracked list is an addition; the diff is already there.
    }
    return [...files].sort();
  }

  /**
   * Removes the worktree of a task and its branch (FR-W-5).
   *
   * This is the deliberate "discard" of the interface: whatever the worktree
   * still holds is thrown away with it, and the branch is deleted as well.
   *
   * @param worktree - The worktree to discard.
   * @returns What the discard did.
   */
  async discard(worktree: WorktreeInfo): Promise<WorktreeCleanup> {
    const changed = await this.changedFiles(worktree);
    if (existsSync(worktree.path)) {
      try {
        await runGit([
          "-C",
          worktree.workspace,
          "worktree",
          "remove",
          "--force",
          worktree.path,
        ]);
      } catch {
        return {
          removed: false,
          branchKept: true,
          changedFiles: changed,
          reason: "Git refused to remove the worktree; everything is kept.",
        };
      }
    }
    try {
      await runGit(["-C", worktree.workspace, "branch", "-D", worktree.branch]);
    } catch {
      return {
        removed: true,
        branchKept: true,
        changedFiles: changed,
        reason:
          "The worktree was removed, but git refused to delete its branch.",
      };
    }
    return { removed: true, branchKept: false, changedFiles: changed };
  }

  /**
   * Removes the worktree of a task when nothing was changed in it.
   *
   * The branch is kept in either case (FR-W-5).
   *
   * @param worktree - The worktree to clean up.
   * @returns What the cleanup did.
   */
  async cleanup(worktree: WorktreeInfo): Promise<WorktreeCleanup> {
    const changed = await this.changedFiles(worktree);
    if (changed.length > 0) {
      return {
        removed: false,
        branchKept: true,
        changedFiles: changed,
        reason:
          "The worktree still has uncommitted changes; everything is kept.",
      };
    }
    try {
      await runGit([
        "-C",
        worktree.workspace,
        "worktree",
        "remove",
        worktree.path,
      ]);
    } catch {
      return {
        removed: false,
        branchKept: true,
        changedFiles: changed,
        reason: "Git refused to remove the worktree; everything is kept.",
      };
    }
    return { removed: true, branchKept: true, changedFiles: changed };
  }

  /**
   * The worktrees of a session.
   *
   * @param sessionId - The identifier the session is known by.
   * @returns The worktrees that are on disk.
   */
  list(sessionId: string): WorktreeInfo[] {
    const directory = this.directoryFor(sessionId);
    const found: WorktreeInfo[] = [];
    let entries: string[];
    try {
      entries = readdirSync(directory);
    } catch {
      return found;
    }
    for (const taskName of entries) {
      found.push({
        branch: `wagvobot/${sessionId}/${taskName}`,
        path: path.join(directory, taskName),
        taskName,
        sessionId,
        workspace: directory,
      });
    }
    return found;
  }
}

/**
 * Makes sure the directory of the worktrees exists.
 *
 * @param configDir - The configuration directory of the runtime.
 */
export function ensureWorktreeRoot(configDir: string): void {
  createPrivateDirectory(path.join(configDir, "worktrees"));
}
