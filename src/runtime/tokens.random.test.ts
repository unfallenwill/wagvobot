import { describe, expect, it } from "vitest";
import { TokenStore } from "./tokens.js";

describe("the token store with a fixed source", () => {
  it("takes the bytes of the token from the random port", () => {
    const store = new TokenStore({
      bytes: (size) => new Uint8Array(size).fill(7),
      uuid: () => "00000000-0000-4000-8000-000000000000",
    });
    expect(store.issue("s-1-root", "/root")).toBe("07".repeat(32));
    expect(store.resolve("07".repeat(32))).toEqual({
      sessionId: "s-1-root",
      agentPath: "/root",
    });
  });
});
