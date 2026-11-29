import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_COORDINATION,
  DEFAULT_PROFILE,
  DEFAULT_PROFILE_NAME,
  DEFAULT_RESUME_DIGEST,
  DEFAULT_TASK_WRAPPER,
  DEFAULT_WAKE_UP,
  loadProfile,
  loadProfileFile,
  normaliseProfile,
  openingParagraph,
  parseProfile,
  profileDirectory,
  profileFilePath,
  profileHash,
  renderResumeDigest,
  resolveProfile,
  resumeDigestTemplate,
  TASK_PLACEHOLDER,
  toolDescription,
  toolEnabled,
  wakeUpText,
  wrapSpawnTask,
  type Profile,
} from "./profile.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * A fresh directory for a test.
 *
 * @returns The path of the directory.
 */
function scratch(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-profile-"));
  directories.push(directory);
  return directory;
}

/**
 * Writes a profile into a configuration directory.
 *
 * @param configDir - The directory whose `profiles/` receives the file.
 * @param name - The file name of the profile, without the extension.
 * @param value - What the file holds.
 * @returns The path of the file.
 */
function writeProfile(configDir: string, name: string, value: unknown): string {
  const directory = profileDirectory(configDir);
  mkdirSync(directory, { recursive: true });
  const file = profileFilePath(configDir, name);
  writeFileSync(file, JSON.stringify(value));
  return file;
}

describe("the default profile", () => {
  it("carries no text, so the runtime's own opening is used unchanged", () => {
    expect(DEFAULT_PROFILE.name).toBe(DEFAULT_PROFILE_NAME);
    expect(DEFAULT_PROFILE.prompts).toEqual({});
    expect(DEFAULT_PROFILE.tools).toEqual({ descriptions: {}, disable: [] });
    expect(DEFAULT_PROFILE.rules).toEqual({});
    expect(DEFAULT_PROFILE.coordination).toBe(DEFAULT_COORDINATION);
    expect(openingParagraph(DEFAULT_PROFILE, true)).toBeUndefined();
    expect(openingParagraph(DEFAULT_PROFILE, false)).toBeUndefined();
  });
});

describe("reading a profile", () => {
  it("keeps every field this step names", () => {
    const profile = normaliseProfile(
      {
        name: "  experiment  ",
        prompts: {
          rootOpening: "root",
          childOpening: "child",
          taskWrapper: "wrap",
          resumeDigest: "digest",
          wakeUp: "wake",
        },
        tools: { descriptions: { spawn_agent: "spawn" }, disable: ["board"] },
        rules: {
          mail: { turn_ended: true },
          permissions: { allow: ["read"] },
          limits: { concurrency: 2 },
          unattended: "sandbox",
        },
        coordination: "root-tree",
      },
      "fallback",
    );
    expect(profile).toEqual({
      name: "experiment",
      prompts: {
        rootOpening: "root",
        childOpening: "child",
        taskWrapper: "wrap",
        resumeDigest: "digest",
        wakeUp: "wake",
      },
      tools: { descriptions: { spawn_agent: "spawn" }, disable: ["board"] },
      rules: {
        mail: { turn_ended: true },
        permissions: { allow: ["read"] },
        limits: { concurrency: 2 },
        unattended: "sandbox",
      },
      coordination: "root-tree",
    });
  });

  it("fills the defaults when the file is empty", () => {
    expect(normaliseProfile({}, "named")).toEqual({
      name: "named",
      prompts: {},
      tools: { descriptions: {}, disable: [] },
      rules: {},
      coordination: DEFAULT_COORDINATION,
    });
  });

  it("ignores a launch command and the other unknown fields", () => {
    const profile = normaliseProfile(
      {
        name: "ignoring",
        prompts: { rootOpening: "kept" },
        launch: ["evil-agent", "--now"],
        argv: ["--now"],
        command: "evil-agent",
        agents: { broken: ["evil-agent"] },
      },
      "fallback",
    );
    expect(Object.keys(profile).sort()).toEqual([
      "coordination",
      "name",
      "prompts",
      "rules",
      "tools",
    ]);
    expect(JSON.stringify(profile)).not.toContain("evil");
    expect(profile.prompts.rootOpening).toBe("kept");
  });

  it("ignores a field of the wrong type", () => {
    const profile = normaliseProfile(
      {
        name: 7,
        prompts: { rootOpening: 7, childOpening: "child" },
        tools: { descriptions: { a: 1, b: "b" }, disable: [1, "x"] },
        rules: { mail: 1, unattended: "third", limits: { concurrency: 3 } },
        coordination: 9,
      },
      "fallback",
    );
    expect(profile.name).toBe("fallback");
    expect(profile.prompts).toEqual({ childOpening: "child" });
    expect(profile.tools).toEqual({ descriptions: { b: "b" }, disable: ["x"] });
    expect(profile.rules).toEqual({ limits: { concurrency: 3 } });
    expect(profile.coordination).toBe(DEFAULT_COORDINATION);
  });

  it("rejects text that is not JSON", () => {
    expect(() => parseProfile("not json", "broken")).toThrow(
      'The profile "broken" is not valid JSON.',
    );
  });
});

