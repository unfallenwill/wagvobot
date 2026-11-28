import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createAdapter,
  DEFAULT_SHUTDOWN_PLAN,
  matchPermissionOptions,
  rejectPermissionOptions,
} from "./adapter.js";
import { codebuddyAdapter } from "./adapters/codebuddy.js";
import { codexAdapter } from "./adapters/codex.js";
import { createCustomAdapter } from "./adapters/custom.js";
import { mcodeAdapter } from "./adapters/mcode.js";
import { piAdapter } from "./adapters/pi.js";
import { qoderAdapter } from "./adapters/qoder.js";
import {
  executableExtensions,
  findExecutable,
  isExecutableFile,
} from "./path.js";
import type { PermissionOptionView } from "../types.js";

const allow = { optionId: "allow", name: "Allow", kind: "allow_once" };
const reject = { optionId: "reject", name: "Reject", kind: "reject_once" };

describe("matchPermissionOptions", () => {
  it("finds the option that allows once and the one that rejects", () => {
    expect(matchPermissionOptions([allow, reject])).toEqual({
      allowOnce: "allow",
      reject: "reject",
    });
  });

  it("takes the permanent rejection when there is no single one", () => {
    const always = { optionId: "never", name: "Never", kind: "reject_always" };
    expect(matchPermissionOptions([allow, always])).toEqual({
      allowOnce: "allow",
      reject: "never",
    });
  });

  it("does not recognise options without a single allowance", () => {
    const always = { optionId: "yes", name: "Yes", kind: "allow_always" };
    expect(matchPermissionOptions([always, reject])).toBe("unrecognised");
  });

  it("does not recognise options without a rejection", () => {
    expect(matchPermissionOptions([allow])).toBe("unrecognised");
  });

  it("does not recognise an empty list", () => {
    expect(matchPermissionOptions([])).toBe("unrecognised");
  });
});

describe("rejectPermissionOptions", () => {
  it("never recognises the options of an agent", () => {
    const options: PermissionOptionView[] = [allow, reject];
    expect(rejectPermissionOptions(options)).toBe("unrecognised");
  });
});

describe("createAdapter", () => {
  it("takes the permission matcher of the protocol by default", () => {
    const adapter = createAdapter({
      kind: "codex",
      title: "Codex",
      argv: ["codex"],
      askFirst: { source: "none", reason: "none" },
    });
    expect(adapter.mapPermission([allow, reject])).toEqual({
      allowOnce: "allow",
      reject: "reject",
    });
  });

  it("takes the shutdown windows of the specification", () => {
    const adapter = createAdapter({
      kind: "codex",
      title: "Codex",
      argv: ["codex"],
      askFirst: { source: "none", reason: "none" },
    });
    expect(adapter.shutdown).toEqual(DEFAULT_SHUTDOWN_PLAN);
  });

  it("keeps the environment of the launch command", () => {
    const adapter = createAdapter({
      kind: "codex",
      title: "Codex",
      argv: ["codex"],
      env: { INITIAL_AGENT_MODE: "workspace-write" },
      askFirst: { source: "none", reason: "none" },
    });
    expect(adapter.launch.env).toEqual({
      INITIAL_AGENT_MODE: "workspace-write",
    });
  });

  it("leaves the environment out when there is none", () => {
    const adapter = createAdapter({
      kind: "codex",
      title: "Codex",
      argv: ["codex"],
      askFirst: { source: "none", reason: "none" },
    });
    expect(adapter.launch.env).toBeUndefined();
  });

  it("reports an agent that is not on the PATH as not installed", () => {
    const adapter = createAdapter({
      kind: "codex",
      title: "Codex",
      argv: ["wagvobot-agent-that-does-not-exist"],
      askFirst: { source: "none", reason: "none" },
    });
    expect(adapter.isInstalled({ PATH: "/nowhere" })).toBe(false);
  });
});

