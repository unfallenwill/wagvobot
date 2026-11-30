/**
 * The experiment profile (design 4.7, FR-K-7, S-8).
 *
 * A profile is the part of an experiment that may change without touching the
 * code: the words an agent is told, the descriptions of the tools, and the
 * rules. The profile is data, so it lives in a JSON file rather than in a
 * module.
 *
 * The file is read from `profiles/` inside the configuration directory and
 * nowhere else. An evaluation run may hand the loader an explicit path, and
 * only then can a profile outside the configuration directory be used
 * (A-33): the working directory is never consulted, so a profile checked into
 * a repository has no effect on a regular run.
 *
 * A profile cannot carry a launch command. The loader copies only the fields
 * this module names, so a `launch`, `argv` or `command` in the file is
 * ignored rather than obeyed; the launch commands of the custom agents still
 * come from the user-level configuration file alone (NFR-2, A-33).
 *
 * The hash of the effective profile is recorded in `session.created`, so that
 * every trajectory says which version of the configuration produced it.
 *
 * @file The experiment profile and its loader.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  RootTreePolicy,
  V1Policy,
  type CoordinationPolicy,
} from "./kernel/policy.js";

/** The directory of the profiles inside the configuration directory. */
export const PROFILES_DIRECTORY_NAME = "profiles";

/** The profile a run uses when it names none. */
export const DEFAULT_PROFILE_NAME = "default";

/** The extension of a profile file. */
export const PROFILE_FILE_EXTENSION = ".json";

/** The coordination policy the default profile uses. */
export const DEFAULT_COORDINATION = "root-tree";

/** The coordination policy of v1, kept selectable (S-9). */
export const V1_COORDINATION = "v1";

/**
 * The name of the test-only coordination selector (S-9c).
 *
 * The parity proof of S-9c runs the scenario files of S-8 unchanged, so it
 * cannot pass a profile to them. This variable overrides the coordination
 * name of the resolved profile in that run. It is honoured only while
 * `NODE_ENV` is `test`, and a regular run never sets it, so the production
 * defaults cannot change through it.
 */
export const TEST_COORDINATION_VARIABLE = "WAGVOBOT_TEST_COORDINATION";

/**
 * The paragraphs a profile may put in front of an agent (FR-K-7).
 *
 * Every field is optional: a profile names only what it changes, and the
 * runtime keeps the built-in text for the rest (S-8). The fields are part of
 * the effective profile, and therefore of its hash, as soon as they are set.
 */
export interface ProfilePrompts {
  /** The paragraph appended to the root's opening prompt. */
  readonly rootOpening?: string;
  /** The paragraph appended to a child's opening prompt. */
  readonly childOpening?: string;
  /** How the task of a spawned agent is wrapped. */
  readonly taskWrapper?: string;
  /** The template of the digest a resumed agent is given. */
  readonly resumeDigest?: string;
  /** The paragraph that opens the input of an agent woken by mail. */
  readonly wakeUp?: string;
}

/**
 * The tools a profile may shape (FR-K-7).
 */
export interface ProfileTools {
  /** The descriptions that replace the built-in ones, by tool name. */
  readonly descriptions: Readonly<Record<string, string>>;
  /** The tools the profile hides. */
  readonly disable: readonly string[];
}

/**
 * The rules a profile may shape (FR-K-7).
 *
 * The concrete shapes of `mail`, `permissions` and `limits` belong to the
 * steps that wire them (S-8b and S-9). They are kept as data here so that the
 * profile hash covers them from the moment they are set.
 */
export interface ProfileRules {
  /** Which kinds of mail wake an idle agent. */
  readonly mail?: Readonly<Record<string, unknown>>;
  /** The rules of the permission engine. */
  readonly permissions?: Readonly<Record<string, unknown>>;
  /** The limits a session starts with. */
  readonly limits?: Readonly<Record<string, unknown>>;
  /** The unattended policy the profile selects. */
  readonly unattended?: "conservative" | "sandbox";
}

