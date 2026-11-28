import { describe, expect, it } from "vitest";
import { TokenStore } from "./tokens.js";

describe("the tokens of the agents", () => {
  it("gives every agent its own token", () => {
    const store = new TokenStore();
    const first = store.issue("s-1", "/root");
    const second = store.issue("s-1", "/root/child");
    expect(first).not.toBe(second);
    expect(first.length).toBeGreaterThan(32);
  });

  it("finds out who a token belongs to", () => {
    const store = new TokenStore();
    const token = store.issue("s-1", "/root/child");
    expect(store.resolve(token)).toEqual({
      sessionId: "s-1",
      agentPath: "/root/child",
    });
  });

  it("refuses a token it does not know", () => {
    const store = new TokenStore();
    expect(store.resolve("nonsense")).toBeNull();
  });

  it("refuses a request without a token", () => {
    const store = new TokenStore();
    expect(store.resolve(undefined)).toBeNull();
    expect(store.resolve("")).toBeNull();
  });

  it("makes a token void", () => {
    const store = new TokenStore();
    const token = store.issue("s-1", "/root");
    store.revoke(token);
    expect(store.resolve(token)).toBeNull();
  });

  it("makes the tokens of an agent void", () => {
    const store = new TokenStore();
    store.issue("s-1", "/root/child");
    store.issue("s-1", "/root/child");
    store.issue("s-1", "/root");
    expect(store.revokeAgent("/root/child")).toBe(2);
    expect(store.size).toBe(1);
  });
});
