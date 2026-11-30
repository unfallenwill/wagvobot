import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { projectRoot } from "../config.js";
import {
  currentCommit,
  FIXTURE_DATE,
  fixtureGitEnvironment,
  gitStatus,
  prepareFixture,
  restoreProtected,
} from "./fixture.js";

const FIXTURE = path.join(
  projectRoot(),
  "src",
  "eval",
  "tasks",
  "two-unrelated-edits",
  "fixture",
);

describe("the clean copy of a fixture", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "wagvobot-fixture-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    delete process.env.WAGVOBOT_EVAL_SENTINEL;
  });

  it("copies the fixture and commits it clean", () => {
    const copy = prepareFixture(FIXTURE, path.join(root, "first"));
    expect(copy.statusBefore).toBe("");
    expect(copy.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(gitStatus(copy.workspace)).toBe("");
    expect(currentCommit(copy.workspace)).toBe(copy.commit);
    expect(readdirSync(copy.workspace).sort()).toEqual([
      ".git",
      "greet.mjs",
      "math.mjs",
      "package.json",
      "verify.mjs",
    ]);
    expect(
      readFileSync(path.join(copy.workspace, "greet.mjs"), "utf-8"),
    ).toContain("Hello");
  });

  it("gives two copies of the same task the same commit", () => {
    const first = prepareFixture(FIXTURE, path.join(root, "one"));
    const second = prepareFixture(FIXTURE, path.join(root, "two"));
    expect(first.commit).toBe(second.commit);
    expect(first.statusBefore).toBe("");
    expect(second.statusBefore).toBe("");
  });

  it("refuses a fixture that does not exist", () => {
    expect(() =>
      prepareFixture(path.join(root, "absent"), path.join(root, "copy")),
    ).toThrow(/does not exist/);
  });

  it("refuses a workspace that already exists", () => {
    const workspace = path.join(root, "taken");
    prepareFixture(FIXTURE, workspace);
    expect(() => prepareFixture(FIXTURE, workspace)).toThrow(/already exists/);
  });

  it("does not run a repository-local fsmonitor when it reads the status", () => {
    const copy = prepareFixture(FIXTURE, path.join(root, "monitored"));
    const marker = path.join(root, "fsmonitor-ran");
    const hook = path.join(root, "fsmonitor.sh");
    writeFileSync(hook, `#!/bin/sh\ntouch "${marker}"\n`);
    chmodSync(hook, 0o755);
    appendFileSync(
      path.join(copy.workspace, ".git", "config"),
      `[core]\n\tfsmonitor = ${hook}\n`,
    );
    expect(gitStatus(copy.workspace)).toBe("");
    expect(existsSync(marker)).toBe(false);
  });

  it("refuses a status when the workspace selects a clean filter", () => {
    const copy = prepareFixture(FIXTURE, path.join(root, "filtered"));
    writeFileSync(
      path.join(copy.workspace, ".gitattributes"),
      "*.mjs filter=evil\n",
    );
    expect(() => gitStatus(copy.workspace)).toThrow(/clean filter/);
  });

  it("refuses a subdirectory .gitattributes that selects a filter", () => {
    const copy = prepareFixture(FIXTURE, path.join(root, "nested-filter"));
    mkdirSync(path.join(copy.workspace, "sub"), { recursive: true });
    writeFileSync(
      path.join(copy.workspace, "sub", ".gitattributes"),
      "* filter=evil\n",
    );
    expect(() => gitStatus(copy.workspace)).toThrow(/clean filter/);
  });

  it("refuses a filter named by a macro attribute in a subdirectory", () => {
    const copy = prepareFixture(FIXTURE, path.join(root, "macro-filter"));
    mkdirSync(path.join(copy.workspace, "sub"), { recursive: true });
    writeFileSync(
      path.join(copy.workspace, "sub", ".gitattributes"),
      "[attr]all filter=evil\n*.mjs all\n",
    );
    expect(() => gitStatus(copy.workspace)).toThrow(/clean filter/);
  });

  it("does not run a filter selected by .git/config.worktree", () => {
    const fixture = path.join(root, "worktree-fixture");
    mkdirSync(path.join(fixture, "sub"), { recursive: true });
    writeFileSync(path.join(fixture, "sub", "x.mjs"), "x\n");
    writeFileSync(path.join(fixture, "package.json"), "{}\n");
    const copy = prepareFixture(fixture, path.join(root, "worktree-copy"));
    const marker = path.join(root, "worktree-filter-ran");
    appendFileSync(
      path.join(copy.workspace, ".git", "config"),
      "[extensions]\n\tworktreeConfig = true\n",
    );
    writeFileSync(
      path.join(copy.workspace, ".git", "config.worktree"),
      `[filter "evil"]\n\tclean = touch "${marker}"; cat\n`,
    );
    writeFileSync(
      path.join(copy.workspace, "sub", ".gitattributes"),
      "* filter=evil\n",
    );
    writeFileSync(path.join(copy.workspace, "sub", "x.mjs"), "changed\n");
    expect(() => gitStatus(copy.workspace)).toThrow(/filter|configuration/);
    expect(existsSync(marker)).toBe(false);
  });

  it("refuses a .git file that names another git directory", () => {
    const copy = prepareFixture(FIXTURE, path.join(root, "gitfile"));
    const elsewhere = path.join(root, "elsewhere-git");
    renameSync(path.join(copy.workspace, ".git"), elsewhere);
    writeFileSync(path.join(copy.workspace, ".git"), `gitdir: ${elsewhere}\n`);
    expect(() => gitStatus(copy.workspace)).toThrow(/not a real directory/);
  });

  it("refuses a .git that is a symbolic link", () => {
    const copy = prepareFixture(FIXTURE, path.join(root, "gitlink"));
    const elsewhere = path.join(root, "linked-git");
    renameSync(path.join(copy.workspace, ".git"), elsewhere);
    symlinkSync(elsewhere, path.join(copy.workspace, ".git"), "dir");
    expect(() => gitStatus(copy.workspace)).toThrow(/not a real directory/);
  });

  it("does not run a post-index-change hook that core.hooksPath selects", () => {
    const copy = prepareFixture(FIXTURE, path.join(root, "hooked"));
    const marker = path.join(root, "custom-hook-ran");
    const hooks = path.join(root, "custom-hooks");
    mkdirSync(hooks);
    const hook = path.join(hooks, "post-index-change");
    writeFileSync(hook, `#!/bin/sh\ntouch "${marker}"\n`);
    chmodSync(hook, 0o755);
    appendFileSync(
      path.join(copy.workspace, ".git", "config"),
      `[core]\n\thooksPath = ${hooks}\n`,
    );
    writeFileSync(
      path.join(copy.workspace, "greet.mjs"),
      "export const greet = () => 'hi';\n",
    );
    expect(gitStatus(copy.workspace)).not.toBe("");
    expect(existsSync(marker)).toBe(false);
  });

  it("does not run a hook planted in .git/hooks", () => {
    const copy = prepareFixture(FIXTURE, path.join(root, "planted-hook"));
    const marker = path.join(root, "default-hook-ran");
    const hook = path.join(
      copy.workspace,
      ".git",
      "hooks",
      "post-index-change",
    );
    writeFileSync(hook, `#!/bin/sh\ntouch "${marker}"\n`);
    chmodSync(hook, 0o755);
    writeFileSync(
      path.join(copy.workspace, "greet.mjs"),
      "export const greet = () => 'hi';\n",
    );
    expect(gitStatus(copy.workspace)).not.toBe("");
    expect(existsSync(marker)).toBe(false);
  });
});

