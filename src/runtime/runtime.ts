/**
 * The facade the server tier calls: the operations of the table of 6.9.
 *
 * Every operation answers with a structured result and a human-readable text
 * fallback, so that a host without the interface can still use it (FR-U-17).
 *
 * @file The facade the server tier calls.
 */
import { readdirSync } from "node:fs";
import path from "node:path";
import { messageTextOf } from "./acp/events.js";
import { MAX_TEXT_BYTES, truncateText, type EventRecord } from "./events.js";
import { createProbeCache, readProbeCache } from "./probe/cache.js";
import { mergeProbeReports, readReports } from "./probe/merge.js";
import {
  buildSessionSnapshot,
  pendingItemSnapshot,
} from "./session-snapshot.js";
import type { RuntimeState } from "./state.js";
import type { Session } from "./session.js";
import { ROOT_PATH } from "./tree.js";
import type { Limits, SessionMetadata } from "./types.js";

/**
 * What an operation answers.
 */
export interface OperationResult {
  /** The structured answer. */
  readonly structured: Record<string, unknown>;
  /** The text a host without the interface shows. */
  readonly text: string;
  /** Whether the operation failed. */
  readonly isError?: boolean;
}

/**
 * The answer of an operation that did not work.
 *
 * @param text - What went wrong.
 * @param structured - The structured answer.
 * @returns The answer.
 */
function failure(
  text: string,
  structured: Record<string, unknown> = {},
): OperationResult {
  return { text, structured: { error: text, ...structured }, isError: true };
}

/**
 * The answer of an operation that worked.
 *
 * @param text - What happened.
 * @param structured - The structured answer.
 * @returns The answer.
 */
function success(
  text: string,
  structured: Record<string, unknown> = {},
): OperationResult {
  return { text, structured };
}

/**
 * What the host asks for when it creates a session (FR-S-1, FR-P-2).
 */
export interface SessionCreateOperationInput {
  /** The kind of agent the root runs. */
  readonly agentKind: string;
  /** The working directory of the session. */
  readonly workspace: string;
  /** The title the user gave the session. */
  readonly title?: string;
  /** The limits the session starts with. */
  readonly limits?: Partial<Limits>;
  /** Whether the user confirmed a root that cannot be governed. */
  readonly confirmUnmanaged?: boolean;
}

/**
 * The facade the server tier calls.
 */
export class RuntimeFacade {
  /** The resident state of the runtime. */
  readonly #state: RuntimeState;

  /**
   * Builds the facade.
   *
   * @param state - The resident state of the runtime.
   */
  constructor(state: RuntimeState) {
    this.#state = state;
  }

  /**
   * The resident state the facade works on.
   *
   * @returns The resident state of the runtime.
   */
  get state(): RuntimeState {
    return this.#state;
  }

  /**
   * The App entry point (FR-U-1).
   *
   * @param sessionId - The session to open, when one is named.
   * @returns The answer.
   */
  wagvobot(sessionId?: string): OperationResult {
    const sessions = this.#state.sessions.list();
    if (!sessionId) {
      const lines = sessions.map(
        (entry) => `${entry.id}  ${entry.title}  ${entry.state}`,
      );
      return success(
        lines.length === 0
          ? "There is no session yet."
          : `The sessions are:\n${lines.join("\n")}`,
        { sessions },
      );
    }
    let session: SessionMetadata | null;
    try {
      session = this.#state.sessions.snapshot(sessionId);
    } catch (error) {
      return failure(error instanceof Error ? error.message : String(error));
    }
    if (!session) {
      return failure(this.#state.sessions.missingSessionMessage(sessionId));
    }
    return success(`The session ${session.id} is ${session.state}.`, {
      session,
    });
  }

  /**
   * The status of the daemon (FR-H-1).
   *
   * @returns The answer.
   */
  hostStatus(): OperationResult {
    const kinds = this.#state.registry.list().map((adapter) => adapter.kind);
    return success(
      `WagvoBot is running with ${kinds.length} agent kind(s): ${kinds.join(", ")}.`,
      {
        version: "1.0.0",
        configDir: this.#state.configDir,
        agentKinds: kinds,
        globalProcessLimit: this.#state.globalProcessLimit,
        ui: this.#ui(),
      },
    );
  }

  /**
   * The interface settings of the user (FR-X-1).
   *
   * @returns The locale the interface falls back to when the host names none.
   */
  #ui(): { locale: string } {
    const locale = this.#state.config.ui?.locale;
    return {
      locale:
        typeof locale === "string" && locale.trim().length > 0
          ? locale
          : "en-US",
    };
  }