/**
 * The experiment profile (FR-K-7).
 */
export interface Profile {
  /** The name of the profile, for a report. */
  readonly name: string;
  /** The words the agents are told. */
  readonly prompts: ProfilePrompts;
  /** The tools the profile shapes. */
  readonly tools: ProfileTools;
  /** The rules the profile shapes. */
  readonly rules: ProfileRules;
  /** The name of the coordination policy. */
  readonly coordination: string;
}

/**
 * The profile a run uses when the configuration directory holds none.
 *
 * It carries no text of its own, so the opening an agent receives is the one
 * the runtime builds by itself: the default profile changes nothing (S-8).
 */
export const DEFAULT_PROFILE: Profile = {
  name: DEFAULT_PROFILE_NAME,
  prompts: {},
  tools: { descriptions: {}, disable: [] },
  rules: {},
  coordination: DEFAULT_COORDINATION,
};

/**
 * The coordination policy a profile selects (FR-K-7, FR-K-8).
 *
 * The name is the one that profile carries in its `coordination` field. An
 * unknown name is a configuration error rather than a silent fallback: a
 * misspelled profile would otherwise run the default rules without saying so.
 *
 * @param name - The coordination name of a profile.
 * @returns A policy for that name.
 * @throws Error when the name is not a known policy.
 */
export function coordinationPolicyForName(name: string): CoordinationPolicy {
  switch (name) {
    case DEFAULT_COORDINATION:
      return new RootTreePolicy();
    case V1_COORDINATION:
      return new V1Policy();
    default:
      throw new Error(
        `The coordination policy "${name}" is not known; it must be "${DEFAULT_COORDINATION}" or "${V1_COORDINATION}".`,
      );
  }
}

/**
 * The coordination policy a profile selects.
 *
 * @param profile - The effective profile.
 * @returns The policy named by its `coordination` field.
 * @throws Error when the name is not a known policy.
 */
export function coordinationPolicyFor(profile: Profile): CoordinationPolicy {
  return coordinationPolicyForName(profile.coordination);
}

/**
 * Applies the test-only coordination selector, when it is in force (S-9c).
 *
 * The variable is read only under `NODE_ENV=test`; a regular run resolves the
 * profile it was configured with, whatever is in the environment. The
 * override changes the effective profile, so the hash recorded in
 * `session.created` names the policy that actually ran.
 *
 * @param profile - The profile that was resolved.
 * @returns The profile, with the override applied in a test run.
 */
function withTestCoordination(profile: Profile): Profile {
  if (process.env.NODE_ENV !== "test") return profile;
  const name = process.env[TEST_COORDINATION_VARIABLE]?.trim();
  if (!name) return profile;
  return { ...profile, coordination: name };
}

/** The placeholder a task wrapper puts the task into. */
export const TASK_PLACEHOLDER = "{task}";

/**
 * The task wrapper that leaves a spawned task exactly as it was written.
 *
 * Without a wrapper the child's first input is the task itself, which is what
 * the runtime did before the profile existed (S-8).
 */
export const DEFAULT_TASK_WRAPPER = TASK_PLACEHOLDER;

/**
 * The template of the digest a fresh root is given in place of a session.
 *
 * The runtime fills the placeholders with what it knows about the interrupted
 * session. The text reproduces the digest the runtime built before the
 * profile existed, word for word (S-8, FR-L-8).
 */
export const DEFAULT_RESUME_DIGEST = [
  "# Restart digest",
  "This session was interrupted when the daemon stopped and has been",
  "started again as a fresh root. Here is what happened before.",
  "- Working directory: {workspace}",
  "- Agent kind: {agentKind}",
  "- Tree: {tree}",
  "- Recent activity: {recent}",
  "",
  "## Recent conversation",
  "",
  "{conversation}",
  "",
  "## Message board highlights",
  "",
  "{board}",
].join("\n");

/**
 * The paragraph that opens the input of an agent woken by mail.
 *
 * The wake path itself belongs to S-9; this step only puts the text where
 * that path will read it (FR-K-7, FR-K-10).
 */
