/**
 * The MCP server the agents talk to (FR-G-1..FR-G-6).
 *
 * The endpoint lives on `/agent`, next to the endpoint of the host. It accepts
 * a request only with a valid token, and the identity of the caller comes from
 * the token alone: a tool argument can never change it (FR-G-2, NFR-2).
 *
 * The token is read from the `authorization` header of the request. It is
 * never written to a log, to an event or to a file, and it is invalidated
 * when the agent closes (FR-G-2, NFR-8).
 *
 * @file The MCP server for the agents.
 */
import type { Request, Response } from "express";
import { McpServer } from "@modelcontextprotocol/server";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import {
  AGENT_TOOLS,
  agentToolsForAgent,
  type AgentToolDefinition,
  type AgentToolResult,
} from "../runtime/agent-tools.js";
import {
  agentEnvironmentText,
  parentPathOf,
} from "../runtime/agent-environment.js";
import {
  openingParagraph,
  toolDescription,
  toolEnabled,
} from "../runtime/profile.js";
import type { RuntimeState } from "../runtime/state.js";
import type { Session } from "../runtime/session.js";
import type { TokenStore } from "../runtime/tokens.js";

/**
 * The header the token is handed over in.
 */
export const TOKEN_HEADER = "authorization";

/**
 * The path the agents reach the runtime on.
 */
export const AGENT_PATH = "/agent";

/**
 * What the endpoint needs to serve the agents.
 */
export interface AgentEndpointOptions {
  /** The resident state of the runtime. */
  readonly state: RuntimeState;
  /** The tokens of the agents. */
  readonly tokens: TokenStore;
}

/**
 * The token a request carries.
 *
 * @param request - The request that came in.
 * @returns The token, or undefined when the request carries none.
 */
export function tokenFromRequest(request: Request): string | undefined {
  const header = request.headers[TOKEN_HEADER];
  if (typeof header !== "string") return undefined;
  const value = header.trim();
  if (!value.toLowerCase().startsWith("bearer ")) return undefined;
  const token = value.slice(7).trim();
  return token.length > 0 ? token : undefined;
}

/**
 * Applies the profile to the tools an agent is shown (FR-K-7, S-8).
 *
 * A tool the profile disables is left out, and a description the profile
 * names replaces the one the code carries. A regular run without a profile
 * gets the built-in list and text unchanged.
 *
 * @param state - The resident state of the runtime.
 * @param tools - The tools the agent may use.
 * @returns The tools the agent is shown.
 */
function describedTools(
  state: RuntimeState,
  tools: readonly AgentToolDefinition[],
): readonly AgentToolDefinition[] {
  return tools
    .filter((tool) => toolEnabled(state.profile, tool.name))
    .map((tool) => ({
      ...tool,
      description: toolDescription(state.profile, tool.name, tool.description),
    }));
}

/**
 * The tools the caller of a request may see (FR-T-3).
 *
 * The token names the session and the canonical path; the tree gives the
 * depth. An agent at the depth limit cannot have descendants, so the three
 * tools that manage them are left out of the list it sees. A token that is
 * not in force still gets the whole list, so that a call is answered with the
 * sentence that says the token is not valid instead of "unknown tool". The
 * profile may hide more tools and change their descriptions (S-8).
 *
 * @param state - The resident state of the runtime.
 * @param token - The token the request carried.
 * @returns The tools to register on the server of this request.
 */
function toolsForRequest(
  state: RuntimeState,
  token: string | undefined,
): readonly AgentToolDefinition[] {
  const identity = state.tokens.resolve(token);
  if (!identity) return describedTools(state, AGENT_TOOLS);
  const session = state.sessions.get(identity.sessionId);
  if (!session) return describedTools(state, AGENT_TOOLS);
  return describedTools(
    state,
    agentToolsForAgent(session, identity.agentPath, state.coordination),
  );
}

/**
 * The instructions the caller of a request is given (FR-G-3, FR-G-6).
 *
 * The identity comes from the token alone. The text says where the agent is,
 * whom it faces, where it works, what tools it may use and what the limits
 * are; the paragraph the user configured is appended. Nothing in it tells
 * the agent how to delegate (A-26).
 *
 * @param state - The resident state of the runtime.
 * @param token - The token the request carried.
 * @returns The instructions, or undefined when the token names no session.
 */
function instructionsForRequest(
  state: RuntimeState,
  token: string | undefined,
): string | undefined {
  const identity = state.tokens.resolve(token);
  if (!identity) return undefined;
  const session = state.sessions.get(identity.sessionId);
  if (!session) return undefined;
  const node = session.tree.get(identity.agentPath);
  const limits = session.tracker.limits;
  const tools = agentToolsForAgent(
    session,
    identity.agentPath,
    state.coordination,
  )
    .filter((tool) => toolEnabled(state.profile, tool.name))
    .map((tool) => tool.name);
  const root = identity.agentPath === "/root";
  const extra =
    openingParagraph(state.profile, root) ?? state.config.team.instructions;
  return agentEnvironmentText({
    path: identity.agentPath,
    parent: node?.parent ?? parentPathOf(identity.agentPath),
    workspace: node?.worktree?.path ?? session.metadata.workspace,
    tools,
    concurrency: limits.concurrency,
    depthLimit: limits.depth,
    ...(extra ? { extra } : {}),
  });
}

