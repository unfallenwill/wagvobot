import { rmSync } from "node:fs";
import os from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { AcpConnection } from "./connection.js";
import { FakeAgent } from "../testing/fake-agent.js";
import { PassThrough, Readable, Writable } from "node:stream";
import { ndJsonStream } from "@agentclientprotocol/sdk";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * A connection to the scripted agent.
 *
 * @param mode - The mode of the scripted agent.
 * @returns The connection and the id of its session.
 */
async function connectToFakeAgent(
  mode: string,
): Promise<{ connection: AcpConnection; sessionId: string }> {
  const toAgent = new PassThrough();
  const toClient = new PassThrough();
  const fake = new FakeAgent({ mode });
  fake
    .createApp()
    .connect(
      ndJsonStream(
        Writable.toWeb(toClient) as WritableStream<Uint8Array>,
        Readable.toWeb(toAgent) as ReadableStream<Uint8Array>,
      ),
    );
  const connection = new AcpConnection(
    {
      output: Writable.toWeb(toAgent) as WritableStream<Uint8Array>,
      input: Readable.toWeb(toClient) as ReadableStream<Uint8Array>,
    },
    { command: ["fake-agent"], cwd: os.tmpdir(), requestTimeoutMs: 5000 },
  );
  await connection.initialize();
  const session = await connection.newSession({
    cwd: os.tmpdir(),
    mcpServers: [],
  });
  return { connection, sessionId: session.sessionId };
}

describe("the ask-before-executing mode of a launch environment", () => {
  it("confirms the mode the agent started with", async () => {
    const { connection, sessionId } = await connectToFakeAgent("");
    const outcome = await connection.applyAskFirst(
      sessionId,
      { source: "launch_env", modeId: "default", variable: "X" },
      1000,
    );
    expect(outcome.applied).toBe(true);
    expect(outcome.verified).toBe(true);
  });

  it("reports a mode the agent is not in", async () => {
    const { connection, sessionId } = await connectToFakeAgent("");
    const outcome = await connection.applyAskFirst(
      sessionId,
      { source: "launch_env", modeId: "workspace-write", variable: "X" },
      200,
    );
    expect(outcome.applied).toBe(true);
    expect(outcome.verified).toBe(false);
    expect(outcome.reason).toContain("workspace-write");
  });
});
