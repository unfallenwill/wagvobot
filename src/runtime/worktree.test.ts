import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runGit } from "./git-environment.js";
import { ensureWorktreeRoot, WorktreeManager } from "./worktree.js";
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * A fresh directory for a test.
 *
 * @returns The path of the directory.
 */
function scratch(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-worktree-"));
  directories.push(directory);
  return directory;
}

/**
 * A git repository with one commit.
 *
 * @returns The path of the repository.
 */
async function gitRepository(): Promise<string> {
  const directory = scratch();
  await runGit(["init", "-q", "-b", "main", directory]);
  await runGit(["-C", directory, "config", "user.email", "probe@example.com"]);
  await runGit(["-C", directory, "config", "user.name", "Probe"]);
  writeFileSync(path.join(directory, "README.md"), "hello\n");
  await runGit(["-C", directory, "add", "."]);
  await runGit(["-C", directory, "commit", "-q", "-m", "first"]);
  return directory;
}

describe("the worktrees", () => {
  it("creates the branch and the directory under the configuration directory", async () => {
    const configDir = scratch();
    const workspace = await gitRepository();
    const manager = new WorktreeManager(configDir);
    const worktree = await manager.create("s-1", "auth", workspace);
    expect(worktree.branch).toBe("wagvobot/s-1/auth");
    expect(worktree.path).toBe(
      path.join(configDir, "worktrees", "s-1", "auth"),
    );
    expect(statSync(worktree.path).isDirectory()).toBe(true);
  });

  it("gives the directory of the worktree the permissions of the state", async () => {
    const configDir = scratch();
    const workspace = await gitRepository();
    const manager = new WorktreeManager(configDir);
    const worktree = await manager.create("s-1", "auth", workspace);
    expect(statSync(worktree.path).mode & 0o777).toBe(0o700);
  });

  it("refuses a working directory that is not a git repository", async () => {
    const configDir = scratch();
    const manager = new WorktreeManager(configDir);
    await expect(manager.create("s-1", "auth", scratch())).rejects.toThrow(
      /not a git repository/,
    );
  });

  it("lists the files that changed in the worktree", async () => {
    const configDir = scratch();
    const workspace = await gitRepository();
    const manager = new WorktreeManager(configDir);
    const worktree = await manager.create("s-1", "auth", workspace);
    expect(await manager.changedFiles(worktree)).toEqual([]);
    writeFileSync(path.join(worktree.path, "new.txt"), "x\n");
    expect(await manager.changedFiles(worktree)).toEqual(["new.txt"]);
  });

  it("removes the worktree when nothing changed and keeps the branch", async () => {
    const configDir = scratch();
    const workspace = await gitRepository();
    const manager = new WorktreeManager(configDir);
    const worktree = await manager.create("s-1", "auth", workspace);
    const cleanup = await manager.cleanup(worktree);
    expect(cleanup.removed).toBe(true);
    expect(cleanup.branchKept).toBe(true);
    const branches = await runGit([
      "-C",
      workspace,
      "branch",
      "--list",
      "wagvobot/s-1/auth",
    ]);
    expect(branches.stdout).toContain("wagvobot/s-1/auth");
  });

  it("keeps everything when the worktree still has changes", async () => {
    const configDir = scratch();
    const workspace = await gitRepository();
    const manager = new WorktreeManager(configDir);
    const worktree = await manager.create("s-1", "auth", workspace);
    writeFileSync(path.join(worktree.path, "new.txt"), "x\n");
    const cleanup = await manager.cleanup(worktree);
    expect(cleanup.removed).toBe(false);
    expect(cleanup.changedFiles).toEqual(["new.txt"]);
    expect(statSync(worktree.path).isDirectory()).toBe(true);
  });

  it("records the commit the worktree was created from", async () => {
    const configDir = scratch();
    const workspace = await gitRepository();
    const head = await runGit(["-C", workspace, "rev-parse", "HEAD"]);
    const manager = new WorktreeManager(configDir);
    const worktree = await manager.create("s-1", "auth", workspace);
    expect(worktree.startCommit).toBe(head.stdout.trim());
  });

  it("lists the files changed since the start commit, committed or not", async () => {
    const configDir = scratch();
    const workspace = await gitRepository();
    const manager = new WorktreeManager(configDir);
    const worktree = await manager.create("s-1", "auth", workspace);
    writeFileSync(path.join(worktree.path, "untracked.txt"), "x\n");
    writeFileSync(path.join(worktree.path, "README.md"), "changed\n");
    await runGit(["-C", worktree.path, "add", "README.md"]);
    await runGit([
      "-C",
      worktree.path,
      "commit",
      "-q",
      "-m",
      "change the readme",
    ]);
    expect(await manager.changedSinceStart(worktree)).toEqual([
      "README.md",
      "untracked.txt",
    ]);
    // The uncommitted check does not count what was committed.
    expect(await manager.changedFiles(worktree)).toEqual(["untracked.txt"]);
  });

  it("discards the worktree and its branch", async () => {
    const configDir = scratch();
    const workspace = await gitRepository();
    const manager = new WorktreeManager(configDir);
    const worktree = await manager.create("s-1", "auth", workspace);
    writeFileSync(path.join(worktree.path, "new.txt"), "x\n");
    const discard = await manager.discard(worktree);
    expect(discard.removed).toBe(true);
    expect(discard.branchKept).toBe(false);
    expect(discard.changedFiles).toEqual(["new.txt"]);
    expect(() => statSync(worktree.path)).toThrow();
    const branches = await runGit([
      "-C",
      workspace,
      "branch",
      "--list",
      "wagvobot/s-1/auth",
    ]);
    expect(branches.stdout.trim()).toBe("");
  });

  it("works when a pre-commit hook has exported its git environment", async () => {
    const configDir = scratch();
    const workspace = await gitRepository();
    const manager = new WorktreeManager(configDir);
    // Git exports these into the environment of the commands its hooks run.
    vi.stubEnv("GIT_DIR", ".git");
    vi.stubEnv("GIT_INDEX_FILE", ".git/index");
    vi.stubEnv("GIT_WORK_TREE", ".");
    try {
      const worktree = await manager.create("s-hook", "auth", workspace);
      writeFileSync(path.join(worktree.path, "new.txt"), "x\n");
      expect(await manager.changedSinceStart(worktree)).toEqual(["new.txt"]);
      const cleanup = await manager.cleanup(worktree);
      expect(cleanup.removed).toBe(false);
      expect(cleanup.changedFiles).toEqual(["new.txt"]);
      const discard = await manager.discard(worktree);
      expect(discard.removed).toBe(true);
      expect(discard.branchKept).toBe(false);
      expect(() => statSync(worktree.path)).toThrow();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("falls back to the uncommitted files when no start commit is known", async () => {
    const configDir = scratch();
    const workspace = await gitRepository();
    const manager = new WorktreeManager(configDir);
    const worktree = await manager.create("s-1", "auth", workspace);
    writeFileSync(path.join(worktree.path, "new.txt"), "x\n");
    const { startCommit: _startCommit, ...withoutStart } = worktree;
    void _startCommit;
    expect(await manager.changedSinceStart(withoutStart)).toEqual(["new.txt"]);
    expect(
      await manager.changedSinceStart({
        ...worktree,
        startCommit: "not-a-sha",
      }),
    ).toEqual(["new.txt"]);
  });

  it("keeps everything when git refuses to remove a worktree", async () => {
    const configDir = scratch();
    const workspace = await gitRepository();
    const manager = new WorktreeManager(configDir);
    const worktree = await manager.create("s-1", "auth", workspace);
    // A directory that is not a registered worktree: git refuses to remove it.
    rmSync(worktree.path, { recursive: true, force: true });
    mkdirSync(worktree.path);
    writeFileSync(path.join(worktree.path, "stray.txt"), "x\n");
    const cleanup = await manager.cleanup(worktree);
    expect(cleanup.removed).toBe(false);
    expect(cleanup.reason).toContain("refused");
  });

  it("keeps the branch when git refuses to delete it", async () => {
    const configDir = scratch();
    const workspace = await gitRepository();
    const manager = new WorktreeManager(configDir);
    const worktree = await manager.create("s-1", "auth", workspace);
    // The branch is checked out, so git refuses to delete it.
    rmSync(worktree.path, { recursive: true, force: true });
    const discard = await manager.discard(worktree);
    expect(discard.removed).toBe(true);
    expect(discard.branchKept).toBe(true);
    expect(discard.reason).toContain("refused to delete its branch");
  });

  it("makes sure the directory of the worktrees exists", () => {
    const configDir = scratch();
    ensureWorktreeRoot(configDir);
    const root = path.join(configDir, "worktrees");
    expect(statSync(root).isDirectory()).toBe(true);
    expect(statSync(root).mode & 0o777).toBe(0o700);
  });

  it("tightens the mode of a worktree root that already existed", () => {
    const configDir = scratch();
    const root = path.join(configDir, "worktrees");
    mkdirSync(root, { recursive: true });
    chmodSync(root, 0o755);
    ensureWorktreeRoot(configDir);
    expect(statSync(root).mode & 0o777).toBe(0o700);
  });

  it("lists the worktrees of a session", async () => {
    const configDir = scratch();
    const workspace = await gitRepository();
    const manager = new WorktreeManager(configDir);
    await manager.create("s-1", "auth", workspace);
    expect(manager.list("s-1").map((item) => item.taskName)).toEqual(["auth"]);
    expect(manager.list("s-2")).toEqual([]);
  });
});
