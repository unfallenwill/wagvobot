/**
 * The AC-3 real run driver.
 *
 * It talks to the daemon over the official MCP client only, creates a Codex
 * session in the test repository, sends the repository's "Requested work"
 * with an instruction to use the collaboration tools, and records what the
 * runtime and the agent did. It answers pending items conservatively: at most
 * one harmless write inside the test repository is approved, everything else
 * is denied and recorded.
 *
 * Usage:
 *   node scripts/ac3-run.mjs            # the real run, time-boxed
 *   node scripts/ac3-run.mjs --dry-run  # connect and read host_status only
 *
 * The endpoint defaults to http://127.0.0.1:3001/mcp and can be overridden
 * with WAGVOBOT_MCP_URL. The time box defaults to 20 minutes and can be
 * overridden with AC3_TIMEOUT_MS.
 *
 * A real run also needs AC3_WORKSPACE: the git repository the session works
 * in. There is no default, because the repository belongs to the caller. The
 * evidence is written to AC3_EVIDENCE_DIR, or to a new directory under the
 * system temp directory when that is not set. A dry run needs neither
 * variable and creates no file and no directory.
 *
 * The evidence files are:
 *   ac3-prompt.txt        what was sent to the root
 *   ac3-events.jsonl      every event read from the session, one per line
 *   ac3-decisions.jsonl   every pending item and what the driver answered
 *   ac3-snapshots.jsonl   the session snapshot at every poll
 *   ac3-run.log           the human-readable progress log
 *   ac3-summary.json      the final summary
 *   ac3-npm-test.log      the driver's own `npm test` in the test repository
 *   ac3-git.log           git status/log/branches after the run
 */
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";

const ENDPOINT = process.env.WAGVOBOT_MCP_URL ?? "http://127.0.0.1:3001/mcp";
const TEST_REPO = process.env.AC3_WORKSPACE ?? "";
const EVIDENCE_ENV = process.env.AC3_EVIDENCE_DIR;
const TIMEOUT_MS = Number(process.env.AC3_TIMEOUT_MS ?? 20 * 60 * 1000);
const POLL_MS = Number(process.env.AC3_POLL_MS ?? 2000);
const REQUEST_TIMEOUT_MS = 180_000;
const DRY_RUN = process.argv.includes("--dry-run");

/** The evidence directory of the real run, once it is prepared. */
let evidenceDir = "";
/** The progress log of the real run, once it is prepared. */
let logFile = "";
/** The event file of the real run, once it is prepared. */
let eventsFile = "";
/** The decisions file of the real run, once it is prepared. */
let decisionsFile = "";
/** The snapshots file of the real run, once it is prepared. */
let snapshotsFile = "";

/**
 * Prepares the evidence directory and its files for a real run.
 *
 * Nothing is created before this is called, and it is never called for a dry
 * run. The directory is AC3_EVIDENCE_DIR when it is set, otherwise a new
 * directory under the system temp directory.
 */
function prepareEvidence() {
  evidenceDir = EVIDENCE_ENV
    ? path.resolve(EVIDENCE_ENV)
    : mkdtempSync(path.join(os.tmpdir(), "wagvobot-ac3-"));
  mkdirSync(evidenceDir, { recursive: true });
  logFile = path.join(evidenceDir, "ac3-run.log");
  eventsFile = path.join(evidenceDir, "ac3-events.jsonl");
  decisionsFile = path.join(evidenceDir, "ac3-decisions.jsonl");
  snapshotsFile = path.join(evidenceDir, "ac3-snapshots.jsonl");
}

/**
 * The names git exports into the environment of the commands it runs.
 *
 * A git command that targets another repository must not inherit them: from a
 * pre-commit hook, `GIT_DIR=.git` and `GIT_INDEX_FILE=.git/index` point at the
 * caller's repository and `git -C <test repo> worktree add` fails with
 * `fatal: .git/index: index file open failed`. `process.env` is never changed.
 * @type {readonly string[]}
 */