/**
 * Builds the MCP server that answers the agents.
 *
 * One server is built per request; the identity of the caller is taken from
 * the token of that request.
 *
 * @param options - What the endpoint needs to serve the agents.
 * @param token - The token the request carried.
 * @returns The server, ready to be connected to a transport.
 */
export function createAgentMcpServer(
  options: AgentEndpointOptions,
  token: string | undefined,
): McpServer {
  const instructions = instructionsForRequest(options.state, token);
  const server = new McpServer(
    { name: "wagvobot-agent", version: "1.0.0" },
    instructions ? { instructions } : {},
  );
  for (const tool of toolsForRequest(options.state, token)) {
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: tool.inputSchema },
      async (args: Record<string, unknown>) => {
        const identity = options.tokens.resolve(token);
        if (!identity) {
          return {
            content: [{ type: "text", text: "The token is not in force." }] as {
              type: "text";
              text: string;
            }[],
            structuredContent: { error: "token_not_in_force" },
            isError: true,
          };
        }
        const session = options.state.sessions.get(identity.sessionId);
        if (!session) {
          return {
            content: [{ type: "text", text: "The session is not there." }] as {
              type: "text";
              text: string;
            }[],
            structuredContent: { error: "no_session" },
            isError: true,
          };
        }
        const adapter = options.state.registry.get(
          identity.agentPath.split("/")[1] ?? "",
        );
        const called = session.log.append(
          "runtime.tool_called",
          identity.agentPath,
          {
            tool: tool.name,
            arguments: args as Record<string, unknown>,
          },
        );
        // A tool that throws must not take the request down with it: the
        // failure is recorded as the result of the call, with the sequence
        // number of `runtime.tool_called` as its cause (FR-K-3, A-39), and the caller
        // gets an MCP error result instead of a protocol failure.
        let result: AgentToolResult;
        try {
          result = await tool.call(args as Record<string, unknown>, {
            identity,
            session,
            matchPermission: adapter?.mapPermission ?? (() => "unrecognised"),
            policy: options.state.coordination,
          });
        } catch (error) {
          result = failedToolResult(error);
        }
        recordToolReturned(
          session,
          identity.agentPath,
          tool.name,
          result,
          called.seq,
        );
        return {
          content: [{ type: "text", text: result.text }] as {
            type: "text";
            text: string;
          }[],
          // Every agent tool carries a structured answer as well as the text
          // fallback (FR-G-3, FR-G-5). A tool that computes no structure says
          // what it said in text, so the field is always there.
          structuredContent: result.structured ?? { text: result.text },
          ...(result.isError ? { isError: true } : {}),
        };
      },
    );
  }
  return server;
}

/**
 * The answer of a collaboration tool that threw.
 *
 * The text and the structured answer carry the message the error named, so
 * that the caller and the `runtime.tool_returned` event both say why the call failed.
 *
 * @param error - What the tool threw.
 * @returns The answer to return and to record.
 */
function failedToolResult(error: unknown): AgentToolResult {
  const message = error instanceof Error ? error.message : String(error);
  return {
    text: message,
    structured: { code: "tool_failed", message },
    isError: true,
  };
}

/**
 * Records the return of a collaboration tool.
 *
 * @param session - The session the caller belongs to.
 * @param agentPath - The canonical path of the caller.
 * @param tool - The name of the tool.
 * @param result - What the tool answered.
 * @param cause - The sequence number of the `runtime.tool_called` event (A-39).
 */
function recordToolReturned(
  session: Session,
  agentPath: string,
  tool: string,
  result: AgentToolResult,
  cause: number,
): void {
  const errorCode = errorCodeOf(result.structured);
  session.log.append("runtime.tool_returned", agentPath, {
    tool,
    result: result.structured ?? { text: result.text },
    ...(errorCode === undefined ? {} : { errorCode }),
    isError: result.isError === true,
    cause,
  });
}

/**
 * The error code a structured tool answer carries, when it carries one.
 *
 * @param structured - The structured answer of the tool.
 * @returns The code, or undefined when the answer names none.
 */
function errorCodeOf(structured: Record<string, unknown> | undefined): unknown {
  if (!structured) return undefined;
  return structured.code ?? structured.error;
}

/**
 * The handler of the endpoint the agents reach.
 *
 * @param options - What the endpoint needs to serve the agents.
 * @returns The handler, for the express application.
 */
export function agentEndpointHandler(
  options: AgentEndpointOptions,
): (request: Request, response: Response) => Promise<void> {
  return async (request: Request, response: Response): Promise<void> => {
    const token = tokenFromRequest(request);
    const server = createAgentMcpServer(options, token);
    const transport = new NodeStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    response.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(request, response, request.body);
    } catch {
      if (!response.headersSent) response.status(500).end();
    }
  };
}
