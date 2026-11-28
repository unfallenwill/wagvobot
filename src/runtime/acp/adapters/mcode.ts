/**
 * The adapter of MiniMax Code (FR-D-2).
 *
 * The launch command and the "ask before executing" setting are the ones the
 * specification records (6.11), taken from the handoff documentation. They
 * are UNVERIFIED in this project: whether MiniMax Code exposes
 * "permissionMode" as a session configuration option, and whether the value
 * "default" asks before executing, is what the probe of a later milestone
 * establishes (V-2).
 *
 * The handoff documentation records that "permissionMode" defaults to "auto"
 * on many machines, which approves the agent's own actions.
 *
 * @file The adapter of the MiniMax Code agent.
 */
import { createAdapter } from "../adapter.js";
import type { AgentAdapter } from "../../types.js";

/**
 * The adapter of MiniMax Code.
 */
export const mcodeAdapter: AgentAdapter = createAdapter({
  kind: "mcode",
  title: "MiniMax Code",
  argv: ["mcode", "acp"],
  note: "Its permission mode defaults to auto on many machines.",
  // UNVERIFIED (V-2): the setting the handoff documentation records.
  askFirst: { source: "config", configId: "permissionMode", value: "default" },
});
