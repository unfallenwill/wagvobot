/**
 * The driver seams of the evaluation runner (design S-4).
 *
 * The Codex driver is the one real driver, and it carries the setting that
 * switches the agent's own multi-agent feature off (D-40). The test pins that
 * setting to the evaluation driver only: the daily adapter and the test seams
 * keep their launch environment.
 *
 * @file The tests of the evaluation drivers.
 */
import { describe, expect, it } from "vitest";
import { codexAdapter } from "../runtime/acp/adapters/codex.js";
import { driverNamed } from "./drivers.js";

/**
 * The environment of the daily Codex adapter, spelled out in full.
 *
 * The evaluation driver derives from that adapter, so a change here that the
 * evaluation driver silently inherits should fail a test.
 */
const DAILY_CODEX_ENV = { INITIAL_AGENT_MODE: "workspace-write" };

describe("the Codex driver of an evaluation run", () => {
  it("switches the agent's own multi-agent feature off", async () => {
    const driver = await driverNamed("codex");
    expect(driver.kind).toBe("codex");
    expect(driver.builtinMultiAgent).toEqual({
      disabled: true,
      mechanism: "CODEX_CONFIG",
      features: { multi_agent: false, multi_agent_v2: false },
    });
    const config = JSON.parse(
      driver.adapter?.launch.env?.CODEX_CONFIG ?? "",
    ) as unknown;
    expect(config).toEqual({
      features: { multi_agent: false, multi_agent_v2: false },
    });
    expect(driver.adapter?.launch.argv).toEqual(codexAdapter.launch.argv);
    expect(driver.adapter?.askFirst).toEqual(codexAdapter.askFirst);
  });

  it("leaves the daily Codex adapter without the evaluation setting", () => {
    expect(codexAdapter.launch.env).toEqual(DAILY_CODEX_ENV);
    expect(codexAdapter.launch.env?.CODEX_CONFIG).toBeUndefined();
  });

  it("leaves the test-seam drivers without a built-in multi-agent setting", async () => {
    for (const name of ["scripted", "fake-agent"]) {
      const driver = await driverNamed(name);
      expect(driver.builtinMultiAgent).toBeUndefined();
      expect(driver.adapter?.launch.env?.CODEX_CONFIG).toBeUndefined();
    }
  });

  it("rejects a driver it does not know", async () => {
    await expect(driverNamed("nope")).rejects.toThrow(/Unknown eval driver/);
  });
});
