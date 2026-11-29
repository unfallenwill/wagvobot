/**
 * Fails when the runtime mutates event-sourced session state outside the
 * kernel (design 3.2 item 4, FR-K-2, S-6).
 *
 * The state the session folds from its event log is held in these roots:
 *
 *   tree        the agent tree (`AgentTree`)
 *   board       the message board (`Board`)
 *   tracker     the limits and usage (`LimitTracker`)
 *   decisions   the queue of items waiting for the user (`DecisionQueue`)
 *   mailboxes   the mailboxes of the agents (`Map<string, Mailbox>`)
 *   metadata    what the interface shows about the session
 *   worktrees   the worktrees the agents of the session work in
 *
 * The roots are reached as `session.<root>`, as `this.<root>` inside the
 * session, as a resolved local alias (`const board = session.board` or a
 * destructured one), or through a session getter (`session.mailbox(path)`
 * returns a mailbox). A write is an assignment to the root or one of its
 * fields, a `delete`, or a call of a method that changes it: the collection
 * mutators (`set`, `delete`, `push`, `pop`, `shift`, `unshift`, `splice`,
 * `sort`, `reverse`, `fill`, `clear`, `add`), the state classes' own
 * mutators (`apply`, `append`, `addRoot`, `setStatus`, `post`, `receive`,
 * `recordUsage`, `addWithId`, `answer`, `subscribe` and the other names the
 * classes declare), and any method whose name starts with `record`, `mark`,
 * `set`, `add` or `remove`. A call of the session's own `apply` or
 * `applyLegacyUnread` is the fold entry and is a write as well.
 *
 * Out of scope: runtime bookkeeping that is not event-sourced state. The
 * handles and processes of the running agents (`handles`, `AgentHandle`),
 * their tokens (`TokenStore`), the clocks, the session manager's map of
 * sessions (`SessionManager.#sessions`), and the worktree manager
 * (`WorktreeManager`, `state.worktrees`) are not tracked here. Mutating an
 * `AgentNode` obtained from `tree.get` is also outside this line-based scan.
 *
 * Excluded, and only these: the test files, `src/runtime/kernel/**` (the one
 * place the refactor allows mutation), `src/runtime/probe/**` (out of the
 * refactor, design section 2) and the test-only helpers under
 * `src/runtime/testing/**`. No production file is excluded.
 *
 * Run it with `npm run check:state-writes`. It is not part of `npm run gate`
 * yet: the baseline is non-zero, and S-6 drives it to zero and wires it in.
 *
 * @file The state-write check for the kernel boundary.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");

/** The directory the scan starts from. */
const SCANNED_ROOT = "src";

/** The categories that are not the refactor's production decision code. */
const EXCLUDED = [
  /\.test\.ts$/,
  /\.test\.tsx$/,
  /^src\/runtime\/kernel\//,
  /^src\/runtime\/probe\//,
  /^src\/runtime\/testing\//,
];

/** The names of the event-sourced state roots. */
const ROOTS = [
  "tree",
  "board",
  "tracker",
  "decisions",
  "mailboxes",
  "metadata",
  "worktrees",
];

/** The root alternation used inside the patterns. */
const ROOT_ALTERNATION = ROOTS.join("|");

/** The mutators every collection-like root has. */
const COLLECTION_MUTATORS = [
  "add",
  "clear",
  "delete",
  "fill",
  "pop",
  "push",
  "reverse",
  "set",
  "shift",
  "sort",
  "splice",
  "unshift",
];

/** The mutators each state class declares beyond the collection ones. */
const CLASS_MUTATORS = {
  tree: ["addChild", "addRoot", "apply", "setStatus", "setWorktree"],
  board: [
    "apply",
    "applyLegacy",
    "createChannel",
    "ensureDefaults",
    "post",
    "restoreRuntimePost",
    "subscribe",
    "unsubscribe",
  ],
  tracker: [
    "addUsage",
    "apply",
    "beginTurn",
    "beginTurnAt",
    "beginWait",
    "beginWaitAt",
    "endTurn",
    "endTurnAt",
    "endWait",
    "endWaitAt",
    "recordUsage",
    "restoreActiveTime",
    "restoreUsage",
    "setLimits",
  ],
  decisions: [
    "add",
    "addWithId",
    "answer",
    "answerAll",
    "answerAllOf",
    "apply",
    "nextId",
  ],
  mailbox: ["apply", "drain", "nextId", "post", "receive", "restore"],
  mailboxes: [],
  metadata: [],
  worktrees: [],
};

