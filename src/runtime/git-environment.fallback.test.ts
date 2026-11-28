import { describe, expect, it, vi } from "vitest";

vi.mock("node:child_process", () => ({
  execFile: vi.fn(),
  execFileSync: vi.fn(() => {
    throw new Error("git is not installed");
  }),
}));

import {
  FALLBACK_LOCAL_VARIABLES,
  gitEnvironment,
  localGitVariables,
} from "./git-environment.js";

describe("the git environment without a usable git", () => {
  it("falls back to the documented list", () => {
    expect(localGitVariables()).toEqual(FALLBACK_LOCAL_VARIABLES);
  });

  it("uses the fallback to sanitise the environment", () => {
    const environment = gitEnvironment({ PATH: "/usr/bin", GIT_DIR: ".git" });
    expect(environment.PATH).toBe("/usr/bin");
    expect(environment).not.toHaveProperty("GIT_DIR");
  });
});
