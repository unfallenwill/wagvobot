import { describe, expect, it } from "vitest";
import { verifyEvidence } from "./evidence.js";
import type { VerifyResult } from "./verify.js";

/**
 * A passing verification result.
 *
 * @returns The result with the test defaults.
 */
function result(): VerifyResult {
  return {
    command: "node",
    args: ["verify.mjs"],
    startedAt: "2026-01-01T00:00:00.000Z",
    endedAt: "2026-01-01T00:00:01.000Z",
    durationMs: 1000,
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: "ok",
    stderr: "",
    passed: true,
  };
}

describe("the verification evidence", () => {
  it("carries the restored paths into the report", () => {
    expect(verifyEvidence(result(), ["test/"])).toMatchObject({
      passed: true,
      restored: ["test/"],
    });
  });

  it("records an empty restored list when nothing was restored", () => {
    expect(verifyEvidence(result())?.restored).toEqual([]);
  });

  it("keeps the restored list on a skipped verification", () => {
    expect(verifyEvidence(null, ["verify.mjs"])).toEqual({
      passed: false,
      timedOut: false,
      exitCode: null,
      skipped: true,
      reason: "the run was interrupted",
      restored: ["verify.mjs"],
    });
  });
});
