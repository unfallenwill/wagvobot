/**
 * The mapping from the session updates of the protocol onto the events of the
 * runtime (FR-D-4).
 *
 * The table of the specification:
 *
 * | Update of the protocol        | Event                  |
 * | ----------------------------- | ---------------------- |
 * | a fragment of the reply       | `agent.message.delta`  |
 * | the complete reply            | `agent.message`        |
 * | the thoughts of the agent     | `agent.thought`        |
 * | a tool call and its updates   | `agent.tool_call`      |
 * | the plan and its updates      | `agent.plan`           |
 * | the usage of the session      | `agent.usage`          |
 * | the agent's own sub-tasks     | `agent.inner_subagent` |
 * | anything else                 | `agent.other`          |
 *
 * The payload of the event is the update as the agent sent it, so that the
 * event log keeps the vendor fields that the protocol does not know.
 *
 * @file The mapping from ACP session updates onto runtime events.
 */
import type { AcpEvent, AcpEventType } from "../types.js";

/** The kinds of update that carry a fragment of the agent's reply. */
const MESSAGE_CHUNK = "agent_message_chunk";

/** The kinds of update that carry a complete message of the agent. */
const MESSAGE_COMPLETE = new Set(["agent_message", "session_message"]);

/** The kinds of update that carry the thoughts of the agent. */
const THOUGHT_CHUNK = "agent_thought_chunk";

/** The kinds of update that describe a tool call. */
const TOOL_CALL = new Set(["tool_call", "tool_call_update"]);

/** The kinds of update that describe the plan of the agent. */
const PLAN = new Set(["plan", "plan_update", "plan_removed"]);

/**
 * The event type an update of the protocol belongs to.
 *
 * @param updateKind - The kind of the update, as the agent named it.
 * @returns The type of the event the runtime records for it.
 */
export function eventTypeFor(updateKind: string): AcpEventType {
  if (updateKind === MESSAGE_CHUNK) return "agent.message.delta";
  if (MESSAGE_COMPLETE.has(updateKind)) return "agent.message";
  if (updateKind === THOUGHT_CHUNK) return "agent.thought";
  if (TOOL_CALL.has(updateKind)) return "agent.tool_call";
  if (PLAN.has(updateKind)) return "agent.plan";
  if (updateKind === "usage_update") return "agent.usage";
  if (updateKind === "subagent_update") return "agent.inner_subagent";
  return "agent.other";
}

/**
 * The text one streamed fragment or complete message carries.
 *
 * The protocol puts a content block in `content`; a vendor that sends the text
 * directly is accepted too, so that a careless agent still records its reply.
 *
 * @param update - The update the text came in.
 * @returns The text it carries, empty when it carries none.
 */
export function messageTextOf(update: Record<string, unknown>): string {
  const content = update.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(blockTextOf).join("");
  if (content && typeof content === "object") return blockTextOf(content);
  return typeof update.text === "string" ? update.text : "";
}

/**
 * The text one content block carries.
 *
 * @param block - The block as the agent sent it.
 * @returns Its text, empty when it has none.
 */
function blockTextOf(block: unknown): string {
  if (typeof block === "string") return block;
  if (!block || typeof block !== "object") return "";
  const text = (block as { type?: unknown; text?: unknown }).text;
  return typeof text === "string" ? text : "";
}

/**
 * Builds the event for one session update.
 *
 * @param sessionId - The session the update belongs to.
 * @param update - The update as the agent sent it.
 * @returns The event the runtime records.
 */
export function toEvent(
  sessionId: string,
  update: Record<string, unknown>,
): AcpEvent {
  const updateKind =
    typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
  return {
    type: eventTypeFor(updateKind),
    sessionId,
    updateKind,
    update,
  };
}
