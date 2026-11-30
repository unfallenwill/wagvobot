/**
 * The verification command of a task (design S-4, FR-E-1).
 *
 * The command runs in the clean copy, after the turn, and uses only tools the
 * machine already has (A-34). Its output is capped, because an agent may make
 * a failing command print without end. On the time box the whole process
 * group is killed, so no child of the verification outlives the run.
 *
 * @file The verification command of an evaluation run.
 */
import { spawn } from "node:child_process";
import type { Clock, TimerHandle } from "../runtime/ports/clock.js";

/** How many characters of the output are kept, per stream. */
export const OUTPUT_LIMIT_CHARS = 64 * 1024;

/**
 * What the verification command did.
 */
export interface VerifyResult {
  /** The program that ran. */
  readonly command: string;
  /** The arguments of the program. */
  readonly args: readonly string[];
  /** When the command started. */
  readonly startedAt: string;
  /** When the command ended. */
  readonly endedAt: string;
  /** How long the command took, in milliseconds. */
  readonly durationMs: number;
  /** The exit code, or null when the process did not exit by itself. */
  readonly exitCode: number | null;
  /** The signal that ended the process, when one did. */
  readonly signal: NodeJS.Signals | null;
  /** Whether the time box ended the command. */
  readonly timedOut: boolean;
  /** The standard output, capped. */
  readonly stdout: string;
  /** The standard error, capped. */
  readonly stderr: string;
  /** Whether the command passed: it exited 0 within the time box. */
  readonly passed: boolean;
}

/**
 * How the verification command is run.
 */
export interface VerifyOptions {
  /** The program to run. */
  readonly command: string;
  /** The arguments of the program. */
  readonly args: readonly string[];
  /** The directory the command runs in. */
  readonly cwd: string;
  /**
   * The environment the command runs with.
   *
   * The caller builds it, so that the verification never reaches the
   * environment of the process that runs the evaluation (design section 6).
   */
  readonly env: NodeJS.ProcessEnv;
  /** How long the command may take, in milliseconds. */
  readonly timeoutMs: number;
  /** The clock the timestamps and the time box come from. */
  readonly clock: Clock;
}

/**
 * Keeps the stream under the output limit.
 *
 * The cut keeps the beginning, which is where a test runner names the failing
 * files, and says how much was dropped.
 *
 * @param text - The text read so far.
 * @returns The text, capped.
 */
function cap(text: string): string {
  if (text.length <= OUTPUT_LIMIT_CHARS) return text;
  return `${text.slice(0, OUTPUT_LIMIT_CHARS)}\n[truncated]`;
}

/**
 * Runs the verification command of one task.
 *
 * @param options - The command, the directory, the time box and the clock.
 * @returns What the command did.
 */
export function runVerification(options: VerifyOptions): Promise<VerifyResult> {
  const startedAt = options.clock.timestamp();
  const startedMs = options.clock.now();
  return new Promise((resolve) => {
    const child = spawn(options.command, [...options.args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let timer: TimerHandle | undefined;
    const finish = (
      exitCode: number | null,
      signal: NodeJS.Signals | null,
    ): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) options.clock.cancel(timer);
      resolve({
        command: options.command,
        args: options.args,
        startedAt,
        endedAt: options.clock.timestamp(),
        durationMs: options.clock.now() - startedMs,
        exitCode,
        signal,
        timedOut,
        stdout,
        stderr,
        passed: exitCode === 0 && !timedOut,
      });
    };
    timer = options.clock.schedule(() => {
      timedOut = true;
      if (typeof child.pid === "number") {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }
    }, options.timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = cap(stdout + chunk.toString("utf-8"));
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = cap(stderr + chunk.toString("utf-8"));
    });
    child.once("error", (error: Error) => {
      stderr = cap(`${stderr}\n${error.message}`.trim());
      finish(null, null);
    });
    child.once("close", (code, signal) => {
      finish(code, signal);
    });
  });
}