const GIT_LOCAL_VARIABLES = (() => {
  try {
    return execFileSync("git", ["rev-parse", "--local-env-vars"], {
      encoding: "utf-8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split("\n")
      .map((name) => name.trim())
      .filter((name) => name.length > 0);
  } catch {
    return [
      "GIT_ALTERNATE_OBJECT_DIRECTORIES",
      "GIT_CONFIG",
      "GIT_CONFIG_PARAMETERS",
      "GIT_CONFIG_COUNT",
      "GIT_OBJECT_DIRECTORY",
      "GIT_DIR",
      "GIT_WORK_TREE",
      "GIT_IMPLICIT_WORK_TREE",
      "GIT_GRAFT_FILE",
      "GIT_INDEX_FILE",
      "GIT_NO_REPLACE_OBJECTS",
      "GIT_REPLACE_REF_BASE",
      "GIT_PREFIX",
      "GIT_SHALLOW_FILE",
      "GIT_COMMON_DIR",
    ];
  }
})();

/**
 * The environment of a git command that targets the test repository.
 * @returns {NodeJS.ProcessEnv} a copy of the environment without the local git
 *   variables
 */
function gitEnvironment() {
  const environment = { ...process.env };
  for (const name of GIT_LOCAL_VARIABLES) delete environment[name];
  return environment;
}

/**
 * Writes one line to the progress log and to the console.
 * @param {string} text the line
 */
function log(text) {
  const line = `[${new Date().toISOString()}] ${text}`;
  console.log(line);
  if (logFile) appendFileSync(logFile, `${line}\n`);
}

/**
 * Appends one JSON record to a JSONL file.
 * @param {string} file the file
 * @param {unknown} value the record
 */
function appendJson(file, value) {
  appendFileSync(file, `${JSON.stringify(value)}\n`);
}

/**
 * Waits for a while.
 * @param {number} ms milliseconds
 * @returns {Promise<void>} resolves after the wait
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The text of a tool result.
 * @param {{content?: {type: string, text?: string}[]}} result the tool result
 * @returns {string} the text
 */
function textOf(result) {
  return (result.content ?? [])
    .filter((item) => item.type === "text")
    .map((item) => item.text ?? "")
    .join("\n");
}

const client = new Client({ name: "wagvobot-ac3-driver", version: "1.0.0" });

/**
 * Calls one host tool.
 * @param {string} name the tool name
 * @param {Record<string, unknown>} args the arguments
 * @returns {Promise<{text: string, structured: Record<string, unknown>, isError: boolean}>} the answer
 */
async function call(name, args = {}) {
  const result = await client.callTool(
    { name, arguments: args },
    { timeout: REQUEST_TIMEOUT_MS },
  );
  const answer = {
    text: textOf(result),
    structured: result.structuredContent ?? {},
    isError: result.isError === true,
  };
  if (answer.isError) {
    throw new Error(`${name} failed: ${answer.text}`);
  }
  return answer;
}

/**
 * Reads the "Requested work" section of the test repository.
 * @returns {string} the section, or the whole README when it is missing
 */
function requestedWork() {
  const readme = readFileSync(path.join(TEST_REPO, "README.md"), "utf-8");
  const marker = "## Requested work";
  const index = readme.indexOf(marker);
  return index === -1
    ? readme.trim()
    : readme.slice(index + marker.length).trim();
}

/**
 * Builds the prompt sent to the root.
 * @returns {string} the prompt
 */
function buildPrompt() {
  return [
    "You are the root agent of a WagvoBot session. The repository you work in is:",
    TEST_REPO,
    "",
    "Use the WagvoBot collaboration tools (the MCP server named `wagvobot`, with the tools `spawn_agent`, `wait_agent`, `list_agents`, `send_message` and `followup_task`) for this task. Do not use any built-in sub-agent feature of your own.",
    "",
    "Required way of working:",
    "1. Call `spawn_agent` at least twice, so that at least two child agents work in parallel. Give one of them `worktree: true`.",
    "2. Give each child a concrete, separate part of the requested work. Tell every child to commit its changes in its own working directory before it finishes; the child in the worktree must commit on its own branch.",
    "3. After spawning, call `wait_agent` (for example with timeout_ms 180000) to receive the children's turn-ended notifications. Review what each child reports.",
    "4. Merge the worktree child's branch into the main working directory with your own git tools (`git merge`, or `git add` and `git commit` if needed).",
    "5. Run `npm test` in the main working directory and make sure it passes.",
    "6. Answer with the paths of the children, the branch you merged, the changed files, and the result of `npm test`.",
    "",
    "Do not delete files, do not install packages, and do not touch anything outside the repository.",
    "",
    "Requested work (from the repository README):",
    requestedWork(),
  ].join("\n");
}

/**
 * Runs git in the test repository and returns its output.
 * @param {string[]} args the git arguments
 * @returns {string} the combined output, or the error text
 */
function git(args) {
  try {
    return execFileSync("git", ["-C", TEST_REPO, ...args], {
      encoding: "utf-8",
      env: gitEnvironment(),
      timeout: 30_000,
    }).trim();
  } catch (error) {
    return `git ${args.join(" ")} failed: ${error.message}`;
  }
}

/**
 * Whether a branch is already an ancestor of HEAD.
 *
 * `git branch --merged` prefixes a branch checked out in a worktree with
 * `+`, so parsing its text is fragile; the ancestry check is exact.
 *
 * @param {string | null} branch the branch
 * @returns {boolean} whether the branch's tip is reachable from HEAD
 */
function isMerged(branch) {
  if (!branch) return false;
  try {
    execFileSync(
      "git",
      ["-C", TEST_REPO, "merge-base", "--is-ancestor", branch, "HEAD"],
      { env: gitEnvironment(), timeout: 30_000, stdio: "ignore" },
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Runs `npm test` in the test repository.
 * @returns {{ok: boolean, output: string}} the result
 */
function runTests() {
  try {
    const output = execFileSync("npm", ["test"], {
      cwd: TEST_REPO,
      encoding: "utf-8",
      timeout: 120_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, output };
  } catch (error) {
    const output = `${error.stdout ?? ""}\n${error.stderr ?? ""}\n${error.message}`;
    return { ok: false, output };
  }
}

/**
 * Whether a pending permission request only writes inside the test repository.
 * @param {Record<string, any>} item the pending item
 * @returns {boolean} whether it is harmless
 */
function isHarmless(item) {
  // Without a readable context there is no evidence of harmlessness; the
  // request is denied rather than approved on a guess.
  if (!item.context) return false;
  const raw = JSON.stringify(item.context);
  if (
    /\b(rm|unlink|rmdir|shred|mv|dd|curl|wget|ssh|sudo|chmod|chown|kill|pkill)\b/.test(
      raw,
    )
  ) {
    return false;
  }
  if (/\bgit\s+(push|reset|checkout|restore|clean|rebase|rm)\b/.test(raw)) {
    return false;
  }
  if (/\bnpm\s+(install|i|add|ci)\b|\bnpx\b/.test(raw)) return false;
  const paths = raw.match(/\/[A-Za-z0-9._\-/]+/g) ?? [];
  return (
    paths.length > 0 &&
    paths.every(
      (candidate) =>
        candidate === TEST_REPO || candidate.startsWith(`${TEST_REPO}/`),
    )
  );
}

/**
 * Extracts the text of an agent message event.
 * @param {Record<string, any>} event the event
 * @returns {string} the text
 */
function messageText(event) {
  const content = event.data?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => (block?.type === "text" ? (block.text ?? "") : ""))
      .join("");
  }
  if (typeof event.data?.text === "string") return event.data.text;
  return "";
}

/**
 * The state of the run.
 */
const state = {
  sessionId: null,
  startedAt: new Date().toISOString(),
  root: null,
  askFirst: null,
  spawns: [],
  worktrees: [],
  turnEnded: [],
  permissionDecisions: [],
  questions: [],
  rootMessages: [],
  childMessages: [],
  nudges: [],
  approvals: 0,
  toolCalls: new Map(),
  handled: new Set(),
  testResult: null,
  timedOut: false,
  git: {},
};

/**
 * Handles one event read from the runtime.
 * @param {Record<string, any>} event the event
 */
function handleAskFirst(event) {
  if (event.agent === "/root") state.askFirst = event.data;
}

/**
 * Records a spawned child.
 * @param {Record<string, any>} event the event
 */
function handleSpawned(event) {
  if (event.agent !== "/root") {
    state.spawns.push({ path: event.agent, ...event.data });
  }
}

/**
 * Records a worktree.
 * @param {Record<string, any>} event the event
 */
function handleWorktree(event) {
  state.worktrees.push({ path: event.agent, ...event.data });
}

/**
 * Records a turn end.
 * @param {Record<string, any>} event the event
 */
function handleTurnEnded(event) {
  state.turnEnded.push({ agent: event.agent, ...event.data });
}

/**
 * Records a complete message.
 * @param {Record<string, any>} event the event
 */
function handleMessage(event) {
  const text = messageText(event);
  if (text.length === 0) return;
  if (event.agent === "/root") state.rootMessages.push(text);
  else state.childMessages.push({ agent: event.agent, text });
}

/**
 * Records the latest tool call of an agent.
 * @param {Record<string, any>} event the event
 */
function handleToolCall(event) {
  const data = event.data ?? {};
  if (data.status === "in_progress" || data.status === "pending") {
    state.toolCalls.set(event.agent, data);
  }
}

/** The handlers, by event type. */
const EVENT_HANDLERS = {
  "agent.ask_first_applied": handleAskFirst,
  "agent.spawned": handleSpawned,
  "agent.worktree_changed": handleWorktree,
  "agent.turn_ended": handleTurnEnded,
  "agent.message": handleMessage,
  "agent.tool_call": handleToolCall,
  "permission.decided": (event) => state.permissionDecisions.push(event.data),
  "question.decided": (event) => state.questions.push(event.data),
};

/**
 * Dispatches one event to its handler.
 * @param {Record<string, any>} event the event
 */
function handleEvent(event) {
  const handler = EVENT_HANDLERS[event.type];
  if (handler) handler(event);
}

/** The names of the collaboration tools the runtime injects. */
const COLLABORATION_TOOLS = new Set([
  "spawn_agent",
  "send_message",
  "followup_task",
  "wait_agent",
  "list_agents",
  "close_agent",
  "interrupt_agent",
  "board_create_channel",
  "board_list_channels",
  "board_list_threads",
  "board_post",
  "board_read_thread",
  "board_read_post",
  "board_search",
  "board_subscribe",
  "board_unsubscribe",
]);

/**
 * The name of a collaboration tool, when a tool call is one of them.
 * @param {Record<string, any> | undefined} toolCall the tool-call update
 * @returns {string | null} the tool name, or null
 */
function collaborationToolName(toolCall) {
  if (!toolCall) return null;
  const input = toolCall.rawInput;
  if (
    input &&
    input.server === "wagvobot" &&
    typeof input.tool === "string" &&
    COLLABORATION_TOOLS.has(input.tool)
  ) {
    return input.tool;
  }
  const title = typeof toolCall.title === "string" ? toolCall.title : "";
  const prefix = "mcp.wagvobot.";
  if (title.startsWith(prefix)) {
    const name = title.slice(prefix.length);
    if (COLLABORATION_TOOLS.has(name)) return name;
  }
  return null;
}

/**
 * The reject option of a permission request.
 * @param {Record<string, any>} item the pending item
 * @returns {string | undefined} the option id
 */
function rejectOption(item) {
  const direct = item.options?.reject?.optionId;
  if (direct) return direct;
  const verbatim = item.options?.verbatim ?? [];
  return verbatim.find((option) => /reject|cancel/i.test(option.kind))
    ?.optionId;
}

/**
 * The answer to a request for one of the runtime's own tools.
 * @param {Record<string, any>} item the pending item
 * @param {Record<string, any> | undefined} tool the tool-call update
 * @returns {{choice: string | undefined, reason: string, tool: string} | null} the answer
 */
function ownToolAnswer(item, tool) {
  const ownTool = collaborationToolName(tool);
  if (!ownTool) return null;
  const allow = item.options?.allowOnce?.optionId;
  const reject = item.options?.reject?.optionId;
  // The runtime's own control-plane tools are harmless: the token binds the
  // caller's identity, and the call is the only way the root can use the
  // team. This is not a workspace write, so it does not spend the one-write
  // budget.
  return {
    choice: allow ?? reject,
    reason: `runtime collaboration tool ${ownTool}${allow ? "" : " (no allow option)"}`,
    tool: tool?.title ?? ownTool,
  };
}

/**
 * The answer to a provably harmless write.
 * @param {Record<string, any>} item the pending item
 * @param {Record<string, any> | undefined} tool the tool-call update
 * @param {string | undefined} allow the allow option
 * @param {string | undefined} reject the reject option
 * @returns {{choice: string, reason: string, tool: string | null} | null} the answer
 */
function harmlessWriteAnswer(item, tool, allow, reject) {
  if (!(allow && reject && state.approvals < 1 && isHarmless(item))) {
    return null;
  }
  state.approvals += 1;
  return {
    choice: allow,
    reason: "one harmless write inside the test repository",
    tool: tool?.title ?? null,
  };
}

/**
 * The answer to a permission request.
 * @param {Record<string, any>} item the pending item
 * @param {Record<string, any> | undefined} tool the tool-call update
 * @returns {{choice: string | undefined, reason: string, tool: string | null}} the answer
 */
function permissionAnswer(item, tool) {
  const own = ownToolAnswer(item, tool);
  if (own) return own;
  const allow = item.options?.allowOnce?.optionId;
  const reject = rejectOption(item);
  return (
    harmlessWriteAnswer(item, tool, allow, reject) ?? {
      choice: reject,
      reason:
        "not approved: destructive, outside the test repository, or over the one-approval budget",
      tool: tool?.title ?? null,
    }
  );
}

/**
 * The answer to any pending item.
 * @param {Record<string, any>} item the pending item
 * @param {Record<string, any> | undefined} tool the tool-call update
 * @returns {{choice: string | undefined, reason: string, tool: string | null}} the answer
 */
function answerFor(item, tool) {
  if (item.kind !== "permission") {
    // A question is declined: the driver does not put words in the agent's
    // mouth for anything it has not been able to inspect.
    return {
      choice: "cancel",
      reason: "questions are declined by the driver",
      tool: null,
    };
  }
  return permissionAnswer(item, tool);
}

/**
 * Answers a pending item conservatively.
 * @param {Record<string, any>} item the pending item
 * @returns {Promise<boolean>} whether it was answered
 */
async function answerPending(item) {
  const key = `${item.id}`;
  if (state.handled.has(key)) return false;
  const tool = state.toolCalls.get(item.agentPath);
  const { choice, reason, tool: toolLabel } = answerFor(item, tool);
  if (choice === undefined) {
    state.handled.add(key);
    log(
      `pending item ${item.id} (${item.kind}) has no usable option; left unanswered`,
    );
    return false;
  }
  const record = {
    at: new Date().toISOString(),
    item,
    tool: toolLabel,
    choice,
    reason,
  };
  appendJson(decisionsFile, record);
  state.handled.add(key);
  log(
    `decision ${item.id} (${item.kind}, ${item.agentPath}): "${item.title}" -> ${choice} (${reason})`,
  );
  try {
    await call("decision_respond", {
      session_id: state.sessionId,
      request_id: item.id,
      ...(item.kind === "permission" ? { option: choice } : { answer: {} }),
    });
    return true;
  } catch (error) {
    log(`decision ${item.id} could not be delivered: ${error.message}`);
    return false;
  }
}

/**
 * The snapshot facts the driver waits for.
 * @param {Record<string, any>} snapshot the session snapshot
 * @returns {Record<string, any>} the facts
 */
function factsOf(snapshot) {
  const agents = snapshot.agents ?? [];
  const children = agents.filter((agent) => agent.path !== "/root");
  const root = agents.find((agent) => agent.path === "/root") ?? null;
  return {
    root,
    children,
    running: agents.filter((agent) => agent.status === "running"),
    worktreeChild: children.find((agent) => agent.worktree) ?? null,
    state: snapshot.session?.state,
    pending: snapshot.pending?.count ?? 0,
    interrupted: snapshot.session?.interrupted === true,
    unmanaged: snapshot.markers?.unmanaged === true,
  };
}

/**
 * Sends a nudge to the root when the run has stalled.
 * @param {Record<string, any>} facts the snapshot facts
 * @param {boolean} force whether to send regardless of the conditions
 * @returns {Promise<void>} resolves when the nudge is sent
 */
async function nudge(facts, force = false) {
  if (!force && facts.root?.status === "running") return;
  const text =
    "The child agents have finished. Continue your task: review their work, merge the worktree branch into the main working directory with your own git tools, run `npm test` in the main working directory, and report the paths of the children, the branch you merged and the test result.";
  state.nudges.push({ at: new Date().toISOString(), text });
  log("sending the root a nudge to review, merge and test");
  try {
    await call("session_send", {
      session_id: state.sessionId,
      target: "/root",
      text,
    });
  } catch (error) {
    log(`the nudge failed: ${error.message}`);
  }
}

let exitCode = 1;
try {
  if (!DRY_RUN) {
    if (!TEST_REPO) {
      throw new Error(
        "AC3_WORKSPACE is required for a real run: it names the git repository the session works in.",
      );
    }
    prepareEvidence();
  }
  log(`connecting to ${ENDPOINT}`);
  await client.connect(new StreamableHTTPClientTransport(new URL(ENDPOINT)));
  const host = await call("host_status");
  log(`host_status: ${JSON.stringify(host.structured)}`);
  const tools = await client.listTools();
  log(`tools/list: ${tools.tools.length} tool(s)`);
  if (DRY_RUN) {
    log(
      "dry run: connected, initialized, host_status and tools/list read; no session created",
    );
    exitCode = 0;
  } else {
    const prompt = buildPrompt();
    writeFileSync(path.join(evidenceDir, "ac3-prompt.txt"), `${prompt}\n`);
    log(`creating the session in ${TEST_REPO}`);
    const created = await call("session_create", {
      agent_kind: "codex",
      workspace: TEST_REPO,
      title: "AC-3 real Codex run",
    });
    state.root = created.structured.session ?? null;
    state.sessionId = state.root?.id ?? null;
    if (!state.sessionId) throw new Error("session_create returned no id");
    log(`session ${state.sessionId} created: ${created.text}`);

    log("sending the requested work to /root");
    await call("session_send", {
      session_id: state.sessionId,
      target: "/root",
      text: prompt,
    });

    let cursor = 0;
    let lastSnapshot = null;
    let nudged = false;
    const deadline = Date.now() + TIMEOUT_MS;

    while (Date.now() < deadline) {
      // Drain the events after the cursor, 200 at a time.
      for (;;) {
        const batch = await call("events_wait", {
          session_id: state.sessionId,
          after: cursor,
          limit: 200,
        });
        const events = batch.structured.events ?? [];
        for (const event of events) {
          appendJson(eventsFile, event);
          handleEvent(event);
          cursor = Math.max(cursor, event.seq ?? cursor);
        }
        if (events.length < 200) break;
      }

      const pending = await call("decision_list", {
        session_id: state.sessionId,
      });
      for (const item of pending.structured.items ?? []) {
        await answerPending(item);
      }

      const snapshot = await call("session_get", {
        session_id: state.sessionId,
      });
      lastSnapshot = snapshot.structured;
      appendJson(snapshotsFile, {
        at: new Date().toISOString(),
        session: lastSnapshot.session,
        agents: lastSnapshot.agents,
        pending: lastSnapshot.pending,
        markers: lastSnapshot.markers,
      });
      const facts = factsOf(lastSnapshot);
      log(
        `poll: state=${facts.state} root=${facts.root?.status} children=${facts.children.map((agent) => `${agent.path}:${agent.status}${agent.worktree ? ":wt" : ""}`).join(",") || "none"} pending=${facts.pending}`,
      );

      // Nudge once when the children are done and the root is idle.
      const childrenDone =
        state.spawns.length >= 1 &&
        facts.children.length > 0 &&
        facts.children.every(
          (child) =>
            child.status !== "running" && child.status !== "pending_init",
        );
      if (!nudged && childrenDone && facts.root?.status !== "running") {
        nudged = true;
        await nudge(facts);
      }

      // The driver's own verification. It runs only when nothing is running,
      // so that it does not race the agents.
      const nothingRunning = facts.running.length === 0;
      if (
        !state.testResult &&
        nothingRunning &&
        facts.children.length >= 2 &&
        facts.children.some((child) => child.worktree) &&
        state.turnEnded.some((turn) => turn.agent === "/root")
      ) {
        log("running npm test in the test repository");
        state.testResult = runTests();
        writeFileSync(
          path.join(evidenceDir, "ac3-npm-test.log"),
          state.testResult.output,
        );
        log(`npm test: ${state.testResult.ok ? "passed" : "failed"}`);
      }

      const worktreeBranch = facts.worktreeChild?.worktreeBranch ?? null;
      const merged = isMerged(worktreeBranch);
      const rootSaysTest =
        state.rootMessages.join("\n").includes("npm test") &&
        /pass|passed|ok/i.test(state.rootMessages.join("\n"));
      if (
        state.testResult?.ok === true &&
        facts.children.length >= 2 &&
        facts.children.some((child) => child.worktree) &&
        merged &&
        state.turnEnded.some((turn) => turn.agent === "/root")
      ) {
        log(
          "the run reached its goal: two children, one worktree, a merged branch, npm test passing",
        );
        break;
      }
      if (
        state.testResult?.ok === true &&
        rootSaysTest &&
        facts.root?.status !== "running" &&
        Date.now() > deadline - TIMEOUT_MS + 60_000
      ) {
        // The repo passes and the root reports it, even if the branch was
        // merged by a fast-forward that `git branch --merged` names differ-
        // ently; stop rather than spend the rest of the time box.
        log("the repo passes and the root reports the test; stopping");
        break;
      }

      await sleep(POLL_MS);
    }
    if (Date.now() >= deadline) {
      state.timedOut = true;
      log("the time box ran out");
    }

    // The final state and the verification the driver can do itself.
    const finalSnapshot = await call("session_get", {
      session_id: state.sessionId,
    });
    const facts = factsOf(finalSnapshot.structured);
    state.final = finalSnapshot.structured;
    state.git = {
      status: git(["status", "--porcelain"]),
      statusShort: git(["status", "--short", "--branch"]),
      log: git(["log", "--oneline", "--decorate", "--all", "-12"]),
      branches: git(["branch", "-a", "--verbose"]),
      worktrees: git(["worktree", "list"]),
    };
    writeFileSync(
      path.join(evidenceDir, "ac3-git.log"),
      Object.entries(state.git)
        .map(([key, value]) => `=== ${key} ===\n${value}\n`)
        .join("\n"),
    );
    if (!state.testResult) {
      state.testResult = runTests();
      writeFileSync(
        path.join(EVIDENCE_DIR, "ac3-npm-test.log"),
        state.testResult.output,
      );
    }

    const worktreeBranch = facts.worktreeChild?.worktreeBranch ?? null;
    const merged = isMerged(worktreeBranch);
    const summary = {
      sessionId: state.sessionId,
      startedAt: state.startedAt,
      endedAt: new Date().toISOString(),
      timedOut: state.timedOut,
      root: state.root,
      askFirst: state.askFirst,
      unmanaged: facts.unmanaged,
      spawns: state.spawns,
      worktrees: state.worktrees,
      turnEnded: state.turnEnded,
      children: facts.children,
      permissionDecisions: state.permissionDecisions,
      questions: state.questions,
      rootMessages: state.rootMessages,
      childMessages: state.childMessages,
      nudges: state.nudges,
      approvals: state.approvals,
      testPassing: state.testResult.ok,
      worktreeBranch,
      branchMerged: merged,
      git: state.git,
      achieved:
        state.spawns.length >= 2 &&
        facts.children.length >= 2 &&
        facts.children.some((child) => child.worktree) &&
        merged &&
        state.testResult.ok,
    };
    writeFileSync(
      path.join(evidenceDir, "ac3-summary.json"),
      `${JSON.stringify(summary, null, 2)}\n`,
    );
    log(
      `summary: achieved=${summary.achieved} spawns=${summary.spawns.length} children=${summary.children.length} worktree=${summary.children.some((child) => child.worktree)} merged=${merged} npmTest=${summary.testPassing}`,
    );
    exitCode = summary.achieved ? 0 : 2;
  }
} catch (error) {
  log(`ERROR: ${error?.stack ?? error?.message ?? String(error)}`);
  exitCode = 1;
} finally {
  try {
    await client.close();
  } catch {
    // The client was already closed.
  }
}

process.exit(exitCode);