describe("restoring the protected paths of a fixture", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "wagvobot-restore-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("restores a protected file the agent changed", () => {
    const copy = prepareFixture(FIXTURE, path.join(root, "file"));
    writeFileSync(path.join(copy.workspace, "greet.mjs"), "changed\n");
    expect(restoreProtected(FIXTURE, copy.workspace, ["greet.mjs"])).toEqual([
      "greet.mjs",
    ]);
    expect(readFileSync(path.join(copy.workspace, "greet.mjs"), "utf-8")).toBe(
      readFileSync(path.join(FIXTURE, "greet.mjs"), "utf-8"),
    );
    expect(restoreProtected(FIXTURE, copy.workspace, ["greet.mjs"])).toEqual(
      [],
    );
  });

  it("restores a missing protected file", () => {
    const copy = prepareFixture(FIXTURE, path.join(root, "missing"));
    rmSync(path.join(copy.workspace, "verify.mjs"));
    expect(restoreProtected(FIXTURE, copy.workspace, ["verify.mjs"])).toEqual([
      "verify.mjs",
    ]);
    expect(existsSync(path.join(copy.workspace, "verify.mjs"))).toBe(true);
  });

  it("restores a protected directory whole, so an added file is gone", () => {
    const fixture = path.join(root, "directory-fixture");
    mkdirSync(path.join(fixture, "test"), { recursive: true });
    writeFileSync(path.join(fixture, "test", "slug.test.mjs"), "one\n");
    writeFileSync(path.join(fixture, "verify.mjs"), "ok\n");
    const copy = prepareFixture(fixture, path.join(root, "directory"));
    writeFileSync(path.join(copy.workspace, "test", "added.mjs"), "two\n");
    writeFileSync(path.join(copy.workspace, "test", "slug.test.mjs"), "gone\n");
    expect(restoreProtected(fixture, copy.workspace, ["test/"])).toEqual([
      "test/",
    ]);
    expect(existsSync(path.join(copy.workspace, "test", "added.mjs"))).toBe(
      false,
    );
    expect(
      readFileSync(path.join(copy.workspace, "test", "slug.test.mjs"), "utf-8"),
    ).toBe("one\n");
  });

  it("restores a file whose bytes differ but whose size matches", () => {
    const copy = prepareFixture(FIXTURE, path.join(root, "same-size"));
    const original = readFileSync(path.join(FIXTURE, "greet.mjs"), "utf-8");
    writeFileSync(
      path.join(copy.workspace, "greet.mjs"),
      "x".repeat(original.length),
    );
    expect(restoreProtected(FIXTURE, copy.workspace, ["greet.mjs"])).toEqual([
      "greet.mjs",
    ]);
    expect(readFileSync(path.join(copy.workspace, "greet.mjs"), "utf-8")).toBe(
      original,
    );
  });

  it("restores a protected file the agent replaced with a directory", () => {
    const copy = prepareFixture(FIXTURE, path.join(root, "wrong-kind"));
    rmSync(path.join(copy.workspace, "greet.mjs"));
    mkdirSync(path.join(copy.workspace, "greet.mjs"));
    writeFileSync(path.join(copy.workspace, "greet.mjs", "inside"), "x\n");
    expect(restoreProtected(FIXTURE, copy.workspace, ["greet.mjs"])).toEqual([
      "greet.mjs",
    ]);
    expect(() => readdirSync(path.join(copy.workspace, "greet.mjs"))).toThrow();
    expect(readFileSync(path.join(copy.workspace, "greet.mjs"), "utf-8")).toBe(
      readFileSync(path.join(FIXTURE, "greet.mjs"), "utf-8"),
    );
  });

  it("leaves every protected path that still matches the fixture", () => {
    const copy = prepareFixture(FIXTURE, path.join(root, "clean"));
    expect(
      restoreProtected(FIXTURE, copy.workspace, ["greet.mjs", "math.mjs"]),
    ).toEqual([]);
  });

  it("leaves a protected directory of several files that still matches", () => {
    const fixture = path.join(root, "same-fixture");
    mkdirSync(path.join(fixture, "test", "nested"), { recursive: true });
    writeFileSync(path.join(fixture, "test", "slug.test.mjs"), "one\n");
    writeFileSync(path.join(fixture, "test", "nested", "helper.mjs"), "two\n");
    const copy = prepareFixture(fixture, path.join(root, "same"));
    expect(restoreProtected(fixture, copy.workspace, ["test"])).toEqual([]);
  });

  it("restores a protected directory where a file was renamed", () => {
    const fixture = path.join(root, "renamed-fixture");
    mkdirSync(path.join(fixture, "test"), { recursive: true });
    writeFileSync(path.join(fixture, "test", "slug.test.mjs"), "one\n");
    writeFileSync(path.join(fixture, "test", "helper.mjs"), "two\n");
    const copy = prepareFixture(fixture, path.join(root, "renamed"));
    renameSync(
      path.join(copy.workspace, "test", "helper.mjs"),
      path.join(copy.workspace, "test", "other.mjs"),
    );
    expect(restoreProtected(fixture, copy.workspace, ["test"])).toEqual([
      "test",
    ]);
    expect(readdirSync(path.join(copy.workspace, "test")).sort()).toEqual([
      "helper.mjs",
      "slug.test.mjs",
    ]);
  });

  it("restores a protected directory where one file of several changed", () => {
    const fixture = path.join(root, "one-changed-fixture");
    mkdirSync(path.join(fixture, "test", "nested"), { recursive: true });
    writeFileSync(path.join(fixture, "test", "slug.test.mjs"), "one\n");
    writeFileSync(path.join(fixture, "test", "nested", "helper.mjs"), "two\n");
    const copy = prepareFixture(fixture, path.join(root, "one-changed"));
    writeFileSync(
      path.join(copy.workspace, "test", "nested", "helper.mjs"),
      "x\n",
    );
    expect(restoreProtected(fixture, copy.workspace, ["test"])).toEqual([
      "test",
    ]);
    expect(
      readFileSync(
        path.join(copy.workspace, "test", "nested", "helper.mjs"),
        "utf-8",
      ),
    ).toBe("two\n");
    expect(
      readFileSync(path.join(copy.workspace, "test", "slug.test.mjs"), "utf-8"),
    ).toBe("one\n");
  });

  it("restores a protected directory whose copy cannot be read", () => {
    const fixture = path.join(root, "unreadable-fixture");
    mkdirSync(path.join(fixture, "test"), { recursive: true });
    writeFileSync(path.join(fixture, "test", "slug.test.mjs"), "one\n");
    const copy = prepareFixture(fixture, path.join(root, "unreadable"));
    const target = path.join(copy.workspace, "test");
    chmodSync(target, 0o000);
    try {
      expect(restoreProtected(fixture, copy.workspace, ["test"])).toEqual([
        "test",
      ]);
    } finally {
      // The directory is a fresh copy again, or still unreadable when the
      // call failed: either way the cleanup must be able to remove it.
      chmodSync(target, 0o700);
    }
    expect(readFileSync(path.join(target, "slug.test.mjs"), "utf-8")).toBe(
      "one\n",
    );
  });
});