  /**
   * Creates a session (FR-S-1, FR-P-2).
   *
   * A root whose kind cannot be governed by the permission rules is only
   * created when the user confirmed it (A-10).
   *
   * @param input - What the session is.
   * @returns The answer.
   */
  async sessionCreate(
    input: SessionCreateOperationInput,
  ): Promise<OperationResult> {
    try {
      const created = await this.#state.sessions.create({
        agentKind: input.agentKind as never,
        workspace: input.workspace,
        ...(input.title ? { title: input.title } : {}),
        ...(input.limits ? { limits: input.limits } : {}),
        ...(input.confirmUnmanaged ? { confirmUnmanaged: true } : {}),
      });
      return success(
        `The session ${created.id} was created and is ${created.metadata.state}.`,
        { session: created.metadata },
      );
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      return failure(
        error instanceof Error ? error.message : String(error),
        typeof code === "string" ? { code } : {},
      );
    }
  }

  /**
   * Continues a session that was paused or interrupted (FR-S-5, FR-L-8).
   *
   * @param sessionId - The session to continue.
   * @returns The answer, with the mode the root was continued in.
   */
  async sessionResume(sessionId: string): Promise<OperationResult> {
    try {
      const outcome = await this.#state.sessions.resume(sessionId);
      if (!outcome) {
        return failure(this.#state.sessions.missingSessionMessage(sessionId));
      }
      const session = this.#state.sessions.get(sessionId);
      return success(
        outcome.resumed
          ? `The session ${sessionId} was continued in the ${outcome.mode} mode.`
          : `The session ${sessionId} could not be continued yet.`,
        {
          ...(session ? { session: session.metadata } : {}),
          resumed: outcome.resumed,
          mode: outcome.mode,
        },
      );
    } catch (error) {
      return failure(error instanceof Error ? error.message : String(error), {
        code: "resume_failed",
      });
    }
  }

  /**
   * Lists the sessions (FR-S-3).
   *
   * @returns The answer.
   */
  sessionList(): OperationResult {
    const sessions = this.#state.sessions.listPersisted();
    const lines = sessions.map(
      (entry) => `${entry.id}  ${entry.title}  ${entry.state}`,
    );
    return success(
      lines.length === 0
        ? "There is no session yet."
        : `The sessions are:\n${lines.join("\n")}`,
      { sessions },
    );
  }

  /**
   * The snapshot of a session (FR-S-3, FR-U-1).
   *
   * The answer holds the metadata and, when the session is live, its agent
   * tree, usage and active time, pending items, limits, markers and board.
   * It is read-only: nothing of the session is changed by reading it.
   *
   * @param sessionId - The session to look at.
   * @returns The answer.
   */
  sessionGet(sessionId: string): OperationResult {
    let metadata: SessionMetadata | null;
    try {
      metadata = this.#state.sessions.snapshot(sessionId);
    } catch (error) {
      return failure(error instanceof Error ? error.message : String(error));
    }
    if (!metadata) {
      return failure(this.#state.sessions.missingSessionMessage(sessionId));
    }
    const live = this.#state.sessions.get(sessionId);
    const snapshot = buildSessionSnapshot(metadata, live);
    return success(
      `The session ${metadata.id} is ${metadata.state}, with ` +
        `${snapshot.agents.length} agent(s) and ${snapshot.pending.count} pending item(s).`,
      { ...snapshot, ui: this.#ui() },
    );
  }

  /**
   * Sends a message to an agent of a session (FR-T-12, FR-T-13).
   *
   * An idle agent starts a turn; a busy agent receives the message at the
   * next message boundary. A message to a child is copied to the root, which
   * is not woken by it (A-4).
   *
   * @param sessionId - The session to write to.
   * @param target - The canonical path of the agent.
   * @param text - What to say.
   * @returns The answer.
   */
  async sessionSend(
    sessionId: string,
    target: string,
    text: string,
  ): Promise<OperationResult> {
    const session = this.#state.sessions.get(sessionId);
    if (!session) {
      return failure(this.#state.sessions.missingSessionMessage(sessionId));
    }
    const refused = await this.#refuseOrContinue(session, target);
    if (refused) return refused;
    const node = session.tree.get(target);
    if (!node) {
      return failure(`There is no agent at ${target}.`);
    }
    // The user's own message is the record the export builds the conversation
    // from (FR-U-11); it is written before the agent is woken.
    const userEvent = session.log.append("message.user", target, {
      target,
      text,
      from: "user",
    });
    const busy = node.status === "running";
    const posted = session.postMail(
      target,
      "message",
      { text, from: "user" },
      busy,
      "user_message",
      userEvent.seq,
    );
    if (!busy) {
      const handle = session.handles.get(target);
      void handle
        ?.send(text, "user_message", {
          cause: userEvent.seq,
          omitMail: [posted.item.id],
        })
        .catch(() => undefined);
    }
    if (target !== "/root") {
      session.postMail(
        "/root",
        "direct_copy",
        { text, to: target },
        false,
        "direct_message_copy",
      );
    }
    return success(`The message went to ${target}.`, { target, queued: busy });
  }

  /**
   * Refuses a message to a paused session or continues an interrupted root
   * (FR-R-5, FR-S-5).
   *
   * @param session - The session the message is for.
   * @param target - The canonical path of the agent.
   * @returns The refusal, or null when the message may go on.
   */
  async #refuseOrContinue(
    session: Session,
    target: string,
  ): Promise<OperationResult | null> {
    if (session.metadata.state === "paused" || session.tracker.exhausted) {
      return failure(
        `The session ${session.id} is paused because its budget is spent.`,
        { code: "budget_exhausted" },
      );
    }
    const needsResume =
      target === ROOT_PATH &&
      !session.handles.get(target) &&
      session.metadata.interrupted === true;
    if (!needsResume) return null;
    const resumed = await this.sessionResume(session.id);
    return resumed.isError ? resumed : null;
  }

  /**
   * Changes the limits of a session (FR-S-7).
   *
   * @param sessionId - The session to change.
   * @param limits - The limits to change.
   * @returns The answer.
   */
  sessionSetLimits(
    sessionId: string,
    limits: Partial<Limits>,
  ): OperationResult {
    const applied = this.#state.sessions.setLimits(sessionId, limits);
    if (!applied) {
      return failure(this.#state.sessions.missingSessionMessage(sessionId));
    }
    return success(`The limits of ${sessionId} were changed.`, {
      limits: applied,
    });
  }

  /**
   * Ends a session (FR-S-6).
   *
   * @param sessionId - The session to end.
   * @returns The answer.
   */
  async sessionStop(sessionId: string): Promise<OperationResult> {
    const stopped = await this.#state.sessions.stop(sessionId);
    if (!stopped) {
      return failure(this.#state.sessions.missingSessionMessage(sessionId));
    }
    return success(`The session ${sessionId} was ended.`, { sessionId });
  }

  /**
   * Deletes the record of a session (FR-S-7).
   *
   * @param sessionId - The session to delete.
   * @param force - Whether the changes may be thrown away.
   * @returns The answer.
   */
  async sessionDelete(
    sessionId: string,
    force: boolean,
  ): Promise<OperationResult> {
    try {
      const deleted = await this.#state.sessions.delete(sessionId, force);
      if (!deleted) {
        return failure(this.#state.sessions.missingSessionMessage(sessionId));
      }
      return success(`The record of ${sessionId} was deleted.`, { sessionId });
    } catch (error) {
      return failure(error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * The events of a session after a cursor (FR-L-4).
   *
   * @param sessionId - The session to read.
   * @param after - The number of the last event the caller has.
   * @param limit - How many events to return at most.
   * @returns The answer.
   */
  eventsWait(sessionId: string, after: number, limit: number): OperationResult {
    const session = this.#state.sessions.get(sessionId);
    if (!session) {
      return failure(this.#state.sessions.missingSessionMessage(sessionId));
    }
    const events = session.log.list(after, Math.min(limit, 200));
    return success(
      events.length === 0
        ? "There is no new event."
        : `${events.length} event(s) after ${after}.`,
      { events },
    );
  }

  /**
   * One event with its whole text (FR-L-4).
   *
   * @param sessionId - The session to read.
   * @param seq - The number of the event.
   * @returns The answer.
   */
  eventGet(sessionId: string, seq: number): OperationResult {
    const session = this.#state.sessions.get(sessionId);
    if (!session) {
      return failure(this.#state.sessions.missingSessionMessage(sessionId));
    }
    const event = session.log.get(seq);
    if (!event) {
      return failure(`The session ${sessionId} has no event ${seq}.`);
    }
    return success(`The event ${seq} is a ${event.type}.`, { event });
  }

  /**
   * The agent kinds and the capability matrix (FR-H-1).
   *
   * @param probe - The kind to probe, when one is named.
   * @returns The answer.
   */
  async agentsList(probe?: string): Promise<OperationResult> {
    if (probe) {
      const { isProbeAuthorised } = await import("./probe/probe.js");
      if (!isProbeAuthorised(probe)) {
        return failure(
          `The kind "${probe}" is not authorised for probing; only an authorised kind may be started.`,
        );
      }
      const { runProbe } = await import("./probe/run.js");
      const adapter = this.#state.registry.get(probe);
      if (!adapter) {
        return failure(`There is no agent kind "${probe}".`);
      }
      const report = await runProbe({
        kind: adapter.kind,
        adapter,
        configDir: this.#state.configDir,
        evidenceDir: path.join(this.#state.configDir, "probe"),
      });
      return success(`The kind ${probe} was probed: ${report.outcome}.`, {
        report,
      });
    }
    const cache = createProbeCache(this.#state.configDir);
    const kinds = this.#state.registry.list().map((adapter) => {
      const report = readProbeCache(cache, adapter.kind);
      const unmanaged = adapter.askFirst.source === "none";
      return {
        kind: adapter.kind,
        title: adapter.title,
        command: adapter.launch.argv.join(" "),
        installed: adapter.isInstalled(process.env),
        probed: report === null ? "never" : report.outcome,
        unmanaged,
        ...(unmanaged && adapter.askFirst.reason
          ? { unmanagedReason: adapter.askFirst.reason }
          : {}),
      };
    });
    return success(`There are ${kinds.length} agent kind(s).`, {
      agents: kinds,
    });
  }

  /**
   * The merged capability matrix of the agents (FR-S-9).
   *
   * @returns The answer.
   */
  capabilityMatrix(): OperationResult {
    const directory = path.join(this.#state.configDir, "probe", "reports");
    const merged = mergeProbeReports(readReports(readReportFiles(directory)));
    return success(
      `The matrix holds ${merged.findings.length} capability finding(s).`,
      { matrix: merged.findings, reports: merged.report },
    );
  }

  /**
   * The export of a session as Markdown (FR-U-11).
   *
   * @param sessionId - The session to export.
   * @returns The answer.
   */
  sessionExport(sessionId: string): OperationResult {
    const session = this.#state.sessions.get(sessionId);
    if (!session) {
      return failure(this.#state.sessions.missingSessionMessage(sessionId));
    }
    const markdown = exportMarkdown(session);
    return success(markdown, { markdown });
  }
}

/**
 * Builds the Markdown export of a session (FR-U-11).
 *
 * The sections are the ones the specification names: the session itself, the
 * conversation of the user with the root, the direct conversations with the
 * other agents, the tree, the state and usage of every agent, the worktrees,
 * and the items that still wait for the user.
 *
 * @param session - The live session to export.
 * @returns The Markdown text.
 */
function exportMarkdown(session: Session): string {
  const events = session.log.readAll();
  const lines = [
    `# The session ${session.id}`,
    "",
    "## Session information",
    "",
    ...sessionInformationLines(session),
    "",
    "## Conversation with the root",
    "",
    ...conversationLines(events, ROOT_PATH),
    "",
    "## Direct conversations",
    "",
    ...directConversationLines(events),
    "",
    "## Agents",
    "",
    ...agentTreeLines(session),
    "",
    "## Usage",
    "",
    ...usageLines(session),
    "",
    "## Worktrees",
    "",
    ...worktreeLines(session),
    "",
    "## Pending items",
    "",
    ...pendingLines(session),
  ];
  return lines.join("\n");
}

/**
 * The lines that describe the session itself.
 *
 * @param session - The live session.
 * @returns The lines of the section.
 */
function sessionInformationLines(session: Session): string[] {
  const metadata = session.metadata;
  return [
    `- Id: ${metadata.id}`,
    `- Title: ${metadata.title}`,
    `- Agent kind: ${metadata.agentKind}`,
    `- Working directory: ${metadata.workspace}`,
    `- State: ${metadata.state}`,
    `- Created at: ${metadata.createdAt}`,
    `- Updated at: ${metadata.updatedAt}`,
    `- Pending items: ${session.decisions.size}`,
    `- Unmanaged: ${metadata.unmanaged === true ? "yes" : "no"}`,
    ...(metadata.paused
      ? [`- Paused: ${metadata.paused.reason} since ${metadata.paused.since}`]
      : []),
    ...(metadata.interrupted
      ? [`- Interrupted at: ${metadata.interruptedAt ?? "unknown"}`]
      : []),
  ];
}

/**
 * Lists the messages the user and one agent exchanged, in order.
 *
 * A user message and an authoritative final message of the agent are the
 * record (FR-L-2); the streamed fragments are not repeated here.
 *
 * @param events - Every event of the session.
 * @param target - The canonical path of the agent.
 * @returns Each message with its speaker and sequence number.
 */
function conversationLines(
  events: readonly EventRecord[],
  target: string,
): string[] {
  const lines: string[] = [];
  for (const event of events) {
    const fromUser =
      event.type === "message.user" && event.data.target === target;
    const fromAgent = event.type === "agent.message" && event.agent === target;
    if (!fromUser && !fromAgent) continue;
    const speaker = fromUser ? "User" : "Agent";
    lines.push(`**${speaker}** (${event.seq})`, "");
    // A synthetic message carries `text`; a complete message the protocol
    // delivered carries the raw update, whose text is in `content` (FR-L-2).
    lines.push(messageTextOf(event.data), "");
  }
  if (lines.length === 0) lines.push("Nothing was said yet.", "");
  return lines;
}

/**
 * Lists the conversations the user had with the agents below the root.
 *
 * @param events - Every event of the session.
 * @returns One subsection per agent the user wrote to.
 */
function directConversationLines(events: readonly EventRecord[]): string[] {
  const targets = directTargets(events);
  if (targets.length === 0) {
    return ["The user did not write to another agent.", ""];
  }
  return targets.flatMap((target) => directConversation(events, target));
}

/**
 * The agents below the root that the user wrote to, in the order they appear.
 *
 * @param events - Every event of the session.
 * @returns The canonical paths of those agents.
 */
function directTargets(events: readonly EventRecord[]): string[] {
  const targets: string[] = [];
  for (const event of events) {
    if (event.type !== "message.user") continue;
    const target =
      typeof event.data.target === "string" ? event.data.target : "";
    if (isDirectTarget(target, targets)) targets.push(target);
  }
  return targets;
}

/**
 * Whether a target is a non-root agent the user may have a direct chat with.
 *
 * @param target - The path the user's message named.
 * @param seen - The paths that were already collected.
 * @returns Whether the path is a new non-root target.
 */
function isDirectTarget(target: string, seen: readonly string[]): boolean {
  return target !== "" && target !== ROOT_PATH && !seen.includes(target);
}

/**
 * The lines of the direct conversation with one agent.
 *
 * Only what was said once the user wrote to the agent is part of it; the
 * reply to a spawn task is not.
 *
 * @param events - Every event of the session.
 * @param target - The canonical path of the agent.
 * @returns The subsection of the agent.
 */
function directConversation(
  events: readonly EventRecord[],
  target: string,
): string[] {
  const firstMessage = events.find(
    (event) => event.type === "message.user" && event.data.target === target,
  );
  const fromSeq = firstMessage?.seq ?? Number.POSITIVE_INFINITY;
  return [
    `### ${target}`,
    "",
    ...conversationLines(
      events.filter((event) => event.seq >= fromSeq),
      target,
    ),
    "",
  ];
}

/**
 * Lists every agent of the session with its kind and status, the root first.
 *
 * @param session - The live session.
 * @returns One line per agent, indented by its depth.
 */
function agentTreeLines(session: Session): string[] {
  const nodes = session.tree.list();
  if (nodes.length === 0) return ["There is no agent.", ""];
  return nodes.map(
    (node) =>
      `${"  ".repeat(node.depth)}- ${node.path} (${node.kind}): ${node.status}`,
  );
}

/**
 * The lines of the usage of the session and of every agent (FR-R-3).
 *
 * @param session - The live session.
 * @returns The lines of the section.
 */
function usageLines(session: Session): string[] {
  const usage = session.usageReport();
  const lines = [
    `- Session: ${usage.tokens} token(s), cost ${usage.cost}` +
      (usage.reported ? "" : " (not reported)"),
  ];
  for (const agent of usage.agents) {
    lines.push(
      `- ${agent.path}: ${agent.tokens} token(s), cost ${agent.cost}` +
        (agent.context
          ? `, context ${agent.context.used}/${agent.context.size}`
          : "") +
        (agent.reported ? "" : " (not reported)"),
    );
  }
  return lines;
}

/**
 * The lines of the worktrees of the session (FR-W-2, FR-W-6).
 *
 * @param session - The live session.
 * @returns The lines of the section.
 */
function worktreeLines(session: Session): string[] {
  const lines: string[] = [];
  for (const node of session.tree.list()) {
    if (!node.worktree) continue;
    lines.push(
      `- ${node.path}: branch \`${node.worktree.branch}\` at \`${node.worktree.path}\``,
    );
  }
  if (lines.length === 0) return ["There is no worktree.", ""];
  return lines;
}

/**
 * The lines of the items that still wait for the user (FR-U-8).
 *
 * @param session - The live session.
 * @returns The lines of the section.
 */
function pendingLines(session: Session): string[] {
  const items = session.decisions.list();
  if (items.length === 0) return ["Nothing waits for the user.", ""];
  const lines: string[] = [];
  for (const item of items) {
    const snapshot = pendingItemSnapshot(item);
    lines.push(`### ${snapshot.id}. ${snapshot.title}`, "");
    lines.push(`- Kind: ${snapshot.kind}`);
    lines.push(`- Agent: ${snapshot.agentPath}`);
    lines.push(`- At: ${snapshot.at}`);
    lines.push(`- Description: ${snapshot.description}`);
    lines.push(`- Context: ${describeValue(snapshot.context)}`);
    if (snapshot.fields !== undefined) {
      lines.push(`- Fields: ${describeValue(snapshot.fields)}`);
    }
    if (snapshot.options !== undefined) {
      lines.push(`- Options: ${describeValue(snapshot.options)}`);
    }
    if (snapshot.rule !== undefined) lines.push(`- Rule: ${snapshot.rule}`);
    lines.push("");
  }
  return lines;
}

/**
 * A value of a pending item as a line of the export.
 *
 * @param value - The value of the item.
 * @returns The value in words.
 */
function describeValue(value: unknown): string {
  if (value === undefined || value === null) return "none";
  return typeof value === "string"
    ? value
    : (JSON.stringify(value) ?? String(value));
}

/**
 * The report files of the probe runs in a directory.
 *
 * @param directory - The directory the reports are in.
 * @returns The paths of the files.
 */
function readReportFiles(directory: string): string[] {
  try {
    return readdirSync(directory)
      .filter((name) => name.endsWith(".json"))
      .sort()
      .map((name) => path.join(directory, name));
  } catch {
    return [];
  }
}

/**
 * The text of the data of an event, cut short when it is long (FR-L-4).
 *
 * @param data - The data the event carries.
 * @returns The text of the data.
 */
export function eventText(data: Record<string, unknown>): string {
  return String(truncateText(JSON.stringify(data))).slice(0, MAX_TEXT_BYTES);
}
