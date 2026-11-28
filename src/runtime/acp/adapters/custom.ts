/**
 * The adapter of a custom agent (FR-D-5, FR-S-8, NFR-2).
 *
 * A custom agent is a name and a launch command that the user configured. The
 * command is executed on the user's machine, so it is read from the
 * user-level configuration file only, never from a file inside a repository.
 *
 * This module is the shape of such an agent. It reads no file and looks at no
 * directory: the command arrives as an argument, from whoever loaded the
 * configuration, and there is no other way to give an adapter a command. The
 * loading of the configuration file itself is the job of a later milestone.
 *
 * @file The adapter of a custom agent.
 */
import { createAdapter } from "../adapter.js";
import type { AgentAdapter } from "../../types.js";

/**
 * The description of a custom agent.
 */
export interface CustomAgentSpec {
  /** The name the user gave the agent. */
  readonly kind: string;
  /** The argument vector that starts the agent. */
  readonly argv: readonly string[];
  /** The name shown to the user, when it differs from the kind. */
  readonly title?: string;
}

/**
 * Builds the adapter of a custom agent.
 *
 * The adapter declares no "ask before executing" setting: the runtime does
 * not know how the custom agent asks, and an agent whose setting is unknown
 * is unmanaged (FR-P-2). The permission options are matched the way the
 * protocol names them, which is what a well-behaved agent uses.
 *
 * @param spec - The description of the custom agent.
 * @returns The adapter that describes it.
 * @throws Error when the launch command is empty.
 */
export function createCustomAdapter(spec: CustomAgentSpec): AgentAdapter {
  if (spec.argv.length === 0) {
    throw new Error(
      `The custom agent "${spec.kind}" has no launch command. A custom agent needs the command that starts it as an ACP server on stdio.`,
    );
  }
  return createAdapter({
    kind: "custom",
    title: spec.title ?? spec.kind,
    argv: spec.argv,
    note: `Custom agent "${spec.kind}" from the user-level configuration.`,
    askFirst: {
      source: "none",
      reason: "A custom agent declares no ask-before-executing setting.",
    },
  });
}
