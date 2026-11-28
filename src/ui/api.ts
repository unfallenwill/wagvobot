/**
 * The one way the interface talks to the runtime (FR-U-1, NFR-1).
 *
 * Every call goes through the standard MCP Apps host bridge
 * (`app.callServerTool`). The interface never fetches, never opens a socket
 * and never imports a server module; a host that does not run the bridge
 * simply has no interface.
 *
 * A tool result always carries a text fallback as well as the structured
 * answer (FR-U-17), so this module reads both and surfaces a failed call
 * instead of throwing it at the page.
 *
 * @file The host-bridge client of the interface.
 */
import type { CallToolResult } from "@modelcontextprotocol/client";
import { asRecord, type ToolAnswer } from "./model.js";

/**
 * What one host-bridge call is asked to do.
 */
export interface CallToolParams {
  /** The tool to call. */
  readonly name: string;
  /** What the tool is given. */
  readonly arguments: Record<string, unknown>;
}

/**
 * The part of the MCP App the interface uses.
 *
 * Beside the tool bridge, the standard host API may expose a few optional
 * capabilities: a host-mediated download (FR-U-11) and display modes
 * (FR-U-15). They are optional because a host that lacks them must still
 * render the page.
 */
export interface HostBridge {
  /**
   * Calls one server tool through the host.
   *
   * @param params - The tool and what it is given.
   * @returns The result the host delivered.
   */
  callServerTool(params: CallToolParams): Promise<CallToolResult>;
  /** Hands a file to the host, when the host reports the capability. */
  downloadFile?(params: DownloadParams): Promise<DownloadResult>;
  /** Reads the host capabilities reported during initialization. */
  getHostCapabilities?(): HostCapabilitiesLike | undefined;
  /** Reads the host context: locale, theme and display modes. */
  getHostContext?(): HostContextLike | undefined;
  /** Asks the host to switch display mode, when it supports more than one. */
  requestDisplayMode?(params: DisplayModeParams): Promise<DisplayModeResult>;
}

/** One embedded resource a download carries. */
export interface DownloadResource {
  /** The resource type the MCP standard names. */
  readonly type: "resource";
  /** The resource itself. */
  readonly resource: {
    /** The URI the host names the file by. */
    readonly uri: string;
    /** The media type of the content. */
    readonly mimeType?: string;
    /** The content of the file. */
    readonly text: string;
  };
}

/** What a download request carries. */
export interface DownloadParams {
  /** The files to hand to the host. */
  readonly contents: DownloadResource[];
}

/** What a download answers. */
export interface DownloadResult {
  /** Whether the host refused or cancelled the download. */
  readonly isError?: boolean;
}

/** The host capabilities the interface reads. */
export interface HostCapabilitiesLike {
  /** Present when the host supports `ui/download-file`. */
  readonly downloadFile?: unknown;
}

/** The host context the interface reads. */
export interface HostContextLike {
  /** The user's BCP 47 locale (FR-U-14). */
  readonly locale?: string;
  /** How the page is displayed. */
  readonly displayMode?: string;
  /** The display modes the host supports (FR-U-15). */
  readonly availableDisplayModes?: readonly string[];
}

/** What a display-mode request carries. */
export interface DisplayModeParams {
  /** The mode to switch to. */
  readonly mode: "inline" | "fullscreen" | "pip";
}

/** What a display-mode request answers. */
export interface DisplayModeResult extends DownloadResult {
  /** The mode the host switched to. */
  readonly mode?: string;
}

/**
 * Renders a tool result as the plain text the interface shows.
 *
 * @param result - The result the host delivered.
 * @returns The text parts of the result, or its structured content.
 */
export function describeResult(result: CallToolResult): string {
  const text = (result.content ?? [])
    .map((item) => (item.type === "text" ? item.text : `[${item.type}]`))
    .join("\n");
  return text || JSON.stringify(result.structuredContent ?? {}, null, 2);
}

/**
 * Calls a tool and reads its answer.
 *
 * A call that the bridge rejects is turned into a failed answer, so that the
 * page can show the error and keep working.
 *
 * @param app - The connection to the host.
 * @param name - The tool to call.
 * @param args - What the tool is given.
 * @returns The structured answer, the text and whether the call failed.
 */
export async function callTool(
  app: HostBridge,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolAnswer> {
  let result: CallToolResult;
  try {
    result = await app.callServerTool({ name, arguments: args });
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    return { structured: { error: text }, text, isError: true };
  }
  const text = describeResult(result);
  return {
    structured: asRecord(result.structuredContent),
    text,
    isError: result.isError === true,
  };
}

/**
 * Reads the sessions of a `session_list` answer.
 *
 * @param answer - The answer of the tool.
 * @returns The sessions, or an empty list.
 */
export function sessionsOf(answer: ToolAnswer): unknown[] {
  return Array.isArray(answer.structured.sessions)
    ? answer.structured.sessions
    : [];
}

/**
 * Reads the agent kinds of an `agents_list` answer.
 *
 * @param answer - The answer of the tool.
 * @returns The kinds, or an empty list.
 */
export function kindsOf(answer: ToolAnswer): unknown[] {
  return Array.isArray(answer.structured.agents)
    ? answer.structured.agents
    : [];
}

/**
 * Reads the events of an `events_wait` answer.
 *
 * @param answer - The answer of the tool.
 * @returns The events, or an empty list.
 */
export function eventsOf(answer: ToolAnswer): unknown[] {
  return Array.isArray(answer.structured.events)
    ? answer.structured.events
    : [];
}