describe("the git environment of a fixture", () => {
  it("does not carry the user's environment into git", () => {
    const previous = process.env.GIT_INDEX_FILE;
    process.env.WAGVOBOT_EVAL_SENTINEL = "secret-value";
    process.env.GIT_INDEX_FILE = "/repo/.git/index";
    try {
      const env = fixtureGitEnvironment();
      expect(env.WAGVOBOT_EVAL_SENTINEL).toBeUndefined();
      expect(env.GIT_INDEX_FILE).toBeUndefined();
    } finally {
      delete process.env.WAGVOBOT_EVAL_SENTINEL;
      if (previous === undefined) delete process.env.GIT_INDEX_FILE;
      else process.env.GIT_INDEX_FILE = previous;
    }
  });

  it("pins the author, the committer and the date", () => {
    const env = fixtureGitEnvironment();
    expect(env.GIT_AUTHOR_NAME).toBe("wagvobot eval");
    expect(env.GIT_COMMITTER_NAME).toBe("wagvobot eval");
    expect(env.GIT_AUTHOR_DATE).toBe(FIXTURE_DATE);
    expect(env.GIT_COMMITTER_DATE).toBe(FIXTURE_DATE);
    expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(env.GIT_CONFIG_GLOBAL).toBe(os.devNull);
  });
});
