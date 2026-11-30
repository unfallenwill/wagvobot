import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  noBuiltinSubagentsStarted,
  noHardGuardHits,
  noRejectedSpawns,
  noToolErrors,
  runtimeCollaborationUsed,
} from "../../eval/assertions.js";
import type { MailItem } from "../../runtime/mailbox.js";
import { DEFAULT_WAKE_UP } from "../../runtime/profile.js";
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
 * @returns The scenario, with the session opened.
 */
async function start(
  options: Partial<ScenarioOptions> = {},
): Promise<Scenario> {
  const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-flow-"));
  directories.push(directory);
  const workspace = path.join(directory, "workspace");
  mkdirSync(workspace, { recursive: true });
  const scenario = await Scenario.start({
    configDir: path.join(directory, "config"),
    workspace,
    ...options,
  });
  scenarios.push(scenario);
  await scenario.open();
  return scenario;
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
 * Waits until a kind of mail is in the mailbox of an agent.
 *
 * @param scenario - The scenario to watch.
 * @param agentPath - The agent whose mailbox is read.
 * @param kind - The kind of mail to wait for.
 * @returns The piece of mail.
 */
async function waitForMail(
  scenario: Scenario,
  agentPath: string,
  kind: MailItem["kind"],
): Promise<MailItem> {
  let found: MailItem | undefined;
  await vi.waitFor(() => {
    found = scenario.session
      .mailbox(agentPath)
      .peek()
      .find((item) => item.kind === kind);
    expect(found).toBeDefined();
  });
  if (!found) throw new Error(`No ${kind} mail arrived.`);
  return found;
}

/**
 * Waits until an agent is in a state.
 *
 * @param scenario - The scenario to watch.
 * @param agentPath - The agent to watch.
 * @param status - The state to wait for.
 */
async function waitForStatus(
  scenario: Scenario,
  agentPath: string,
  status: string,
): Promise<void> {
  await vi.waitFor(() => {
    expect(scenario.session.tree.get(agentPath)?.status).toBe(status);
  });
}

describe("scenario 3: spawning a child", () => {
  it("spawns one and runs its first turn", async () => {
    const scenario = await start();
    const at = mark(scenario);
    const answer = await scenario.call("/root", "spawn_agent", {
      task_name: "child",
      message: "do the thing",
    });
    expect(answer.isError).toBe(false);
    expect(answer.structured).toEqual({
      path: "/root/child",
      status: "running",
    });
    await waitForTurns(scenario, "/root/child", 1);
    // The idle root is woken by the turn-ended notice (FR-K-10.1), so the
    // notice is delivered into the root's woken turn instead of staying in
    // the mailbox.
    await waitForTurns(scenario, "/root", 1);
    expect(scenario.session.tree.get("/root/child")?.status).toBe("completed");
    expect(since(scenario, at).map((event) => event.type)).toEqual([
      "runtime.tool_called",
      "agent.spawned",
      "board.post_created",
      "agent.started",
      "agent.ask_first_applied",
      "agent.status_changed",
      "agent.turn_started",
      "agent.prompt.sent",
      "agent.status_changed",
      "runtime.tool_returned",
      "agent.thought",
      "agent.message.delta",
      "agent.tool_call",
      "agent.tool_call",
      "agent.usage",
      "agent.other",
      "agent.message.delta",
      "agent.prompt.returned",
      "agent.status_changed",
      "agent.message",
      "agent.turn_ended",
      "mail.posted",
      "mail.woken",
      "mail.delivered",
      "agent.status_changed",
      "agent.turn_started",
      "agent.prompt.sent",
      "agent.thought",
      "agent.message.delta",
      "agent.tool_call",
      "agent.tool_call",
      "agent.usage",
      "agent.other",
      "agent.message.delta",
      "agent.prompt.returned",
      "agent.status_changed",
      "agent.message",
      "agent.turn_ended",
    ]);
    const answer2 = await scenario.call("/root", "list_agents");
    expect(answer2.structured.agents).toEqual([
      { path: "/root", status: "completed", depth: 0, worktree: false },
      { path: "/root/child", status: "completed", depth: 1, worktree: false },
    ]);
    // The assertions the evaluation report uses pin the shared properties
    // behind these checks (A-37).
    const events = scenario.session.log.readAll();
    expect(noRejectedSpawns(events)).toMatchObject({ passed: true });
    expect(noToolErrors(events)).toMatchObject({ passed: true });
    expect(noBuiltinSubagentsStarted(events)).toMatchObject({ passed: true });
    expect(runtimeCollaborationUsed(events)).toMatchObject({ passed: true });
  });

  it("refuses at the depth limit", async () => {
    const scenario = await start();
    await scenario.clientFor("/root");
    await scenario.hostCall("session_set_limits", {
      session_id: scenario.session.id,
      limits: { depth: 0 },
    });
    const at = mark(scenario);
    const answer = await scenario.call("/root", "spawn_agent", {
      task_name: "deep",
      message: "too deep",
    });
    expect(answer.isError).toBe(true);
    expect(answer.text).toContain("depth limit of 0");
    const events = since(scenario, at);
    expect(events.map((event) => event.type)).toEqual([
      "runtime.tool_called",
      "runtime.tool_returned",
    ]);
    expect(events.some((event) => event.type === "agent.spawned")).toBe(false);
  });

  it("refuses when every concurrency slot is taken", async () => {
    const scenario = await start();
    await scenario.clientFor("/root");
    await scenario.hostCall("session_set_limits", {
      session_id: scenario.session.id,
      limits: { concurrency: 1 },
    });
    const at = mark(scenario);
    await scenario.hostCall("session_send", {
      session_id: scenario.session.id,
      target: "/root",
      text: "busy\n@delay 200",
    });
    const answer = await scenario.call("/root", "spawn_agent", {
      task_name: "queued",
      message: "wait",
    });
    expect(answer.isError).toBe(true);
    expect(answer.text).toContain("concurrency slots are taken");
    expect(
      since(scenario, at).filter((event) => event.type === "agent.spawned"),
    ).toHaveLength(0);
    await waitForTurns(scenario, "/root", 1);
  });

  it("refuses at the living-agent limit", async () => {
    const scenario = await start({ limits: { livingAgents: 1 } });
    await scenario.clientFor("/root");
    const answer = await scenario.call("/root", "spawn_agent", {
      task_name: "crowded",
      message: "no room",
    });
    expect(answer.isError).toBe(true);
    expect(answer.text).toContain("may keep 1 agents alive");
  });

  it("refuses an unknown caller with no agent in the tree", async () => {
    const scenario = await start({ limits: { depth: 2 } });
    const answer = await scenario.call("/root/ghost", "spawn_agent", {
      task_name: "child",
      message: "from nowhere",
    });
    expect(answer.isError).toBe(true);
    expect(answer.text).toContain("There is no agent at /root/ghost");
  });

  it("refuses a worktree that cannot be made", async () => {
    const scenario = await start();
    const at = mark(scenario);
    const answer = await scenario.call("/root", "spawn_agent", {
      task_name: "isolated",
      message: "work in a tree",
      worktree: true,
    });
    expect(answer.isError).toBe(true);
    expect(answer.text).toContain("worktree could not be created");
    expect(scenario.session.tree.get("/root/isolated")?.status).toBe("errored");
    expect(since(scenario, at).map((event) => event.type)).toContain(
      "agent.status_changed",
    );
  });

  it("refuses a start the agent does not complete", async () => {
    const scenario = await start({ driver: { modes: ["", "auth"] } });
    const at = mark(scenario);
    const answer = await scenario.call("/root", "spawn_agent", {
      task_name: "refused",
      message: "start",
    });
    expect(answer.isError).toBe(true);
    expect(answer.text).toContain("not signed in");
    expect(scenario.session.tree.get("/root/refused")?.status).toBe("errored");
    expect(since(scenario, at).map((event) => event.type)).toEqual([
      "runtime.tool_called",
      "agent.spawned",
      "board.post_created",
      "agent.started",
      "agent.status_changed",
      "runtime.tool_returned",
    ]);
  });
});

describe("scenario 4: a child turn ending while the parent is busy and idle", () => {
  /**
   * The turn-ended notice posted to the root since a mark.
   *
   * @param scenario - The scenario to read.
   * @param at - The mark.
   * @returns The event, or undefined when there is none.
   */
  function notice(scenario: Scenario, at: number): ScenarioEvent | undefined {
    return since(scenario, at).find(
      (event) =>
        event.type === "mail.posted" && event.data.kind === "turn_ended",
    );
  }

  /**
   * The first input of the child since a mark.
   *
   * @param scenario - The scenario to read.
   * @param at - The mark.
   * @returns The event, or undefined when there is none.
   */
  function childPrompt(
    scenario: Scenario,
    at: number,
  ): ScenarioEvent | undefined {
    return since(scenario, at).find(
      (event) =>
        event.type === "agent.prompt.sent" && event.agent === "/root/child",
    );
  }

  /**
   * Asserts the wake the notice produced (FR-K-10.1, FR-K-10.2).
   *
   * @param scenario - The scenario to read.
   * @param at - The mark.
   * @param lastMessage - The message the child's turn ended with.
   */
  function expectWoken(
    scenario: Scenario,
    at: number,
    lastMessage: string,
  ): void {
    const events = since(scenario, at);
    const raw = scenario.session.log.readAll();
    const mail = raw.find(
      (event) =>
        event.type === "mail.posted" &&
        event.data.kind === "turn_ended" &&
        event.agent === "/root",
    );
    const woken = raw.find(
      (event) => event.type === "mail.woken" && event.agent === "/root",
    );
    expect(woken?.data).toMatchObject({
      recipient: "/root",
      kind: "turn_ended",
      reason: "child_turn_ended",
      cause: mail?.seq,
    });
    const delivered = events.find(
      (event) => event.type === "mail.delivered" && event.agent === "/root",
    );
    expect(delivered?.data).toMatchObject({
      recipient: "/root",
      mail: [expect.objectContaining({ kind: "turn_ended" })],
    });
    expect(
      events.find(
        (event) =>
          event.type === "agent.turn_started" &&
          event.agent === "/root" &&
          event.data.reason === "mail_woken",
      ),
    ).toBeDefined();
    const prompt = events.find(
      (event) =>
        event.type === "agent.prompt.sent" &&
        event.agent === "/root" &&
        event.data.reason === "mail_woken",
    );
    const text = String(prompt?.data.text);
    expect(text).toContain(DEFAULT_WAKE_UP);
    expect(text).toContain("Wake reason: child_turn_ended");
    expect(text).toContain("/root/child");
    expect(text).toContain("completed");
    expect(text).toContain(`Last message: ${lastMessage}`);
  }

  it("queues the notice while the parent is busy and wakes it at the turn end", async () => {
    const scenario = await start();
    await scenario.clientFor("/root");
    await scenario.hostCall("session_send", {
      session_id: scenario.session.id,
      target: "/root",
      text: "parent is busy\n@delay 400",
    });
    await waitForStatus(scenario, "/root", "running");
    const at = mark(scenario);
    const answer = await scenario.call("/root", "spawn_agent", {
      task_name: "child",
      message: "child is quick\n@delay 50",
    });
    expect(answer.isError).toBe(false);
    await waitForTurns(scenario, "/root/child", 1);
    expect(scenario.session.tree.get("/root")?.status).toBe("running");
    const queued = await waitForMail(scenario, "/root", "turn_ended");
    expect(queued).toMatchObject({ atBoundary: true, wakes: false });
    expect(notice(scenario, at)?.data).toMatchObject({
      recipient: "/root",
      kind: "turn_ended",
      atBoundary: true,
      wakes: false,
      reason: "child_turn_ended",
    });
    expect(childPrompt(scenario, at)?.data).toMatchObject({
      text: "child is quick\n@delay 50",
      reason: "spawn_task",
    });
    // The busy parent is woken after its current turn ends (FR-K-10.1).
    await waitForTurns(scenario, "/root", 2);
    expectWoken(scenario, at, "Working on: child is quickImplemented.\n");
  });

  it("wakes an idle parent at once when the notice arrives", async () => {
    const scenario = await start();
    const at = mark(scenario);
    await scenario.call("/root", "spawn_agent", {
      task_name: "child",
      message: "child is quick",
    });
    await waitForTurns(scenario, "/root/child", 1);
    // The idle root is woken as soon as the turn-ended notice arrives
    // (FR-K-10.1), and the notice is delivered into the woken turn.
    await waitForTurns(scenario, "/root", 1);
    expect(notice(scenario, at)?.data).toMatchObject({
      recipient: "/root",
      kind: "turn_ended",
      atBoundary: false,
      wakes: true,
      reason: "child_turn_ended",
    });
    expectWoken(scenario, at, "Working on: child is quickImplemented.\n");
    expect(scenario.session.mailbox("/root").peek()).toHaveLength(0);
    expect(childPrompt(scenario, at)?.data).toMatchObject({
      text: "child is quick",
      reason: "spawn_task",
    });
  });
});

describe("scenario 5: followup_task and send_message", () => {
  it("starts an idle target at once", async () => {
    const scenario = await start();
    await scenario.call("/root", "spawn_agent", {
      task_name: "child",
      message: "first",
    });
    await waitForTurns(scenario, "/root/child", 1);
    const at = mark(scenario);
    const answer = await scenario.call("/root", "followup_task", {
      target: "/root/child",
      message: "second",
    });
    expect(answer.isError).toBe(false);
    expect(answer.structured).toEqual({ target: "/root/child", queued: false });
    await waitForTurns(scenario, "/root/child", 2);
    const events = since(scenario, at);
    expect(events.map((event) => event.type)).toContain("agent.message");
    const sent = events.find((event) => event.type === "message.sent");
    expect(sent?.data).toMatchObject({
      from: "/root",
      to: "/root/child",
      text: "second",
      via: "followup_task",
    });
    const prompt = events.find(
      (event) =>
        event.type === "agent.prompt.sent" && event.agent === "/root/child",
    );
    expect(prompt?.data).toMatchObject({
      text: "second",
      reason: "followup_task",
    });
    const started = events.find(
      (event) =>
        event.type === "agent.turn_started" && event.agent === "/root/child",
    );
    expect(started?.data).toMatchObject({ reason: "followup_task" });
    const posted = events.find(
      (event) => event.type === "mail.posted" && event.data.kind === "task",
    );
    expect(posted?.data).toMatchObject({
      recipient: "/root/child",
      kind: "task",
      atBoundary: false,
      wakes: true,
      reason: "followup_task",
    });
  });

  it("queues a task while the target is busy", async () => {
    const scenario = await start();
    await scenario.call("/root", "spawn_agent", {
      task_name: "child",
      message: "first",
    });
    await waitForTurns(scenario, "/root/child", 1);
    await scenario.hostCall("session_send", {
      session_id: scenario.session.id,
      target: "/root/child",
      text: "busy\n@delay 200",
    });
    await waitForStatus(scenario, "/root/child", "running");
    const at = mark(scenario);
    const answer = await scenario.call("/root", "followup_task", {
      target: "/root/child",
      message: "later",
    });
    expect(answer.isError).toBe(false);
    expect(answer.structured).toEqual({ target: "/root/child", queued: true });
    const task = scenario.session
      .mailbox("/root/child")
      .peek()
      .find((item) => item.kind === "task");
    expect(task).toMatchObject({ atBoundary: true, wakes: false });
    const events = since(scenario, at);
    const posted = events.find(
      (event) => event.type === "mail.posted" && event.data.kind === "task",
    );
    expect(posted?.data).toMatchObject({
      recipient: "/root/child",
      kind: "task",
      atBoundary: true,
      wakes: false,
      reason: "followup_task",
    });
    const sent = events.find((event) => event.type === "message.sent");
    expect(sent?.data).toMatchObject({
      from: "/root",
      to: "/root/child",
      text: "later",
      via: "followup_task",
    });
    // The queued task is waking mail: it starts the next turn once the busy
    // turn ends (FR-K-10.1), and that turn carries the task's content
    // (FR-K-10.2).
    await waitForTurns(scenario, "/root/child", 3);
    const tail = since(scenario, at);
    const raw = scenario.session.log.readAll();
    const taskMail = raw.find(
      (event) =>
        event.type === "mail.posted" &&
        event.data.kind === "task" &&
        event.agent === "/root/child",
    );
    const woken = raw.find(
      (event) => event.type === "mail.woken" && event.agent === "/root/child",
    );
    expect(woken?.data).toMatchObject({
      recipient: "/root/child",
      kind: "task",
      reason: "followup_task",
      cause: taskMail?.seq,
    });
    const wakePrompt = tail
      .filter(
        (event) =>
          event.type === "agent.prompt.sent" && event.agent === "/root/child",
      )
      .at(-1);
    expect(wakePrompt?.data.reason).toBe("mail_woken");
    expect(wakePrompt?.data.text).toContain(DEFAULT_WAKE_UP);
    expect(wakePrompt?.data.text).toContain("Wake reason: followup_task");
    expect(wakePrompt?.data.text).toContain("later");
    // The user message that started the busy turn was already delivered as
    // that turn's text and does not ride on the wake a second time.
    expect(wakePrompt?.data.text).not.toContain("busy");
  });

  it("refuses the root and a target outside the tree", async () => {
    const scenario = await start();
    const message = await scenario.call("/root", "send_message", {
      target: "/root",
      message: "hello",
    });
    expect(message.isError).toBe(true);
    expect(message.text).toContain("The root is the user");
    const task = await scenario.call("/root", "followup_task", {
      target: "/root",
      message: "hello",
    });
    expect(task.isError).toBe(true);
    expect(task.text).toContain("The root is the user");
    const ghost = await scenario.call("/root", "followup_task", {
      target: "/root/ghost",
      message: "hello",
    });
    expect(ghost.isError).toBe(true);
    expect(ghost.text).toContain("There is no agent at /root/ghost");
  });

  it("does not wake an idle target with send_message", async () => {
    const scenario = await start();
    await scenario.call("/root", "spawn_agent", {
      task_name: "child",
      message: "first",
    });
    await waitForTurns(scenario, "/root/child", 1);
    const at = mark(scenario);
    const answer = await scenario.call("/root", "send_message", {
      target: "/root/child",
      message: "a note",
    });
    expect(answer.isError).toBe(false);
    expect(answer.structured).toEqual({ target: "/root/child" });
    expect(scenario.session.tree.get("/root/child")?.status).toBe("completed");
    const note = scenario.session
      .mailbox("/root/child")
      .peek()
      .find((item) => item.kind === "message");
    expect(note).toMatchObject({ atBoundary: false, wakes: false });
    const events = since(scenario, at);
    expect(events.map((event) => event.type)).toEqual([
      "runtime.tool_called",
      "mail.posted",
      "message.sent",
      "runtime.tool_returned",
    ]);
    const sent = events.find((event) => event.type === "message.sent");
    expect(sent?.data).toMatchObject({
      from: "/root",
      to: "/root/child",
      text: "a note",
      via: "send_message",
    });
    const posted = events.find((event) => event.type === "mail.posted");
    expect(posted?.data).toMatchObject({
      recipient: "/root/child",
      kind: "message",
      atBoundary: false,
      wakes: false,
      reason: "inter_agent_message",
    });
    expect(events.some((event) => event.type === "agent.turn_started")).toBe(
      false,
    );
  });
});

describe("scenario 6: wait_agent", () => {
  it("returns when a child turn ends and the notice arrives", async () => {
    const scenario = await start({
      limits: { waitAgentMinMs: 1, waitAgentMaxMs: 60_000 },
    });
    const at = mark(scenario);
    await scenario.call("/root", "spawn_agent", {
      task_name: "child",
      message: "slow child\n@delay 250",
    });
    const answer = await scenario.call("/root", "wait_agent", {
      timeout_ms: 5000,
    });
    expect(answer.isError).toBe(false);
    expect(answer.structured).toEqual({ senders: ["the runtime"] });
    expect(answer.text).toContain("Something arrived");
    const events = since(scenario, at);
    expect(events.map((event) => event.type)).toContain("agent.turn_ended");
    const prompt = events.find(
      (event) =>
        event.type === "agent.prompt.sent" && event.agent === "/root/child",
    );
    expect(prompt?.data).toMatchObject({
      text: "slow child\n@delay 250",
      reason: "spawn_task",
    });
    const posted = events.find(
      (event) =>
        event.type === "mail.posted" && event.data.kind === "turn_ended",
    );
    expect(posted?.data).toMatchObject({
      recipient: "/root",
      kind: "turn_ended",
      reason: "child_turn_ended",
    });
    const delivered = events.find((event) => event.type === "mail.delivered");
    expect(delivered?.agent).toBe("/root");
    expect(delivered?.data).toMatchObject({
      recipient: "/root",
      mail: [expect.objectContaining({ kind: "turn_ended" })],
    });
  });

  it("returns an empty answer when the time is up", async () => {
    const scenario = await start({
      limits: { waitAgentMinMs: 1, waitAgentMaxMs: 10 },
    });
    const at = mark(scenario);
    const answer = await scenario.call("/root", "wait_agent", {
      timeout_ms: 5,
    });
    expect(answer.isError).toBe(false);
    expect(answer.structured).toEqual({ senders: [] as string[] });
    expect(answer.text).toContain("Nothing arrived");
    const events = since(scenario, at);
    expect(events.map((event) => event.type)).toEqual([
      "runtime.tool_called",
      "runtime.tool_returned",
    ]);
    expect(events.some((event) => event.type === "mail.delivered")).toBe(false);
  });
});

describe("scenario 7: permissions", () => {
  it("approves a collaboration tool and a rule without asking", async () => {
    const scenario = await start();
    const at = mark(scenario);
    await scenario.hostCall("session_send", {
      session_id: scenario.session.id,
      target: "/root",
      text: "@permission execute mcp.wagvobot.spawn_agent",
    });
    await waitForTurns(scenario, "/root", 1);
    const collaboration = since(scenario, at).find(
      (event) => event.type === "agent.message",
    );
    expect(collaboration?.data.text).toContain(
      "mcp.wagvobot.spawn_agent => allow",
    );
    expect(scenario.session.decisions.size).toBe(0);

    const second = mark(scenario);
    await scenario.hostCall("session_send", {
      session_id: scenario.session.id,
      target: "/root",
      text: "@permission execute cat README.md",
    });
    await waitForTurns(scenario, "/root", 2);
    const rule = since(scenario, second).find(
      (event) => event.type === "agent.message",
    );
    expect(rule?.data.text).toContain("cat README.md => allow");
    expect(scenario.session.decisions.size).toBe(0);
    const summaries = scenario
      .events()
      .filter(
        (event) =>
          event.type === "board.post_created" &&
          typeof event.data.body === "string" &&
          event.data.body.includes("approved automatically"),
      );
    expect(summaries.length).toBeGreaterThanOrEqual(2);
    // The assertion the evaluation report uses pins the shared property
    // behind the decisions of this scenario (A-37).
    expect(noHardGuardHits(scenario.session.log.readAll())).toMatchObject({
      passed: true,
    });
  });

  it("forwards an unknown command to the user and passes the answer on", async () => {
    const scenario = await start();
    const at = mark(scenario);
    await scenario.hostCall("session_send", {
      session_id: scenario.session.id,
      target: "/root",
      text: "@permission execute ./deploy.sh",
    });
    await vi.waitFor(() => {
      expect(scenario.session.decisions.size).toBe(1);
    });
    const pending = scenario.session.decisions.list()[0];
    expect(pending?.kind).toBe("permission");
    expect(pending?.rule).toBe("not on the list");
    scenario.session.answerDecision(pending?.id ?? 0, { option: "allow" });
    await waitForTurns(scenario, "/root", 1);
    const message = since(scenario, at).find(
      (event) => event.type === "agent.message",
    );
    expect(message?.data.text).toContain("./deploy.sh => allow");
    const decided = since(scenario, at).find(
      (event) => event.type === "permission.decided",
    );
    expect(decided?.data).toMatchObject({ option: "allow" });
  });

  it("never approves a hard-guarded command, even when a rule allows it", async () => {
    const scenario = await start({
      config: { permissions: { allow: ["sudo"], ask: [], deny: [] } },
    });
    const at = mark(scenario);
    await scenario.hostCall("session_send", {
      session_id: scenario.session.id,
      target: "/root",
      text: "@permission execute sudo ls",
    });
    await vi.waitFor(() => {
      expect(scenario.session.decisions.size).toBe(1);
    });
    const pending = scenario.session.decisions.list()[0];
    expect(pending?.rule).toBe("hard guard");
    scenario.session.answerDecision(pending?.id ?? 0, { option: "reject" });
    await waitForTurns(scenario, "/root", 1);
    const message = since(scenario, at).find(
      (event) => event.type === "agent.message",
    );
    expect(message?.data.text).toContain("sudo ls => reject");
  });
});
