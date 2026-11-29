import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { matchPermissionOptions } from "./acp/adapter.js";
import {
  judgeUnattendedPermission,
  type PermissionContext,
} from "./permissions.js";
import type { PermissionOptionView } from "./types.js";

const OPTIONS: readonly PermissionOptionView[] = [
  { optionId: "allow", name: "Allow", kind: "allow_once" },
  { optionId: "reject", name: "Reject", kind: "reject_once" },
];

describe("the unattended permission policy", () => {
  let workspace: string;
  let context: PermissionContext;

  beforeEach(() => {
    workspace = mkdtempSync(path.join(os.tmpdir(), "wagvobot-scope-"));
    context = {
      scope: { workingDirectory: workspace },
      rules: { allow: [], ask: [], deny: [] },
      matchPermission: matchPermissionOptions,
    };
  });

  afterEach(() => {
    rmSync(workspace, { recursive: true, force: true });
  });

  /**
   * Judges one command under the unattended policy.
   *
   * @param command - The command the agent asks about.
   * @param options - The options the agent offered.
   * @returns What the policy decided.
   */
  function judge(
    command: string,
    options: readonly PermissionOptionView[] = OPTIONS,
  ) {
    return judgeUnattendedPermission(
      {
        agentPath: "/root",
        kind: "execute",
        title: command,
        rawInput: { command },
        options,
      },
      context,
    );
  }

  it("approves a read inside the working directory exactly once", () => {
    const decision = judge("cat notes.txt");
    expect(decision.approved).toBe(true);
    expect(decision.optionId).toBe("allow");
    expect(decision.rule).toBe("read files");
  });

  it("approves a write inside the working directory", () => {
    const decision = judge(`touch ${path.join(workspace, "new.txt")}`);
    expect(decision.approved).toBe(true);
    expect(decision.optionId).toBe("allow");
  });

  it("approves a local git command and a build", () => {
    expect(judge("git status").approved).toBe(true);
    expect(judge("node --test").approved).toBe(false);
    expect(judge("npm test").approved).toBe(true);
  });

  it("denies a read outside the working directory", () => {
    for (const command of [
      "cat /etc/passwd",
      "grep root /etc/shadow",
      "cat ../outside.txt",
      "ls ~",
    ]) {
      const decision = judge(command);
      expect(decision.approved).toBe(false);
      expect(decision.rule).toBe("outside the working scope");
      expect(decision.optionId).toBeUndefined();
    }
  });

  it("allows an absolute path that stays inside the working directory", () => {
    const decision = judge(`cat ${path.join(workspace, "notes.txt")}`);
    expect(decision.approved).toBe(true);
  });

  it("approves a delete inside the working directory exactly once", () => {
    for (const command of [
      "rm notes.txt",
      "rm -rf build",
      "find . -name '*.tmp' -delete",
    ]) {
      const decision = judge(command);
      expect(decision.approved).toBe(true);
      expect(decision.optionId).toBe("allow");
      expect(decision.rule).toBe("delete inside the working scope");
    }
  });

  it("denies a delete outside the scope, of a credential or of root", () => {
    expect(judge("rm /etc/passwd").rule).toBe("outside the working scope");
    expect(judge("rm ../outside.txt").rule).toBe("outside the working scope");
    expect(judge("rm ~/.ssh/id_rsa").rule).toBe("credentials");
    expect(judge("rm -rf /").rule).toBe("hard guard");
    expect(judge("find / -delete").rule).toBe("hard guard");
  });

  it("does not let a user allow rule pass the working scope", () => {
    const decision = judgeUnattendedPermission(
      {
        agentPath: "/root",
        kind: "execute",
        title: "cat /etc/passwd",
        rawInput: { command: "cat /etc/passwd" },
        options: OPTIONS,
      },
      { ...context, rules: { allow: ["cat"], ask: [], deny: [] } },
    );
    expect(decision.approved).toBe(false);
    expect(decision.rule).toBe("outside the working scope");
  });

  it("denies a hard-guarded command", () => {
    const decision = judge("sudo ls");
    expect(decision.approved).toBe(false);
    expect(decision.rule).toBe("hard guard");
  });

  it("denies a command that reaches the network", () => {
    const push = judge("git push origin main");
    expect(push.approved).toBe(false);
    expect(push.rule).toBe("local git");
    const publish = judge("npm publish");
    expect(publish.approved).toBe(false);
    expect(publish.rule).toBe("network and publish");
    const install = judge("npm install left-pad");
    expect(install.approved).toBe(false);
    expect(install.rule).toBe("install dependencies");
  });

  it("denies a credential and an unrecognised request", () => {
    expect(judge("cat ~/.ssh/id_rsa").rule).toBe("credentials");
    const unrecognised = judge("ls", []);
    expect(unrecognised.approved).toBe(false);
    expect(unrecognised.rule).toBe("unrecognised options");
  });

  it("denies a command it cannot read", () => {
    const decision = judge("");
    expect(decision.approved).toBe(false);
    expect(decision.rule).toBe("unreadable");
  });

  it("keeps the engine's approval of a find that only reads", () => {
    const decision = judge("find . -name '*.mjs'");
    expect(decision.approved).toBe(true);
  });
});
