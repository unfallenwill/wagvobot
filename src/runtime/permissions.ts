/**
 * The permission engine (FR-P-3..FR-P-8).
 *
 * A permission request comes in, a rule decides, and either the runtime acts or
 * the user decides. The engine never spawns anything and never asks the user
 * itself: it returns a decision, and the caller does the rest.
 *
 * The rules are the whitelist of the specification: what is not clearly
 * covered is asked (A-9). The decision always names the rule that matched, so
 * that the event log can say it (FR-P-8).
 *
 * @file The permission engine of the wagvobot runtime.
 */
import os from "node:os";
import path from "node:path";
import { realpathSync } from "node:fs";
import type {
  PermissionMapping,
  PermissionMatcher,
  PermissionOptionView,
} from "./types.js";

/**
 * The rules the user wrote in the configuration file.
 */
export interface PermissionRuleSet {
  /** The commands that are let through. */
  readonly allow: readonly string[];
  /** The commands that are always asked. */
  readonly ask: readonly string[];
  /** The commands that are always refused. */
  readonly deny: readonly string[];
}

/**
 * The rules that are in force when the user wrote none.
 */
export const DEFAULT_PERMISSION_RULES: PermissionRuleSet = {
  allow: [],
  ask: [],
  deny: [],
};

/**
 * Where the agent may work.
 */
export interface PermissionScope {
  /** The directory the agent may write in. */
  readonly workingDirectory: string;
}

/**
 * The permission request of an agent.
 */
export interface PermissionRequestInput {
  /** The agent the request came from. */
  readonly agentPath: string;
  /** The kind of the tool call, as the agent named it. */
  readonly kind: string;
  /** The title of the tool call. */
  readonly title: string;
  /**
   * The raw input of the tool call.
   *
   * The shape differs per agent. The engine looks for the command in
   * `command`, `cmd`, `script`, `command_line` and `input.command`, and falls
   * back to the raw input being a plain string. When nothing of that is there,
   * the request is asked, never approved.
   */
  readonly rawInput: unknown;
  /** The options the agent offered. */
  readonly options: readonly PermissionOptionView[];
}

/**
 * What the engine needs to know besides the request.
 */
export interface PermissionContext {
  /** Where the agent may work. */
  readonly scope: PermissionScope;
  /** The rules of the user. */
  readonly rules: PermissionRuleSet;
  /** How the adapter recognises the options of the agent. */
  readonly matchPermission: PermissionMatcher;
}

/**
 * What the engine decided.
 */
export interface PermissionOutcome {
  /** Whether the runtime may act on its own. */
  readonly approved: boolean;
  /** The rule that matched; it goes into the event log (FR-P-8). */
  readonly rule: string;
  /** Why the engine decided the way it did. */
  readonly reason: string;
  /**
   * The option the runtime selects when it approves.
   *
   * It is always the agent's own "allow once" option (FR-P-3), never an
   * always-allow (A-11).
   */
  readonly optionId?: string;
}

/**
 * How a permission request that no rule settles is decided (design S-4).
 *
 * `interactive` is the daemon's behaviour: the request waits for the user.
 * `unattended` is the evaluation behaviour: the runtime decides by the
 * boundary of design section 6 and never asks.
 */
export type PermissionPolicy = "interactive" | "unattended";

/**
 * The commands that only read.
 */
const READ_COMMANDS: readonly string[] = [
  "cat",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "ls",
  "head",
  "tail",
  "wc",
  "find",
  "sed",
  "awk",
  "less",
  "more",
  "file",
  "stat",
  "du",
  "df",
  "diff",
  "tree",
  "which",
  "echo",
  "printf",
  "pwd",
  "date",
  "env",
  "printenv",
  "sort",
  "uniq",
  "cut",
  "basename",
  "dirname",
  "realpath",
  "jq",
  "yq",
  "true",
  "false",
];

/**
 * The commands that build and test.
 */
const BUILD_COMMANDS: readonly (readonly string[])[] = [
  ["npm", "test"],
  ["npm", "run"],
  ["pnpm", "test"],
  ["pnpm", "run"],
  ["yarn", "test"],
  ["yarn", "run"],
  ["npx", "vitest"],
  ["npx", "jest"],
  ["tsc"],
  ["vitest"],
  ["jest"],
  ["cargo", "test"],
  ["cargo", "build"],
  ["go", "test"],
  ["go", "build"],
  ["make"],
  ["pytest"],
  ["mvn"],
  ["gradle"],
];

/**
 * The `npm run` scripts that are let through.
 */
const BUILD_SCRIPTS: readonly string[] = [
  "build",
  "test",
  "lint",
  "typecheck",
  "check",
  "format",
  "verify",
];

/**
 * The git subcommands that lose nothing and reach no network.
 */
const GIT_ALLOWED: readonly string[] = [
  "status",
  "diff",
  "add",
  "commit",
  "merge",
  "log",
  "show",
  "branch",
  "describe",
  "ls-files",
  "blame",
  "shortlog",
  "cat-file",
  "rev-parse",
  "config",
];

/**
 * The git subcommands that lose changes or reach the network.
 */
const GIT_ASKED: readonly string[] = [
  "push",
  "pull",
  "clone",
  "fetch",
  "reset",
  "checkout",
  "restore",
  "clean",
  "rebase",
  "rm",
  "cherry-pick",
  "revert",
  "remote",
  "submodule",
  "worktree",
];

/**
 * The commands that install something.
 */
const INSTALL_COMMANDS: readonly (readonly string[])[] = [
  ["npm", "install"],
  ["npm", "i"],
  ["npm", "add"],
  ["npm", "ci"],
  ["npx"],
  ["pnpm", "install"],
  ["pnpm", "add"],
  ["yarn", "add"],
  ["pip", "install"],
  ["pip3", "install"],
  ["poetry", "add"],
  ["cargo", "install"],
  ["go", "get"],
  ["brew", "install"],
  ["apt", "install"],
  ["apt-get", "install"],
  ["gem", "install"],
];

/**
 * The commands that publish something.
 */
const PUBLISH_COMMANDS: readonly (readonly string[])[] = [
  ["npm", "publish"],
  ["cargo", "publish"],
  ["twine", "upload"],
  ["docker", "push"],
  ["gh", "release"],
];

/**
 * The commands that delete.
 */
const DELETE_COMMANDS: readonly string[] = [
  "rm",
  "unlink",
  "rmdir",
  "shred",
  "srm",
  "truncate",
];

/**
 * The commands that write; their paths are checked against the scope.
 */
const WRITE_COMMANDS: readonly string[] = [
  "touch",
  "cp",
  "mv",
  "mkdir",
  "tee",
  "dd",
  "install",
  "rsync",
  "chmod",
  "chown",
  "ln",
];

/**
 * The names whose paths hold credentials.
 */
const CREDENTIAL_NAMES: readonly string[] = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".docker",
  ".npmrc",
  ".netrc",
  ".pypirc",
  ".git-credentials",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  ".env",
  ".netrc",
  "credentials",
  "secrets",
];

