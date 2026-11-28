/**
 * The adapter of CodeBuddy (FR-D-2).
 *
 * The launch command and the "ask before executing" setting are the ones the
 * specification records (6.11), taken from the handoff documentation. They
 * are UNVERIFIED in this project: whether CodeBuddy exposes "mode" as a
 * session configuration option, and whether the value "default" asks before
 * executing, is what the probe of a later milestone establishes (V-2).
 *
 * The modes of CodeBuddy include "auto", "bypassPermissions" and
 * "fullAccess", which approve everything. They are never used here.
 *
 * @file The adapter of the CodeBuddy agent.
 */
import { createAdapter } from "../adapter.js";
import type { AgentAdapter } from "../../types.js";

/**
 * The adapter of CodeBuddy.
 */
export const codebuddyAdapter: AgentAdapter = createAdapter({
  kind: "codebuddy",
  title: "CodeBuddy",
  argv: ["codebuddy", "--acp"],
  note: "Its auto and bypass modes approve everything; they are never used.",
  // UNVERIFIED (V-2): the setting the handoff documentation records.
  askFirst: { source: "config", configId: "mode", value: "default" },
});
