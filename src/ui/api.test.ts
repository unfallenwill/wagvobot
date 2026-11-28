import { describe, expect, it, vi } from "vitest";
import {
  callTool,
  describeResult,
  eventsOf,
  kindsOf,
  sessionsOf,
  type HostBridge,
} from "./api.js";

/**
 * A bridge that answers with one result.
 *
 * @param result - What the fake host hands back.
 * @returns A host bridge with that answer.
 */
function bridge(result: unknown): HostBridge {
  return {
    callServerTool: vi.fn(async () => result as never),
  };
}

describe("describeResult", () => {
  it("joins the text parts and marks the others", () => {
    expect(
      describeResult({
        content: [
          { type: "text", text: "one" },
          { type: "image" },
          { type: "text", text: "two" },
        ],
      } as never),
    ).toBe("one\n[image]\ntwo");
  });

  it("falls back to the structured content", () => {
    expect(describeResult({ structuredContent: { a: 1 } } as never)).toBe(
      JSON.stringify({ a: 1 }, null, 2),
    );
    expect(describeResult({} as never)).toBe("{}");
  });
});

describe("callTool", () => {
  it("reads the structured answer and the text", async () => {
    const app = bridge({
      content: [{ type: "text", text: "the text" }],
      structuredContent: { value: 1 },
    });
    const answer = await callTool(app, "session_list", { a: 1 });
    expect(answer).toEqual({
      structured: { value: 1 },
      text: "the text",
      isError: false,
    });
    expect(app.callServerTool).toHaveBeenCalledWith({
      name: "session_list",
      arguments: { a: 1 },
    });
  });

  it("keeps a failed answer", async () => {
    const app = bridge({
      content: [{ type: "text", text: "no" }],
      structuredContent: { error: "no" },
      isError: true,
    });
    const answer = await callTool(app, "session_get");
    expect(answer.isError).toBe(true);
    expect(answer.text).toBe("no");
  });

  it("turns a rejected call into a failed answer", async () => {
    const app: HostBridge = {
      callServerTool: vi.fn(async () => {
        throw new Error("the bridge is gone");
      }),
    };
    const answer = await callTool(app, "session_get");
    expect(answer.isError).toBe(true);
    expect(answer.text).toBe("the bridge is gone");
  });

  it("turns a rejected value that is not an Error into text", async () => {
    const app: HostBridge = {
      callServerTool: vi.fn(async () => {
        throw "plain";
      }),
    };
    expect((await callTool(app, "x")).text).toBe("plain");
  });
});

describe("reading lists out of an answer", () => {
  it("reads the arrays, and gives an empty one otherwise", () => {
    expect(
      sessionsOf({ structured: { sessions: [1] }, text: "", isError: false }),
    ).toEqual([1]);
    expect(
      kindsOf({ structured: { agents: [2] }, text: "", isError: false }),
    ).toEqual([2]);
    expect(
      eventsOf({ structured: { events: [3] }, text: "", isError: false }),
    ).toEqual([3]);
    expect(sessionsOf({ structured: {}, text: "", isError: false })).toEqual(
      [],
    );
    expect(
      kindsOf({ structured: { agents: "x" }, text: "", isError: false }),
    ).toEqual([]);
    expect(eventsOf({ structured: {}, text: "", isError: false })).toEqual([]);
  });
});