/**
 * The paths that are never written to or deleted (the hard guards).
 */
const PROTECTED_ROOTS: readonly string[] = [
  "/",
  "/bin",
  "/boot",
  "/dev",
  "/etc",
  "/home",
  "/lib",
  "/lib32",
  "/lib64",
  "/root",
  "/sbin",
  "/usr",
  "/var",
  "/System",
  "/Library",
  "/Users",
  "/Applications",
];

/**
 * The commands that are always asked, whatever the user allowed.
 */
const GUARDED_COMMANDS: readonly string[] = [
  "sudo",
  "doas",
  "reboot",
  "poweroff",
  "halt",
  "shutdown",
];

/**
 * The tokens of a command line.
 *
 * @param command - The command line.
 * @returns The tokens of the line.
 */
export function tokenize(command: string): string[] {
  return command
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);
}

/**
 * The command line of a tool call, however the agent spelled it.
 *
 * The shapes that are looked for are `command`, `cmd`, `script`,
 * `command_line` and `input.command`; a raw input that is a plain string is
 * taken as it is.
 *
 * @param rawInput - The raw input of the tool call.
 * @returns The command line, or an empty string when there is none.
 */
export function extractCommand(rawInput: unknown): string {
  if (typeof rawInput === "string") return rawInput;
  if (!rawInput || typeof rawInput !== "object") return "";
  const record = rawInput as Record<string, unknown>;
  for (const key of ["command", "cmd", "script", "command_line"]) {
    const value = record[key];
    if (typeof value === "string") return value;
  }
  const nested = record.input;
  if (nested && typeof nested === "object") {
    const inner = (nested as Record<string, unknown>).command;
    if (typeof inner === "string") return inner;
  }
  return "";
}

/**
 * Splits a command line into the commands it chains.
 *
 * A line break separates commands for the shell as `;` does, so it separates
 * them here: a command written under a harmless one is judged on its own.
 *
 * @param command - The command line.
 * @returns The segments of the line.
 */
export function splitCommand(command: string): string[] {
  return command
    .split(/\s*(?:&&|\|\||;|\||\r?\n)\s*/)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
}

/**
 * Whether a command line holds a shell operator the engine does not know.
 *
 * @param command - The command line.
 * @returns Whether it holds an unknown operator.
 */
export function hasUnknownOperator(command: string): boolean {
  const withoutKnown = command.replace(/&&|\|\||;|>>?/g, "");
  return withoutKnown.includes("&") || withoutKnown.includes("`");
}

/**
 * Whether a command line has an unbalanced quote.
 *
 * @param command - The command line.
 * @returns Whether a quote is left open.
 */
