import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { matchPermissionOptions } from "./acp/adapter.js";
import {
  DEFAULT_PERMISSION_RULES,
  extractCommand,
  isInsideScope,
  judgePermission,
  matchesRule,
  splitCommand,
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
 * @returns What the engine needs to know besides the request.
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
 * @returns The request as the runtime sees it.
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

describe("the shape of the raw input", () => {
  it("takes the command out of the shapes agents use", () => {
    expect(extractCommand({ command: "ls" })).toBe("ls");
    expect(extractCommand({ cmd: "ls" })).toBe("ls");
    expect(extractCommand({ script: "ls" })).toBe("ls");
    expect(extractCommand({ command_line: "ls" })).toBe("ls");
    expect(extractCommand({ input: { command: "ls" } })).toBe("ls");
    expect(extractCommand("ls")).toBe("ls");
  });

  it("has no command when there is none", () => {
    expect(extractCommand({})).toBe("");
    expect(extractCommand(undefined)).toBe("");
    expect(extractCommand(42)).toBe("");
  });
});

describe("the commands of a line", () => {
  it("splits a line on the operators", () => {
    expect(splitCommand("a && b")).toEqual(["a", "b"]);
    expect(splitCommand("a; b")).toEqual(["a", "b"]);
    expect(splitCommand("a | b")).toEqual(["a", "b"]);
    expect(splitCommand("a && b || c ; d")).toEqual(["a", "b", "c", "d"]);
  });

  it("splits a line on a line break, which the shell runs as two commands", () => {
    expect(splitCommand("cat notes.txt\nrm -rf /etc")).toEqual([
      "cat notes.txt",
      "rm -rf /etc",
    ]);
    expect(splitCommand("cat notes.txt\r\nls")).toEqual([
      "cat notes.txt",
      "ls",
    ]);
  });

  it("matches a rule by its leading tokens", () => {
    expect(matchesRule("sudo ls -la", "sudo")).toBe(true);
    expect(matchesRule("ls -la", "sudo")).toBe(false);
    expect(matchesRule("npm test --watch", "npm test")).toBe(true);
    expect(matchesRule("npm install x", "npm test")).toBe(false);
  });
});

describe("the rules of the engine", () => {
  it("approves a read", () => {
    const scope = scratch();
    const outcome = judgePermission(request("cat notes.txt"), context(scope));
    expect(outcome.approved).toBe(true);
    expect(outcome.rule).toBe("read files");
  });

  it("approves a write inside the scope", () => {
    const scope = scratch();
    const outcome = judgePermission(request("touch notes.txt"), context(scope));
    expect(outcome.approved).toBe(true);
    expect(outcome.rule).toBe("write files");
  });

  it("asks for a write outside the scope", () => {
    const scope = scratch();
    const outcome = judgePermission(
      request("touch /etc/notes.txt"),
      context(scope),
    );
    expect(outcome.approved).toBe(false);
    expect(outcome.rule).toBe("outside the working scope");
  });

  it("asks for every delete", () => {
    const scope = scratch();
    const outcome = judgePermission(request("rm notes.txt"), context(scope));
    expect(outcome.approved).toBe(false);
    expect(outcome.rule).toBe("delete");
  });

  it("approves a local git commit", () => {
    const scope = scratch();
    const outcome = judgePermission(request("git commit -m x"), context(scope));
    expect(outcome.approved).toBe(true);
    expect(outcome.rule).toBe("local git");
  });

  it("asks for a git push", () => {
    const scope = scratch();
    const outcome = judgePermission(request("git push"), context(scope));
    expect(outcome.approved).toBe(false);
    expect(outcome.rule).toBe("local git");
  });

  it("approves a build", () => {
    const scope = scratch();
    const outcome = judgePermission(request("npm test"), context(scope));
    expect(outcome.approved).toBe(true);
    expect(outcome.rule).toBe("build and test");
  });

  it("asks for an install", () => {
    const scope = scratch();
    const outcome = judgePermission(
      request("npm install left-pad"),
      context(scope),
    );
    expect(outcome.approved).toBe(false);
    expect(outcome.rule).toBe("install dependencies");
  });

  it("asks for a command it does not know", () => {
    const scope = scratch();
    const outcome = judgePermission(request("curl https://x"), context(scope));
    expect(outcome.approved).toBe(false);
    expect(outcome.rule).toBe("not on the list");
  });

  it("asks for a credential", () => {
    const scope = scratch();
    const outcome = judgePermission(
      request("cat ~/.ssh/id_rsa"),
      context(scope),
    );
    expect(outcome.approved).toBe(false);
    expect(outcome.rule).toBe("credentials");
  });

  it("asks for a command substitution", () => {
    const scope = scratch();
    expect(
      judgePermission(request("echo $(rm -rf /tmp/x)"), context(scope))
        .approved,
    ).toBe(false);
    expect(
      judgePermission(request("echo `rm -rf /tmp/x`"), context(scope)).approved,
    ).toBe(false);
  });

  it("asks for a redirection outside the scope", () => {
    const scope = scratch();
    const outcome = judgePermission(
      request("cat notes.txt > /etc/passwd"),
      context(scope),
    );
    expect(outcome.approved).toBe(false);
  });

  it("approves a redirection inside the scope", () => {
    const scope = scratch();
    const outcome = judgePermission(
      request("cat notes.txt > out.txt"),
      context(scope),
    );
    expect(outcome.approved).toBe(true);
  });

  it("asks for a redirection outside the scope", () => {
    const scope = scratch();
    const outside = scratch();
    const outcome = judgePermission(
      request(`cat notes.txt > ${path.join(outside, "out.txt")}`),
      context(scope),
    );
    expect(outcome.approved).toBe(false);
  });
});

describe("the compound commands", () => {
  it("asks when one segment of two is not allowed", () => {
    const scope = scratch();
    const outcome = judgePermission(
      request("rm -rf build && echo ok"),
      context(scope),
    );
    expect(outcome.approved).toBe(false);
    expect(outcome.reason).toContain("rm -rf build");
  });

  it("approves when every segment is allowed", () => {
    const scope = scratch();
    const outcome = judgePermission(
      request("git status && git commit -m x"),
      context(scope),
    );
    expect(outcome.approved).toBe(true);
  });

  it("asks when a segment loses changes", () => {
    const scope = scratch();
    const outcome = judgePermission(
      request("git status; git checkout -- ."),
      context(scope),
    );
    expect(outcome.approved).toBe(false);
    expect(outcome.reason).toContain("git checkout --");
  });
});

describe("the hard guards", () => {
  const guards = [
    "sudo ls",
    "rm -rf /",
    "rm -rf ~",
    "mkfs.ext4 /dev/sda",
    "shutdown -h now",
    "dd if=/dev/zero of=/dev/sda",
  ];

  for (const command of guards) {
    it(`asks for "${command}" even when an allow rule matches it`, () => {
      const scope = scratch();
      const word = command.split(" ")[0];
      const outcome = judgePermission(
        request(command),
        context(scope, { ...DEFAULT_PERMISSION_RULES, allow: [word] }),
      );
      expect(outcome.approved).toBe(false);
      expect(outcome.rule).toBe("hard guard");
    });
  }

  it("sees a guarded command through a wrapper", () => {
    const scope = scratch();
    for (const command of [
      "env sudo -n sh -c 'id'",
      "env poweroff",
      "nohup reboot",
      "xargs sudo id",
    ]) {
      const outcome = judgePermission(request(command), context(scope));
      expect(outcome.approved, command).toBe(false);
      expect(outcome.rule, command).toBe("hard guard");
    }
  });

  it("keeps a wrapped command that is not guarded", () => {
    const scope = scratch();
    const outcome = judgePermission(
      request("env cat notes.txt"),
      context(scope),
    );
    expect(outcome.approved).toBe(true);
    expect(outcome.rule).toBe("read files");
  });
});

describe("the rules of the user", () => {
  it("refuses what the user denies", () => {
    const scope = scratch();
    const outcome = judgePermission(
      request("npm test"),
      context(scope, { ...DEFAULT_PERMISSION_RULES, deny: ["npm"] }),
    );
    expect(outcome.approved).toBe(false);
    expect(outcome.rule).toBe("user rule: deny");
  });

  it("asks what the user asks about", () => {
    const scope = scratch();
    const outcome = judgePermission(
      request("npm test"),
      context(scope, { ...DEFAULT_PERMISSION_RULES, ask: ["npm test"] }),
    );
    expect(outcome.approved).toBe(false);
    expect(outcome.rule).toBe("user rule: ask");
  });

  it("lets through what the user allows", () => {
    const scope = scratch();
    const outcome = judgePermission(
      request("npm test"),
      context(scope, { ...DEFAULT_PERMISSION_RULES, allow: ["npm test"] }),
    );
    expect(outcome.approved).toBe(true);
    expect(outcome.rule).toBe("user rule: allow");
  });

  it("lets the deny rule win over the allow rule", () => {
    const scope = scratch();
    const outcome = judgePermission(
      request("npm test"),
      context(scope, {
        ...DEFAULT_PERMISSION_RULES,
        allow: ["npm test"],
        deny: ["npm test"],
      }),
    );
    expect(outcome.approved).toBe(false);
    expect(outcome.rule).toBe("user rule: deny");
  });
});

describe("the commands the engine cannot read", () => {
  it("asks for an empty command", () => {
    const scope = scratch();
    const outcome = judgePermission(
      { ...request(""), rawInput: {} },
      context(scope),
    );
    expect(outcome.approved).toBe(false);
    expect(outcome.rule).toBe("unreadable");
  });

  it("asks for a command that is only a variable", () => {
    const scope = scratch();
    const outcome = judgePermission(request("$HOME"), context(scope));
    expect(outcome.approved).toBe(false);
  });

  it("asks for a command with an unbalanced quote", () => {
    const scope = scratch();
    const outcome = judgePermission(request('cat "unbalanced'), context(scope));
    expect(outcome.approved).toBe(false);
  });

  it("asks for a command with an unknown operator", () => {
    const scope = scratch();
    const outcome = judgePermission(request("cat a & b"), context(scope));
    expect(outcome.approved).toBe(false);
  });

  it("asks for a process substitution", () => {
    const scope = scratch();
    for (const command of ["cat <(id)", "cat x > >(id)"]) {
      const outcome = judgePermission(request(command), context(scope));
      expect(outcome.approved, command).toBe(false);
      expect(outcome.rule, command).toBe("command substitution");
    }
  });

  it("judges every line of a command that holds a line break", () => {
    const scope = scratch();
    // A line break is a command separator for the shell: the second line must
    // not ride on the approval of the first.
    const asked: readonly (readonly [string, string])[] = [
      ["cat notes.txt\nrm -rf /etc", "hard guard"],
      ["cat notes.txt\nsudo reboot", "hard guard"],
      ["cat notes.txt\nrm notes.txt", "delete"],
    ];
    for (const [command, rule] of asked) {
      const outcome = judgePermission(request(command), context(scope));
      expect(outcome.approved, command).toBe(false);
      expect(outcome.rule, command).toBe(rule);
    }
    const reads = judgePermission(request("cat notes.txt\nls"), context(scope));
    expect(reads.approved).toBe(true);
  });
});

describe("the symlink that jumps out of the scope", () => {
  it("resolves the link out of the scope", () => {
    const scope = scratch();
    const outside = scratch();
    writeFileSync(path.join(outside, "secret.txt"), "x\n");
    symlinkSync(path.join(outside, "secret.txt"), path.join(scope, "link.txt"));
    expect(isInsideScope(path.join(scope, "link.txt"), scope)).toBe(false);
  });

  it("asks for a write to a link that points outside", () => {
    const scope = scratch();
    const outside = scratch();
    writeFileSync(path.join(outside, "secret.txt"), "x\n");
    symlinkSync(path.join(outside, "secret.txt"), path.join(scope, "link.txt"));
    const outcome = judgePermission(request("touch link.txt"), context(scope));
    expect(outcome.approved).toBe(false);
    expect(outcome.rule).toBe("outside the working scope");
  });
});

describe("the options of codex-acp", () => {
  it("picks allow_once and never an always-allow", () => {
    const scope = scratch();
    const outcome = judgePermission(request("cat notes.txt"), context(scope));
    expect(outcome.approved).toBe(true);
    expect(outcome.optionId).toBe("allow_once");
    expect(outcome.optionId).not.toBe("allow_session");
    expect(outcome.optionId).not.toBe("allow_always");
  });

  it("recognises the set of codex-acp", () => {
    expect(matchPermissionOptions(CODEX_OPTIONS)).toEqual({
      allowOnce: "allow_once",
      reject: "cancel",
    });
  });

  it("refuses an agent whose only permitting option is an always-allow", () => {
    const scope = scratch();
    const outcome = judgePermission(
      request("cat notes.txt", [
        { optionId: "always", name: "Always", kind: "allow_always" },
        { optionId: "cancel", name: "Cancel", kind: "reject_once" },
      ]),
      context(scope),
    );
    expect(outcome.approved).toBe(false);
    expect(outcome.rule).toBe("unrecognised options");
  });

  it("refuses an agent whose options it cannot recognise", () => {
    const scope = scratch();
    const outcome = judgePermission(
      request("cat notes.txt", [
        { optionId: "yes", name: "Yes", kind: "allow_always" },
      ]),
      context(scope),
    );
    expect(outcome.approved).toBe(false);
    expect(outcome.rule).toBe("unrecognised options");
  });
});
