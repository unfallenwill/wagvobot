import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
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