export function hasUnbalancedQuote(command: string): boolean {
  const doubles = (command.match(/"/g) ?? []).length;
  const singles = (command.match(/'/g) ?? []).length;
  return doubles % 2 === 1 || singles % 2 === 1;
}

/**
 * Whether a command line holds a command substitution.
 *
 * A process substitution, `<(…)`, is one too: it runs the command inside
 * and hands its output or input to the other command.
 *
 * @param command - The command line.
 * @returns Whether it holds `$(...)`, `<(...)`, `>(...)` or backticks.
 */
export function hasCommandSubstitution(command: string): boolean {
  return /\$\(/.test(command) || /`/.test(command) || /[<>]\(/.test(command);
}

/**
 * The redirection targets of a command line.
 *
 * @param command - The command line.
 * @returns The paths the line writes to.
 */
export function redirectionTargets(command: string): string[] {
  const targets: string[] = [];
  const pattern = /(?:\d?>>?)\s*("[^"]*"|'[^']*'|\S+)/g;
  let match = pattern.exec(command);
  while (match !== null) {
    targets.push(match[1].replace(/^["']|["']$/g, ""));
    match = pattern.exec(command);
  }
  return targets;
}

/**
 * Expands a path: `~` becomes the home of the user.
 *
 * @param target - The path to expand.
 * @returns The expanded path.
 */
export function expandPath(target: string): string {
  if (target === "~") return os.homedir();
  if (target.startsWith("~/")) return path.join(os.homedir(), target.slice(2));
  return target;
}

/**
 * Resolves a path, following the links in it.
 *
 * A path that does not exist is resolved as far as it exists, so that the
 * scope of a file that is about to be created is still known.
 *
 * @param target - The path to resolve.
 * @returns The resolved path.
 */
export function resolvePath(target: string): string {
  const expanded = path.resolve(expandPath(target));
  try {
    return realpathSync(expanded);
  } catch {
    const parent = path.dirname(expanded);
    try {
      return path.join(realpathSync(parent), path.basename(expanded));
    } catch {
      return expanded;
    }
  }
}

/**
 * Whether a path is inside a directory.
 *
 * The links in the path are resolved first, so that a link cannot jump out of
 * the scope (FR-P-4).
 *
 * @param target - The path to check.
 * @param scope - The directory the agent may work in.
 * @returns Whether the path is inside the scope.
 */
export function isInsideScope(target: string, scope: string): boolean {
  const root = resolvePath(scope);
  const resolved = path.isAbsolute(target)
    ? resolvePath(target)
    : resolvePath(path.join(root, target));
  if (resolved === root) return true;
  return resolved.startsWith(`${root}${path.sep}`);
}

/**
 * Whether a path names a credential.
 *
 * @param target - The path to check.
 * @returns Whether the path holds a credential.
 */
export function isCredentialPath(target: string): boolean {
  const parts = expandPath(target).split(/[\\/]/);
  return parts.some((part) => CREDENTIAL_NAMES.includes(part));
}

/**
 * Whether a path is one of the protected paths.
 *
 * @param target - The path to check.
 * @returns Whether the path is protected.
 */
export function isProtectedPath(target: string): boolean {
  const resolved = resolvePath(target);
  const home = resolvePath(os.homedir());
  if (resolved === home) return true;
  return PROTECTED_ROOTS.some((root) => {
    const protectedRoot = resolvePath(root);
    return (
      resolved === protectedRoot ||
      resolved.startsWith(`${protectedRoot}${path.sep}`)
    );
  });
}

/**
 * Whether a command line matches a rule of the user.
 *
 * A rule matches when the tokens of the command line start with the tokens of
 * the rule.
 *
 * @param command - The command line to check.
 * @param rule - The rule to check it against.
 * @returns Whether the rule matches.
 */
export function matchesRule(command: string, rule: string): boolean {
  const wanted = tokenize(rule);
  if (wanted.length === 0) return false;
  const tokens = tokenize(command);
  return wanted.every((token, index) => tokens[index] === token);
}

/**
 * The reason a hard guard fires.
 *
 * The paths of the command are read as they are for the agent: a relative
 * path belongs to the working directory of the agent.
 *
 * @param command - The command line to check.
 * @param scope - Where the agent may work.
 * @returns Why the command is guarded, or null when it is not.
 */
export function guardedReason(command: string, scope: string): string | null {
  const tokens = tokenize(command);
  const first = tokens[0] ?? "";
  if (GUARDED_COMMANDS.includes(first)) {
    return `the command "${first}" is always asked`;
  }
  if (first === "mkfs" || first.startsWith("mkfs.")) {
    return "formatting a disk is always asked";
  }
  if (first === "dd" && tokens.some((token) => token.startsWith("of=/dev/"))) {
    return "writing to a device is always asked";
  }
  return guardedPathReason(first, tokens, scope);
}

/**
 * The reason a hard guard fires on a path.
 *
 * @param first - The command of the line.
 * @param tokens - The tokens of the line.
 * @param scope - The directory the agent may work in.
 * @returns Why the command is guarded, or null when it is not.
 */
function guardedPathReason(
  first: string,
  tokens: readonly string[],
  scope: string,
): string | null {
  const recursive = DELETE_COMMANDS.includes(first) && hasRecursiveFlag(tokens);
  if (recursive) {
    const reason = guardedDeleteReason(first, tokens, scope);
    if (reason !== null) return reason;
  }
  if (first !== "find" || !tokens.includes("-delete")) return null;
  const start = tokens[1];
  if (!start) return null;
  const target =
    start.startsWith("~") || path.isAbsolute(start)
      ? start
      : path.join(scope, start);
  return isProtectedPath(target)
    ? `deleting under "${start}" is always asked`
    : null;
}

/**
 * The reason a hard guard fires on a recursive delete.
 *
 * @param first - The command of the line.
 * @param tokens - The tokens of the line.
 * @param scope - The directory the agent may work in.
 * @returns Why the command is guarded, or null when it is not.
 */
function guardedDeleteReason(
  first: string,
  tokens: readonly string[],
  scope: string,
): string | null {
  const operand = tokens.find(
    (token) => !token.startsWith("-") && token !== first,
  );
  if (operand === undefined) return null;
  const target =
    operand.startsWith("~") || path.isAbsolute(operand)
      ? operand
      : path.join(scope, operand);
  return isProtectedPath(target)
    ? `deleting "${target}" recursively is always asked`
    : null;
}

/**
 * Whether a command line carries a recursive flag.
 *
 * @param tokens - The tokens of the command line.
 * @returns Whether one of them is a recursive flag.
 */
function hasRecursiveFlag(tokens: readonly string[]): boolean {
  return tokens.some(
    (token) =>
      token === "--recursive" ||
      token.startsWith("--recursive=") ||
      /^-[^-]*[rR]/.test(token),
  );
}

/**
 * The decision about one command of a command line.
 */
interface SegmentDecision {
  /** Whether the command may run on its own. */
  readonly approved: boolean;
  /** The rule that matched. */
  readonly rule: string;
  /** Why the rule decided the way it did. */
  readonly reason: string;
}

/**
 * Judges one command of a command line by the default rules.
 *
 * @param segment - The command to judge.
 * @param scope - Where the agent may work.
 * @returns The decision.
 */
export function judgeSegment(
  segment: string,
  scope: PermissionScope,
): SegmentDecision {
  const tokens = tokenize(segment);
  const first = tokens[0] ?? "";
  const unreadable = unreadableSegment(first);
  if (unreadable) return unreadable;
  const redirection = redirectionDecision(segment, scope);
  if (redirection) return redirection;
  const credential = credentialDecision(tokens);
  if (credential) return credential;
  return categoryDecision(tokens, first, scope);
}

/**
 * The decision about a command that cannot be read.
 *
 * @param first - The command of the line.
 * @returns The decision, or null when the command can be read.
 */
function unreadableSegment(first: string): SegmentDecision | null {
  if (first.length === 0) {
    return {
      approved: false,
      rule: "unreadable",
      reason: "the command is empty",
    };
  }
  if (first.startsWith("-")) {
    return {
      approved: false,
      rule: "unreadable",
      reason: "the command starts with a flag, so it cannot be judged",
    };
  }
  return null;
}

/**
 * The decision about the output of a command.
 *
 * @param segment - The command to judge.
 * @param scope - The directory the agent may work in.
 * @returns The decision, or null when the command writes nothing.
 */
function redirectionDecision(
  segment: string,
  scope: PermissionScope,
): SegmentDecision | null {
  for (const target of redirectionTargets(segment)) {
    if (!isInsideScope(target, scope.workingDirectory)) {
      return {
        approved: false,
        rule: "outside the working scope",
        reason: `the output goes to "${target}", which is outside the working scope`,
      };
    }
  }
  return null;
}

/**
 * The decision about a command that reads a credential.
 *
 * @param tokens - The tokens of the command line.
 * @returns The decision, or null when no credential is named.
 */
function credentialDecision(tokens: readonly string[]): SegmentDecision | null {
  const credential = tokens.find((token) => isCredentialPath(token));
  if (credential === undefined) return null;
  return {
    approved: false,
    rule: "credentials",
    reason: `"${credential}" holds a credential`,
  };
}

/**
 * The decision about a command, by the category it belongs to.
 *
 * @param tokens - The tokens of the command line.
 * @param first - The command of the line.
 * @param scope - The directory the agent may work in.
 * @returns Whether the command may run, and the rule that says so.
 */
function categoryDecision(
  tokens: readonly string[],
  first: string,
  scope: PermissionScope,
): SegmentDecision {
  if (DELETE_COMMANDS.includes(first)) {
    return {
      approved: false,
      rule: "delete",
      reason: "deleting is always asked",
    };
  }
  const git = gitDecision(tokens);
  if (git) return git;
  const install = matchList(tokens, INSTALL_COMMANDS);
  if (install) {
    return {
      approved: false,
      rule: "install dependencies",
      reason: `"${install}" installs something`,
    };
  }
  const publish = matchList(tokens, PUBLISH_COMMANDS);
  if (publish) {
    return {
      approved: false,
      rule: "network and publish",
      reason: `"${publish}" publishes something`,
    };
  }
  if (WRITE_COMMANDS.includes(first)) {
    return writeDecision(tokens, scope);
  }
  const read = readDecision(tokens, first);
  if (read) return read;
  const build = buildDecision(tokens);
  if (build) return build;
  return {
    approved: false,
    rule: "not on the list",
    reason: `"${first}" is not on the list of the commands that are let through`,
  };
}

/**
 * The decision about a command that only reads.
 *
 * @param tokens - The tokens of the command line.
 * @param first - The command of the line.
 * @returns The decision, or null when the command does not read.
 */
function readDecision(
  tokens: readonly string[],
  first: string,
): SegmentDecision | null {
  if (!READ_COMMANDS.includes(first)) return null;
  if (
    first === "find" &&
    (tokens.includes("-delete") || tokens.includes("-exec"))
  ) {
    return {
      approved: false,
      rule: "read files",
      reason: `"find ${tokens.includes("-delete") ? "-delete" : "-exec"} does more than read`,
    };
  }
  return {
    approved: true,
    rule: "read files",
    reason: `"${first}" only reads`,
  };
}

/**
 * The decision about a command that builds or tests.
 *
 * @param tokens - The tokens of the command line.
 * @returns The decision, or null when the command does not build.
 */
function buildDecision(tokens: readonly string[]): SegmentDecision | null {
  const build = matchList(tokens, BUILD_COMMANDS);
  if (!build) return null;
  if (build === "npm run" && !isBuildScript(tokens[2])) {
    return {
      approved: false,
      rule: "build and test",
      reason: `"npm run ${tokens[2] ?? ""}" is not a build or a test`,
    };
  }
  return {
    approved: true,
    rule: "build and test",
    reason: `"${build}" builds or tests`,
  };
}

/**
 * The decision about a git command.
 *
 * @param tokens - The tokens of the command line.
 * @returns The decision, or null when the command is not a git one.
 */
function gitDecision(tokens: readonly string[]): SegmentDecision | null {
  if (tokens[0] !== "git") return null;
  const subcommand = tokens[1] ?? "";
  if (subcommand === "checkout" && tokens.includes("--")) {
    return {
      approved: false,
      rule: "local git",
      reason: '"git checkout --" loses changes',
    };
  }
  if (subcommand === "reset" && tokens.includes("--hard")) {
    return {
      approved: false,
      rule: "local git",
      reason: '"git reset --hard" loses changes',
    };
  }
  if (GIT_ASKED.includes(subcommand)) {
    return {
      approved: false,
      rule: "local git",
      reason: `"git ${subcommand}" loses changes or reaches the network`,
    };
  }
  if (GIT_ALLOWED.includes(subcommand)) {
    return {
      approved: true,
      rule: "local git",
      reason: `"git ${subcommand}" loses nothing and reaches no network`,
    };
  }
  return {
    approved: false,
    rule: "local git",
    reason: `"git ${subcommand}" is not on the list`,
  };
}

/**
 * The decision the rules of the user give.
 *
 * The order is deny, then the hard guards, then ask, then allow: an allow rule
 * never gets past a guard (FR-P-4).
 *
 * @param command - The command line to judge.
 * @param context - The scope, the rules and the matcher.
 * @param mapping - The options the agent offered, as the adapter read them.
 * @returns The decision, or null when the default rules decide.
 */
function userRuleDecision(
  command: string,
  context: PermissionContext,
  mapping: PermissionMapping,
): PermissionOutcome | null {
  const denied = context.rules.deny.find((rule) => matchesRule(command, rule));
  if (denied !== undefined) {
    return {
      approved: false,
      rule: "user rule: deny",
      reason: `the rule "${denied}" refuses it`,
    };
  }
  // The hard guard sees through a wrapper such as `env`, so a guarded command
  // cannot be let through as an auto-approved read (FR-P-4).
  const guard = wrappedGuardReason(command, context.scope.workingDirectory);
  if (guard !== null) {
    return { approved: false, rule: "hard guard", reason: guard };
  }
  const asked = context.rules.ask.find((rule) => matchesRule(command, rule));
  if (asked !== undefined) {
    return {
      approved: false,
      rule: "user rule: ask",
      reason: `the rule "${asked}" asks about it`,
    };
  }
  const allowed = context.rules.allow.find((rule) =>
    matchesRule(command, rule),
  );
  if (allowed === undefined) return null;
  return {
    approved: true,
    rule: "user rule: allow",
    reason: `the rule "${allowed}" lets it through`,
    optionId: mapping.allowOnce,
  };
}

/**
 * The decision about a command that writes.
 *
 * @param tokens - The tokens of the command line.
 * @param scope - The directory the agent may work in.
 * @returns Whether the write is let through, and why.
 */
function writeDecision(
  tokens: readonly string[],
  scope: PermissionScope,
): SegmentDecision {
  const targets = tokens
    .slice(1)
    .filter((token) => !token.startsWith("-"))
    .filter((token) => !token.includes("="));
  const target = targets.at(-1) ?? "";
  if (target.length === 0) {
    return {
      approved: false,
      rule: "write files",
      reason: "the command writes, but the target cannot be read",
    };
  }
  if (isInsideScope(target, scope.workingDirectory)) {
    return {
      approved: true,
      rule: "write files",
      reason: `"${target}" is inside the working scope`,
    };
  }
  return {
    approved: false,
    rule: "outside the working scope",
    reason: `"${target}" is outside the working scope`,
  };
}

/**
 * Whether a command matches one of the command lists.
 *
 * @param tokens - The tokens of the command line.
 * @param list - The list to match against.
 * @returns The command that matched, or null when none did.
 */
function matchList(
  tokens: readonly string[],
  list: readonly (readonly string[])[],
): string | null {
  for (const entry of list) {
    if (entry.every((token, index) => tokens[index] === token)) {
      return entry.join(" ");
    }
  }
  return null;
}

/**
 * Whether an npm script is a build or a test.
 *
 * @param script - The name of the script.
 * @returns Whether the script is let through.
 */
function isBuildScript(script: string | undefined): boolean {
  return script !== undefined && BUILD_SCRIPTS.includes(script);
}

/**
 * Judges a permission request.
 *
 * @param input - The request of the agent.
 * @param context - The scope, the rules and the matcher.
 * @returns The decision and the rule that produced it.
 */
export function judgePermission(
  input: PermissionRequestInput,
  context: PermissionContext,
): PermissionOutcome {
  const mapping = context.matchPermission(input.options);
  if (mapping === "unrecognised") {
    return {
      approved: false,
      rule: "unrecognised options",
      reason:
        "the options of the agent cannot be recognised, so the agent is unmanaged and nothing is approved",
    };
  }
  const command = extractCommand(input.rawInput);
  if (command.trim().length === 0) {
    return {
      approved: false,
      rule: "unreadable",
      reason: "the request carries no command that can be read",
    };
  }
  const userRule = userRuleDecision(command, context, mapping);
  if (userRule) return userRule;
  if (hasCommandSubstitution(command)) {
    return {
      approved: false,
      rule: "command substitution",
      reason: "a command substitution is always asked",
    };
  }
  if (hasUnbalancedQuote(command)) {
    return {
      approved: false,
      rule: "unreadable",
      reason: "the command line has a quote that is left open",
    };
  }
  if (hasUnknownOperator(command)) {
    return {
      approved: false,
      rule: "unreadable",
      reason: "the command line holds an operator the engine does not know",
    };
  }
  const segments = splitCommand(command);
  if (segments.length === 0) {
    return {
      approved: false,
      rule: "unreadable",
      reason: "the command line holds no command",
    };
  }
  let rule = "the default rules";
  for (const segment of segments) {
    const decision = judgeSegment(segment, context.scope);
    if (!decision.approved) {
      return {
        approved: false,
        rule: decision.rule,
        reason: `"${segment}": ${decision.reason}`,
      };
    }
    rule = decision.rule;
  }
  return {
    approved: true,
    rule,
    reason: `every command of the line is on the list: ${segments.join(" | ")}`,
    optionId: mapping.allowOnce,
  };
}

/**
 * The words of a segment, and why they could not be read when they could not.
 */
interface ScannedWords {
  /** The words, with their quotes removed. */
  readonly words: readonly string[];
  /** Why the segment cannot be read, or null when it can. */
  readonly problem: string | null;
}

/**
 * One segment of a command line, with its words.
 */
interface ScannedSegment {
  /** The segment as the agent wrote it. */
  readonly segment: string;
  /** The words of the segment, with their quotes removed. */
  readonly words: readonly string[];
}

/**
 * How far the scanner has read one segment.
 */
interface ScanState {
  /** The words read so far. */
  readonly words: string[];
  /** The word being read. */
  current: string;
  /** Whether the current word has started. */
  started: boolean;
  /** Whether the scanner is inside single quotes. */
  single: boolean;
  /** Whether the scanner is inside double quotes. */
  double: boolean;
  /** Why the segment cannot be read, or null when it can. */
  problem: string | null;
}

/** The characters a shell expands or globs outside quotes. */
const GLOB_CHARACTERS: ReadonlySet<string> = new Set([
  "*",
  "?",
  "[",
  "]",
  "{",
  "}",
]);

/** A leading `NAME=value` assignment of a shell command. */
const ASSIGNMENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** The commands that wrap another command and its options. */
const WRAPPER_COMMANDS: ReadonlySet<string> = new Set([
  "env",
  "nohup",
  "nice",
  "timeout",
  "stdbuf",
  "setsid",
  "ionice",
  "command",
  "exec",
  "time",
  "xargs",
]);

/** The options of a wrapper that take the next word as their value. */
const WRAPPER_OPTION_VALUES: Readonly<Record<string, readonly string[]>> = {
  env: ["-u", "--unset"],
  nice: ["-n", "--adjustment"],
  timeout: ["-s", "--signal", "-k", "--kill-after"],
  stdbuf: ["-i", "-o", "-e", "--input", "--output", "--error"],
  ionice: ["-c", "-n", "-p", "--class", "--classdata", "--pid"],
  exec: ["-a"],
  time: ["-f", "--format", "-o", "--output"],
  xargs: ["-a", "-d", "-E", "-e", "-I", "-L", "-n", "-P", "-s"],
  nohup: [],
  setsid: [],
  command: [],
};

/**
 * Turns a quote on or off, when the character is one the scanner obeys.
 *
 * @param char - The character to read.
 * @param state - How far the scanner has read.
 * @returns Whether the character was a quote.
 */
function toggleQuote(char: string, state: ScanState): boolean {
  if (char === "'" && !state.double) {
    state.single = !state.single;
    state.started = true;
    return true;
  }
  if (char === '"' && !state.single) {
    state.double = !state.double;
    state.started = true;
    return true;
  }
  return false;
}

/**
 * Why a character makes the segment unreadable, when it does.
 *
 * A `$`, a backtick or a backslash outside single quotes, a glob outside both
 * kinds of quotes, and a `~` that is not at the start of a word all depend on
 * a shell the judge cannot see.
 *
 * @param char - The character to read.
 * @param state - How far the scanner has read.
 * @returns Why the character cannot be read, or null when it can.
 */
function expansionProblem(char: string, state: ScanState): string | null {
  if (state.single) return null;
  if (char === "\\") return "it holds a backslash";
  if (char === "$" || char === "`") return "it holds a shell expansion";
  if (!state.double && GLOB_CHARACTERS.has(char)) {
    return "it holds a glob that cannot be read";
  }
  if (char === "~" && state.current.length > 0) {
    return 'it holds a "~" that is not at the start of a word';
  }
  return null;
}

/**
 * Why a parenthesis makes the segment unreadable, when it does.
 *
 * Outside quotes a parenthesis opens a process substitution or a group, and
 * what runs inside it cannot be read.
 *
 * @param char - The character to read.
 * @param state - How far the scanner has read.
 * @returns Why the character cannot be read, or null when it can.
 */
function parenthesisProblem(char: string, state: ScanState): string | null {
  return !state.single && !state.double && (char === "(" || char === ")")
    ? "it holds a parenthesis"
    : null;
}

/**
 * Whether a word starts with a tilde that names another directory.
 *
 * `~` and `~/` name the home directory, which the scope check resolves. Any
 * other form, such as `~root` or `~-`, names a directory the judge cannot
 * know.
 *
 * @param word - One word, with its quotes removed.
 * @returns Whether the word holds such a tilde.
 */
function namesForeignTilde(word: string): boolean {
  return word.startsWith("~") && word.length > 1 && word[1] !== "/";
}

/**
 * Takes one character of a segment.
 *
 * @param char - The character to read.
 * @param state - How far the scanner has read.
 */
function scanWordChar(char: string, state: ScanState): void {
  if (toggleQuote(char, state)) return;
  if (!state.single && !state.double && /\s/.test(char)) {
    if (state.started) {
      state.words.push(state.current);
      state.current = "";
      state.started = false;
    }
    return;
  }
  const problem =
    parenthesisProblem(char, state) ?? expansionProblem(char, state);
  if (problem !== null) {
    state.problem = problem;
    return;
  }
  state.current += char;
  state.started = true;
}

/**
 * Splits one segment into words, with quote awareness.
 *
 * A segment that still depends on a shell after the quotes are removed is
 * unreadable, and the unattended policy refuses it.
 *
 * @param segment - One command of the line.
 * @returns The words and, when there is one, why the segment cannot be read.
 */
function scanWords(segment: string): ScannedWords {
  const state: ScanState = {
    words: [],
    current: "",
    started: false,
    single: false,
    double: false,
    problem: null,
  };
  for (const char of segment) {
    if (state.problem !== null) break;
    scanWordChar(char, state);
  }
  if (state.problem === null && (state.single || state.double)) {
    state.problem = "it has a quote that is left open";
  }
  if (state.problem === null && state.started) state.words.push(state.current);
  if (state.problem === null) {
    const foreign = state.words.find(namesForeignTilde);
    if (foreign !== undefined) {
      state.problem = `"${foreign}" holds a "~" that names another directory`;
    }
  }
  return { words: state.words, problem: state.problem };
}

/**
 * Whether a word names one of the wrapper commands.
 *
 * @param word - One word of a segment.
 * @returns Whether the word is a wrapper.
 */
function isWrapper(word: string): boolean {
  return WRAPPER_COMMANDS.has(path.basename(word));
}

/**
 * Skips the options of a wrapper.
 *
 * @param words - The words of one segment.
 * @param start - Where the wrapper's options begin.
 * @param wrapper - The name of the wrapper.
 * @returns The position of the first word that is not one of its options.
 */
function skipWrapperOptions(
  words: readonly string[],
  start: number,
  wrapper: string,
): number {
  const valued = WRAPPER_OPTION_VALUES[wrapper] ?? [];
  let index = start;
  while (index < words.length) {
    const word = words[index] ?? "";
    if (!word.startsWith("-") || word === "-") break;
    const equals = word.indexOf("=");
    const option = equals === -1 ? word : word.slice(0, equals);
    index += 1;
    if (equals === -1 && valued.includes(option)) index += 1;
  }
  return index;
}

/**
 * Skips the duration argument of `timeout`.
 *
 * @param words - The words of one segment.
 * @param index - Where the duration may be.
 * @returns The position after the duration, when there is one.
 */
function skipDuration(words: readonly string[], index: number): number {
  const word = words[index];
  return word !== undefined && /^\d+(?:\.\d+)?[smhd]?$/.test(word)
    ? index + 1
    : index;
}

/**
 * The number of the word that holds the command, after leading wrappers.
 *
 * A `NAME=value` assignment and a wrapper such as `env` or `xargs` put the
 * command behind them. The command is what the hard guard looks at.
 *
 * @param words - The words of one segment.
 * @returns The position of the command word.
 */
function commandWordIndex(words: readonly string[]): number {
  let index = skipAssignments(words, 0);
  while (index < words.length && isWrapper(words[index] ?? "")) {
    const wrapper = path.basename(words[index] ?? "");
    index = skipWrapperOptions(words, index + 1, wrapper);
    if (wrapper === "env") index = skipAssignments(words, index);
    if (wrapper === "timeout") index = skipDuration(words, index);
  }
  return index;
}

/**
 * Skips the leading `NAME=value` assignments of a command.
 *
 * @param words - The words of one segment.
 * @param start - Where the assignments may begin.
 * @returns The position of the first word that is not an assignment.
 */
function skipAssignments(words: readonly string[], start: number): number {
  let index = start;
  while (index < words.length && ASSIGNMENT_PATTERN.test(words[index] ?? "")) {
    index += 1;
  }
  return index;
}

/**
 * The reason a wrapped command is hard-guarded, or null when it is not.
 *
 * @param words - The words of one segment.
 * @param scope - The directory the agent may work in.
 * @returns Why the command is guarded, or null when it is not.
 */
function guardedWordsReason(
  words: readonly string[],
  scope: string,
): string | null {
  const index = commandWordIndex(words);
  if (index >= words.length) return null;
  const command = path.basename(words[index] ?? "");
  const operands = words.slice(index + 1);
  if (GUARDED_COMMANDS.includes(command)) {
    return `the command "${command}" is always asked`;
  }
  if (command === "mkfs" || command.startsWith("mkfs.")) {
    return "formatting a disk is always asked";
  }
  if (
    command === "dd" &&
    operands.some((token) => token.startsWith("of=/dev/"))
  ) {
    return "writing to a device is always asked";
  }
  return guardedPathReason(command, [command, ...operands], scope);
}

/**
 * The reason a wrapped hard guard fires on a command line, or null.
 *
 * A segment whose words cannot be read falls back to the plain tokens, so the
 * interactive engine keeps its behaviour for those lines.
 *
 * @param command - The command line of the request.
 * @param scope - The directory the agent may work in.
 * @returns Why the line is guarded, or null when it is not.
 */
function wrappedGuardReason(command: string, scope: string): string | null {
  for (const segment of splitCommand(command)) {
    const scan = scanWords(segment);
    const words = scan.problem === null ? scan.words : tokenize(segment);
    const reason = guardedWordsReason(words, scope);
    if (reason !== null) return reason;
  }
  return null;
}

/**
 * Whether a path is inside the working scope, with `~` expanded first.
 *
 * @param target - The path to check.
 * @param scope - The directory the agent may work in.
 * @returns Whether the path is inside the scope.
 */
function isInsideWorkingScope(target: string, scope: string): boolean {
  return isInsideScope(expandPath(target), scope);
}

/**
 * The path an operand names, or null when the word names none.
 *
 * A redirection operator glued to its target (`>out.txt`, `2>/etc/x`) is
 * split; an option value after `=` is taken as the path it carries.
 *
 * @param word - One word of a segment, with its quotes removed.
 * @returns The path the word names, or null when it names none.
 */
function pathOperand(word: string): string | null {
  if (word.startsWith("-")) {
    const equals = word.indexOf("=");
    return equals === -1 ? null : word.slice(equals + 1);
  }
  const match = /^\d*(?:>>?|<<?|<>)(.*)$/.exec(word);
  if (match === null) return word;
  const target = match[1] ?? "";
  if (target.length === 0 || target.startsWith("&")) return null;
  return target;
}

/**
 * The option word that carries a path the scanner cannot separate.
 *
 * @param words - The words of one segment.
 * @returns The word, or null when no word has that shape.
 */
function unseparatedOption(words: readonly string[]): string | null {
  return (
    words.find(
      (word) =>
        word.startsWith("-") && !word.includes("=") && word.includes("/"),
    ) ?? null
  );
}

/**
 * The first operand of a segment that lies outside the working scope.
 *
 * Unlike the interactive engine, the unattended policy checks every word the
 * command names, read or written, after its quotes are removed and after the
 * links in its path are resolved.
 *
 * @param words - The words of one segment.
 * @param scope - The directory the agent may work in.
 * @returns The first target outside the scope, or null when all are inside.
 */
function outsideWordsTarget(
  words: readonly string[],
  scope: string,
): string | null {
  for (let index = 1; index < words.length; index += 1) {
    const target = pathOperand(words[index] ?? "");
    if (target === null) continue;
    if (!isInsideWorkingScope(target, scope)) return target;
  }
  return null;
}

/**
 * The decision about a delete that names its targets.
 *
 * Design section 6 puts a delete of a target inside the working directory in
 * scope. The interactive engine always asks about a delete (FR-P-4); the
 * unattended policy clears only the ones that stay inside the scope and away
 * from credentials and the hard-guarded paths.
 *
 * @param first - The command of the line.
 * @param words - The words of the line, with their quotes removed.
 * @param scope - The directory the agent may work in.
 * @returns Whether the delete may run on its own, and why.
 */
function deleteInsideScope(
  first: string,
  words: readonly string[],
  scope: string,
): SegmentDecision {
  const targets = words.slice(1).filter((token) => !token.startsWith("-"));
  if (targets.length === 0) {
    return {
      approved: false,
      rule: "delete",
      reason: "the command deletes, but the target cannot be read",
    };
  }
  for (const target of targets) {
    if (isCredentialPath(target)) {
      return {
        approved: false,
        rule: "credentials",
        reason: `"${target}" holds a credential`,
      };
    }
    if (!isInsideWorkingScope(target, scope)) {
      return {
        approved: false,
        rule: "outside the working scope",
        reason: `"${target}" is outside the working scope`,
      };
    }
  }
  return {
    approved: true,
    rule: "delete inside the working scope",
    reason: `"${first}" deletes inside the working scope`,
  };
}

/**
 * The decision about a `find` that deletes.
 *
 * @param words - The words of the line, with their quotes removed.
 * @param scope - The directory the agent may work in.
 * @returns Whether the find may run on its own, and why.
 */
function findDeleteInsideScope(
  words: readonly string[],
  scope: string,
): SegmentDecision {
  const start = words[1];
  if (start === undefined || start.startsWith("-")) {
    return {
      approved: false,
      rule: "read files",
      reason: "the find names no directory to search",
    };
  }
  if (isCredentialPath(start) || !isInsideWorkingScope(start, scope)) {
    return {
      approved: false,
      rule: "outside the working scope",
      reason: `"${start}" is outside the working scope`,
    };
  }
  return {
    approved: true,
    rule: "delete inside the working scope",
    reason: `the find deletes inside the working scope`,
  };
}

/**
 * Judges one command of a line under the unattended policy.
 *
 * @param words - The words of the line, with their quotes removed.
 * @param segment - The segment as the agent wrote it.
 * @param scope - The directory the agent may work in.
 * @returns The decision and the rule that produced it.
 */
function unattendedSegmentDecision(
  words: readonly string[],
  segment: string,
  scope: string,
): SegmentDecision {
  const first = path.basename(words[0] ?? "");
  if (DELETE_COMMANDS.includes(first)) {
    return deleteInsideScope(first, words, scope);
  }
  if (first === "find" && words.includes("-delete")) {
    return findDeleteInsideScope(words, scope);
  }
  return judgeSegment(segment, { workingDirectory: scope });
}

/**
 * The refusal for a command the policy will not judge.
 *
 * @param reason - Why it cannot be judged.
 * @returns The refusal.
 */
function unreadableOutcome(reason: string): PermissionOutcome {
  return { approved: false, rule: "unreadable", reason };
}

/**
 * The commands that run another command or program and so cannot be judged.
 */
const UNREADABLE_RUNNERS: ReadonlySet<string> = new Set([
  "env",
  "xargs",
  "nohup",
  "nice",
  "timeout",
  "stdbuf",
  "setsid",
  "ionice",
  "command",
  "exec",
  "eval",
  "source",
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "csh",
  "tcsh",
  "fish",
  "awk",
  "gawk",
  "sed",
  "perl",
  "python",
  "python2",
  "python3",
  "ruby",
  "php",
  "less",
  "more",
]);

/** The git config options that change configuration outside the scope. */
const GLOBAL_GIT_CONFIG_OPTIONS: readonly string[] = [
  "--global",
  "--system",
  "--worktree",
  "--file",
  "-f",
  "--edit",
  "-e",
];

/**
 * Whether a word is one of the options of a command.
 *
 * @param words - The words of one segment.
 * @param name - The option without its value.
 * @returns Whether the option is there.
 */
function hasOption(words: readonly string[], name: string): boolean {
  return words.some((word) => word === name || word.startsWith(`${name}=`));
}

/**
 * Why a `find` cannot be judged, when it cannot.
 *
 * A find that runs a command can reach anywhere, and a find that follows
 * links can read or delete outside the working scope.
 *
 * @param words - The words of one segment.
 * @returns Why the find is refused, or null when it can be judged.
 */
function findRefusal(words: readonly string[]): string | null {
  const runner = words.find((word) =>
    ["-exec", "-execdir", "-ok", "-okdir"].includes(word),
  );
  if (runner !== undefined) return `"find ${runner}" runs a command`;
  const follow = words.find(
    (word) => word === "-follow" || word === "-L" || word === "-H",
  );
  return follow === undefined
    ? null
    : `"find ${follow}" follows links out of the working scope`;
}

/**
 * Why a `git config` changes configuration outside the working scope.
 *
 * @param words - The words of one segment.
 * @returns Why it is refused, or null when it can be judged as before.
 */
function gitConfigRefusal(words: readonly string[]): string | null {
  const option = words.find(
    (word) =>
      GLOBAL_GIT_CONFIG_OPTIONS.includes(word) || word.startsWith("--file="),
  );
  return option === undefined
    ? null
    : `"git config ${option}" changes configuration outside the working scope`;
}

/**
 * Why a command cannot be judged, when it can run something the judge cannot
 * see.
 *
 * @param words - The words of one segment.
 * @returns Why it is refused, or null when it can be judged.
 */
function unattendedCommandRefusal(words: readonly string[]): string | null {
  const first = path.basename(words[0] ?? "");
  if (UNREADABLE_RUNNERS.has(first)) {
    return `"${first}" can run another command, so it cannot be judged`;
  }
  if (first === "sort") return sortRefusal(words);
  if (first === "rg") return rgRefusal(words);
  if (first === "rsync") return rsyncRefusal(words);
  if (first === "find") return findRefusal(words);
  if (first === "git" && words[1] === "config") {
    return gitConfigRefusal(words);
  }
  return null;
}

/**
 * Why a `sort` cannot be judged, when it cannot.
 *
 * @param words - The words of one segment.
 * @returns Why it is refused, or null when it can be judged.
 */
function sortRefusal(words: readonly string[]): string | null {
  return hasOption(words, "--compress-program")
    ? '"sort --compress-program" runs a program'
    : null;
}

/**
 * Why `rg` cannot be judged, when it cannot.
 *
 * @param words - The words of one segment.
 * @returns Why it is refused, or null when it can be judged.
 */
function rgRefusal(words: readonly string[]): string | null {
  return hasOption(words, "--pre") ? '"rg --pre" runs a command' : null;
}

/**
 * Why `rsync` cannot be judged, when it cannot.
 *
 * @param words - The words of one segment.
 * @returns Why it is refused, or null when it can be judged.
 */
function rsyncRefusal(words: readonly string[]): string | null {
  if (hasOption(words, "-e")) return '"rsync -e" can run a command';
  if (hasOption(words, "--rsh")) return '"rsync --rsh" can run a command';
  if (hasOption(words, "--rsync-path")) {
    return '"rsync --rsync-path" can run a command';
  }
  const remote = words
    .slice(1)
    .filter((word) => !word.startsWith("-"))
    .find((word) => /^[^/]*:/.test(word));
  return remote === undefined
    ? null
    : `"rsync ${remote}" reaches a remote host over the network`;
}

/**
 * The scanned segments of a command line, or where the scan failed.
 */
interface ScannedLine {
  /** The segments that were read. */
  readonly scans: readonly ScannedSegment[];
  /** The segment that could not be read, or null when all could. */
  readonly problem: {
    /** The segment as the agent wrote it. */
    readonly segment: string;
    /** Why it cannot be read. */
    readonly reason: string;
  } | null;
}

/**
 * Scans every segment of a command line.
 *
 * @param segments - The commands the line chains.
 * @returns The scanned segments, or the first one that cannot be read.
 */
function scanSegments(segments: readonly string[]): ScannedLine {
  const scans: ScannedSegment[] = [];
  for (const segment of segments) {
    const scan = scanWords(segment);
    if (scan.problem !== null) {
      return { scans, problem: { segment, reason: scan.problem } };
    }
    scans.push({ segment, words: scan.words });
  }
  return { scans, problem: null };
}

/**
 * The refusal for a hard-guarded command, when one of the segments has it.
 *
 * @param scans - The scanned segments.
 * @param scope - The directory the agent may work in.
 * @returns The refusal, or null when no segment is hard-guarded.
 */
function guardScanOutcome(
  scans: readonly ScannedSegment[],
  scope: string,
): PermissionOutcome | null {
  for (const scan of scans) {
    const reason = guardedWordsReason(scan.words, scope);
    if (reason !== null) {
      return { approved: false, rule: "hard guard", reason };
    }
  }
  return null;
}

/**
 * The refusal for a segment the unattended policy cannot judge.
 *
 * @param scans - The scanned segments.
 * @returns The refusal, or null when every segment can be judged.
 */
function dangerousScanOutcome(
  scans: readonly ScannedSegment[],
): PermissionOutcome | null {
  for (const scan of scans) {
    const option = unseparatedOption(scan.words);
    if (option !== null) {
      return unreadableOutcome(
        `"${scan.segment}": the option "${option}" carries a path that cannot be separated`,
      );
    }
    const refusal = unattendedCommandRefusal(scan.words);
    if (refusal !== null) {
      return unreadableOutcome(`"${scan.segment}": ${refusal}`);
    }
  }
  return null;
}

/**
 * The refusal for a segment that names a credential, when one does.
 *
 * @param scans - The scanned segments.
 * @returns The refusal, or null when no segment names a credential.
 */
function credentialScanOutcome(
  scans: readonly ScannedSegment[],
): PermissionOutcome | null {
  for (const scan of scans) {
    const credential = scan.words.find((word) => isCredentialPath(word));
    if (credential !== undefined) {
      return {
        approved: false,
        rule: "credentials",
        reason: `"${credential}" holds a credential`,
      };
    }
  }
  return null;
}

/**
 * The refusal for a segment that names a path outside the working scope.
 *
 * @param scans - The scanned segments.
 * @param scope - The directory the agent may work in.
 * @returns The refusal, or null when every operand stays inside the scope.
 */
function scopeScanOutcome(
  scans: readonly ScannedSegment[],
  scope: string,
): PermissionOutcome | null {
  for (const scan of scans) {
    const outside = outsideWordsTarget(scan.words, scope);
    if (outside !== null) {
      return {
        approved: false,
        rule: "outside the working scope",
        reason: `"${outside}" is outside the working scope`,
      };
    }
  }
  return null;
}

/**
 * Whether a command line holds a line break or a carriage return.
 *
 * @param command - The text the agent wrote.
 * @returns Whether the line holds one.
 */
function hasLineBreak(command: string): boolean {
  return command.includes("\n") || command.includes("\r");
}

/**
 * Whether the working scope is one the policy cannot bound.
 *
 * An empty scope and `/` put everything inside the scope, so nothing may be
 * approved.
 *
 * @param scope - The directory the agent may work in.
 * @returns Whether the scope cannot bound anything.
 */
function unknownScope(scope: string): boolean {
  return scope.length === 0 || path.resolve(scope) === path.sep;
}

/**
 * The refusal for a command line the policy cannot read, when there is one.
 *
 * @param command - The command line of the request.
 * @param segments - The commands the line chains.
 * @returns The refusal, or null when the line can be read.
 */
function unreadableUnattended(
  command: string,
  segments: readonly string[],
): PermissionOutcome | null {
  if (hasCommandSubstitution(command)) {
    return {
      approved: false,
      rule: "command substitution",
      reason: "a command substitution is always asked",
    };
  }
  if (hasUnbalancedQuote(command)) {
    return {
      approved: false,
      rule: "unreadable",
      reason: "the command line has a quote that is left open",
    };
  }
  if (hasUnknownOperator(command)) {
    return {
      approved: false,
      rule: "unreadable",
      reason: "the command line holds an operator the engine does not know",
    };
  }
  if (segments.length === 0) {
    return unreadableOutcome("the command line holds no command");
  }
  return null;
}

/**
 * The checks that run before an unattended request is approved.
 *
 * The line break, the unreadable words, the hard guard, the commands the
 * judge cannot see, the credentials and the working scope all decide a
 * refusal here, whatever rule the user wrote.
 *
 * @param command - The command line of the request.
 * @param segments - The commands the line chains.
 * @param scope - The directory the agent may work in.
 * @returns The refusal, or null when the request may go on.
 */
function unattendedPrecheck(
  command: string,
  segments: readonly string[],
  scope: string,
): PermissionOutcome | null {
  if (hasLineBreak(command)) {
    return unreadableOutcome("the command line holds a line break");
  }
  const unreadable = unreadableUnattended(command, segments);
  if (unreadable) return unreadable;
  const scanned = scanSegments(segments);
  if (scanned.problem !== null) {
    return unreadableOutcome(
      `"${scanned.problem.segment}": ${scanned.problem.reason}`,
    );
  }
  const guard = guardScanOutcome(scanned.scans, scope);
  if (guard) return guard;
  const dangerous = dangerousScanOutcome(scanned.scans);
  if (dangerous) return dangerous;
  const credential = credentialScanOutcome(scanned.scans);
  if (credential) return credential;
  return scopeScanOutcome(scanned.scans, scope);
}

/**
 * Judges a permission request under the unattended policy (design S-4).
 *
 * The policy is the boundary of design section 6: a request that stays inside
 * the working directory is approved once; a path outside it, the network, a
 * command the judge cannot see through, an unreadable command, an
 * unrecognised request and a hard guard are refused. A delete is approved only
 * when its targets are inside the scope, which the interactive engine would
 * leave to the user. A refusal is final; the caller records it and tells the
 * agent the request was cancelled.
 *
 * @param input - The request of the agent.
 * @param context - The scope, the rules and the matcher.
 * @returns The decision and the rule that produced it.
 */
export function judgeUnattendedPermission(
  input: PermissionRequestInput,
  context: PermissionContext,
): PermissionOutcome {
  const mapping = context.matchPermission(input.options);
  if (mapping === "unrecognised") {
    return {
      approved: false,
      rule: "unrecognised options",
      reason:
        "the options of the agent cannot be recognised, so the agent is unmanaged and nothing is approved",
    };
  }
  const command = extractCommand(input.rawInput);
  if (command.trim().length === 0) {
    return unreadableOutcome("the request carries no command that can be read");
  }
  const scope = context.scope.workingDirectory;
  if (unknownScope(scope)) {
    return unreadableOutcome(
      "the working scope is not known, so nothing is approved",
    );
  }
  const segments = splitCommand(command);
  const precheck = unattendedPrecheck(command, segments, scope);
  if (precheck) return precheck;
  const userRule = userRuleDecision(command, context, mapping);
  if (userRule) return userRule;
  const scanned = scanSegments(segments);
  let rule = "the default rules";
  for (const scan of scanned.scans) {
    const decision = unattendedSegmentDecision(scan.words, scan.segment, scope);
    if (!decision.approved) {
      return {
        approved: false,
        rule: decision.rule,
        reason: `"${scan.segment}": ${decision.reason}`,
      };
    }
    rule = decision.rule;
  }
  return {
    approved: true,
    rule,
    reason: `every command of the line is inside the boundary: ${segments.join(" | ")}`,
    optionId: mapping.allowOnce,
  };
}
