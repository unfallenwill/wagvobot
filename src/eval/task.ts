/**
 * The format of an evaluation task (design S-4, FR-E-1).
 *
 * A task is a directory:
 *
 *   task.json   the metadata: the verification command, the limits, the time
 *               box, the unattended declaration and the expectations
 *   task.md     the description the root agent is given
 *   script.md   optional; the prompt the scripted test agent is given, only
 *               used by the test seam and never by a real run
 *   fixture/    a self-contained repository, copied clean for every run
 *
 * The fixture must not install anything over the network and the verification
 * command uses only tools the machine already has (A-34).
 *
 * @file The format and the loader of the evaluation tasks.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { Limits } from "../runtime/types.js";

/** The name of the metadata file of a task. */
export const TASK_FILE = "task.json";

/** The name of the root prompt file of a task. */
export const PROMPT_FILE = "task.md";

/** The name of the scripted prompt file of a task. */
export const SCRIPT_FILE = "script.md";

/** The name of the fixture directory of a task. */
export const FIXTURE_DIR = "fixture";

/**
 * The verification command of a task.
 */
export interface VerifyCommand {
  /** The program to run. */
  readonly command: string;
  /** The arguments of the program. */
  readonly args: readonly string[];
  /**
   * The files and directories, relative to the fixture root, that the
   * verification depends on.
   *
   * They are compared with the fixture after the turn and restored when the
   * agent changed them, so that a deleted test or a rewritten verifier cannot
   * make a verification pass on work the task did not do.
   */
  readonly protect: readonly string[];
}

/**
 * What a task says about the unattended boundary.
 */
export interface UnattendedDeclaration {
  /** Whether the run is unattended; every task of this design is. */
  readonly enabled: boolean;
  /** Whether the fixture may use the package registry; `none` by default. */
  readonly network: "none" | "registry";
  /** What the task says about the boundary, when it says anything. */
  readonly note?: string;
}

/**
 * One evaluation task, loaded from its directory.
 */
export interface EvalTask {
  /** The name of the task, which is also the name of its directory. */
  readonly name: string;
  /** The title shown to a person. */
  readonly title: string;
  /** The directory the task was loaded from. */
  readonly directory: string;
  /** The description the root agent is given. */
  readonly prompt: string;
  /** The prompt the scripted test agent is given. */
  readonly script: string;
  /** The fixture repository, copied clean for every run. */
  readonly fixtureDir: string;
  /** The command that decides whether the run succeeded. */
  readonly verify: VerifyCommand;
  /** The limits of the session, on top of the defaults. */
  readonly limits: Partial<Limits>;
  /** How long one run may take, in milliseconds. */
  readonly timeBoxMs: number;
  /** The unattended declaration of the task. */
  readonly unattended: UnattendedDeclaration;
  /** What the task expects the run to show, in words. */
  readonly expectations: readonly string[];
}

/** The default time box of a task, in milliseconds. */
export const DEFAULT_TIME_BOX_MS = 60_000;

/** The default limit schema of the task metadata. */
const limitsSchema = z.object({
  concurrency: z.number().int().positive().optional(),
  livingAgents: z.number().int().positive().optional(),
  depth: z.number().int().nonnegative().optional(),
  turnTimeoutMs: z.number().int().positive().optional(),
  activeTimeMs: z.number().int().positive().optional(),
  maxTokens: z.number().int().positive().optional(),
  maxCost: z.number().positive().optional(),
  waitAgentMinMs: z.number().int().positive().optional(),
  waitAgentMaxMs: z.number().int().positive().optional(),
  waitAgentDefaultMs: z.number().int().positive().optional(),
  idleUnloadMs: z.number().int().positive().optional(),
});

/** The schema of the task metadata. */
const taskSchema = z.object({
  title: z.string().min(1).optional(),
  verify: z.object({
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
    protect: z.array(z.string()),
  }),
  limits: limitsSchema.default({}),
  timeBoxMs: z.number().int().positive().default(DEFAULT_TIME_BOX_MS),
  unattended: z
    .object({
      enabled: z.boolean().default(true),
      network: z.enum(["none", "registry"]).default("none"),
      note: z.string().optional(),
    })
    .default({ enabled: true, network: "none" }),
  expectations: z.array(z.string()).default([]),
});

/**
 * Reads a file the task must have.
 *
 * @param file - The path of the file.
 * @param taskName - The name of the task, for the error message.
 * @returns The content of the file.
 * @throws Error when the file does not exist.
 */
function readRequired(file: string, taskName: string): string {
  if (!existsSync(file)) {
    throw new Error(`Invalid task "${taskName}": ${file} does not exist.`);
  }
  return readFileSync(file, "utf-8");
}