/** The prefixes of the mutators the state classes add over time. */
const MUTATOR_PREFIXES = ["add", "mark", "record", "remove", "set"];

/** The session methods that fold events into the state. */
const FOLD_METHODS = ["apply", "applyLegacyUnread"];

/** The assignment operators a state write uses. */
const ASSIGNMENT = "(=(?!=|>)|\\+=|-=|\\|=|&=|\\?\\?=|\\|\\|=|&&=)";

/** The characters that make an identifier a whole name of its own. */
const NAME_START = "(?<![\\w$.])";

/**
 * Whether a path belongs to the scanned set.
 *
 * @param relative - The path of the file, relative to the repository root.
 * @returns Whether the file is scanned.
 */
function included(relative) {
  if (!relative.endsWith(".ts") && !relative.endsWith(".tsx")) return false;
  return !EXCLUDED.some((pattern) => pattern.test(relative));
}

/**
 * Lists the files of a directory, deepest first.
 *
 * @param directory - The directory to walk.
 * @returns The paths, relative to the repository root.
 */
function walk(directory) {
  const found = [];
  for (const entry of readdirSync(path.join(ROOT, directory), {
    withFileTypes: true,
  })) {
    const relative = path.posix.join(directory, entry.name);
    if (entry.isDirectory()) found.push(...walk(relative));
    else found.push(relative);
  }
  return found;
}

/**
 * Whether a method mutates the state of a root.
 *
 * @param root - The name of the root.
 * @param method - The method the code calls.
 * @returns Whether the call is a write.
 */
function isMutator(root, method) {
  if (COLLECTION_MUTATORS.includes(method)) return true;
  if ((CLASS_MUTATORS[root] ?? []).includes(method)) return true;
  return MUTATOR_PREFIXES.some((prefix) => method.startsWith(prefix));
}

/**
 * Adds the aliases of one destructuring declaration.
 *
 * @param aliases - The map to add to.
 * @param line - The line to read.
 * @param pattern - The destructuring pattern.
 */
function addDestructured(aliases, line, pattern) {
  const match = line.match(pattern);
  if (!match) return;
  for (const part of match[1].split(",")) {
    const [key, value] = part.split(":").map((piece) => piece.trim());
    if (ROOTS.includes(key)) aliases.set(value || key, key);
  }
}

/**
 * Adds the aliases of one line.
 *
 * @param aliases - The map to add to.
 * @param line - The line to read.
 * @param patterns - The alias patterns.
 */
function addLineAliases(aliases, line, patterns) {
  const direct = line.match(patterns.direct);
  if (direct) {
    const [, name, sessionRoot, thisRoot] = direct;
    aliases.set(name, sessionRoot ?? thisRoot ?? "mailbox");
  }
  addDestructured(aliases, line, patterns.destructured);
  const loop = line.match(patterns.mailboxLoop);
  if (loop) aliases.set(loop[1], "mailbox");
}

/**
 * Resolves the local aliases of the roots in one file.
 *
 * The scan understands a direct alias (`const board = session.board`), a
 * destructured declaration (`const { tree, board: b } = session`), and the
 * loop variable of a mailbox iteration. A name it cannot resolve is left
 * out, so an unresolved alias can hide a write; that is the price of a
 * line-based scan.
 *
 * @param lines - The lines of the file.
 * @param sessionFile - Whether the file declares the `Session` class.
 * @returns A map from a local name to the root it aliases.
 */
function resolveAliases(lines, sessionFile) {
  const aliases = new Map();
  const receiver = sessionFile
    ? "(?:[A-Za-z_$][\\w$]*\\.)*session|this"
    : "(?:[A-Za-z_$][\\w$]*\\.)*session";
  const patterns = {
    direct: new RegExp(
      `(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*(?:(?:[A-Za-z_$][\\w$]*\\.)*session\\??\\.(${ROOT_ALTERNATION})|this\\??\\.(${ROOT_ALTERNATION})|(?:[A-Za-z_$][\\w$]*\\.)*session\\??\\.mailbox\\([^()]*\\)|this\\??\\.mailbox\\([^()]*\\))\\s*;\\s*$`,
    ),
    destructured: new RegExp(
      `(?:const|let|var)\\s*\\{([^}]*)\\}\\s*=\\s*(?:${receiver})\\s*;\\s*$`,
    ),
    mailboxLoop: new RegExp(
      `for\\s*\\(\\s*const\\s+\\[\\s*[^,\\]]*\\s*,\\s*([A-Za-z_$][\\w$]*)\\s*\\]\\s+of\\s+(?:[A-Za-z_$][\\w$]*\\.)*session\\??\\.mailboxes\\b`,
    ),
  };
  for (const line of lines) addLineAliases(aliases, line, patterns);
  return aliases;
}

