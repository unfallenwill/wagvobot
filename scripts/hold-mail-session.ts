/**
 * A runtime process for the hard-kill test (S-5, A-27).
 *
 * The process builds the resident state the daemon builds, starts a root
 * agent as a real ACP subprocess, posts one piece of unread mail and then
 * waits. The test kills it with SIGKILL, which gives it no chance to write
 * the unread mail of a graceful stop; the next daemon must find the piece in
 * the event log alone.
 *
 * It prints one line of JSON with the session id before it waits.
 *
 * @file A runtime process that holds unread mail until it is killed.
 */
import path from "node:path";
import { matchPermissionOptions } from "../src/runtime/acp/adapter.js";
import { createRuntimeState } from "../src/runtime/state.js";
import type { AgentAdapter } from "../src/runtime/types.js";
import { projectRoot } from "../src/config.js";

/**
 * The adapter of the repository's fake agent, as a real process.
 *
 * @returns The adapter of the test agent.
 */
function fakeAgentAdapter(): AgentAdapter {
  return {
    kind: "codex",
    title: "Fake Agent",
    launch: {
      argv: [
        path.join(projectRoot(), "node_modules", ".bin", "tsx"),
        path.join(projectRoot(), "src", "runtime", "testing", "fake-agent.ts"),
      ],
    },
    askFirst: { source: "launch_env", modeId: "default" },
    mapPermission: matchPermissionOptions,
    shutdown: { eofGraceMs: 200, termGraceMs: 500, killGraceMs: 1000 },
    isInstalled: () => true,
  };
}

/**
 * Builds the state, creates a session with unread mail and waits.
 *
 * @param configDir - The configuration directory of the runtime.
 * @param workspace - The working directory of the session.
 * @returns Nothing; the process waits until it is killed.
 */
async function main(configDir: string, workspace: string): Promise<void> {
  const state = createRuntimeState({ configDir, withAgents: true });
  state.registry.addCustom("codex", fakeAgentAdapter());
  const session = await state.sessions.create({
    agentKind: "codex",
    workspace,
  });
  session.postMail(
    "/root",
    "message",
    { text: "survives the kill", from: "/root/child" },
    false,
    "user_message",
  );
  process.stdout.write(`${JSON.stringify({ sessionId: session.id })}\n`);
  await new Promise<void>(() => {
    // The runtime stays alive until the test kills it.
  });
}

const [configDir, workspace] = process.argv.slice(2);
if (configDir === undefined || workspace === undefined) {
  process.stderr.write("usage: hold-mail-session.ts <configDir> <workspace>\n");
  process.exit(2);
}
void main(configDir, workspace);
