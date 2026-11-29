import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { projectRoot } from "../config.js";
import {
  cleanGitEnvironment,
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
});

describe("the git environment of a fixture", () => {
  it("drops every variable git sets for the repository it runs in", () => {
    const cleaned = cleanGitEnvironment({
      PATH: "/bin",
      GIT_INDEX_FILE: "/repo/.git/index",
      GIT_DIR: "/repo/.git",
      GIT_AUTHOR_NAME: "someone",
    });
    expect(cleaned).toEqual({ PATH: "/bin" });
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
