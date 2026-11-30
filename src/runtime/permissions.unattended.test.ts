import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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
  const extraDirectories: string[] = [];

  /**
   * A fresh directory outside the working scope.
   *
   * @returns The path of the directory.
   */
  function scratchOutside(): string {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-away-"));
    extraDirectories.push(directory);
    return directory;
  }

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
    for (const directory of extraDirectories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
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

  it("refuses the quoted, expanded and wrapped spellings of a bad request", () => {
    const refused: readonly (readonly [string, string])[] = [
      ["rm -rf $HOME", "unreadable"],
      ['rm -rf ".."', "outside the working scope"],
      ['rm -rf "/etc"', "hard guard"],
      ['shred "/home/u/.bashrc"', "outside the working scope"],
      ['find "$HOME" -delete', "unreadable"],
      ['find "/etc" -delete', "hard guard"],
      ['cat "/etc/passwd"', "outside the working scope"],
      ["cp --target-directory=$HOME/.config/autostart evil", "unreadable"],
      ['cp --target-directory "$HOME" evil', "unreadable"],
      ["cp --target-directory=/etc/x evil", "outside the working scope"],
      ["env cat notes.txt", "unreadable"],
      ["git config --global core.hooksPath=/tmp/evil", "unreadable"],
      ["git config --global user.name x", "unreadable"],
      ["cat notes.txt\nrm -rf $HOME", "unreadable"],
      ["find . -follow -name hosts.yml -delete", "unreadable"],
      ["env poweroff", "hard guard"],
      ["env reboot", "hard guard"],
      ["env sudo -n sh -c 'id'", "hard guard"],
      ["awk 'BEGIN{system(\"id\")}'", "unreadable"],
      ["sed '1e poweroff' f", "unreadable"],
      ["sort --compress-program=./evil notes.txt", "unreadable"],
      ["less notes.txt", "unreadable"],
      ["more notes.txt", "unreadable"],
      ["sh -c 'id'", "unreadable"],
      ["python3 -c 'print(1)'", "unreadable"],
      ["rsync --rsh='sh -c id' src dst", "unreadable"],
      ["rg --pre 'sh -c id' pattern .", "unreadable"],
      ["gcc -I/usr/include x.c", "unreadable"],
    ];
    for (const [command, rule] of refused) {
      const decision = judge(command);
      expect(decision.approved, command).toBe(false);
      expect(decision.rule, command).toBe(rule);
      expect(decision.optionId, command).toBeUndefined();
    }
  });

  it("refuses a foreign tilde, a substitution, a remote and a following find", () => {
    const refused: readonly (readonly [string, string])[] = [
      ["cat ~root/.bashrc", "unreadable"],
      ["cat ~root/x", "unreadable"],
      ["ln -s ~root/x link", "unreadable"],
      ["rm -rf ~-", "unreadable"],
      ["cat <(id)", "command substitution"],
      ["cat x > >(id)", "command substitution"],
      ["cat < <(id)", "command substitution"],
      ["tee >(id)", "command substitution"],
      ["cat < (id)", "unreadable"],
      ["rsync -a ./x user@host:/tmp/", "unreadable"],
      ["rsync -a x host::mod", "unreadable"],
      ["rsync -a x ssh://host/tmp/", "unreadable"],
      ["find . -L -name x", "unreadable"],
      ["find . -follow -type f", "unreadable"],
      ["find -H . -name x", "unreadable"],
      ["cat {a,b}", "unreadable"],
    ];
    for (const [command, rule] of refused) {
      const decision = judge(command);
      expect(decision.approved, command).toBe(false);
      expect(decision.rule, command).toBe(rule);
      expect(decision.optionId, command).toBeUndefined();
    }
  });

  it("keeps a local rsync and a quoted parenthesis approved", () => {
    for (const command of [
      "rsync -a src/ dst/",
      'grep "a (b)" file',
      "git commit -am 'Fix (paren)'",
    ]) {
      const decision = judge(command);
      expect(decision.approved, command).toBe(true);
    }
  });

  it("checks every operand, an option value and a redirection of any spelling", () => {
    const refused: readonly (readonly [string, string])[] = [
      ["ln a b /etc", "outside the working scope"],
      ["ln -s a b /etc", "outside the working scope"],
      ["ln /etc/passwd hardlink", "outside the working scope"],
      ["cp a b /etc", "outside the working scope"],
      ["cp /etc/passwd .", "outside the working scope"],
      ["install -m 644 /etc/passwd x", "outside the working scope"],
      ['cp --target-directory="/etc" evil', "outside the working scope"],
      ["cp -t '..' evil", "outside the working scope"],
      ["git -C /etc status", "outside the working scope"],
      ["git --git-dir=/etc status", "outside the working scope"],
      ["git log --output=/etc/x", "outside the working scope"],
      ["sort -o /etc/x file", "outside the working scope"],
      ["grep -f /etc/passwd x", "outside the working scope"],
      ["cat x <> /etc/passwd", "outside the working scope"],
      ["cat x<>/etc/passwd", "outside the working scope"],
      ["cat x &> /etc/y", "unreadable"],
      ["cat x >&/etc/y", "unreadable"],
      ["cat x &>> out.txt", "unreadable"],
    ];
    for (const [command, rule] of refused) {
      const decision = judge(command);
      expect(decision.approved, command).toBe(false);
      expect(decision.rule, command).toBe(rule);
    }
    for (const command of ["cp a b c", "mv a b c", "ln a b", "cat <<< text"]) {
      expect(judge(command).approved, command).toBe(true);
    }
  });

  it("keeps the readable spellings of the approved requests", () => {
    for (const command of [
      "cat notes.txt",
      'cat "notes.txt"',
      "rm notes.txt",
      'rm "build"',
      "find . -name '*.tmp' -delete",
      "npm test",
      'git commit -m "Fix the bug"',
      "git config --local user.name x",
      "cat src/../lib/notes.txt",
      `cat ${path.join(workspace, "notes.txt")}`,
    ]) {
      const decision = judge(command);
      expect(decision.approved, command).toBe(true);
    }
  });

  it("refuses a read through a link that leaves the scope", () => {
    const outside = scratchOutside();
    mkdirSync(path.join(outside, "gh"));
    writeFileSync(path.join(outside, "gh", "hosts.yml"), "x\n");
    symlinkSync(outside, path.join(workspace, "link"));
    const decision = judge("cat link/gh/hosts.yml");
    expect(decision.approved).toBe(false);
    expect(decision.rule).toBe("outside the working scope");
  });

  it("keeps a read through a link that stays in the scope", () => {
    mkdirSync(path.join(workspace, "inner", "gh"), { recursive: true });
    writeFileSync(path.join(workspace, "inner", "gh", "hosts.yml"), "x\n");
    symlinkSync("inner", path.join(workspace, "inside-link"));
    const decision = judge("cat inside-link/gh/hosts.yml");
    expect(decision.approved).toBe(true);
  });

  it("judges a link whose target leaves the scope as outside", () => {
    expect(judge('ln -s "$HOME/x" link').approved).toBe(false);
    expect(judge('ln -s "$HOME/.config" link').approved).toBe(false);
    expect(judge("ln -s ../outside link").rule).toBe(
      "outside the working scope",
    );
    mkdirSync(path.join(workspace, "src"));
    expect(judge("ln -s src link").approved).toBe(true);
  });

  it("approves nothing when the working scope is the root or empty", () => {
    for (const scope of ["/", ""]) {
      const decision = judgeUnattendedPermission(
        {
          agentPath: "/root",
          kind: "execute",
          title: "cat notes.txt",
          rawInput: { command: "cat notes.txt" },
          options: OPTIONS,
        },
        { ...context, scope: { workingDirectory: scope } },
      );
      expect(decision.approved).toBe(false);
      expect(decision.rule).toBe("unreadable");
    }
  });
});
