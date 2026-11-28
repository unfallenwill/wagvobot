import { describe, expect, it } from "vitest";
import {
  FALLBACK_LOCAL_VARIABLES,
  gitEnvironment,
  localGitVariables,
} from "./git-environment.js";

describe("the git environment", () => {
  it("lists the local variables git exports", () => {
    const names = localGitVariables();
    expect(names).toContain("GIT_DIR");
    expect(names).toContain("GIT_INDEX_FILE");
    expect(names).toContain("GIT_WORK_TREE");
  });

  it("removes the local variables and keeps the rest", () => {
    const base = {
      PATH: "/usr/bin",
      HOME: "/home/probe",
      GIT_DIR: ".git",
      GIT_INDEX_FILE: ".git/index",
      GIT_WORK_TREE: ".",
    };
    const environment = gitEnvironment(base);
    expect(environment.PATH).toBe("/usr/bin");
    expect(environment.HOME).toBe("/home/probe");
    expect(environment).not.toHaveProperty("GIT_DIR");
    expect(environment).not.toHaveProperty("GIT_INDEX_FILE");
    expect(environment).not.toHaveProperty("GIT_WORK_TREE");
    // The caller's environment is copied, never changed.
    expect(base.GIT_DIR).toBe(".git");
  });

  it("covers every fallback variable when git can be asked", () => {
    const names = localGitVariables();
    for (const name of FALLBACK_LOCAL_VARIABLES) {
      expect(names).toContain(name);
    }
  });
});