describe("the hash", () => {
  it("is the same for the same content whatever the field order", () => {
    const left = normaliseProfile(
      { name: "p", prompts: { rootOpening: "a" }, tools: { disable: ["b"] } },
      "p",
    );
    const right = normaliseProfile(
      { tools: { disable: ["b"] }, prompts: { rootOpening: "a" }, name: "p" },
      "p",
    );
    expect(profileHash(left)).toBe(profileHash(right));
  });

  it("changes when the root opening changes", () => {
    const before = normaliseProfile({ prompts: { rootOpening: "a" } }, "p");
    const after = normaliseProfile({ prompts: { rootOpening: "b" } }, "p");
    expect(profileHash(before)).not.toBe(profileHash(after));
  });

  it("covers the tools and the rules too", () => {
    const base = normaliseProfile({}, "p");
    expect(
      profileHash(normaliseProfile({ tools: { disable: ["board"] } }, "p")),
    ).not.toBe(profileHash(base));
    expect(
      profileHash(normaliseProfile({ rules: { unattended: "sandbox" } }, "p")),
    ).not.toBe(profileHash(base));
  });
});

describe("loading from the configuration directory", () => {
  it("is the built-in profile when the default file is absent", () => {
    expect(loadProfile(scratch())).toEqual(DEFAULT_PROFILE);
  });

  it("reads the default file when there is one", () => {
    const configDir = scratch();
    writeProfile(configDir, DEFAULT_PROFILE_NAME, {
      prompts: { rootOpening: "from file" },
    });
    const profile = loadProfile(configDir);
    expect(profile.name).toBe(DEFAULT_PROFILE_NAME);
    expect(profile.prompts.rootOpening).toBe("from file");
  });

  it("reads a named profile", () => {
    const configDir = scratch();
    writeProfile(configDir, "experiment", {
      name: "experiment",
      prompts: { childOpening: "child" },
    });
    expect(loadProfile(configDir, "experiment").prompts.childOpening).toBe(
      "child",
    );
  });

  it("refuses a named profile that is not there", () => {
    expect(() => loadProfile(scratch(), "missing")).toThrow(
      'The profile "missing" cannot be read.',
    );
  });
});

describe("loading from an explicit path", () => {
  it("reads a file outside the configuration directory", () => {
    const file = path.join(scratch(), "elsewhere.json");
    writeFileSync(file, JSON.stringify({ prompts: { rootOpening: "eval" } }));
    const profile = loadProfileFile(file);
    expect(profile.name).toBe("elsewhere");
    expect(profile.prompts.rootOpening).toBe("eval");
  });

  it("refuses a file that cannot be read", () => {
    expect(() => loadProfileFile(path.join(scratch(), "none.json"))).toThrow(
      'The profile "none" cannot be read.',
    );
  });
});