export const DEFAULT_WAKE_UP =
  "You were woken because mail arrived while you were idle.";

/**
 * Reads a value as a plain JSON object.
 *
 * @param value - The value to read.
 * @returns The object, or undefined when the value is not one.
 */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Reads a value as a string when it is one.
 *
 * @param value - The value to read.
 * @returns The string, or undefined.
 */
function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * Copies the string-valued entries of an object.
 *
 * @param value - The value to read.
 * @returns The string entries, or an empty object.
 */
function stringMap(value: unknown): Record<string, string> {
  const raw = asRecord(value);
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const [key, entry] of Object.entries(raw)) {
    if (typeof entry === "string") out[key] = entry;
  }
  return out;
}

/**
 * Copies the string entries of an array.
 *
 * @param value - The value to read.
 * @returns The strings, or an empty array.
 */
function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

/**
 * Reads the prompts of a profile.
 *
 * @param value - The raw `prompts` value.
 * @returns The prompts that are strings.
 */
function promptsOf(value: unknown): ProfilePrompts {
  const raw = asRecord(value) ?? {};
  const prompts: {
    rootOpening?: string;
    childOpening?: string;
    taskWrapper?: string;
    resumeDigest?: string;
    wakeUp?: string;
  } = {};
  const rootOpening = asString(raw.rootOpening);
  if (rootOpening !== undefined) prompts.rootOpening = rootOpening;
  const childOpening = asString(raw.childOpening);
  if (childOpening !== undefined) prompts.childOpening = childOpening;
  const taskWrapper = asString(raw.taskWrapper);
  if (taskWrapper !== undefined) prompts.taskWrapper = taskWrapper;
  const resumeDigest = asString(raw.resumeDigest);
  if (resumeDigest !== undefined) prompts.resumeDigest = resumeDigest;
  const wakeUp = asString(raw.wakeUp);
  if (wakeUp !== undefined) prompts.wakeUp = wakeUp;
  return prompts;
}

/**
 * Reads the tools of a profile.
 *
 * @param value - The raw `tools` value.
 * @returns The descriptions and the disabled tools.
 */
function toolsOf(value: unknown): ProfileTools {
  const raw = asRecord(value) ?? {};
  return {
    descriptions: stringMap(raw.descriptions),
    disable: stringList(raw.disable),
  };
}

/**
 * Reads the rules of a profile.
 *
 * @param value - The raw `rules` value.
 * @returns The rules this step keeps.
 */
function rulesOf(value: unknown): ProfileRules {
  const raw = asRecord(value) ?? {};
  const rules: Record<string, unknown> = {};
  for (const key of ["mail", "permissions", "limits"]) {
    const entry = asRecord(raw[key]);
    if (entry !== undefined) rules[key] = entry;
  }
  if (raw.unattended === "conservative" || raw.unattended === "sandbox") {
    rules.unattended = raw.unattended;
  }
  return rules as ProfileRules;
}

/**
 * Builds the effective profile from what a file holds.
 *
 * Only the fields this module names survive, so a launch command in the file
 * cannot travel any further (A-33). A missing name falls back to the name the
 * file was found under.
 *
 * @param value - The parsed JSON of the profile.
 * @param fallbackName - The name to use when the file names none.
 * @returns The effective profile.
 */
export function normaliseProfile(
  value: unknown,
  fallbackName: string,
): Profile {
  const raw = asRecord(value) ?? {};
  const name = asString(raw.name)?.trim();
  const coordination = asString(raw.coordination)?.trim();
  return {
    name: name && name.length > 0 ? name : fallbackName,
    prompts: promptsOf(raw.prompts),
    tools: toolsOf(raw.tools),
    rules: rulesOf(raw.rules),
    coordination:
      coordination && coordination.length > 0
        ? coordination
        : DEFAULT_COORDINATION,
  };
}

