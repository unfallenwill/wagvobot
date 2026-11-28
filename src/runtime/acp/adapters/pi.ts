/**
 * The adapter of pi (FR-D-2).
 *
 * The launch command is the one the specification records (6.11), taken from
 * the handoff documentation. The community adapter pi-acp is downloaded on
 * the first run and runs the pi that is on the PATH.
 *
 * The handoff documentation records that pi has no "ask before executing"
 * setting and that its ACP adapter does not forward the permission requests
 * to the client. Both are UNVERIFIED in this project (V-2, V-3), and they
 * are the reason the adapter declares no setting and never recognises the
 * options of a permission request: an agent whose requests are not forwarded
 * cannot be supervised, so the runtime marks it as unmanaged (FR-P-2).
 *
 * @file The adapter of the pi agent.
 */
import { createAdapter, rejectPermissionOptions } from "../adapter.js";
import type { AgentAdapter } from "../../types.js";

/**
 * The adapter of the pi agent, which has no setting and forwards nothing.
 */
export const piAdapter: AgentAdapter = createAdapter({
  kind: "pi",
  title: "pi",
  argv: ["npx", "-y", "pi-acp"],
  fetched: true,
  note: "Community adapter pi-acp; it runs the pi on the PATH.",
  // UNVERIFIED (V-2): the handoff documentation records no setting at all.
  askFirst: {
    source: "none",
    reason: "The adapter of pi exposes no ask-before-executing setting.",
  },
  // UNVERIFIED (V-3): the adapter of pi does not forward permission requests.
  mapPermission: rejectPermissionOptions,
});