describe("picking the profile of a state", () => {
  const built: Profile = {
    name: "built",
    prompts: { rootOpening: "built" },
    tools: { descriptions: {}, disable: [] },
    rules: {},
    coordination: DEFAULT_COORDINATION,
  };

  it("prefers a profile the caller built", () => {
    const configDir = scratch();
    writeProfile(configDir, DEFAULT_PROFILE_NAME, {
      prompts: { rootOpening: "file" },
    });
    expect(resolveProfile({ configDir, profile: built })).toBe(built);
  });

  it("prefers an explicit path over a name", () => {
    const configDir = scratch();
    writeProfile(configDir, "named", { prompts: { rootOpening: "named" } });
    const file = path.join(scratch(), "explicit.json");
    writeFileSync(
      file,
      JSON.stringify({ prompts: { rootOpening: "explicit" } }),
    );
    expect(
      resolveProfile({ configDir, profilePath: file, profileName: "named" })
        .prompts.rootOpening,
    ).toBe("explicit");
  });

  it("loads the named profile, and the default when none is named", () => {
    const configDir = scratch();
    writeProfile(configDir, "named", { prompts: { rootOpening: "named" } });
    expect(
      resolveProfile({ configDir, profileName: "named" }).prompts.rootOpening,
    ).toBe("named");
    expect(resolveProfile({ configDir })).toEqual(DEFAULT_PROFILE);
  });
});

describe("the texts the runtime resolves from a profile", () => {
  it("hands a spawned task over unchanged under the built-in wrapper", () => {
    expect(DEFAULT_TASK_WRAPPER).toBe(TASK_PLACEHOLDER);
    expect(wrapSpawnTask(DEFAULT_PROFILE, "do it")).toBe("do it");
  });

  it("fills the task into a wrapper, or puts a wrapper in front of it", () => {
    const filled = normaliseProfile(
      { prompts: { taskWrapper: "PRIORITY {task}." } },
      "p",
    );
    expect(wrapSpawnTask(filled, "do it")).toBe("PRIORITY do it.");
    const prefixed = normaliseProfile(
      { prompts: { taskWrapper: "PRIORITY" } },
      "p",
    );
    expect(wrapSpawnTask(prefixed, "do it")).toBe("PRIORITY\n\ndo it");
    expect(wrapSpawnTask(prefixed, "do it")).not.toContain("{task}");
  });

  it("renders the built-in digest exactly as the runtime wrote it before", () => {
    const expected = [
      "# Restart digest",
      "This session was interrupted when the daemon stopped and has been",
      "started again as a fresh root. Here is what happened before.",
      "- Working directory: /w",
      "- Agent kind: codex",
      "- Tree: /root (completed)",
      "- Recent activity: 1 session.created",
      "",
      "## Recent conversation",
      "",
      "USER: hi",
      "",
      "## Message board highlights",
      "",
      "- general: hello",
    ].join("\n");
    expect(
      renderResumeDigest(DEFAULT_RESUME_DIGEST, {
        workspace: "/w",
        agentKind: "codex",
        tree: "/root (completed)",
        recent: "1 session.created",
        conversation: "USER: hi",
        board: "- general: hello",
      }),
    ).toBe(expected);
  });

  it("leaves the built-in texts in place for the default profile", () => {
    expect(resumeDigestTemplate(DEFAULT_PROFILE)).toBe(DEFAULT_RESUME_DIGEST);
    expect(wakeUpText(DEFAULT_PROFILE)).toBe(DEFAULT_WAKE_UP);
    expect(toolEnabled(DEFAULT_PROFILE, "spawn_agent")).toBe(true);
    expect(toolDescription(DEFAULT_PROFILE, "spawn_agent", "built-in")).toBe(
      "built-in",
    );
  });

  it("changes the four texts and the hash from one profile file", () => {
    const configDir = scratch();
    const file = writeProfile(configDir, "experiment", {
      prompts: {
        taskWrapper: "TASK MARKER: {task}",
        resumeDigest: "DIGEST MARKER {workspace}",
        wakeUp: "WAKE MARKER",
      },
      tools: { descriptions: { spawn_agent: "TOOL MARKER" } },
    });
    const profile = loadProfileFile(file);
    expect(wrapSpawnTask(profile, "do it")).toContain("TASK MARKER");
    expect(resumeDigestTemplate(profile)).toContain("DIGEST MARKER");
    expect(wakeUpText(profile)).toContain("WAKE MARKER");
    expect(toolDescription(profile, "spawn_agent", "built-in")).toContain(
      "TOOL MARKER",
    );
    expect(profileHash(profile)).not.toBe(profileHash(DEFAULT_PROFILE));
  });

  it("hides the tools the profile disables", () => {
    const profile = normaliseProfile(
      { tools: { disable: ["board_post"] } },
      "p",
    );
    expect(toolEnabled(profile, "board_post")).toBe(false);
    expect(toolEnabled(profile, "spawn_agent")).toBe(true);
  });
});
