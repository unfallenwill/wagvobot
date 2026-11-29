import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readAgentRecords } from "./agent-record.js";
import { recoverState } from "./recovery.js";
import { createRuntimeState } from "./state.js";
import { projectRoot } from "../config.js";

const directories: string[] = [];
const children: ChildProcess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * Starts the holder process and reads the id of its session.
 *
 * @param configDir - The configuration directory of the process.
 * @param workspace - The working directory of its session.
 * @returns The runner and the session id.
 */
async function startHolder(
  configDir: string,
  workspace: string,
): Promise<{ runner: ChildProcess; sessionId: string }> {
  const tsx = path.join(projectRoot(), "node_modules", ".bin", "tsx");
  const script = path.join(projectRoot(), "scripts", "hold-mail-session.ts");
  const runner = spawn(tsx, [script, configDir, workspace], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(runner);
  const sessionId = await new Promise<string>((resolve, reject) => {
    let output = "";
    const timer = setTimeout(
      () => reject(new Error("the runtime did not become ready")),
      20_000,
    );
    runner.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      const line = output.split("\n").find((entry) => entry.trim().length > 0);
      if (!line) return;
      clearTimeout(timer);
      resolve((JSON.parse(line) as { sessionId: string }).sessionId);
    });
    runner.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    runner.on("exit", (code) => {
      if (code === null) return;
      clearTimeout(timer);
      reject(new Error(`the runtime exited before it was ready: ${code}`));
    });
  });
  return { runner, sessionId };
}

describe("a daemon killed with SIGKILL (S-5, A-27)", () => {
  it("keeps the unread mail in the event log", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-kill-"));
    directories.push(directory);
    const configDir = path.join(directory, "config");
    const workspace = path.join(directory, "workspace");
    mkdirSync(workspace, { recursive: true });
    const { runner, sessionId } = await startHolder(configDir, workspace);

    // The kill leaves no chance to write the unread mail of a graceful stop.
    runner.kill("SIGKILL");
    await new Promise<void>((resolve) => runner.once("exit", () => resolve()));

    expect(
      readAgentRecords(path.join(configDir, "sessions", sessionId)).some(
        (record) => record.pid !== undefined,
      ),
    ).toBe(true);

    const state = createRuntimeState({ configDir });
    const report = recoverState(state);
    expect(report.restored).toBe(1);

    const session = state.sessions.get(sessionId);
    if (!session) throw new Error("the session was not restored");
    const mail = session.mailbox("/root").peek();
    expect(mail).toHaveLength(1);
    expect(mail[0]).toMatchObject({ kind: "message" });
    expect(mail[0]?.payload).toMatchObject({
      text: "survives the kill",
      from: "/root/child",
    });
    // The fold read the per-piece record; a graceful stop never ran.
    expect(
      session.log.readAll().some((event) => event.type === "mailbox.unread"),
    ).toBe(false);
    expect(report.killed).toBeGreaterThanOrEqual(1);
    expect(
      readAgentRecords(session.directory).every(
        (record) => record.pid === undefined,
      ),
    ).toBe(true);
  }, 30_000);
});
