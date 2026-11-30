import { describe, expect, it } from "vitest";
import {
  AGENT_ENV_WHITELIST,
  launchEnvironment,
  whitelistedAgentEnvironment,
} from "./agent-env.js";

describe("the whitelisted environment of an evaluation agent", () => {
  it("keeps the whitelisted variables and the locale family", () => {
    const clean = whitelistedAgentEnvironment({
      PATH: "/bin",
      HOME: "/home/user",
      TMPDIR: "/tmp",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
      LC_MESSAGES: "en_US.UTF-8",
      TERM: "xterm",
    });
    expect(clean).toEqual({
      PATH: "/bin",
      HOME: "/home/user",
      TMPDIR: "/tmp",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
      LC_MESSAGES: "en_US.UTF-8",
      TERM: "xterm",
    });
  });

  it("drops the tokens and everything else of the terminal", () => {
    const clean = whitelistedAgentEnvironment({
      PATH: "/bin",
      GITHUB_TOKEN: "secret",
      AWS_SECRET_ACCESS_KEY: "secret",
      OPENAI_API_KEY: "secret",
      WAGVOBOT_EVAL_SENTINEL: "secret",
      EMPTY: undefined,
    });
    expect(clean).toEqual({ PATH: "/bin" });
  });

  it("names PATH among the variables an agent needs", () => {
    expect(AGENT_ENV_WHITELIST).toContain("PATH");
    expect(AGENT_ENV_WHITELIST).toContain("HOME");
    expect(AGENT_ENV_WHITELIST).toContain("TMPDIR");
  });
});

describe("the environment of a launched agent process", () => {
  it("is exactly the given environment when it is the only one", () => {
    process.env.WAGVOBOT_EVAL_SENTINEL = "secret";
    try {
      expect(launchEnvironment({ PATH: "/bin" }, true)).toEqual({
        PATH: "/bin",
      });
    } finally {
      delete process.env.WAGVOBOT_EVAL_SENTINEL;
    }
  });

  it("inherits the parent environment when it is not", () => {
    process.env.WAGVOBOT_EVAL_SENTINEL = "secret";
    try {
      const env = launchEnvironment({ EXTRA: "value" }, false);
      expect(env.WAGVOBOT_EVAL_SENTINEL).toBe("secret");
      expect(env.EXTRA).toBe("value");
    } finally {
      delete process.env.WAGVOBOT_EVAL_SENTINEL;
    }
  });

  it("takes an absent environment as an empty one", () => {
    expect(launchEnvironment(undefined, true)).toEqual({});
  });
});
