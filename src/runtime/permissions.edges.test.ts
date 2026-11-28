import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { matchPermissionOptions } from "./acp/adapter.js";
import {
  DEFAULT_PERMISSION_RULES,
  extractCommand,
  guardedReason,
  isInsideScope,
  judgePermission,
  judgeSegment,
  matchesRule,
  type PermissionContext,
  type PermissionRequestInput,
  type PermissionRuleSet,
} from "./permissions.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * The option set codex-acp offered, as the probe recorded it.
 */
const CODEX_OPTIONS = [
  { optionId: "allow_once", name: "Allow", kind: "allow_once" },
  {
    optionId: "allow_session",
    name: "Allow for this session",
    kind: "allow_always",
  },
  { optionId: "allow_always", name: "Always allow", kind: "allow_always" },
  { optionId: "cancel", name: "Cancel", kind: "reject_once" },
];

/**
 * A fresh directory for a test.
 *
 * @returns The path of the directory.
 */
function scratch(): string {
  const directory = mkdtempSync(
    path.join(os.tmpdir(), "wagvobot-permissions-"),
  );
  directories.push(directory);
  return directory;
}

/**
 * The context the engine works in.
 *
 * @param scope - The directory the agent may work in.
 * @param rules - The rules the user wrote.
 * @returns The scope, the rules and the matcher.
 */
function context(
  scope: string,
  rules: PermissionRuleSet = DEFAULT_PERMISSION_RULES,
): PermissionContext {
  return {
    scope: { workingDirectory: scope },
    rules,
    matchPermission: matchPermissionOptions,
  };
}

/**
 * A permission request of the kind codex-acp sends.
 *
 * @param command - The command the agent wants to run.
 * @param options - The options the agent offered.
 * @returns The request as the runtime reads it.
 */
function request(
  command: string,
  options = CODEX_OPTIONS,
): PermissionRequestInput {
  return {
    agentPath: "/root",
    kind: "execute",
    title: "",
    rawInput: { command },
    options,
  };
}

describe("the edges of the rules", () => {
  it("reads a command out of a nested input", () => {
    expect(extractCommand({ input: { command: "ls" } })).toBe("ls");
    expect(extractCommand({ input: { other: "ls" } })).toBe("");
  });

  it("takes the scope itself as inside the scope", () => {
    const scope = scratch();
    expect(isInsideScope(scope, scope)).toBe(true);
  });

  it("matches no rule when the rule is empty", () => {
    expect(matchesRule("ls", "")).toBe(false);
  });

  it("judges an empty command", () => {
    const scope = scratch();
    const decision = judgeSegment("", { workingDirectory: scope });
    expect(decision.approved).toBe(false);
    expect(decision.rule).toBe("unreadable");
  });

  it("judges a command that starts with a flag", () => {
    const scope = scratch();
    const decision = judgeSegment("-x", { workingDirectory: scope });
    expect(decision.approved).toBe(false);
    expect(decision.rule).toBe("unreadable");
  });

  it("judges a find that deletes", () => {
    const scope = scratch();
    const decision = judgeSegment("find . -delete", {
      workingDirectory: scope,
    });
    expect(decision.approved).toBe(false);
    expect(decision.reason).toContain("-delete");
  });

  it("judges a find that runs a command", () => {
    const scope = scratch();
    const decision = judgeSegment("find . -exec rm {}", {
      workingDirectory: scope,
    });
    expect(decision.approved).toBe(false);
    expect(decision.reason).toContain("-exec");
  });

  it("judges a find that deletes outside a protected path", () => {
    const scope = scratch();
    expect(guardedReason("find . -delete", scope)).toBeNull();
    expect(guardedReason("find /etc -delete", scope)).toContain("/etc");
  });

  it("judges a recursive delete without an operand", () => {
    const scope = scratch();
    expect(guardedReason("rm -rf", scope)).toBeNull();
  });

  it("judges a publish", () => {
    const scope = scratch();
    const decision = judgeSegment("npm publish", {
      workingDirectory: scope,
    });
    expect(decision.approved).toBe(false);
    expect(decision.rule).toBe("network and publish");
  });

  it("judges an npm script that is not a build", () => {
    const scope = scratch();
    const decision = judgeSegment("npm run deploy", {
      workingDirectory: scope,
    });
    expect(decision.approved).toBe(false);
    expect(decision.rule).toBe("build and test");
  });

  it("judges a git reset that is hard", () => {
    const scope = scratch();
    const decision = judgeSegment("git reset --hard", {
      workingDirectory: scope,
    });
    expect(decision.approved).toBe(false);
    expect(decision.reason).toContain("loses changes");
  });

  it("judges a git branch", () => {
    const scope = scratch();
    const decision = judgeSegment("git branch", { workingDirectory: scope });
    expect(decision.approved).toBe(true);
  });

  it("judges a write whose target cannot be read", () => {
    const scope = scratch();
    const decision = judgeSegment("touch -c", { workingDirectory: scope });
    expect(decision.approved).toBe(false);
    expect(decision.rule).toBe("write files");
  });

  it("judges a command line that holds no command", () => {
    const scope = scratch();
    const outcome = judgePermission(
      { ...request(""), rawInput: { command: "   " } },
      context(scope),
    );
    expect(outcome.approved).toBe(false);
  });

  it("judges a request that carries no command at all", () => {
    const scope = scratch();
    const outcome = judgePermission(
      { ...request(""), rawInput: { nothing: true } },
      context(scope),
    );
    expect(outcome.approved).toBe(false);
    expect(outcome.rule).toBe("unreadable");
  });
});
