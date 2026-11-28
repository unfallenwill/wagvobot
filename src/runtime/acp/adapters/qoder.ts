/**
 * The adapter of Qoder (FR-D-2).
 *
 * The launch command and the "ask before executing" setting are the ones the
 * specification records (6.11), taken from the handoff documentation. They
 * are UNVERIFIED in this project: whether Qoder exposes the mode "default" as
 * an ACP session mode is what the probe of a later milestone establishes
 * (V-2).
 *
 * The handoff documentation records that stopping Qoder takes several
 * seconds, so it is given longer windows than the other agents.
 *
 * @file The adapter of the Qoder agent.
 */
import { createAdapter } from "../adapter.js";
import type { AgentAdapter } from "../../types.js";

/**
 * The adapter of the Qoder agent, which needs seconds to stop.
 */
export const qoderAdapter: AgentAdapter = createAdapter({
  kind: "qoder",
  title: "Qoder",
  argv: ["qoder", "--acp"],
  note: "Uses the hidden --acp flag; stopping it takes several seconds.",
  // UNVERIFIED (V-2): the mode the handoff documentation records.
  askFirst: { source: "mode", modeId: "default" },
  shutdown: { eofGraceMs: 5000, termGraceMs: 15000, killGraceMs: 5000 },
});
