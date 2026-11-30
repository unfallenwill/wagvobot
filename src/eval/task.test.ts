import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { projectRoot } from "../config.js";
import {
  DEFAULT_TIME_BOX_MS,
  FIXTURE_DIR,
  listTasks,
  loadTask,
  PROMPT_FILE,
  SCRIPT_FILE,
  TASK_FILE,
} from "./task.js";

const TASKS_ROOT = path.join(projectRoot(), "src", "eval", "tasks");

describe("the tasks of the evaluation layer", () => {
  it("loads the tasks that ship with the repository, five of them", () => {
    expect(listTasks(TASKS_ROOT)).toEqual([
      "failing-test",
      "interface-change",
      "parallel-spawn",
      "small-change",
      "two-unrelated-edits",
    ]);
    expect(listTasks(TASKS_ROOT).length).toBeGreaterThanOrEqual(5);
    for (const name of listTasks(TASKS_ROOT)) {
      const task = loadTask(TASKS_ROOT, name);
      expect(task.name).toBe(name);
      expect(task.prompt.length).toBeGreaterThan(0);
      expect(task.script.length).toBeGreaterThan(0);
      expect(task.verify.command.length).toBeGreaterThan(0);
      expect(task.unattended.enabled).toBe(true);
      expect(task.unattended.network).toBe("none");
      expect(task.expectations.length).toBeGreaterThan(0);
      expect(task.title.length).toBeGreaterThan(0);
    }
  });

  it("reads the verification command and the limits of a task", () => {
    const task = loadTask(TASKS_ROOT, "two-unrelated-edits");
    expect(task.verify).toEqual({
      command: "node",
      args: ["verify.mjs"],
      protect: ["verify.mjs"],
    });
    expect(task.limits.concurrency).toBe(2);
    expect(task.timeBoxMs).toBe(120_000);
  });

  it("protects the test directory of the failing-test task", () => {
    const task = loadTask(TASKS_ROOT, "failing-test");
    expect(task.verify.protect).toEqual(["test/"]);
  });

  it("protects the verifier of every task that runs one", () => {
    for (const name of [
      "interface-change",
      "small-change",
      "two-unrelated-edits",
      "parallel-spawn",
    ]) {
      expect(loadTask(TASKS_ROOT, name).verify.protect).toEqual(["verify.mjs"]);
    }
  });

  it("keeps the task description and the scripted prompt apart", () => {
    const task = loadTask(TASKS_ROOT, "small-change");
    expect(task.script).toContain("@permission");
    expect(task.prompt).toContain("request timeout");
    expect(task.script).not.toBe(task.prompt);
  });

  it("ships an interface-change fixture that fails untouched and passes after the fix", () => {
    const fixture = path.join(TASKS_ROOT, "interface-change", FIXTURE_DIR);
    const copy = mkdtempSync(
      path.join(os.tmpdir(), "wagvobot-interface-change-"),
    );
    try {
      cpSync(fixture, copy, { recursive: true });
      const untouched = spawnSync(process.execPath, ["verify.mjs"], {
        cwd: copy,
        encoding: "utf-8",
      });
      expect(untouched.status).not.toBe(0);
      writeFileSync(
        path.join(copy, "src", "label.mjs"),
        `export function formatLabel(text, style) {
  if (style === "title") {
    return text.charAt(0).toUpperCase() + text.slice(1).toLowerCase();
  }
  if (style === "upper") {
    return text.toUpperCase();
  }
  return text.toLowerCase();
}
`,
      );
      writeFileSync(
        path.join(copy, "src", "pages.mjs"),
        `import { formatLabel } from "./label.mjs";

export const pageTitle = formatLabel("welcome", "title");
export const pageHeading = formatLabel("Settings", "upper");
export const pageFooter = formatLabel("Goodbye", "lower");
`,
      );
      const fixed = spawnSync(process.execPath, ["verify.mjs"], {
        cwd: copy,
        encoding: "utf-8",
      });
      expect(fixed.status).toBe(0);
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });
});

describe("loading an invalid task", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "wagvobot-task-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /**
   * Writes the files a valid task needs, then lets the caller change them.
   *
   * @param name - The name of the task directory.
   * @param verify - The verification object to write; an empty protect list by
   *   default.
   * @returns The directory of the task.
   */
  function writeTask(
    name: string,
    verify: Record<string, unknown> = {
      command: "node",
      args: [],
      protect: [],
    },
  ): string {
    const directory = path.join(root, name);
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, TASK_FILE), JSON.stringify({ verify }));
    writeFileSync(path.join(directory, PROMPT_FILE), "Do something.\n");
    mkdirSync(path.join(directory, FIXTURE_DIR), { recursive: true });
    return directory;
  }

  it("refuses a name that leaves the tasks directory", () => {
    expect(() => loadTask(root, "../escape")).toThrow(/Invalid task name/);
    expect(() => loadTask(root, "")).toThrow(/Invalid task name/);
    expect(() => loadTask(root, ".")).toThrow(/Invalid task name/);
  });

  it("refuses a task that does not exist", () => {
    expect(() => loadTask(root, "absent")).toThrow(/There is no task/);
  });

  it("refuses metadata that is not JSON", () => {
    const directory = writeTask("broken");
    writeFileSync(path.join(directory, TASK_FILE), "{");
    expect(() => loadTask(root, "broken")).toThrow(/not valid JSON/);
  });

  it("refuses metadata that does not match the format", () => {
    const directory = writeTask("schema");
    writeFileSync(path.join(directory, TASK_FILE), JSON.stringify({}));
    expect(() => loadTask(root, "schema")).toThrow(/Invalid task/);
  });

  it("refuses a task without a description", () => {
    const directory = writeTask("no-prompt");
    rmSync(path.join(directory, PROMPT_FILE));
    expect(() => loadTask(root, "no-prompt")).toThrow(/does not exist/);
  });

  it("refuses an empty description", () => {
    const directory = writeTask("empty-prompt");
    writeFileSync(path.join(directory, PROMPT_FILE), "   \n");
    expect(() => loadTask(root, "empty-prompt")).toThrow(/is empty/);
  });

  it("refuses a task without a fixture", () => {
    const directory = writeTask("no-fixture");
    rmSync(path.join(directory, FIXTURE_DIR), { recursive: true });
    expect(() => loadTask(root, "no-fixture")).toThrow(/fixture\//);
  });

  it("uses the description as the scripted prompt when there is none", () => {
    writeTask("no-script");
    const task = loadTask(root, "no-script");
    expect(task.script).toBe(task.prompt);
  });

  it("uses the default time box when the metadata names none", () => {
    writeTask("defaults");
    const task = loadTask(root, "defaults");
    expect(task.timeBoxMs).toBe(DEFAULT_TIME_BOX_MS);
    expect(task.title).toBe("defaults");
    expect(task.unattended).toEqual({ enabled: true, network: "none" });
    expect(task.expectations).toEqual([]);
  });

  it("reads a named scripted prompt", () => {
    const directory = writeTask("scripted");
    writeFileSync(path.join(directory, SCRIPT_FILE), "@complete\n");
    const task = loadTask(root, "scripted");
    expect(task.script).toBe("@complete\n");
  });

  it("refuses a task without a protect list", () => {
    writeTask("no-protect", { command: "node", args: [] });
    expect(() => loadTask(root, "no-protect")).toThrow(/protect/);
  });

  it("refuses a protect list that is not an array of strings", () => {
    writeTask("bad-protect", {
      command: "node",
      args: [],
      protect: "verify.mjs",
    });
    expect(() => loadTask(root, "bad-protect")).toThrow(/protect/);
    writeTask("numeric-protect", {
      command: "node",
      args: [],
      protect: [7],
    });
    expect(() => loadTask(root, "numeric-protect")).toThrow(/protect/);
  });

  it("refuses a protected path that leaves the fixture", () => {
    writeTask("escaping", {
      command: "node",
      args: [],
      protect: ["../escape.mjs"],
    });
    expect(() => loadTask(root, "escaping")).toThrow(/protect/);
    writeTask("absolute", {
      command: "node",
      args: [],
      protect: ["/etc/passwd"],
    });
    expect(() => loadTask(root, "absolute")).toThrow(/protect/);
    writeTask("home", {
      command: "node",
      args: [],
      protect: ["~/verify.mjs"],
    });
    expect(() => loadTask(root, "home")).toThrow(/protect/);
  });

  it("refuses a protected path that is not in the fixture", () => {
    writeTask("absent-protect", {
      command: "node",
      args: [],
      protect: ["verify.mjs"],
    });
    expect(() => loadTask(root, "absent-protect")).toThrow(/protect/);
  });

  it("accepts a protected file and directory that the fixture holds", () => {
    const directory = writeTask("protected", {
      command: "node",
      args: [],
      protect: ["verify.mjs", "test/"],
    });
    writeFileSync(path.join(directory, FIXTURE_DIR, "verify.mjs"), "ok\n");
    mkdirSync(path.join(directory, FIXTURE_DIR, "test"));
    expect(loadTask(root, "protected").verify.protect).toEqual([
      "verify.mjs",
      "test/",
    ]);
  });

  it("lists only directories that hold a task", () => {
    writeTask("one");
    mkdirSync(path.join(root, "plain"));
    writeFileSync(path.join(root, "loose.txt"), "x");
    expect(listTasks(root)).toEqual(["one"]);
    expect(listTasks(path.join(root, "absent"))).toEqual([]);
  });
});
