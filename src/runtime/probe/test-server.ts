/**
 * The MCP server the probe hands to the agent.
 *
 * The server is ours, so it records every request it receives. That record
 * is the evidence for V-1: the agent can only be said to support an injected
 * MCP server if the server itself saw the calls.
 *
 * The server is built with the official MCP SDK: no protocol code is written
 * by hand (NFR-7).
 *
 * @file The MCP server the probe hands to the agent.
 */
import { Server } from "@modelcontextprotocol/server";

/** The name the probe server registers itself under. */
export const PROBE_SERVER_NAME = "wagvobot-probe";

/** The tool the agent is asked to call (V-1). */
export const PROBE_ECHO_TOOL = "probe_echo";

/** The tool that blocks, for the measurement of V-7. */
export const PROBE_BLOCK_TOOL = "probe_block";

/**
 * One request the probe server received.
 */
export interface ProbeServerCall {
  /** The method of the request. */
  readonly method: string;
  /** The tool the request was about, when it was about one. */
  readonly name?: string;
  /** The arguments of the request. */
  readonly arguments?: unknown;
  /** When the request arrived. */
  readonly at: string;
}

/**
 * One tool of the probe server.
 */
interface ProbeTool {
  /** The name the tool is called by. */
  name: string;
  /** What the tool does. */
  description: string;
  /** The shape of the arguments of the tool. */
  inputSchema: {
    type: "object";
    properties: Record<string, { type: string; description: string }>;
    required: string[];
  };
}

/**
 * The tools the probe server offers.
 */
const TOOLS: ProbeTool[] = [
  {
    name: PROBE_ECHO_TOOL,
    description:
      "Echoes the message back. Used by the capability probe to see whether the agent reaches an injected MCP server.",
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string", description: "The text to echo." },
      },
      required: ["message"],
    },
  },
  {
    name: PROBE_BLOCK_TOOL,
    description:
      "Waits for the given number of milliseconds and then answers. Used by the capability probe to measure how long the agent waits for a tool.",
    inputSchema: {
      type: "object",
      properties: {
        delayMs: {
          type: "number",
          description: "How long the tool waits before it answers.",
        },
      },
      required: ["delayMs"],
    },
  },
];

/**
 * Waits for a while.
 *
 * @param ms - How long the wait lasts, in milliseconds.
 * @returns Nothing; the wait ends after the time.
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Builds the MCP server the probe hands to the agent.
 *
 * @param record - Called with every request the server receives.
 * @returns The server, ready to be connected to a transport.
 */
export function createProbeMcpServer(
  record: (call: ProbeServerCall) => void,
): Server {
  const server = new Server(
    { name: PROBE_SERVER_NAME, version: "1.0.0" },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler("tools/list", async () => {
    record({ method: "tools/list", at: new Date().toISOString() });
    return { tools: [...TOOLS] };
  });

  server.setRequestHandler("tools/call", async (request) => {
    const params = request.params as {
      name?: string;
      arguments?: unknown;
    };
    const name = String(params.name);
    const args = (params.arguments ?? {}) as {
      delayMs?: number;
      message?: string;
    };
    record({
      method: "tools/call",
      name,
      arguments: params.arguments,
      at: new Date().toISOString(),
    });
    if (name === PROBE_BLOCK_TOOL) {
      await sleep(Number(args.delayMs));
      return { content: [{ type: "text", text: "blocked-done" }] };
    }
    return {
      content: [{ type: "text", text: `echo:${String(args.message)}` }],
    };
  });

  return server;
}

/**
 * Builds the list every received request is written into.
 *
 * @returns The list and the function that writes into it.
 */
export function createCallLog(): {
  /** The requests the server received. */
  readonly calls: ProbeServerCall[];
  /** The function that writes a request into the list. */
  readonly record: (call: ProbeServerCall) => void;
} {
  const calls: ProbeServerCall[] = [];
  return { calls, record: (call) => calls.push(call) };
}
