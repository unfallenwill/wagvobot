import { describe, expect, it } from "vitest";
import { runAgentBridge } from "./agent-bridge.js";

describe("the bridge with nothing to talk to", () => {
  it("fails when the endpoint is not a URL", async () => {
    await expect(
      runAgentBridge({ endpoint: "", token: "t" }),
    ).rejects.toThrow();
  });
});
