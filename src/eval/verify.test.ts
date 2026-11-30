import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { whitelistedAgentEnvironment } from "../runtime/acp/agent-env.js";
import type { Clock } from "../runtime/ports/clock.js";
import { systemClock } from "../runtime/port-defaults/index.js";
import { OUTPUT_LIMIT_CHARS, runVerification } from "./verify.js";

describe("the verification command", () => {
  let cwd: string;

  beforeEach(() => {
    cwd = mkdtempSync(path.join(os.tmpdir(), "wagvobot-verify-"));
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
    delete process.env.WAGVOBOT_EVAL_SENTINEL;
  });

  /**
   * Runs node with one script.
   *
   * @param script - The script to run.
   * @param timeoutMs - How long the command may take.
   * @returns What the command did.
   */
  function runNode(script: string, timeoutMs = 10_000) {
    return runVerification({
      command: process.execPath,
      args: ["-e", script],
      cwd,
      env: whitelistedAgentEnvironment(process.env),
      timeoutMs,
      clock: systemClock,
    });
  }

  it("passes when the command exits zero", async () => {
    const result = await runNode("process.exit(0)");
    expect(result.passed).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.signal).toBeNull();
    expect(result.timedOut).toBe(false);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(result.startedAt).not.toBe(result.endedAt);
  });

  it("fails when the command exits nonzero", async () => {
    const result = await runNode("process.exit(3)");
    expect(result.passed).toBe(false);
    expect(result.exitCode).toBe(3);
  });

  it("keeps the output of the command", async () => {
    const result = await runNode("console.log('out'); console.error('err')");
    expect(result.stdout).toBe("out\n");
    expect(result.stderr).toBe("err\n");
  });

  it("caps the output", async () => {
    const result = await runNode(
      `process.stdout.write('x'.repeat(${OUTPUT_LIMIT_CHARS + 10}))`,
    );
    expect(result.stdout.endsWith("\n[truncated]")).toBe(true);
    expect(result.stdout.length).toBeLessThan(OUTPUT_LIMIT_CHARS + 32);
  });

  it("kills the command when the time box closes", async () => {
    const result = await runNode("setTimeout(() => {}, 30_000)", 200);
    expect(result.timedOut).toBe(true);
    expect(result.passed).toBe(false);
    expect(result.signal).not.toBeNull();
  });

  it("kills the child directly when killing its process group fails", async () => {
    const realKill = process.kill.bind(process);
    const kill = vi
      .spyOn(process, "kill")
      .mockImplementation((pid: number, signal?: string | number) => {
        if (pid < 0) throw new Error("no such process group");
        return realKill(pid, signal);
      });
    try {
      const result = await runNode("setTimeout(() => {}, 30_000)", 200);
      expect(result.timedOut).toBe(true);
      expect(result.passed).toBe(false);
      expect(result.signal).toBe("SIGKILL");
      expect(
        kill.mock.calls.some(
          ([pid, signal]) =>
            typeof pid === "number" && pid < 0 && signal === "SIGKILL",
        ),
      ).toBe(true);
    } finally {
      kill.mockRestore();
    }
  });

  it("settles when the time box closes before the process starts", async () => {
    const cancelled: unknown[] = [];
    const clock: Clock = {
      now: () => Date.now(),
      timestamp: () => new Date().toISOString(),
      schedule: (callback: () => void) => {
        callback();
        return { id: "immediate" };
      },
      cancel: (handle) => {
        cancelled.push(handle.id);
      },
    };
    const result = await runVerification({
      command: path.join(cwd, "no-such-command"),
      args: [],
      cwd,
      env: {},
      timeoutMs: 0,
      clock,
    });
    expect(result.timedOut).toBe(true);
    expect(result.passed).toBe(false);
    expect(result.exitCode).toBeNull();
    expect(cancelled).toEqual(["immediate"]);
  });

  it("does not hand the user's environment to the command", async () => {
    process.env.WAGVOBOT_EVAL_SENTINEL = "secret-value";
    const result = await runVerification({
      command: process.execPath,
      args: ["-e", "console.log(JSON.stringify(process.env))"],
      cwd,
      env: whitelistedAgentEnvironment(process.env),
      timeoutMs: 10_000,
      clock: systemClock,
    });
    // The variable was set, so its absence below is the whitelist at work.
    expect(process.env.WAGVOBOT_EVAL_SENTINEL).toBe("secret-value");
    expect(result.stdout).toContain('"PATH"');
    expect(result.stdout).not.toContain("secret-value");
    expect(result.stdout).not.toContain("WAGVOBOT_EVAL_SENTINEL");
    expect(result.stderr).not.toContain("secret-value");
  });

  it("reports a command that cannot be started", async () => {
    const result = await runVerification({
      command: path.join(cwd, "no-such-command"),
      args: [],
      cwd,
      env: {},
      timeoutMs: 1000,
      clock: systemClock,
    });
    // A failed spawn emits `error` and then `close`; `close` arrives in the
    // close-callbacks phase, after a turn of the loop. Wait a timer turn so
    // the second settle always goes through the same guard.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(result.passed).toBe(false);
    expect(result.exitCode).toBeNull();
    expect(result.stderr.length).toBeGreaterThan(0);
  });
});
