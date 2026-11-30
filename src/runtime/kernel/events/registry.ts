/**
 * The registry of the events a session log may hold (FR-K-9, FR-L-2).
 *
 * Each event has one zod schema. The type of the event's data is inferred from
 * its schema, and {@link EventLog.append} accepts only a key of this registry,
 * so that no append can name an event the registry does not know.
 *
 * The names were settled once, in S-12 (A-40): each says what happened and
 * none is confusable with another event, so a collaboration tool call of the
 * runtime (`runtime.tool_*`) is distinct at a glance from an agent's own tool
 * call (`agent.tool_call`). {@link EVENT_RENAMES} in `doc.ts` carries the
 * old-to-new mapping into the generated reference.
 *
 * The schemas of the events that existed before this step are deliberately
 * loose: the runtime and some tests append partial or malformed payloads, and
 * the recovery drops what it cannot use. The schema pins the name and the
 * shape of the payload; the meaning of a field is checked where it is read.
 *
 * @file The registry of the events a session log may hold.
 */
import { z } from "zod";

/**
 * Who made a decision the runtime recorded.
 *
 * The values are the five the design names: a rule of the permission engine,
 * a collaboration tool the runtime owns, the user, the unattended policy, and
 * the runtime itself.
 */
export const DECIDED_BY = z
  .enum(["rule", "collaboration tool", "user", "unattended policy", "runtime"])
  .describe(
    "Who made the decision: a rule, a collaboration tool, the user, the unattended policy, or the runtime.",
  );

/**
 * Who made a decision the runtime recorded.
 */
export type DecidedBy = z.infer<typeof DECIDED_BY>;

/**
 * The kinds of side effect whose failure the runtime records (D-38).
 *
 * The event keeps the kind as a string, so a fifth kind needs no new event.
 * The runtime uses this union so that the four kinds this step records cannot
 * drift from the names the event documents.
 */
export type EffectKind = "resume" | "cancel" | "worktree" | "snapshot";

/**
 * The payload of an ACP session update, kept as the agent sent it.
 *
 * The vendor fields the protocol does not know are part of the event log, so
 * the payload stays a record rather than a closed shape.
 */
const update = z.record(z.string(), z.unknown());

/** The number of the event that caused a reactive event (A-39). */
const cause = z.number().int().positive().optional();

/**
 * Every event a session log may hold, with its schema.
 *
 * The order groups the events the way the specification groups them.
 */