/**
 * Builds the patterns of one file.
 *
 * @param aliases - The resolved aliases of the file.
 * @param sessionFile - Whether the file declares the `Session` class.
 * @returns The patterns the scan runs.
 */
function buildPatterns(aliases, sessionFile) {
  const names = [...aliases.keys()].map((name) =>
    name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
  );
  const aliasAlternation = names.length > 0 ? names.join("|") : "";
  const alias = aliasAlternation.length > 0 ? `(?:${aliasAlternation})` : "";
  const sessionRoot = `\\bsession\\??\\.(${ROOT_ALTERNATION})`;
  const thisRoot = `\\bthis\\??\\.(${ROOT_ALTERNATION})`;
  return {
    rootCall: new RegExp(
      `(?:${sessionRoot}|${thisRoot})\\.([A-Za-z_$][\\w$]*)\\s*\\(`,
      "g",
    ),
    aliasCall:
      alias.length > 0
        ? new RegExp(
            `${NAME_START}(${aliasAlternation})\\.([A-Za-z_$][\\w$]*)\\s*\\(`,
            "g",
          )
        : undefined,
    getterCall:
      /(?:\bsession\??\.mailbox|\bthis\??\.mailbox)\([^()]*\)\.[A-Za-z_$][\w$]*\s*\(/g,
    mapGetterCall:
      /(?:\bsession\??\.mailboxes|\bthis\??\.mailboxes)\.get\([^()]*\)\.[A-Za-z_$][\w$]*\s*\(/g,
    rootAssignment: new RegExp(
      `(?:${sessionRoot}|${thisRoot})((?:\\.[A-Za-z_$][\\w$]*|\\[[^\\]]*\\])*)\\s*${ASSIGNMENT}`,
      "g",
    ),
    aliasAssignment:
      alias.length > 0
        ? new RegExp(
            `${NAME_START}(${aliasAlternation})((?:\\.[A-Za-z_$][\\w$]*|\\[[^\\]]*\\])+)\\s*${ASSIGNMENT}`,
            "g",
          )
        : undefined,
    deletion: new RegExp(
      `\\bdelete\\s+(?:${sessionRoot}|${thisRoot}${alias.length > 0 ? `|${NAME_START}${alias}` : ""})`,
      "g",
    ),
    fold: new RegExp(
      sessionFile
        ? `(?:\\bsession|\\bthis)\\??\\.(${FOLD_METHODS.join("|")})\\s*\\(`
        : `(?:\\bsession)\\??\\.(${FOLD_METHODS.join("|")})\\s*\\(`,
      "g",
    ),
  };
}

/**
 * Returns the method a matched call ends with.
 *
 * @param text - The matched call text.
 * @returns The method name, when the text has one.
 */
function methodOf(text) {
  return /\.([A-Za-z_$][\w$]*)\s*\($/.exec(text)?.[1];
}

/**
 * Builds the hit line for one match.
 *
 * @param file - The path of the file.
 * @param lineNumber - The number of the line.
 * @param column - The column of the match.
 * @param form - What the write does.
 * @returns The formatted hit.
 */
function formatHit(file, lineNumber, column, form) {
  return `${file}:${lineNumber}:${column + 1}: ${form}`;
}

/**
 * Whether a line is a comment, so patterns in prose are not counted.
 *
 * @param line - The line to look at.
 * @returns Whether the line is a comment line.
 */
function isComment(line) {
  const trimmed = line.trim();
  return (
    trimmed.startsWith("*") ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("/*")
  );
}

/**
 * Scans the calls of the roots themselves.
 *
 * @param line - The line to scan.
 * @param index - The zero-based line number.
 * @param add - The hit collector.
 * @param pattern - The root-call pattern.
 */
function scanRootCalls(line, index, add, pattern) {
  for (const match of line.matchAll(pattern)) {
    const root = match[1] ?? match[2];
    const method = match[3];
    if (isMutator(root, method)) {
      add(index, match.index, `method call — ${root}.${method}()`);
    }
  }
}

/**
 * Scans the calls made through a resolved alias.
 *
 * @param line - The line to scan.
 * @param index - The zero-based line number.
 * @param add - The hit collector.
 * @param pattern - The alias-call pattern, when the file has aliases.
 * @param aliases - The resolved aliases of the file.
 */
function scanAliasCalls(line, index, add, pattern, aliases) {
  if (!pattern) return;
  for (const match of line.matchAll(pattern)) {
    const root = aliases.get(match[1]);
    const method = match[2];
    if (root !== undefined && isMutator(root, method)) {
      add(
        index,
        match.index,
        `method call — ${match[1]}.${method}() (alias of ${root})`,
      );
    }
  }
}

/**
 * Scans the calls made through a session getter.
 *
 * @param line - The line to scan.
 * @param index - The zero-based line number.
 * @param add - The hit collector.
 * @param patterns - The getter patterns.
 */
function scanGetterCalls(line, index, add, patterns) {
  for (const match of line.matchAll(patterns.getterCall)) {
    const method = methodOf(match[0]);
    if (method !== undefined && isMutator("mailbox", method)) {
      add(index, match.index, `method call — session.mailbox(...).${method}()`);
    }
  }
  for (const match of line.matchAll(patterns.mapGetterCall)) {
    const method = methodOf(match[0]);
    if (method !== undefined && isMutator("mailbox", method)) {
      add(index, match.index, `method call — mailboxes.get(...).${method}()`);
    }
  }
}

/**
 * Scans the assignments to a root or through an alias.
 *
 * @param line - The line to scan.
 * @param index - The zero-based line number.
 * @param add - The hit collector.
 * @param patterns - The assignment patterns.
 * @param aliases - The resolved aliases of the file.
 */
function scanAssignments(line, index, add, patterns, aliases) {
  for (const match of line.matchAll(patterns.rootAssignment)) {
    const root = match[1] ?? match[2];
    add(
      index,
      match.index,
      `property assignment — ${root}${match[3]} ${match[4]}`,
    );
  }
  if (!patterns.aliasAssignment) return;
  for (const match of line.matchAll(patterns.aliasAssignment)) {
    const root = aliases.get(match[1]);
    if (root !== undefined) {
      add(
        index,
        match.index,
        `property assignment — ${root}${match[2]} ${match[3]} (via ${match[1]})`,
      );
    }
  }
}

/**
 * Scans the deletions of a root or an alias.
 *
 * @param line - The line to scan.
 * @param index - The zero-based line number.
 * @param add - The hit collector.
 * @param pattern - The deletion pattern.
 */
function scanDeletions(line, index, add, pattern) {
  for (const match of line.matchAll(pattern)) {
    add(index, match.index, `delete — ${match[1] ?? match[2] ?? "an alias"}`);
  }
}

/**
 * Scans the calls of the fold entry.
 *
 * @param line - The line to scan.
 * @param index - The zero-based line number.
 * @param add - The hit collector.
 * @param pattern - The fold pattern.
 */
function scanFold(line, index, add, pattern) {
  for (const match of line.matchAll(pattern)) {
    add(index, match.index, `fold entry — ${match[1]}()`);
  }
}

/**
 * Finds the writes of one file.
 *
 * @param file - The path of the file.
 * @param text - The contents of the file.
 * @returns The hits, in the order they appear.
 */
function scanFile(file, text) {
  const lines = text.split("\n");
  const sessionFile = /(?:^|\n)\s*(?:export\s+)?class\s+Session\b/.test(text);
  const aliases = resolveAliases(lines, sessionFile);
  const patterns = buildPatterns(aliases, sessionFile);
  const hits = new Map();
  const add = (index, column, form) => {
    const key = `${index}:${column}`;
    if (!hits.has(key)) hits.set(key, formatHit(file, index + 1, column, form));
  };
  lines.forEach((line, index) => {
    if (isComment(line)) return;
    scanRootCalls(line, index, add, patterns.rootCall);
    scanAliasCalls(line, index, add, patterns.aliasCall, aliases);
    scanGetterCalls(line, index, add, patterns);
    scanAssignments(line, index, add, patterns, aliases);
    scanDeletions(line, index, add, patterns.deletion);
    scanFold(line, index, add, patterns.fold);
  });
  return [...hits.values()];
}

const files = walk(SCANNED_ROOT).filter(included).sort();
const hits = [];
for (const file of files) {
  hits.push(...scanFile(file, readFileSync(path.join(ROOT, file), "utf-8")));
}

if (hits.length > 0) {
  console.error(
    "Event-sourced state must change only through the kernel (design 3.2 item 4, FR-K-2, S-6):",
  );
  for (const hit of hits) console.error(`  ${hit}`);
  console.error(
    `Checked ${files.length} file(s); ${hits.length} state write(s) outside src/runtime/kernel/.`,
  );
  process.exit(1);
}

console.log(
  `Checked ${files.length} production file(s); no state write outside src/runtime/kernel/.`,
);