/**
 * Checks that a task name names a direct child directory.
 *
 * @param name - Which task to check.
 * @throws Error when the name could leave the tasks directory.
 */
function assertTaskName(name: string): void {
  if (
    name.length === 0 ||
    name === "." ||
    name === ".." ||
    name.includes("/") ||
    name.includes("\\") ||
    path.isAbsolute(name)
  ) {
    throw new Error(`Invalid task name "${name}".`);
  }
}

/**
 * Whether a protected path stays inside the fixture.
 *
 * @param fixtureDir - The fixture directory.
 * @param relative - The path the task protects.
 * @returns Whether the resolved path is the fixture or below it.
 */
function isInsideFixture(fixtureDir: string, relative: string): boolean {
  const base = path.resolve(fixtureDir);
  const resolved = path.resolve(fixtureDir, relative);
  return resolved === base || resolved.startsWith(`${base}${path.sep}`);
}

/**
 * Refuses a protected path that is not a relative path inside the fixture.
 *
 * @param entry - The protected path the task names.
 * @param fixtureDir - The fixture directory.
 * @param taskName - The name of the task, for the error message.
 * @throws Error when the path is empty, absolute, leaves the fixture, or does
 *   not exist in it.
 */
function assertProtectedPath(
  entry: string,
  fixtureDir: string,
  taskName: string,
): void {
  const segments = entry.split(/[\\/]/);
  const valid =
    entry.length > 0 &&
    !entry.startsWith("/") &&
    !entry.startsWith("~") &&
    !path.isAbsolute(entry) &&
    !segments.includes("..") &&
    isInsideFixture(fixtureDir, entry) &&
    existsSync(path.resolve(fixtureDir, entry));
  if (!valid) {
    throw new Error(
      `Invalid task "${taskName}": verify.protect names "${entry}", which is not a relative path inside the fixture.`,
    );
  }
}

/**
 * Loads one task from the tasks directory.
 *
 * @param tasksRoot - The directory that holds the task directories.
 * @param name - The name of the task to load.
 * @returns The loaded task.
 * @throws Error when the name or the files of the task are invalid.
 */
export function loadTask(tasksRoot: string, name: string): EvalTask {
  assertTaskName(name);
  const directory = path.join(tasksRoot, name);
  if (!existsSync(directory)) {
    throw new Error(`There is no task "${name}" under ${tasksRoot}.`);
  }
  const metadata = readRequired(path.join(directory, TASK_FILE), name);
  const parsed = taskSchema.safeParse(readJson(metadata, name));
  if (!parsed.success) {
    throw new Error(
      `Invalid task "${name}": ${parsed.error.issues
        .map((issue) => `${issue.path.join(".")} ${issue.message}`)
        .join("; ")}`,
    );
  }
  const prompt = readRequired(path.join(directory, PROMPT_FILE), name);
  if (prompt.trim().length === 0) {
    throw new Error(`Invalid task "${name}": ${PROMPT_FILE} is empty.`);
  }
  const fixtureDir = path.join(directory, FIXTURE_DIR);
  if (!existsSync(fixtureDir)) {
    throw new Error(`Invalid task "${name}": ${FIXTURE_DIR}/ does not exist.`);
  }
  for (const entry of parsed.data.verify.protect) {
    assertProtectedPath(entry, fixtureDir, name);
  }
  const scriptFile = path.join(directory, SCRIPT_FILE);
  const data = parsed.data;
  return {
    name,
    title: data.title ?? name,
    directory,
    prompt,
    script: existsSync(scriptFile) ? readFileSync(scriptFile, "utf-8") : prompt,
    fixtureDir,
    verify: {
      command: data.verify.command,
      args: data.verify.args,
      protect: data.verify.protect,
    },
    limits: data.limits,
    timeBoxMs: data.timeBoxMs,
    unattended: data.unattended,
    expectations: data.expectations,
  };
}

/**
 * Parses the metadata of a task.
 *
 * @param text - The content of the metadata file.
 * @param name - The name of the task, for the error message.
 * @returns The parsed JSON.
 * @throws Error when the file is not valid JSON.
 */
function readJson(text: string, name: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`Invalid task "${name}": ${TASK_FILE} is not valid JSON.`);
  }
}

/**
 * Lists the names of the tasks in a tasks directory.
 *
 * @param tasksRoot - The directory that holds the task directories.
 * @returns The names of the tasks, sorted.
 */
export function listTasks(tasksRoot: string): string[] {
  try {
    return readdirSync(tasksRoot, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() &&
          existsSync(path.join(tasksRoot, entry.name, TASK_FILE)),
      )
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}