/**
 * Parses the text of a profile.
 *
 * @param text - The text of the profile file.
 * @param fallbackName - The name to use when the profile names none.
 * @returns The effective profile.
 * @throws Error when the text is not JSON.
 */
export function parseProfile(text: string, fallbackName: string): Profile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`The profile "${fallbackName}" is not valid JSON.`);
  }
  return normaliseProfile(parsed, fallbackName);
}

/**
 * The directory the profiles of a configuration directory live in.
 *
 * @param configDir - The configuration directory.
 * @returns The path of the profiles directory.
 */
export function profileDirectory(configDir: string): string {
  return path.join(configDir, PROFILES_DIRECTORY_NAME);
}

/**
 * The path of a named profile inside a configuration directory.
 *
 * @param configDir - The directory whose `profiles/` holds the profile.
 * @param name - The name of the profile, without the file extension.
 * @returns The path of its file.
 */
export function profileFilePath(configDir: string, name: string): string {
  return path.join(
    profileDirectory(configDir),
    `${name}${PROFILE_FILE_EXTENSION}`,
  );
}

/**
 * Loads a profile from a file the caller names.
 *
 * This is the explicit-path seam of the evaluation layer. A regular run never
 * calls it, so a profile in a repository cannot take effect (A-33).
 *
 * @param file - The path of the profile file.
 * @returns The effective profile.
 * @throws Error when the file cannot be read or is not JSON.
 */
export function loadProfileFile(file: string): Profile {
  const fallbackName = path.basename(file, PROFILE_FILE_EXTENSION);
  let text: string;
  try {
    text = readFileSync(file, "utf-8");
  } catch {
    throw new Error(`The profile "${fallbackName}" cannot be read.`);
  }
  return parseProfile(text, fallbackName);
}

/**
 * Loads a named profile from the configuration directory.
 *
 * A missing `default` profile is the built-in one; a missing profile with any
 * other name is an error, because the caller asked for it by name.
 *
 * @param configDir - The configuration directory.
 * @param name - The name of the profile; `default` when absent.
 * @returns The effective profile.
 * @throws Error when the named profile is not there or cannot be read.
 */
export function loadProfile(
  configDir: string,
  name: string = DEFAULT_PROFILE_NAME,
): Profile {
  const file = profileFilePath(configDir, name);
  if (name === DEFAULT_PROFILE_NAME && !existsSync(file)) {
    return DEFAULT_PROFILE;
  }
  return loadProfileFile(file);
}

/**
 * How a state picks the profile it runs with.
 */
export interface ProfileSelection {
  /** The configuration directory, which holds `profiles/`. */
  readonly configDir: string;
  /** A profile the caller built directly. */
  readonly profile?: Profile;
  /** An explicit path, used only by the evaluation layer (A-33). */
  readonly profilePath?: string;
  /** The name of the profile inside the configuration directory. */
  readonly profileName?: string;
}

/**
 * Picks the profile a state runs with.
 *
 * A profile given directly wins; then an explicit path; then a named profile
 * from the configuration directory. A regular run reaches the last case, so
 * it reads only the configuration directory (A-33).
 *
 * @param selection - Where to look.
 * @returns The effective profile.
 */
export function resolveProfile(selection: ProfileSelection): Profile {
  const profile = selection.profile
    ? selection.profile
    : selection.profilePath
      ? loadProfileFile(selection.profilePath)
      : loadProfile(selection.configDir, selection.profileName);
  return withTestCoordination(profile);
}

/**
 * Builds a canonical value, with the keys of every object sorted.
 *
 * Two profiles that differ only in the order of their fields produce the same
 * text, so they hash the same.
 *
 * @param value - The value to canonicalise.
 * @returns The canonical value.
 */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  const record = asRecord(value);
  if (!record) return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    if (record[key] !== undefined) out[key] = canonical(record[key]);
  }
  return out;
}

/**
 * The hash of an effective profile (FR-K-7).
 *
 * The hash covers what the profile says, not how its file is laid out: two
 * files with the same fields hash the same, and any change to a field changes
 * the hash.
 *
 * @param profile - The effective profile.
 * @returns The lowercase hex sha256 of its canonical JSON.
 */