export const EVENT_SCHEMAS = {
  "session.created": z
    .object({
      workspace: z.string().optional(),
      agentKind: z.string().optional(),
      title: z.string().optional(),
      gitRepository: z.boolean().optional(),
      branch: z.string().optional(),
      limits: z.unknown().optional(),
      unmanaged: z.boolean().optional(),
      unmanagedReason: z.string().optional(),
      profileHash: z
        .string()
        .optional()
        .describe(
          "The hash of the experiment profile the session runs under (FR-K-7).",
        ),
    })
    .describe("A session was created."),
  "session.state_changed": z
    .object({
      state: z.string(),
      error: z.string().optional(),
      reason: z.string().optional(),
      code: z.union([z.number(), z.null()]).optional(),
    })
    .describe("The state of the session changed."),
  "session.limits_changed": z
    .object({ limits: z.unknown() })
    .describe("The limits of the session changed."),
  "session.paused": z
    .object({
      reason: z.string().optional(),
      summary: z.string().optional(),
      channel: z.string().optional(),
      usage: z.unknown().optional(),
      limits: z.unknown().optional(),
    })
    .describe("A limit of the session was reached and its turns stopped."),
  "session.resumed": z
    .object({ reason: z.string().optional() })
    .describe("A paused session went back to idle."),
  "agent.spawned": z
    .object({
      kind: z.string().optional(),
      name: z.string().optional(),
      worktree: z.boolean().optional(),
    })
    .describe("An agent was admitted to the tree."),
  "agent.status_changed": z
    .object({ status: z.string().optional(), reason: z.string().optional() })
    .describe("The state of an agent changed."),
  "agent.message": update.describe(
    "A complete message of an agent, or the update that carried it.",
  ),
  "agent.message.delta": update.describe("A fragment of an agent's reply."),
  "agent.thought": update.describe("A thought of an agent."),
  "agent.tool_call": update.describe(
    "A tool call of an agent and its updates.",
  ),
  "agent.plan": update.describe("The plan of an agent and its updates."),
  "agent.usage": update.describe("The usage an agent reported."),
  "agent.inner_subagent": update.describe("The sub-tasks of an agent."),
  "agent.other": update.describe(
    "An update of the protocol of any other kind.",
  ),
  "agent.unmanaged": z
    .object({ reason: z.string() })
    .describe("An agent cannot be governed by the permission rules."),
  "agent.started": z
    .object({
      protocolVersion: z.number().optional(),
      agentInfo: z.unknown().optional(),
      authRequired: z.boolean().optional(),
      resumed: z.boolean().optional(),
    })
    .describe("A process of an agent completed the handshake."),
  "agent.session_loaded": z
    .object({ acpSessionId: z.string() })
    .describe("An ACP session of an agent was loaded again."),
  "agent.worktree_changed": z
    .object({
      action: z.string().optional(),
      branch: z.unknown().optional(),
      path: z.unknown().optional(),
      startCommit: z.unknown().optional(),
      changedFiles: z.unknown().optional(),
      removed: z.unknown().optional(),
      reason: z.string().optional(),
    })
    .describe("A worktree of an agent was created, kept or removed."),
  "agent.ask_first_applied": z
    .object({
      asked: z.unknown().optional(),
      applied: z.boolean().optional(),
      verified: z.boolean().optional(),
      reason: z.union([z.string(), z.null()]).optional(),
    })
    .describe("The ask-before-executing mode of an agent was applied."),
  "agent.turn_ended": z
    .object({
      status: z.string(),
      reason: z.union([z.string(), z.null()]).optional(),
    })
    .describe("A turn of an agent ended."),
  "agent.worktree_handoff": z
    .object({
      branch: z.string(),
      path: z.string(),
      files: z.array(z.string()),
    })
    .describe("A worktree agent ended a turn and handed its work over."),
  "agent.resumed": z
    .object({ mode: z.string() })
    .describe("The root of an interrupted session was resumed."),
  "agent.unloaded": z
    .object({ reason: z.string() })
    .describe("An idle agent process was unloaded."),
  "agent.prompt.opening": z
    .object({ text: z.string() })
    .describe("The opening prompt given to an agent when its process starts."),
  "agent.prompt.sent": z
    .object({
      text: z.string(),
      reason: z.string(),
      mail: z.array(z.number().int().positive()).optional(),
      cause,
    })
    .describe(
      "An input the runtime sent to an agent, with its whole text and the mail it carried.",
    ),
  "agent.prompt.returned": z
    .object({ reason: z.string(), status: z.string().optional(), cause })
    .describe("Why an input the runtime sent to an agent ended."),
  "agent.turn_started": z
    .object({ reason: z.string(), cause })
    .describe("A turn of an agent started, with the reason it started."),
  "agent.exited": z
    .object({
      reason: z.string(),
      code: z.union([z.number(), z.null()]).optional(),
      signal: z.union([z.string(), z.null()]).optional(),
    })
    .describe("The process of an agent exited, with what is known about it."),
  "mailbox.unread": z
    .object({
      id: z.unknown().optional(),
      kind: z.unknown().optional(),
      payload: z.unknown().optional(),
      at: z.unknown().optional(),
    })
    .describe(
      "A piece of unread mail was recorded so that it survives a restart.",
    ),
  "mail.posted": z
    .object({
      recipient: z.string(),
      kind: z.string(),
      id: z.number().int().positive().optional(),
      payload: z.unknown().optional(),
      atBoundary: z.boolean(),
      wakes: z.boolean(),
      reason: z.string(),
      cause,
    })
    .describe("A piece of mail was put into a mailbox."),
  "mail.delivered": z
    .object({
      recipient: z.string(),
      mail: z.array(z.object({ id: z.number(), kind: z.string() })),
      cause,
    })
    .describe("The mail of a mailbox was taken by its owner."),
  "mail.woken": z
    .object({
      recipient: z.string(),
      reason: z.string(),
      kind: z.string().optional(),
      cause,
    })
    .describe("An idle agent started a turn because of a piece of mail."),
  "daemon.started": z
    .object({ pid: z.number().optional(), recovered: z.boolean().optional() })
    .describe("The daemon started and read the sessions again."),
  "daemon.stopped": z
    .object({ reason: z.string() })
    .describe("The daemon stopped the sessions."),
  "daemon.leftover_killed": z
    .object({
      pid: z.number().optional(),
      pgid: z.union([z.number(), z.null()]).optional(),
    })
    .describe("A process a previous daemon left behind was killed."),
  "board.channel_created": z
    .object({
      name: z.string().optional(),
      createdAt: z.unknown().optional(),
      default: z.boolean().optional(),
    })
    .describe("A channel was created on the message board."),
  "board.post_created": z
    .object({
      post: z.unknown().optional(),
      channel: z.string().optional(),
      thread: z.unknown().optional(),
      author: z.string().optional(),
      time: z.unknown().optional(),
      body: z.string().optional(),
      mentions: z.unknown().optional(),
      system: z.boolean().optional(),
      sourceSeq: z.unknown().optional(),
    })
    .describe("A post was written on the message board."),
  "board.subscribed": z
    .object({
      channel: z.string().optional(),
      thread: z.number().optional(),
    })
    .describe("An agent subscribed to a channel or a thread."),
  "board.unsubscribed": z
    .object({
      channel: z.string().optional(),
      thread: z.number().optional(),
    })
    .describe("An agent unsubscribed from a channel or a thread."),
  "runtime.effect_failed": z
    .object({
      effect: z
        .string()
        .describe(
          "Which kind of effect failed: resume, cancel, worktree or snapshot.",
        ),
      target: z
        .string()
        .describe(
          "The agent path, session id or session directory the effect was for.",
        ),
      reason: z.string().describe("Why the effect failed."),
    })
    .describe(
      "A side effect failed: which effect, for whom, and why (D-38). The kind is a string, so a fifth effect needs no new event.",
    ),
  "runtime.tool_called": z
    .object({
      tool: z.string(),
      arguments: z.record(z.string(), z.unknown()),
    })
    .describe(
      "A collaboration tool the runtime owns was called by an agent (S-12; distinct from the agent's own tool call, `agent.tool_call`).",
    ),
  "runtime.tool_returned": z
    .object({
      tool: z.string(),
      result: z.unknown().optional(),
      errorCode: z.unknown().optional(),
      isError: z.boolean(),
      cause,
    })
    .describe(
      "A collaboration tool the runtime owns returned to its caller (S-12).",
    ),
  "message.user": z
    .object({ target: z.string(), text: z.string(), from: z.string() })
    .describe("The user sent a message to an agent."),
  "message.sent": z
    .object({
      from: z.string(),
      to: z.string(),
      text: z.string(),
      via: z.string(),
    })
    .describe("An agent sent a message or a task to another agent."),
  "permission.requested": z
    .object({
      title: z.string(),
      kind: z.string(),
      toolCallId: z.string().optional(),
      rawInput: z.unknown().optional(),
      pending: z.boolean().optional(),
      pendingId: z.number().int().positive().optional(),
      sessionId: z.string().optional(),
      description: z.string().optional(),
      context: z.unknown().optional(),
      options: z.unknown().optional(),
      rule: z.string().optional(),
      cause,
    })
    .describe("An agent asked for a permission."),
  "permission.decided": z
    .object({
      requestId: z.union([z.number(), z.null()]).optional(),
      rule: z.string().optional(),
      option: z.unknown().optional(),
      answer: z.unknown().optional(),
      reason: z.string().optional(),
      decidedBy: DECIDED_BY,
      cause,
    })
    .describe("A permission request was decided."),
  "question.requested": z
    .object({
      message: z.string(),
      mode: z.string(),
      requestedSchema: z.unknown().optional(),
      pending: z.boolean().optional(),
      pendingId: z.number().int().positive().optional(),
      sessionId: z.string().optional(),
      title: z.string().optional(),
      description: z.string().optional(),
      context: z.unknown().optional(),
      fields: z.unknown().optional(),
      rule: z.string().optional(),
      cause,
    })
    .describe("An agent asked a question."),
  "question.decided": z
    .object({
      requestId: z.union([z.number(), z.null()]).optional(),
      action: z.string(),
      content: z.unknown().optional(),
      reason: z.string().optional(),
      decidedBy: DECIDED_BY,
      cause,
    })
    .describe("A question of an agent was decided."),
} as const;

/**
 * The name of one event of the registry.
 */
export type EventKey = keyof typeof EVENT_SCHEMAS;

/**
 * The data of one event of the registry, inferred from its schema.
 *
 * @template K - The name of the event.
 */
export type EventData<K extends EventKey> = z.infer<(typeof EVENT_SCHEMAS)[K]>;
