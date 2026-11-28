/**
 * The adapter of Codex (FR-D-2).
 *
 * The launch command and the "ask before executing" setting are the ones the
 * specification records (6.11), taken from the handoff documentation. They
 * are UNVERIFIED in this project: whether the adapter of Codex exposes the
 * mode "workspace-write" as an ACP session mode, and whether that mode routes
 * the approvals to the session, is what the probe of a later milestone
 * establishes (V-2).
 *
 * @file The adapter of the Codex agent.
 */
import { createAdapter } from "../adapter.js";
import type { AgentAdapter } from "../../types.js";

/**
 * The adapter of Codex.
 *
 * The agent is started through the official ACP adapter of npm, which is
 * downloaded on the first run.
 *
 * The adapter of Codex documents a second way to set the mode: the
 * environment variable INITIAL_AGENT_MODE, which takes "read-only",
 * "workspace-write", "agent", "agent-full-access" or
 * "permission-profile:<profile-id>". The runtime does not set it: which of
 * the two ways actually takes effect is what the probe of a later milestone
 * establishes (V-2), and setting an unverified variable would change the
 * mode of a real agent on a guess.
 *
 * The adapter of Codex also answers "session/options" and "auth/status",
 * which are extensions of the adapter and not part of the protocol. The
 * runtime does not rely on them: whether an agent is signed in is learned
 * from the handshake alone.
 */
export const codexAdapter: AgentAdapter = createAdapter({
  kind: "codex",
  title: "Codex",
  argv: ["npx", "-y", "@agentclientprotocol/codex-acp"],
  fetched: true,
  // The runtime route does not work: setting the mode with session/set_mode
  // leaves the agent in the mode "agent", which approves on its own. The
  // adapter of Codex reads the mode from the environment when it starts, so
  // that is where the mode is set. The probe checks that this route works.
  env: { INITIAL_AGENT_MODE: "workspace-write" },
  note: "Official ACP adapter from npm; the first run downloads it.",
  // Codex 2.12.1 advertises the HTTP transport, but probe run 3 (2026-11-28)
  // showed its HTTP MCP tool calls cancelled before they reached the server;
  // the same call over the stdio bridge worked. The bridge is used until an
  // HTTP call is proven.
  mcpTransport: "stdio",
  // The mode is set in the environment the agent starts with, because that
  // is the only way it takes effect: the probe measured that a mode set with
  // session/set_mode after the session opened did NOT move the agent (it
  // stayed in the mode "agent", which approves on its own), while
  // INITIAL_AGENT_MODE=workspace-write put the agent in the asking mode from
  // the moment the session opened (probe run 3, 2026-11-28).
  askFirst: {
    source: "launch_env",
    modeId: "workspace-write",
    variable: "INITIAL_AGENT_MODE",
  },
});