export function profileHash(profile: Profile): string {
  return createHash("sha256")
    .update(JSON.stringify(canonical(profile)))
    .digest("hex");
}

/**
 * The paragraph a profile appends to an agent's opening.
 *
 * @param profile - The effective profile.
 * @param root - Whether the agent is the root.
 * @returns The paragraph, or undefined when the profile names none.
 */
export function openingParagraph(
  profile: Profile,
  root: boolean,
): string | undefined {
  return root ? profile.prompts.rootOpening : profile.prompts.childOpening;
}

/**
 * The wrapper a profile puts around the task of a spawned child.
 *
 * A wrapper that holds `{task}` receives the task in place of the
 * placeholder; one that does not is put in front of the task and a blank
 * line. The built-in wrapper is the placeholder alone, so the task is handed
 * over unchanged (S-8).
 *
 * @param profile - The effective profile.
 * @param task - What the parent asked the child to do.
 * @returns The first input of the child.
 */
export function wrapSpawnTask(profile: Profile, task: string): string {
  const template = profile.prompts.taskWrapper ?? DEFAULT_TASK_WRAPPER;
  if (template.includes(TASK_PLACEHOLDER)) {
    return template.split(TASK_PLACEHOLDER).join(task);
  }
  const trimmed = template.trim();
  return trimmed.length === 0 ? task : `${template}\n\n${task}`;
}

/**
 * The values a resume digest template interpolates.
 */
export interface ResumeDigestValues {
  /** The working directory of the session. */
  readonly workspace: string;
  /** The kind of agent the session runs. */
  readonly agentKind: string;
  /** The tree of agents, one `path (status)` per node. */
  readonly tree: string;
  /** The last events, one `seq type path` per event. */
  readonly recent: string;
  /** The recent conversation, as text. */
  readonly conversation: string;
  /** The message board highlights, as text. */
  readonly board: string;
}

/**
 * The template a profile gives the resume digest.
 *
 * @param profile - The effective profile.
 * @returns The profile's template, or the built-in one.
 */
export function resumeDigestTemplate(profile: Profile): string {
  return profile.prompts.resumeDigest ?? DEFAULT_RESUME_DIGEST;
}

/**
 * Fills a resume digest template with what the runtime knows.
 *
 * Only the placeholders this module names are replaced; any other text is
 * left alone, so a profile may write a template of its own (S-8).
 *
 * @param template - The template to fill.
 * @param values - The values of the placeholders.
 * @returns The digest text.
 */
export function renderResumeDigest(
  template: string,
  values: ResumeDigestValues,
): string {
  return template.replace(
    /\{(workspace|agentKind|tree|recent|conversation|board)\}/g,
    (_match, key: string) => values[key as keyof ResumeDigestValues],
  );
}

/**
 * The paragraph that opens the input of an agent woken by mail.
 *
 * @param profile - The effective profile.
 * @returns The profile's paragraph, or the built-in one.
 */
export function wakeUpText(profile: Profile): string {
  return profile.prompts.wakeUp ?? DEFAULT_WAKE_UP;
}

/**
 * Whether a profile lets an agent see a tool.
 *
 * @param profile - The effective profile.
 * @param name - The name the agent calls the tool by.
 * @returns Whether the tool is enabled.
 */
export function toolEnabled(profile: Profile, name: string): boolean {
  return !profile.tools.disable.includes(name);
}

/**
 * The description an agent is given for a tool.
 *
 * A profile's description wins over the built-in one; a tool the profile does
 * not name keeps the text the code carries (S-8).
 *
 * @param profile - The effective profile.
 * @param name - The name the agent calls the tool by.
 * @param builtIn - The description the code carries.
 * @returns The effective description.
 */
export function toolDescription(
  profile: Profile,
  name: string,
  builtIn: string,
): string {
  return profile.tools.descriptions[name] ?? builtIn;
}