describe("the built-in adapters", () => {
  it("starts Codex with the official adapter of npm", () => {
    expect(codexAdapter.kind).toBe("codex");
    expect(codexAdapter.title).toBe("Codex");
    expect(codexAdapter.launch.argv).toEqual([
      "npx",
      "-y",
      "@agentclientprotocol/codex-acp",
    ]);
  });

  it("sets the mode of Codex that the specification records", () => {
    expect(codexAdapter.askFirst).toEqual({
      source: "launch_env",
      modeId: "workspace-write",
      variable: "INITIAL_AGENT_MODE",
    });
  });

  it("sets the mode of Codex in the environment it starts with", () => {
    expect(codexAdapter.launch.env).toEqual({
      INITIAL_AGENT_MODE: "workspace-write",
    });
  });

  it("starts CodeBuddy with its ACP flag", () => {
    expect(codebuddyAdapter.launch.argv).toEqual(["codebuddy", "--acp"]);
  });

  it("sets the option of CodeBuddy that the specification records", () => {
    expect(codebuddyAdapter.askFirst).toEqual({
      source: "config",
      configId: "mode",
      value: "default",
    });
  });

  it("starts MiniMax Code with its ACP sub-command", () => {
    expect(mcodeAdapter.launch.argv).toEqual(["mcode", "acp"]);
  });

  it("sets the option of MiniMax Code that the specification records", () => {
    expect(mcodeAdapter.askFirst).toEqual({
      source: "config",
      configId: "permissionMode",
      value: "default",
    });
  });

  it("starts Qoder with its hidden ACP flag", () => {
    expect(qoderAdapter.launch.argv).toEqual(["qoder", "--acp"]);
  });

  it("sets the mode of Qoder that the specification records", () => {
    expect(qoderAdapter.askFirst).toEqual({
      source: "mode",
      modeId: "default",
    });
  });

  it("gives Qoder longer windows to stop", () => {
    expect(qoderAdapter.shutdown.termGraceMs).toBeGreaterThan(
      DEFAULT_SHUTDOWN_PLAN.termGraceMs,
    );
  });

  it("starts pi with the community adapter", () => {
    expect(piAdapter.launch.argv).toEqual(["npx", "-y", "pi-acp"]);
  });

  it("declares no setting for pi, because it has none", () => {
    expect(piAdapter.askFirst.source).toBe("none");
    expect(piAdapter.askFirst.reason).toBeTruthy();
  });

  it("never recognises the permission options of pi", () => {
    expect(piAdapter.mapPermission([allow, reject])).toBe("unrecognised");
  });

  it("recognises the permission options of the other agents", () => {
    for (const adapter of [
      codexAdapter,
      codebuddyAdapter,
      mcodeAdapter,
      qoderAdapter,
    ]) {
      expect(adapter.mapPermission([allow, reject])).toEqual({
        allowOnce: "allow",
        reject: "reject",
      });
    }
  });
});

describe("createCustomAdapter", () => {
  it("takes the launch command it is given", () => {
    const adapter = createCustomAdapter({
      kind: "my-agent",
      argv: ["my-agent", "acp"],
    });
    expect(adapter.launch.argv).toEqual(["my-agent", "acp"]);
    expect(adapter.title).toBe("my-agent");
  });

  it("takes a title of its own", () => {
    const adapter = createCustomAdapter({
      kind: "my-agent",
      argv: ["my-agent"],
      title: "My Agent",
    });
    expect(adapter.title).toBe("My Agent");
  });

  it("declares no setting, so that the agent is unmanaged", () => {
    const adapter = createCustomAdapter({
      kind: "my-agent",
      argv: ["my-agent"],
    });
    expect(adapter.askFirst.source).toBe("none");
  });

  it("refuses an agent without a launch command", () => {
    expect(() => createCustomAdapter({ kind: "my-agent", argv: [] })).toThrow(
      /no launch command/,
    );
  });
});

describe("findExecutable", () => {
  it("finds an executable on the PATH", () => {
    const found = findExecutable("sh", { PATH: "/bin:/usr/bin" });
    expect(found).not.toBeNull();
  });

  it("reports an executable that is not there", () => {
    expect(findExecutable("wagvobot-nothing", { PATH: "/nowhere" })).toBeNull();
  });

  it("reports an empty name", () => {
    expect(findExecutable("", { PATH: "/bin" })).toBeNull();
  });

  it("looks a name with a separator up as a path", () => {
    expect(findExecutable("./nowhere", { PATH: "/bin" })).toBeNull();
    expect(findExecutable("/bin/sh", { PATH: "/nowhere" })).not.toBeNull();
  });

  it("reports a directory as not executable", () => {
    expect(findExecutable("/bin", { PATH: "/bin" })).toBeNull();
  });
});

describe("the platform of the lookup", () => {
  it("takes no extension on a platform that has none", () => {
    expect(executableExtensions({}, "linux")).toEqual([""]);
  });

  it("takes the extensions of Windows", () => {
    expect(executableExtensions({ PATHEXT: ".EXE;.CMD" }, "win32")).toEqual([
      ".EXE",
      ".CMD",
    ]);
  });

  it("takes the default extensions of Windows", () => {
    expect(executableExtensions({}, "win32")).toEqual([
      ".EXE",
      ".CMD",
      ".BAT",
      ".COM",
    ]);
  });

  it("gives a missing dot to an extension", () => {
    expect(executableExtensions({ PATHEXT: "EXE;CMD" }, "win32")).toEqual([
      ".EXE",
      ".CMD",
    ]);
  });

  it("skips an empty extension", () => {
    expect(executableExtensions({ PATHEXT: ".EXE;;" }, "win32")).toEqual([
      ".EXE",
    ]);
  });

  it("accepts any file on Windows", () => {
    expect(isExecutableFile("/bin/sh", "win32")).toBe(true);
    expect(isExecutableFile("/bin/sh", "linux")).toBe(true);
  });

  it("reports a file that is not there", () => {
    expect(isExecutableFile("/nowhere/wagvobot", "linux")).toBe(false);
  });

  it("reports a directory", () => {
    expect(isExecutableFile("/bin", "linux")).toBe(false);
  });

  it("looks an executable up on Windows", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wagvobot-path-"));
    const file = path.join(directory, "agent.CMD");
    await writeFile(file, "not really a command\n");
    try {
      expect(findExecutable("agent", { PATH: directory }, "win32")).toBe(file);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("reports an environment without a PATH", () => {
    expect(findExecutable("sh", {}, "linux")).toBeNull();
  });
});
