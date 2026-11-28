import { describe, expect, it } from "vitest";
import { eventTypeFor, toEvent } from "./events.js";

describe("eventTypeFor", () => {
  it("maps a fragment of the reply onto the delta event", () => {
    expect(eventTypeFor("agent_message_chunk")).toBe("agent.message.delta");
  });

  it("maps a complete reply onto the message event", () => {
    expect(eventTypeFor("agent_message")).toBe("agent.message");
    expect(eventTypeFor("session_message")).toBe("agent.message");
  });

  it("keeps the complete reply apart from its fragments", () => {
    expect(eventTypeFor("agent_message_chunk")).toBe("agent.message.delta");
    expect(eventTypeFor("session_message")).toBe("agent.message");
  });

  it("maps the thoughts of the agent", () => {
    expect(eventTypeFor("agent_thought_chunk")).toBe("agent.thought");
  });

  it("maps a tool call and its updates onto one event", () => {
    expect(eventTypeFor("tool_call")).toBe("agent.tool_call");
    expect(eventTypeFor("tool_call_update")).toBe("agent.tool_call");
  });

  it("maps the plan and its updates onto one event", () => {
    expect(eventTypeFor("plan")).toBe("agent.plan");
    expect(eventTypeFor("plan_update")).toBe("agent.plan");
    expect(eventTypeFor("plan_removed")).toBe("agent.plan");
  });

  it("maps the usage of the session", () => {
    expect(eventTypeFor("usage_update")).toBe("agent.usage");
  });

  it("maps the sub-tasks of the agent", () => {
    expect(eventTypeFor("subagent_update")).toBe("agent.inner_subagent");
  });

  it("records an update the protocol does not know", () => {
    expect(eventTypeFor("vendor_something")).toBe("agent.other");
    expect(eventTypeFor("")).toBe("agent.other");
  });
});

describe("toEvent", () => {
  it("keeps the update as the agent sent it", () => {
    const update = {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "hello" },
    };
    const event = toEvent("session-1", update);
    expect(event.type).toBe("agent.message.delta");
    expect(event.sessionId).toBe("session-1");
    expect(event.updateKind).toBe("agent_message_chunk");
    expect(event.update).toEqual(update);
  });

  it("records an update without a kind", () => {
    const event = toEvent("session-1", {});
    expect(event.updateKind).toBe("");
    expect(event.type).toBe("agent.other");
  });

  it("keeps the vendor fields of an update", () => {
    const update = { sessionUpdate: "agent_message_chunk", vendorField: 7 };
    expect(toEvent("session-1", update).update.vendorField).toBe(7);
  });
});
