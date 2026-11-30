/**
 * The driver seams of the evaluation runner (design S-4).
 *
 * The default driver is the real agent: the ACP process the runtime starts
 * for the chosen kind. The two other drivers exist for the tests and for
 * proving the runner without a model. They are test seams, not a default
 * path, and only an explicit `--driver` selects one.
 *
 * @file The driver seams of the evaluation runner.
 */
import path from "node:path";
import { projectRoot } from "../config.js";
import {
  createAdapter,
  matchPermissionOptions,
} from "../runtime/acp/adapter.js";
import { codexAdapter } from "../runtime/acp/adapters/codex.js";
import type { AgentConnectionFactory } from "../runtime/agents.js";
import type { AgentAdapter } from "../runtime/types.js";
import type { BuiltinMultiAgentSetting } from "./manifest.js";
import type { EvalDriver } from "./runner.js";

/**
 * The part of the scripted driver the evaluation wiring uses.
 */
interface ScriptedDriverLike {
  /** The factory the runtime is given. */
  readonly factory: AgentConnectionFactory;
  /** Ends every scripted agent that is still running. */
  stopAll(): Promise<void>;
}

/**
 * The module the scripted driver is loaded from, as far as it is used.
 */
interface ScriptedModuleLike {
  /** Builds the scripted driver. */
  createScriptedDriver(): ScriptedDriverLike;
}

/**
 * The adapter of the scripted agent.
 *
 * The launch command is never used: the scripted factory answers the start
 * with an in-process connection. The adapter is present because the runtime
 * records the adapter it started and because the ask-first setting decides
 * whether the root may be created without a confirmation.
 *
 * @returns The adapter that stands in for a real agent.
 */
function scriptedAdapter(): AgentAdapter {
  return {
    kind: "custom",
    title: "Scripted Agent",
    launch: { argv: ["scripted-agent"] },
    askFirst: { source: "launch_env", modeId: "default" },
    mapPermission: matchPermissionOptions,
    shutdown: { eofGraceMs: 100, termGraceMs: 100, killGraceMs: 100 },
    isInstalled: () => true,
  };
}

/**
 * Loads the scripted driver of the tests.
 *
 * The module is loaded through a path that TypeScript does not resolve, so
 * that the test-only source is not compiled into the build. The seam is
 * meant to run from the source tree; a packaged build has no scripted driver.
 *
 * @returns The in-process scripted driver, as the evaluation wiring sees it.
 * @throws Error when the source tree is not there.
 */
async function loadScriptedDriver(): Promise<ScriptedDriverLike> {
  const modulePath = "../runtime/testing/scripted-driver.js";
  try {
    const loaded = (await import(modulePath)) as ScriptedModuleLike;
    return loaded.createScriptedDriver();
  } catch {
    throw new Error(
      "The scripted driver is a test seam and is only available in the source tree.",
    );
  }
}

/**
 * Builds the in-process scripted driver.
 *
 * @returns The driver that runs the fake agent without a child process.
 */
async function scriptedDriver(): Promise<EvalDriver> {
  const driver = await loadScriptedDriver();
  return {
    kind: "scripted",
    name: "scripted",
    version: "scripted",
    prompt: "script",
    factory: driver.factory,
    adapter: scriptedAdapter(),
    stop: () => driver.stopAll(),
  };
}

/**
 * Builds the fake agent as a real subprocess.
 *
 * The driver is the ordinary ACP driver, so the process, the protocol and
 * the signals are real; only the launch command points at the repository's
 * fake agent. It is the seam that proves the interrupt behaviour.
 *
 * @returns The driver that starts the fake agent in a process of its own.
 */
function fakeAgentDriver(): EvalDriver {
  const tsx = path.join(projectRoot(), "node_modules", ".bin", "tsx");
  const entry = path.join(
    projectRoot(),
    "src",
    "runtime",
    "testing",
    "fake-agent.ts",
  );
  const adapter = createAdapter({
    kind: "custom",
    title: "Fake Agent",
    argv: [tsx, entry],
    askFirst: { source: "launch_env", modeId: "default" },
  });
  return {
    kind: "fake-agent",
    name: "fake-agent",
    version: "fake-agent",
    prompt: "script",
    adapter,
  };
}

/**
 * The launch setting that carries the evaluation switch to Codex.
 *
 * The ACP adapter reads `CODEX_CONFIG` as a JSON object merged into the Codex
 * session config (README of `@agentclientprotocol/codex-acp`). Its `features`
 * table is the one `codex features` lists and sets.
 */
export const CODEX_CONFIG_VARIABLE = "CODEX_CONFIG";

/**
 * The setting the evaluation Codex driver applies to the agent's own
 * multi-agent feature (D-40).
 *
 * The `codex features list` probe of 2026-11-30 reported `multi_agent` as
 * deprecated and on by default; it is the switch the earlier real runs used
 * when Codex split the work with its own sub-agents. `multi_agent_v2` is a
 * separate stable switch that is off by default. It is set too, so the
 * evaluation setting keeps its effect if that default changes, rather than
 * relying on the default of the moment.
 */
export const EVAL_CODEX_BUILTIN_MULTI_AGENT: BuiltinMultiAgentSetting = {
  disabled: true,
  mechanism: CODEX_CONFIG_VARIABLE,
  features: { multi_agent: false, multi_agent_v2: false },
};

/**
 * Builds the Codex adapter of an evaluation run.
 *
 * It derives from the daily adapter and adds the one launch variable that
 * switches the agent's own multi-agent feature off (D-40). The daily adapter
 * is not changed: a regular run keeps Codex's default.
 *
 * @returns The Codex adapter with the evaluation setting applied.
 */
export function evaluationCodexAdapter(): AgentAdapter {
  return {
    ...codexAdapter,
    launch: {
      ...codexAdapter.launch,
      env: {
        ...codexAdapter.launch.env,
        [CODEX_CONFIG_VARIABLE]: JSON.stringify({
          features: EVAL_CODEX_BUILTIN_MULTI_AGENT.features,
        }),
      },
    },
  };
}

/**
 * Builds the driver the command line names.
 *
 * @param name - The driver name of the command line.
 * @returns The driver, loaded or built.
 * @throws Error when the name is not one of the known drivers.
 */
export async function driverNamed(name: string): Promise<EvalDriver> {
  if (name === "scripted") return scriptedDriver();
  if (name === "fake-agent") return fakeAgentDriver();
  if (name === "codex") {
    return {
      kind: "codex",
      name: "codex",
      prompt: "task",
      adapter: evaluationCodexAdapter(),
      builtinMultiAgent: EVAL_CODEX_BUILTIN_MULTI_AGENT,
    };
  }
  throw new Error(
    `Unknown eval driver "${name}" (expected codex, scripted or fake-agent).`,
  );
}
