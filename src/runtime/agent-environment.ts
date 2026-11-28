/**
 * The environment an agent is told about, and the collaboration server it is
 * given (FR-G-1, FR-G-6).
 *
 * Two places describe the same environment: the instructions the `/agent`
 * endpoint returns on the MCP handshake, and the opening prompt the runtime
 * appends to the ACP session. Both are built from this module, so that an
 * agent is never told one thing over ACP and another over MCP.
 *
 * The collaboration server is given to the agent in one of two ways. An agent
 * that advertises the HTTP transport (Codex does) connects to the endpoint
 * itself, with its token in an HTTP header. Every other agent gets the
 * `agent-bridge` command over stdio, with its token in the environment and
 * never on the command line (FR-G-2).
 *
 * @file The agent environment and the collaboration server.
 */
import path from "node:path";
import type { McpServer } from "@agentclientprotocol/sdk";
import { projectRoot } from "../config.js";

/**
 * The environment variable that holds the endpoint of the runtime.
 */
export const AGENT_ENDPOINT_VARIABLE = "WAGVOBOT_AGENT_ENDPOINT";

/**
 * The environment variable that holds the token of an agent.
 *
 * The token is never written to the command line (FR-G-2).
 */
export const AGENT_TOKEN_VARIABLE = "WAGVOBOT_AGENT_TOKEN";

/**
 * The command-line argument that starts the stdio bridge (FR-G-1).
 */
export const AGENT_BRIDGE_ARGUMENT = "agent-bridge";

/**
 * What the collaboration server needs to know.
 */
export interface CollaborationServerOptions {
  /** The URL of the `/agent` endpoint of the runtime. */
  readonly endpoint: string;
  /** The token of the agent that will connect. */
  readonly token: string;
  /** Whether the agent advertised the HTTP transport. */
  readonly http: boolean;
}

/**
 * Builds the collaboration MCP server an agent is handed at `session/new`.
 *
 * The server is named `wagvobot` in both shapes. The HTTP shape carries the
 * token in an `authorization` header; the stdio shape starts the bridge and
 * carries the endpoint and the token in its environment. Neither shape puts
 * the token on the command line.
 *
 * The stdio shape has no `type` field on purpose: the stable ACP schema the
 * runtime speaks discriminates an HTTP server by `type: "http"` and describes
 * a stdio server without a type of its own. That is also the shape the V-1
 * probe handed to Codex, which accepted it.
 *
 * @param options - The endpoint, the token and the transport.
 * @returns The server description to pass to `session/new` or `session/load`.
 */
export function collaborationMcpServer(
  options: CollaborationServerOptions,
): McpServer {
  if (options.http) {
    return {
      type: "http",
      name: "wagvobot",
      url: options.endpoint,
      headers: [{ name: "authorization", value: `Bearer ${options.token}` }],
    };
  }
  return {
    name: "wagvobot",
    command: process.execPath,
    args: [path.join(projectRoot(), "dist", "cli.js"), AGENT_BRIDGE_ARGUMENT],
    env: [
      { name: AGENT_ENDPOINT_VARIABLE, value: options.endpoint },
      { name: AGENT_TOKEN_VARIABLE, value: options.token },
    ],
  };
}

/**
 * What an agent is told about the environment it works in (FR-G-6).
 */
export interface AgentEnvironment {
  /** The canonical path of the agent. */
  readonly path: string;
  /** The canonical path of the parent, or null when the agent is the root. */
  readonly parent: string | null;
  /** The working directory or the worktree of the agent. */
  readonly workspace: string;
  /** The collaboration tools the agent may use. */
  readonly tools: readonly string[];
  /** How many turns the session may run at the same time. */
  readonly concurrency: number;
  /** How deep the tree may grow below the root. */
  readonly depthLimit: number;
  /** The paragraph the user configured, when there is one. */
  readonly extra?: string;
}

/**
 * Describes the environment of an agent.
 *
 * The text says where the agent is, whom it faces, where it works, what tools
 * it has and what the limits are. It deliberately says nothing about how the
 * agent should delegate: the opening only describes the environment and the
 * tools, it does not prescribe a delegation style (A-26).
 *
 * @param environment - What the agent is.
 * @returns The text of the instructions or of the opening prompt.
 */
export function agentEnvironmentText(environment: AgentEnvironment): string {
  const facing =
    environment.parent === null
      ? "You face the user directly."
      : `You face the agent at ${environment.parent}.`;
  const lines = [
    `You are the agent at ${environment.path}. ${facing}`,
    `Your working directory is ${environment.workspace}.`,
    `You may use these collaboration tools: ${environment.tools.join(", ")}.`,
    `The session runs at most ${environment.concurrency} turn(s) at the same time, and the tree may be ${environment.depthLimit} level(s) deep below the root.`,
  ];
  const extra = environment.extra?.trim() ?? "";
  if (extra.length > 0) lines.push(extra);
  return lines.join("\n");
}

/**
 * The canonical path of the parent of an agent.
 *
 * @param agentPath - The canonical path of the agent.
 * @returns The parent path, or null when the agent is the root.
 */
export function parentPathOf(agentPath: string): string | null {
  const separator = agentPath.lastIndexOf("/");
  if (separator <= 0) return null;
  return agentPath.slice(0, separator);
}
