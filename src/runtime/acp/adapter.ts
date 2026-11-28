/**
 * The uniform adapter interface of the runtime (FR-D-1).
 *
 * Every agent kind has one adapter, and every adapter answers the same five
 * questions:
 *
 *   1. how the agent is started;
 *   2. how the "ask before executing" mode is set and read back (FR-P-1);
 *   3. how the options of a permission request map onto "allow once" and
 *      "reject" (FR-P-3, FR-P-6);
 *   4. how "not signed in" is recognised;
 *   5. how the agent is asked to stop (FR-L-7).
 *
 * The adapter describes; it does not act. Spawning the process, speaking the
 * protocol and stopping the agent belong to the ACP client layer, so that all
 * adapters share one implementation of them.
 *
 * The values the built-in adapters carry come from the handoff documentation
 * and are not verified in this project yet (V-2, V-3). Every adapter file says
 * so where it applies them.
 *
 * @file The uniform adapter interface of the wagvobot runtime.
 */
import { findExecutable } from "./path.js";
import type {
  AgentAdapter,
  AgentKind,
  AskFirstSetting,
  PermissionMapping,
  PermissionMatcher,
  PermissionOptionView,
  ShutdownPlan,
} from "../types.js";

/**
 * The windows the agent process is given to leave, when the adapter does not
 * ask for others.
 *
 * They are the windows the reference implementation uses: the agent first
 * gets the chance to leave by itself, then SIGTERM, then SIGKILL.
 */
export const DEFAULT_SHUTDOWN_PLAN: ShutdownPlan = {
  eofGraceMs: 2000,
  termGraceMs: 10000,
  killGraceMs: 5000,
};

/**
 * The option kinds that mean "allow this once" and "reject".
 *
 * The protocol names the kinds of the options; an agent that uses its own
 * names is not recognised, and the runtime marks the agent as unmanaged
 * (FR-P-2).
 */
const ALLOW_ONCE = "allow_once";
const REJECT_ONCE = "reject_once";
const REJECT_ALWAYS = "reject_always";

/**
 * Matches the options of a permission request by the kind the protocol gives
 * them.
 *
 * The "allow once" option has to be there: an agent that offers nothing but
 * "allow always" is not recognised, because the runtime only ever allows an
 * action once (FR-P-3). The rejecting option may be the permanent one, which
 * is the stricter of the two.
 *
 * @param options - The options the agent offered.
 * @returns The two options the runtime needs, or "unrecognised".
 */
export function matchPermissionOptions(
  options: readonly PermissionOptionView[],
): PermissionMapping | "unrecognised" {
  const allow = options.find((option) => option.kind === ALLOW_ONCE);
  const reject =
    options.find((option) => option.kind === REJECT_ONCE) ??
    options.find((option) => option.kind === REJECT_ALWAYS);
  if (!allow || !reject) return "unrecognised";
  return { allowOnce: allow.optionId, reject: reject.optionId };
}

/**
 * A matcher that never recognises the options of an agent.
 *
 * It is the answer for an agent that does not forward its permission requests
 * to the client at all: the runtime cannot approve anything, so the agent is
 * unmanaged (FR-P-2).
 *
 * @param options - The options the agent offered.
 * @returns Always "unrecognised".
 */
export function rejectPermissionOptions(
  options: readonly PermissionOptionView[],
): PermissionMapping | "unrecognised" {
  void options;
  return "unrecognised";
}

/**
 * The description of one agent kind, before it becomes an adapter.
 */
export interface AdapterSpec {
  /** The kind of agent the adapter describes. */
  readonly kind: AgentKind;
  /** The name of the agent, as it is shown to the user. */
  readonly title: string;
  /** The argument vector that starts the agent. */
  readonly argv: readonly string[];
  /** The environment variables the agent is started with. */
  readonly env?: Readonly<Record<string, string>>;
  /** Whether the command fetches the agent on its first run. */
  readonly fetched?: boolean;
  /** A remark about the agent. */
  readonly note?: string;
  /** The "ask before executing" setting of the agent. */
  readonly askFirst: AskFirstSetting;
  /** How the permission options of the agent are recognised. */
  readonly mapPermission?: PermissionMatcher;
  /** The transport the collaboration server is handed over on. */
  readonly mcpTransport?: "http" | "stdio";
  /** The windows the agent is given to leave. */
  readonly shutdown?: Partial<ShutdownPlan>;
}

/**
 * Builds the adapter of one agent kind.
 *
 * @param spec - The description of the agent kind.
 * @returns The adapter that describes it.
 */
export function createAdapter(spec: AdapterSpec): AgentAdapter {
  return {
    kind: spec.kind,
    title: spec.title,
    launch: {
      argv: spec.argv,
      ...(spec.env ? { env: spec.env } : {}),
      ...(spec.fetched ? { fetched: true } : {}),
      ...(spec.note ? { note: spec.note } : {}),
    },
    askFirst: spec.askFirst,
    mapPermission: spec.mapPermission ?? matchPermissionOptions,
    mcpTransport: spec.mcpTransport ?? "stdio",
    shutdown: { ...DEFAULT_SHUTDOWN_PLAN, ...spec.shutdown },
    isInstalled(env: NodeJS.ProcessEnv): boolean {
      const executable = spec.argv[0];
      return (
        executable !== undefined && findExecutable(executable, env) !== null
      );
    },
  };
}
