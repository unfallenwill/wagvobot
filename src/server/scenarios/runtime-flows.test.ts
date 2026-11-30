import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  noRejectedSpawns,
  runtimeCollaborationUsed,
} from "../../eval/assertions.js";
import { runGit } from "../../runtime/git-environment.js";
import {
  Scenario,
  type ScenarioEvent,
  type ScenarioOptions,
} from "./harness.js";

const directories: string[] = [];
const scenarios: Scenario[] = [];

afterEach(async () => {
  for (const scenario of scenarios.splice(0)) {
    await scenario.close();
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * Starts a scenario in a fresh directory and opens its session.
 *
 * @param options - The parts of the scenario that differ.
 * @param workspace - The working directory to use, when it is not a fresh one.
 * @returns The scenario, with the session opened.
 */
async function start(
  options: Partial<ScenarioOptions> = {},
  workspace?: string,
): Promise<Scenario> {
  const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-flow-"));
  directories.push(directory);
  const chosen = workspace ?? path.join(directory, "workspace");
  if (!workspace) mkdirSync(chosen, { recursive: true });
  const scenario = await Scenario.start({
    configDir: path.join(directory, "config"),
    workspace: chosen,
    ...options,
  });
  scenarios.push(scenario);
  await scenario.open();
  return scenario;
}

/**
 * Builds a git repository with one commit.
 *
 * @param directory - The directory the repository lives in.
 * @returns The path of the repository.
 */
async function gitRepository(directory: string): Promise<string> {
  const workspace = path.join(directory, "workspace");
  mkdirSync(workspace, { recursive: true });
  await runGit(["init", "-q", "-b", "main", workspace]);
  await runGit(["-C", workspace, "config", "user.email", "probe@example.com"]);
  await runGit(["-C", workspace, "config", "user.name", "Probe"]);
  writeFileSync(path.join(workspace, "README.md"), "hello\n");
  await runGit(["-C", workspace, "add", "."]);
  await runGit(["-C", workspace, "commit", "-q", "-m", "first"]);
  return workspace;
}

/**
 * The number of events the log holds now.
 *
 * @param scenario - The scenario to look at.
 * @returns The event count.
 */
function mark(scenario: Scenario): number {
  return scenario.session.log.readAll().length;
}

/**
 * The events written since a mark.
 *
 * @param scenario - The scenario to look at.
 * @param at - The mark.
 * @returns The events after the mark, normalised.
 */
function since(scenario: Scenario, at: number): readonly ScenarioEvent[] {
  return scenario.events().slice(at);
}

/**
 * Waits until a turn of an agent has ended the given number of times.
 *
 * @param scenario - The scenario to watch.
 * @param agentPath - The agent to watch.
 * @param times - How many turns must have ended.
 */
async function waitForTurns(
  scenario: Scenario,
  agentPath: string,
  times: number,
): Promise<void> {
  await vi.waitFor(() => {
    const ended = scenario
      .types(agentPath)
      .filter((type) => type === "agent.turn_ended");
    expect(ended).toHaveLength(times);
  });
}

/**
 * Waits for a pending decision to be queued.
 *
 * @param scenario - The scenario to watch.
 * @returns The pending item.
 */
async function pendingDecision(scenario: Scenario) {
  await vi.waitFor(() => {
    expect(scenario.session.decisions.size).toBe(1);
  });
  const pending = scenario.session.decisions.list()[0];
  if (!pending) throw new Error("No decision was queued.");
  return pending;
}

describe("scenario 8: a question and its answer", () => {
  it("asks the user and passes the answer back", async () => {
    const scenario = await start();
    const at = mark(scenario);
    await scenario.hostCall("session_send", {
      session_id: scenario.session.id,
      target: "/root",
      text: "@question",
    });
    const pending = await pendingDecision(scenario);
    expect(pending.kind).toBe("question");
    expect(pending.title).toBe("Which cache should I use?");
    scenario.session.answerDecision(pending.id, {
      answer: { cache: "redis" },
    });
    await waitForTurns(scenario, "/root", 1);
    const sequence = since(scenario, at);
    expect(sequence.map((event) => event.type)).toEqual([
      "message.user",
      "mail.posted",
      "agent.status_changed",
      "agent.turn_started",
      "agent.prompt.sent",
      "agent.thought",
      "agent.message.delta",
      "agent.tool_call",
      "agent.tool_call",
      "agent.usage",
      "agent.other",
      "question.requested",
      "question.decided",
      "agent.message.delta",
      "agent.prompt.returned",
      "agent.status_changed",
      "agent.message",
      "agent.turn_ended",
    ]);
    const requested = sequence.find(
      (event) => event.type === "question.requested",
    );
    expect(requested?.agent).toBe("/root");
    expect(requested?.data.message).toBe("Which cache should I use?");
    const decided = sequence.find((event) => event.type === "question.decided");
    expect(decided?.data).toMatchObject({
      action: "accept",
      content: { cache: "redis" },
    });
    const message = sequence.find((event) => event.type === "agent.message");
    expect(message?.data.text).toContain("question => accept");
  });
});

describe("scenario 9: interrupting and closing", () => {
  it("interrupts the stalled turn of a child", async () => {
    const scenario = await start();
    await scenario.call("/root", "spawn_agent", {
      task_name: "child",
      message: "first",
    });
    await waitForTurns(scenario, "/root/child", 1);
    const at = mark(scenario);
    await scenario.hostCall("session_send", {
      session_id: scenario.session.id,
      target: "/root/child",
      text: "@stall",
    });
    await vi.waitFor(() => {
      expect(scenario.session.tree.get("/root/child")?.status).toBe("running");
    });
    const answer = await scenario.call("/root", "interrupt_agent", {
      target: "/root/child",
    });
    expect(answer.isError).toBe(false);
    expect(answer.structured).toEqual({ target: "/root/child" });
    await waitForTurns(scenario, "/root/child", 2);
    const ended = since(scenario, at).find(
      (event) => event.type === "agent.turn_ended",
    );
    expect(ended?.data).toMatchObject({
      status: "completed",
      reason: "cancelled",
    });
    expect(since(scenario, at).map((event) => event.type)).toContain(
      "agent.status_changed",
    );
  });

  it("closes every descendant when the session ends", async () => {
    const scenario = await start({ limits: { depth: 2 } });
    await scenario.call("/root", "spawn_agent", {
      task_name: "child",
      message: "first",
    });
    await waitForTurns(scenario, "/root/child", 1);
    await scenario.call("/root/child", "spawn_agent", {
      task_name: "grandchild",
      message: "second",
    });
    await waitForTurns(scenario, "/root/child/grandchild", 1);
    expect(scenario.session.handles.size).toBe(3);
    const answer = await scenario.hostCall("session_stop", {
      session_id: scenario.session.id,
    });
    expect(answer.isError).toBe(false);
    expect(answer.structured).toEqual({ sessionId: scenario.session.id });
    expect(scenario.session.handles.size).toBe(0);
    expect(scenario.session.metadata.state).toBe("ended");
    const paths = scenario.session.tree.list().map((node) => node.path);
    expect(paths).toEqual(["/root", "/root/child", "/root/child/grandchild"]);
  });
});

describe("scenario 10: a turn that times out and a process that crashes", () => {
  it("interrupts a turn that outlives its limit", async () => {
    const scenario = await start();
    await scenario.call("/root", "spawn_agent", {
      task_name: "child",
      message: "first",
    });
    await waitForTurns(scenario, "/root/child", 1);
    await scenario.hostCall("session_set_limits", {
      session_id: scenario.session.id,
      limits: { turnTimeoutMs: 50 },
    });
    const at = mark(scenario);
    await scenario.hostCall("session_send", {
      session_id: scenario.session.id,
      target: "/root/child",
      text: "@stall",
    });
    await waitForTurns(scenario, "/root/child", 2);
    const ended = since(scenario, at).find(
      (event) => event.type === "agent.turn_ended",
    );
    expect(ended?.data).toEqual({
      status: "interrupted",
      reason: "the turn outlived its limit",
    });
  });

  it("records a crash as crashed and says so on the runtime channel", async () => {
    const scenario = await start();
    await scenario.call("/root", "spawn_agent", {
      task_name: "child",
      message: "first",
    });
    await waitForTurns(scenario, "/root/child", 1);
    const at = mark(scenario);
    await scenario.hostCall("session_send", {
      session_id: scenario.session.id,
      target: "/root/child",
      text: "@crash",
    });
    await waitForTurns(scenario, "/root/child", 2);
    expect(scenario.session.tree.get("/root/child")?.status).toBe("crashed");
    const connections = scenario.driver.agents;
    expect(connections).toHaveLength(2);
    const crashed = connections[1]?.connection;
    if (!crashed) throw new Error("The scripted child is missing.");
    expect(crashed.exitInfo).toMatchObject({ code: 3, signal: null });
    expect(crashed.stderrTail).toBe("");
    await expect(crashed.exitSeen).resolves.toMatchObject({ code: 3 });
    const ended = since(scenario, at).find(
      (event) => event.type === "agent.turn_ended",
    );
    expect(ended?.data).toEqual({ status: "crashed", reason: null });
    const summary = since(scenario, at).find(
      (event) =>
        event.type === "board.post_created" &&
        typeof event.data.body === "string" &&
        event.data.body.includes("crashed"),
    );
    expect(summary?.data.body).toContain("it was not restarted automatically");
  });
});

describe("scenario 11: a budget pause and the resume after raising it", () => {
  it("pauses when the tokens are spent and resumes when they are raised", async () => {
    const scenario = await start({ limits: { maxTokens: 10 } });
    await scenario.hostCall("session_send", {
      session_id: scenario.session.id,
      target: "/root",
      text: "hello",
    });
    await vi.waitFor(() => {
      expect(scenario.session.metadata.state).toBe("paused");
    });
    const paused = scenario.session.metadata.paused;
    expect(paused?.reason).toBe("tokens");
    expect(scenario.types()).toContain("session.paused");
    const refused = await scenario.hostCall("session_send", {
      session_id: scenario.session.id,
      target: "/root",
      text: "again",
    });
    expect(refused.isError).toBe(true);
    expect(refused.structured.code).toBe("budget_exhausted");
    const refusedTool = await scenario.call("/root", "spawn_agent", {
      task_name: "paused",
      message: "no",
    });
    expect(refusedTool.isError).toBe(true);
    expect(refusedTool.structured.code).toBe("budget_exhausted");
    const returned = scenario
      .events()
      .find(
        (event) =>
          event.type === "runtime.tool_returned" &&
          event.data.tool === "spawn_agent",
      );
    expect(returned?.data).toMatchObject({
      isError: true,
      errorCode: "budget_exhausted",
    });
    const raised = await scenario.hostCall("session_set_limits", {
      session_id: scenario.session.id,
      limits: { maxTokens: 1000 },
    });
    expect(raised.isError).toBe(false);
    expect((raised.structured.limits as { maxTokens: number }).maxTokens).toBe(
      1000,
    );
    expect(scenario.session.metadata.state).toBe("idle");
    expect(scenario.types()).toContain("session.resumed");
    const at = mark(scenario);
    const sent = await scenario.hostCall("session_send", {
      session_id: scenario.session.id,
      target: "/root",
      text: "back to work",
    });
    expect(sent.isError).toBe(false);
    await waitForTurns(scenario, "/root", 2);
    expect(since(scenario, at).map((event) => event.type)).toContain(
      "agent.turn_ended",
    );
  });
});

describe("scenario 12: the message board", () => {
  it("creates, posts, replies, notifies a subscriber and a mention", async () => {
    const scenario = await start();
    await scenario.call("/root", "spawn_agent", {
      task_name: "child",
      message: "first",
    });
    await waitForTurns(scenario, "/root/child", 1);
    const at = mark(scenario);
    const channel = await scenario.call("/root", "board_create_channel", {
      name: "team",
    });
    expect(channel.isError).toBe(false);
    expect((channel.structured.channel as { name: string }).name).toBe("team");
    const post = await scenario.call("/root", "board_post", {
      text: "hello board",
      channel: "team",
    });
    expect(post.isError).toBe(false);
    const thread = (post.structured.post as { id: number; thread: number }).id;
    const reply = await scenario.call("/root/child", "board_post", {
      text: "a reply",
      thread_id: thread,
    });
    expect(reply.isError).toBe(false);
    expect((reply.structured.post as { thread: number }).thread).toBe(thread);
    const subscribed = await scenario.call("/root/child", "board_subscribe", {
      channel: "team",
    });
    expect(subscribed.isError).toBe(false);
    const subscribedThread = await scenario.call(
      "/root/child",
      "board_subscribe",
      { thread_id: thread },
    );
    expect(subscribedThread.isError).toBe(false);
    const second = await scenario.call("/root", "board_post", {
      text: "a second thread",
      channel: "team",
    });
    expect(second.isError).toBe(false);
    expect(second.structured.notified).toContain("/root/child");
    const mentioned = await scenario.call("/root", "board_post", {
      text: "for the child",
      channel: "team",
      mentions: ["/root/child"],
    });
    expect(mentioned.isError).toBe(false);
    expect(mentioned.structured.notified).toContain("/root/child");
    const boardMail = scenario.session
      .mailbox("/root/child")
      .peek()
      .filter((item) => item.kind === "board");
    expect(boardMail).toHaveLength(2);
    expect(boardMail[0]?.wakes).toBe(false);
    const boardEvents = since(scenario, at).filter(
      (event) =>
        event.type === "board.channel_created" ||
        (event.type === "board.post_created" && event.data.channel === "team"),
    );
    expect(boardEvents.map((event) => [event.type, event.data.author])).toEqual(
      [
        ["board.channel_created", undefined],
        ["board.post_created", "/root"],
        ["board.post_created", "/root/child"],
        ["board.post_created", "/root"],
        ["board.post_created", "/root"],
      ],
    );
    const unsubscribedChannel = await scenario.call(
      "/root/child",
      "board_unsubscribe",
      { channel: "team" },
    );
    expect(unsubscribedChannel.isError).toBe(false);
    const unsubscribedThread = await scenario.call(
      "/root/child",
      "board_unsubscribe",
      { thread_id: thread },
    );
    expect(unsubscribedThread.isError).toBe(false);
    const noSubscription = await scenario.call(
      "/root/ghost",
      "board_unsubscribe",
      { channel: "team" },
    );
    expect(noSubscription.isError).toBe(false);
    const subscriptions = since(scenario, at).filter(
      (event) =>
        event.type === "board.subscribed" ||
        event.type === "board.unsubscribed",
    );
    expect(subscriptions.map((event) => [event.type, event.data])).toEqual([
      ["board.subscribed", { channel: "team" }],
      ["board.subscribed", { thread }],
      ["board.unsubscribed", { channel: "team" }],
      ["board.unsubscribed", { thread }],
    ]);
  });
});

describe("scenario 13: the worktrees", () => {
  it("spawns, hands over, keeps and discards a worktree", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-flow-"));
    directories.push(directory);
    const workspace = await gitRepository(directory);
    const scenario = await start({}, workspace);
    const at = mark(scenario);
    const spawned = await scenario.call("/root", "spawn_agent", {
      task_name: "task",
      message: "work\n@delay 200",
      worktree: true,
    });
    expect(spawned.isError).toBe(false);
    const node = scenario.session.tree.get("/root/task");
    const worktree = node?.worktree;
    expect(worktree?.branch).toContain("wagvobot/");
    if (!worktree) throw new Error("The worktree was not created.");
    writeFileSync(path.join(worktree.path, "added.txt"), "hello\n");
    await waitForTurns(scenario, "/root/task", 1);
    let handoff: ScenarioEvent | undefined;
    await vi.waitFor(() => {
      handoff = since(scenario, at).find(
        (event) => event.type === "agent.worktree_handoff",
      );
      expect(handoff).toBeDefined();
    });
    expect(handoff?.data).toMatchObject({
      branch: worktree.branch.replace(scenario.session.id, "<session>"),
      files: ["added.txt"],
    });
    const kept = await scenario.hostCall("agent_worktree", {
      session_id: scenario.session.id,
      path: "/root/task",
      action: "keep",
    });
    expect(kept.isError).toBe(false);
    expect(kept.structured).toEqual({ path: "/root/task", discarded: false });
    const discarded = await scenario.hostCall("agent_worktree", {
      session_id: scenario.session.id,
      path: "/root/task",
      action: "discard",
    });
    expect(discarded.isError).toBe(false);
    expect(discarded.structured).toMatchObject({
      path: "/root/task",
      discarded: true,
      removed: true,
    });
    const types = since(scenario, at).map((event) => event.type);
    expect(types).toContain("agent.worktree_changed");
    expect(types).toContain("agent.worktree_handoff");
    // The assertions the evaluation report uses pin the shared properties
    // behind the successful spawn (A-37).
    const events = scenario.session.log.readAll();
    expect(noRejectedSpawns(events)).toMatchObject({ passed: true });
    expect(runtimeCollaborationUsed(events)).toMatchObject({ passed: true });
  });
});

describe("scenario 14: a daemon stop and start", () => {
  it("keeps the tree, the usage and the unread mail", async () => {
    const scenario = await start();
    await scenario.hostCall("session_send", {
      session_id: scenario.session.id,
      target: "/root",
      text: "work",
    });
    await waitForTurns(scenario, "/root", 1);
    await scenario.call("/root", "spawn_agent", {
      task_name: "child",
      message: "more work",
    });
    await waitForTurns(scenario, "/root/child", 1);
    // The idle root is woken by the turn-ended notice and the wake delivers
    // it (FR-K-10.1); the unread mail pinned across the restart is a
    // non-waking message, which no wake takes (FR-K-10.5).
    const note = await scenario.call("/root", "send_message", {
      target: "/root/child",
      message: "a note",
    });
    expect(note.isError).toBe(false);
    await vi.waitFor(() => {
      expect(
        scenario.session
          .mailbox("/root/child")
          .peek()
          .map((item) => item.kind),
      ).toEqual(["message"]);
    });
    const before = scenario.session.usageReport();
    expect(before.tokens).toBeGreaterThan(0);
    const at = mark(scenario);
    const report = await scenario.restart();
    expect(report.restored).toBe(1);
    expect(report.restoredMail).toBeGreaterThanOrEqual(1);
    const recovered = scenario.session;
    const paths = recovered.tree.list().map((node) => node.path);
    expect(paths).toEqual(["/root", "/root/child"]);
    expect(recovered.tree.get("/root")?.status).toBe("interrupted");
    expect(recovered.tree.get("/root/child")?.status).toBe("interrupted");
    const after = recovered.usageReport();
    expect(after.tokens).toBe(before.tokens);
    expect(after.cost).toBeCloseTo(before.cost);
    const mail = recovered.mailbox("/root/child").peek();
    expect(mail.map((item) => item.kind)).toContain("message");
    const types = since(scenario, at).map((event) => event.type);
    expect(types).toContain("daemon.stopped");
    expect(types).toContain("daemon.started");
  });
});
