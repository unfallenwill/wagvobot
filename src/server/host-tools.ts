/**
 * The twenty host-side tools (FR-H-1).
 *
 * The tools are the ones of the table of 6.9 and nothing else. Every one of
 * them validates its input, answers with a structured result and carries a
 * human-readable text fallback, so that a host without the interface can use
 * it (FR-U-17).
 *
 * @file The twenty host-side tools.
 */
import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { BoardError } from "../runtime/board.js";
import { RuntimeFacade, type OperationResult } from "../runtime/runtime.js";
import {
  SESSION_ID_PATTERN,
  isValidSessionId,
  type Session,
} from "../runtime/session.js";

/**
 * The schema of the session id a host tool takes.
 *
 * The pattern is the same one the runtime uses before it builds a path, so the
 * tool listing and the boundary check cannot drift apart.
 */
const sessionIdSchema = z
  .string()
  .regex(
    SESSION_ID_PATTERN,
    "A session id looks like s-<time>-<noise> and holds no path.",
  );

/**
 * One host-side tool.
 */
export interface HostToolDefinition {
  /** The name the host calls the tool by. */
  readonly name: string;
  /** What the tool does, what it returns and what it raises. */
  readonly description: string;
  /** The shape of the arguments, as a zod object. */
  readonly inputSchema: z.ZodObject<z.ZodRawShape>;
  /** The tool itself. */
  readonly call: (
    args: Record<string, unknown>,
    facade: RuntimeFacade,
  ) => Promise<OperationResult> | OperationResult;
}

/**
 * The limits a session may be given.
 */
const limitsShape = {
  concurrency: z.number().int().positive().optional(),
  livingAgents: z.number().int().positive().optional(),
  depth: z.number().int().min(0).optional(),
  turnTimeoutMs: z.number().int().positive().optional(),
  activeTimeMs: z.number().int().positive().optional(),
  maxTokens: z.number().int().positive().optional(),
  maxCost: z.number().positive().optional(),
  waitAgentMinMs: z.number().int().positive().optional(),
  waitAgentMaxMs: z.number().int().positive().optional(),
  waitAgentDefaultMs: z.number().int().positive().optional(),
  idleUnloadMs: z.number().int().positive().optional(),
};

/**
 * The twenty host-side tools before their session id is guarded.
 */
const HOST_TOOL_DEFINITIONS: readonly HostToolDefinition[] = [
  {
    name: "wagvobot",
    description:
      "Opens the WagvoBot interface. With a session id it opens that session; without one it lists the sessions and their states. Returns the interface of the session.",
    inputSchema: z.object({
      session_id: sessionIdSchema.optional().describe("The session to open."),
    }),
    call: (args, facade) =>
      facade.wagvobot(
        typeof args.session_id === "string" ? args.session_id : undefined,
      ),
  },
  {
    name: "host_status",
    description:
      "Reports the version of the daemon, the configuration directory it uses, the agent kinds it knows and the interface locale. Returns the version, the configuration directory, the kinds and the locale.",
    inputSchema: z.object({}),
    call: (_args, facade) => facade.hostStatus(),
  },
  {
    name: "session_create",
    description:
      "Creates a session: an agent kind, the working directory, a title and the limits it starts with. An agent kind that cannot be governed by the permission rules is only created when confirm_unmanaged is true. Returns the id and the state of the new session. Raises an error when the kind is not known, when it needs the confirmation, or when the working directory does not exist.",
    inputSchema: z.object({
      agent_kind: z.string().describe("The kind of agent the session runs."),
      workspace: z.string().describe("The working directory of the session."),
      title: z.string().optional().describe("The title of the session."),
      limits: z.object(limitsShape).optional().describe("The limits."),
      confirm_unmanaged: z
        .boolean()
        .optional()
        .describe(
          "Whether the user confirmed an agent that cannot be governed by the permission rules.",
        ),
    }),
    call: (args, facade) =>
      facade.sessionCreate({
        agentKind: String(args.agent_kind),
        workspace: String(args.workspace),
        ...(typeof args.title === "string" ? { title: args.title } : {}),
        ...(args.limits ? { limits: args.limits as never } : {}),
        ...(args.confirm_unmanaged === true ? { confirmUnmanaged: true } : {}),
      }),
  },
  {
    name: "session_list",
    description:
      "Lists the sessions and their states, read from the snapshots on disk, so that it also works when the daemon is not running. Returns the list.",
    inputSchema: z.object({}),
    call: (_args, facade) => facade.sessionList(),
  },
  {
    name: "session_get",
    description:
      "Returns the snapshot of one session: its state, its kind, its working directory and how many items wait for the user. Raises an error when the session does not exist.",
    inputSchema: z.object({
      session_id: sessionIdSchema.describe("The session to look at."),
    }),
    call: (args, facade) => facade.sessionGet(String(args.session_id)),
  },
  {
    name: "session_send",
    description:
      "Sends a message to an agent of a session; the default is the root. An idle agent starts a turn, a busy agent receives it at the next message boundary. Returns the path of the agent the message went to.",
    inputSchema: z.object({
      session_id: sessionIdSchema.describe("The session to write to."),
      target: z.string().optional().describe("The path of the agent."),
      text: z.string().describe("What to say."),
    }),
    call: (args, facade) =>
      facade.sessionSend(
        String(args.session_id),
        String(args.target ?? "/root"),
        String(args.text),
      ),
  },
  {
    name: "session_resume",
    description:
      "Continues a session that was paused or interrupted. A paused session goes back to idle when its limits allow it. An interrupted session gets its root back: the original ACP session when the kind can load one (mode load), otherwise a fresh root with a digest of the session (mode fresh). Returns the state of the session, whether it was resumed and the mode.",
    inputSchema: z.object({
      session_id: sessionIdSchema.describe("The session to continue."),
    }),
    call: (args, facade) => facade.sessionResume(String(args.session_id)),
  },
  {
    name: "session_stop",
    description:
      "Ends a session: the turns are cancelled, the agents are closed and the worktrees are kept. Returns the id of the session that was ended.",
    inputSchema: z.object({
      session_id: sessionIdSchema.describe("The session to end."),
    }),
    call: (args, facade) => facade.sessionStop(String(args.session_id)),
  },
  {
    name: "session_delete",
    description:
      "Deletes the record of a session. Only an ended session may be deleted, and one whose worktrees still hold changes needs the force flag. Returns the id of the session.",
    inputSchema: z.object({
      session_id: sessionIdSchema.describe("The session to delete."),
      force: z
        .boolean()
        .optional()
        .describe("Whether the changes are discarded."),
    }),
    call: (args, facade) =>
      facade.sessionDelete(String(args.session_id), args.force === true),
  },
  {
    name: "session_set_limits",
    description:
      "Changes the limits of a session: the concurrency slots, the living agents, the depth, the turn timeout, the active time and the budget. Returns the limits that are in force.",
    inputSchema: z.object({
      session_id: sessionIdSchema.describe("The session to change."),
      limits: z.object(limitsShape).describe("The limits to change."),
    }),
    call: (args, facade) =>
      facade.sessionSetLimits(String(args.session_id), args.limits as never),
  },
  {
    name: "session_export",
    description:
      "Exports a session as Markdown: its information, the conversation with the root, the direct conversations with the other agents, the agent tree with each state and usage, the worktrees and the unanswered pending items. Returns the Markdown.",
    inputSchema: z.object({
      session_id: sessionIdSchema.describe("The session to export."),
    }),
    call: (args, facade) => facade.sessionExport(String(args.session_id)),
  },
  {
    name: "agent_action",
    description:
      "Interrupts or closes an agent of a session. Returns the path of the agent and what was done to it.",
    inputSchema: z.object({
      session_id: sessionIdSchema.describe("The session the agent belongs to."),
      path: z.string().describe("The canonical path of the agent."),
      action: z
        .enum(["interrupt", "close"])
        .describe("What to do to the agent."),
    }),
    call: async (args, facade) => {
      const session = facade.state.sessions.get(String(args.session_id));
      if (!session) {
        return {
          text: `There is no session with the id ${String(args.session_id)}.`,
          structured: { error: "no session" },
          isError: true,
        };
      }
      const target = String(args.path);
      const node = session.tree.get(target);
      if (!node) {
        return {
          text: `There is no agent at ${target}.`,
          structured: { error: "no agent" },
          isError: true,
        };
      }
      const status = args.action === "close" ? "shutdown" : "interrupted";
      session.setAgentStatus(target, status);
      if (args.action === "close") {
        const handle = session.handles.get(target);
        if (handle) {
          await session.closeHandle(target, handle);
          session.handles.delete(target);
        }
        const worktree = await closeWorktree(facade, session, target);
        const summary = worktree
          ? `The agent ${target} was closed. ${worktree.note}`
          : `The agent ${target} was closed.`;
        session.postRuntimeSummary(summary, undefined, target);
        return {
          text: `${summary} The agent is ${node.status}.`,
          structured: {
            path: target,
            status: node.status,
            ...(worktree
              ? {
                  worktree: {
                    removed: worktree.removed,
                    branch: worktree.branch,
                    changedFiles: worktree.changedFiles,
                  },
                }
              : {}),
          },
        };
      }
      return {
        text: `The agent ${target} is ${node.status}.`,
        structured: { path: target, status: node.status },
      };
    },
  },
  {
    name: "agent_worktree",
    description:
      "Keeps or discards the worktree of an agent. A worktree with uncommitted changes is kept until it is discarded. Returns the path and what was done.",
    inputSchema: z.object({
      session_id: sessionIdSchema.describe("The session the agent belongs to."),
      path: z.string().describe("The canonical path of the agent."),
      action: z.enum(["keep", "discard"]).describe("What to do."),
    }),
    call: async (args, facade) => {
      const session = facade.state.sessions.get(String(args.session_id));
      if (!session) {
        return {
          text: `There is no session with the id ${String(args.session_id)}.`,
          structured: { error: "no session" },
          isError: true,
        };
      }
      const target = String(args.path);
      const node = session.tree.get(target);
      if (!node?.worktree) {
        return {
          text: `The agent ${target} has no worktree.`,
          structured: { error: "no worktree" },
          isError: true,
        };
      }
      if (args.action === "keep") {
        const kept = session.log.append("agent.worktree_changed", target, {
          action: "keep",
          branch: node.worktree.branch,
          path: node.worktree.path,
        });
        session.apply(kept);
        return {
          text: `The worktree of ${target} is kept.`,
          structured: { path: target, discarded: false },
        };
      }
      const outcome = await discardWorktree(
        facade,
        session,
        target,
        node.worktree,
      );
      return {
        text: outcome.removed
          ? `The worktree of ${target} is discarded; its branch ${outcome.branch} is deleted.`
          : `The worktree of ${target} is discarded.`,
        structured: {
          path: target,
          discarded: true,
          removed: outcome.removed,
          branch: outcome.branch,
        },
      };
    },
  },
  {
    name: "events_wait",
    description:
      "Waits for the events of a session after a cursor and returns them; long text is cut short and marked. At most 200 events per call. Returns the events.",
    inputSchema: z.object({
      session_id: sessionIdSchema.describe("The session to read."),
      after: z.number().int().min(0).optional().describe("The cursor."),
      timeout_ms: z
        .number()
        .int()
        .min(5000)
        .max(60000)
        .optional()
        .describe("How long to wait, between 5 and 60 seconds."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(200)
        .optional()
        .describe("How many events at most."),
    }),
    call: (args, facade) =>
      facade.eventsWait(
        String(args.session_id),
        Number(args.after ?? 0),
        Number(args.limit ?? 200),
      ),
  },
  {
    name: "event_get",
    description:
      "Returns one event of a session with its whole text. Raises an error when the event does not exist.",
    inputSchema: z.object({
      session_id: sessionIdSchema.describe("The session to read."),
      seq: z.number().int().min(1).describe("The number of the event."),
    }),
    call: (args, facade) =>
      facade.eventGet(String(args.session_id), Number(args.seq)),
  },
  {
    name: "decision_list",
    description:
      "Lists the items that wait for the user in a session: the permission requests and the questions. Returns the items.",
    inputSchema: z.object({
      session_id: sessionIdSchema.describe("The session to read."),
    }),
    call: (args, facade) => {
      const session = facade.state.sessions.get(String(args.session_id));
      if (!session) {
        return {
          text: `There is no session with the id ${String(args.session_id)}.`,
          structured: { error: "no session" },
          isError: true,
        };
      }
      const items = session.decisions.list();
      return {
        text:
          items.length === 0
            ? "Nothing waits for the user."
            : `${items.length} item(s) wait for the user.`,
        structured: { items },
      };
    },
  },
  {
    name: "decision_respond",
    description:
      "Answers an item that waits for the user: the option to choose for a permission request, or the fields of a question. Returns the item that was answered.",
    inputSchema: z.object({
      session_id: sessionIdSchema.describe("The session the item belongs to."),
      request_id: z.number().int().min(1).describe("The number of the item."),
      option: z.string().optional().describe("The option to choose."),
      answer: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("The fields of a question."),
    }),
    call: (args, facade) => {
      const session = facade.state.sessions.get(String(args.session_id));
      if (!session) {
        return {
          text: `There is no session with the id ${String(args.session_id)}.`,
          structured: { error: "no session" },
          isError: true,
        };
      }
      const answered = session.answerDecision(Number(args.request_id), {
        ...(typeof args.option === "string" ? { option: args.option } : {}),
        ...(args.answer && typeof args.answer === "object"
          ? { answer: args.answer as Record<string, unknown> }
          : {}),
      });
      if (!answered) {
        return {
          text: `Nothing waits with the number ${String(args.request_id)}.`,
          structured: { error: "no item" },
          isError: true,
        };
      }
      // The audit event is written by whoever created the item, because only
      // it knows the rule that was asked and the decision the agent got back
      // (FR-P-8); writing it here too would duplicate it.
      return {
        text: `The item ${answered.id} was answered.`,
        structured: { item: answered },
      };
    },
  },
  {
    name: "board_read",
    description:
      "Reads the message board of a session: the channels, the threads of a channel, one thread, one post with its whole body, or the posts that match a search. A list is paginated by a cursor, 20 items by default, and carries previews only. Raises an error when the session, the channel, the thread or the post does not exist.",
    inputSchema: z.object({
      session_id: sessionIdSchema.describe("The session to read."),
      channel: z.string().optional().describe("The channel to list."),
      thread_id: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("The thread to read."),
      post_id: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("The post to read."),
      query: z.string().optional().describe("The text to search for."),
      cursor: z.string().optional().describe("The cursor of the page."),
      limit: z.number().int().positive().optional().describe("The page size."),
    }),
    call: (args, facade) => {
      const session = facade.state.sessions.get(String(args.session_id));
      if (!session) {
        return noSession(String(args.session_id));
      }
      try {
        return readBoard(args, session);
      } catch (error) {
        return boardFailure(error);
      }
    },
  },
  {
    name: "board_post",
    description:
      "Posts to the message board of a session as the user: a new thread in a channel, or a reply in a thread. The agents named in mentions are notified once. Returns the number of the post, its channel and its thread. Raises an error when neither or both of channel and thread_id are given, when the body is empty, when a mentioned agent is not in the tree, or when the target does not exist.",
    inputSchema: z.object({
      session_id: sessionIdSchema.describe("The session to post in."),
      text: z.string().describe("What to post."),
      channel: z.string().optional().describe("The channel to post in."),
      thread_id: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("The thread to reply in."),
      mentions: z
        .array(z.string())
        .optional()
        .describe("The agents to notify once."),
    }),
    call: (args, facade) => {
      const session = facade.state.sessions.get(String(args.session_id));
      if (!session) {
        return noSession(String(args.session_id));
      }
      try {
        return writeBoard(args, session);
      } catch (error) {
        return boardFailure(error);
      }
    },
  },
  {
    name: "agents_list",
    description:
      "Lists the agent kinds with their launch command, whether they are installed and what the last probe found. With a probe it probes that kind, and it refuses a kind that is not authorised. Returns the kinds.",
    inputSchema: z.object({
      probe: z.string().optional().describe("The kind to probe."),
    }),
    call: (args, facade) =>
      facade.agentsList(
        typeof args.probe === "string" ? args.probe : undefined,
      ),
  },
];

/**
 * The answer of a tool whose session id cannot be used.
 *
 * @param value - What the caller handed in, or undefined when it was absent.
 * @returns The answer of the tool.
 */
function invalidSessionAnswer(value: unknown): OperationResult {
  const shown = value === undefined ? "nothing" : JSON.stringify(value);
  return {
    text: `The session id ${shown} is not valid: a session id looks like s-<time>-<noise> and holds no path.`,
    structured: { error: "invalid session id" },
    isError: true,
  };
}

/**
 * Checks the session id a host tool was called with.
 *
 * @param args - The arguments of the call.
 * @param optional - Whether the tool may be called without an id.
 * @returns The answer to give instead, or null when the id may be used.
 */
function sessionIdProblem(
  args: Record<string, unknown>,
  optional: boolean,
): OperationResult | null {
  const value = args.session_id;
  if (value === undefined) return optional ? null : invalidSessionAnswer(value);
  if (typeof value !== "string" || !isValidSessionId(value)) {
    return invalidSessionAnswer(value);
  }
  return null;
}

/**
 * Guards the session id of a tool before the tool can act on it.
 *
 * @param tool - The tool to guard.
 * @returns The tool, with its session id checked at the boundary.
 */
function guardSessionId(tool: HostToolDefinition): HostToolDefinition {
  const field = tool.inputSchema.shape.session_id;
  if (field === undefined) return tool;
  const optional = field instanceof z.ZodOptional;
  return {
    ...tool,
    call: (args, facade) => {
      const problem = sessionIdProblem(args, optional);
      if (problem) return problem;
      return tool.call(args, facade);
    },
  };
}

/**
 * The twenty host-side tools of the host, with their session id guarded.
 */
export const HOST_TOOLS: readonly HostToolDefinition[] =
  HOST_TOOL_DEFINITIONS.map(guardSessionId);

/**
 * The answer of a host tool whose session is not there.
 *
 * @param id - The session id the caller named.
 * @returns The answer.
 */
function noSession(id: string): OperationResult {
  return {
    text: `There is no session with the id ${id}.`,
    structured: { error: "no session" },
    isError: true,
  };
}

/**
 * The answer of a board tool that failed.
 *
 * @param error - What the board raised.
 * @returns The answer.
 */
function boardFailure(error: unknown): OperationResult {
  const code = error instanceof BoardError ? error.code : "board_failed";
  return {
    text: error instanceof Error ? error.message : String(error),
    structured: { error: code },
    isError: true,
  };
}

/**
 * Reads a positive integer, or says that the value is not one.
 *
 * @param value - What the caller handed in.
 * @returns The number, or null when it is not a positive integer.
 */
function positiveInteger(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Reads a positive integer the caller named, which has to be one.
 *
 * @param value - What the caller handed in.
 * @returns The positive integer the arguments named.
 * @throws BoardError when it is not a positive integer.
 */
function positiveNumber(value: unknown): number {
  const parsed = positiveInteger(value);
  if (parsed === null) {
    throw new BoardError(
      "invalid_id",
      "A post or thread number has to be a positive integer.",
    );
  }
  return parsed;
}

/**
 * The items of a page and the cursor of the next one.
 */
interface PageLike {
  /** The items the page holds. */
  readonly items: readonly unknown[];
  /** The cursor of the next page, when there is one. */
  readonly nextCursor?: string;
}

/**
 * The structured answer of a page.
 *
 * @param view - What the page shows.
 * @param key - The key the items are carried under.
 * @param page - The items and the cursor of the next page.
 * @returns The structured answer.
 */
function pageResult(
  view: string,
  key: string,
  page: PageLike,
): Record<string, unknown> {
  return {
    view,
    [key]: page.items,
    ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
  };
}

/**
 * Reads the view a board_read call asks for.
 *
 * @param args - The arguments of the call.
 * @param session - The session whose board is read.
 * @returns The answer of the tool.
 */
function readBoard(
  args: Record<string, unknown>,
  session: Session,
): OperationResult {
  const cursor = typeof args.cursor === "string" ? args.cursor : undefined;
  const limit = typeof args.limit === "number" ? args.limit : undefined;
  if (args.post_id !== undefined) {
    return readPostView(session, positiveNumber(args.post_id));
  }
  if (args.thread_id !== undefined) {
    return readThreadView(
      session,
      positiveNumber(args.thread_id),
      cursor,
      limit,
    );
  }
  if (typeof args.query === "string") {
    return searchView(session, args.query, cursor, limit);
  }
  if (typeof args.channel === "string") {
    return threadsView(session, args.channel, cursor, limit);
  }
  return channelsView(session, cursor, limit);
}

/**
 * The answer of reading one post.
 *
 * @param session - The session whose board is read.
 * @param postId - The number of the post.
 * @returns The answer of the tool.
 */
function readPostView(session: Session, postId: number): OperationResult {
  const post = session.board.readPost(postId);
  return {
    text: `The post ${post.id} was written by ${post.author} in ${post.channel}.`,
    structured: { view: "post", post },
  };
}

/**
 * The answer of reading one thread.
 *
 * @param session - The session whose board is read.
 * @param threadId - The number of the root post.
 * @param cursor - The cursor of the page of posts.
 * @param limit - How many posts the page holds at most.
 * @returns The answer of the tool.
 */
function readThreadView(
  session: Session,
  threadId: number,
  cursor: string | undefined,
  limit: number | undefined,
): OperationResult {
  const thread = session.board.readThread(threadId, cursor, limit);
  return {
    text: `The thread ${thread.id} holds ${thread.posts.length} post(s) on this page and ${thread.replyCount} repl(ies).`,
    structured: { view: "thread", thread },
  };
}

/**
 * The answer of searching the board.
 *
 * @param session - The session whose board is searched.
 * @param query - The text to look for.
 * @param cursor - The cursor of the page.
 * @param limit - How many matches the page holds at most.
 * @returns The answer of the tool.
 */
function searchView(
  session: Session,
  query: string,
  cursor: string | undefined,
  limit: number | undefined,
): OperationResult {
  const page = session.board.search(query, cursor, limit);
  return {
    text: `${page.items.length} post(s) match on this page.`,
    structured: pageResult("search", "posts", page),
  };
}

/**
 * The answer of listing the threads of a channel.
 *
 * @param session - The session whose board is read.
 * @param channel - The channel to list.
 * @param cursor - The cursor of the page.
 * @param limit - How many threads the page holds at most.
 * @returns The answer of the tool.
 */
function threadsView(
  session: Session,
  channel: string,
  cursor: string | undefined,
  limit: number | undefined,
): OperationResult {
  const page = session.board.listThreads(channel, cursor, limit);
  return {
    text: `The channel ${channel} holds ${page.items.length} thread(s) on this page.`,
    structured: pageResult("threads", "threads", page),
  };
}

/**
 * The answer of listing the channels.
 *
 * @param session - The session whose board is read.
 * @param cursor - The cursor of the page.
 * @param limit - How many channels the page holds at most.
 * @returns The answer of the tool.
 */
function channelsView(
  session: Session,
  cursor: string | undefined,
  limit: number | undefined,
): OperationResult {
  const page = session.board.listChannels(cursor, limit);
  return {
    text: `The board holds ${page.items.length} channel(s) on this page.`,
    structured: pageResult("channels", "channels", page),
  };
}

/**
 * The target a host board post names.
 */
interface HostPostTarget {
  /** The channel of a new thread, when one is named. */
  readonly channel?: string;
  /** The thread of a reply, when a valid one is named. */
  readonly thread?: number;
  /** Why the target cannot be used, when it cannot. */
  readonly error?: string;
}

/**
 * Reads and checks the target of a host board post.
 *
 * @param args - The arguments of the call.
 * @returns The channel, the thread, or the reason the target is not usable.
 */
function hostPostTarget(args: Record<string, unknown>): HostPostTarget {
  const channel = typeof args.channel === "string" ? args.channel : undefined;
  const thread =
    args.thread_id === undefined ? undefined : positiveInteger(args.thread_id);
  if (args.thread_id !== undefined && thread === null) {
    return { error: "A thread_id has to be a positive integer." };
  }
  if ((channel === undefined) === (thread === undefined)) {
    return {
      error:
        "Name exactly one target for a post: a channel for a new thread, or a thread_id for a reply.",
    };
  }
  return {
    ...(channel === undefined ? {} : { channel }),
    ...(thread === undefined || thread === null ? {} : { thread }),
  };
}

/**
 * Reads the agents a host board post names (FR-B-4).
 *
 * @param value - What the caller handed in.
 * @returns The agent paths, or null when the value is not a list of strings.
 */
function hostMentions(value: unknown): readonly string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  if (!value.every((entry) => typeof entry === "string")) return null;
  return value as string[];
}

/**
 * Writes one post as the user.
 *
 * @param args - The arguments of the call.
 * @param session - The session whose board is written.
 * @returns The answer of the tool.
 */
function writeBoard(
  args: Record<string, unknown>,
  session: Session,
): OperationResult {
  const target = hostPostTarget(args);
  if (target.error !== undefined) {
    return {
      text: target.error,
      structured: { error: "invalid target" },
      isError: true,
    };
  }
  const named = hostMentions(args.mentions);
  if (named === null) {
    return {
      text: "The mentions have to be a list of agent paths.",
      structured: { error: "invalid mentions" },
      isError: true,
    };
  }
  const outcome = session.postToBoard({
    author: "user",
    body: String(args.text ?? ""),
    mentions: named,
    ...(target.channel === undefined ? {} : { channel: target.channel }),
    ...(target.thread === undefined ? {} : { thread: target.thread }),
  });
  return {
    text: `The post ${outcome.post.id} was written to ${outcome.post.channel} in thread ${outcome.post.thread}.`,
    structured: { post: outcome.post, notified: outcome.notified },
  };
}

/**
 * The worktree the tree carries for an agent.
 */
interface AttachedWorktree {
  /** The branch the worktree is on. */
  readonly branch: string;
  /** Where the worktree lives. */
  readonly path: string;
}

/**
 * What the cleanup of a worktree did, for the answer of a tool.
 */
interface WorktreeOutcome {
  /** Whether the directory was removed. */
  readonly removed: boolean;
  /** The branch of the worktree. */
  readonly branch: string;
  /** The files that were still changed when the worktree was kept. */
  readonly changedFiles: readonly string[];
  /** What the user is told. */
  readonly note: string;
}

/**
 * Cleans up the worktree of an agent that is closed (FR-W-5).
 *
 * A worktree without uncommitted changes is removed and its branch is kept;
 * one that still holds changes is kept together with its branch, and the
 * answer says so.
 *
 * @param facade - The operations of the runtime.
 * @param session - The session the agent belongs to.
 * @param target - The canonical path of the agent.
 * @returns What the cleanup did, or null when the agent has no worktree.
 */
async function closeWorktree(
  facade: RuntimeFacade,
  session: Session,
  target: string,
): Promise<WorktreeOutcome | null> {
  const attached = session.tree.get(target)?.worktree;
  if (!attached) return null;
  const info = session.findWorktree(attached.path);
  if (!info) {
    return {
      removed: false,
      branch: attached.branch,
      changedFiles: [],
      note: `Its worktree at ${attached.path} is kept.`,
    };
  }
  const cleanup = await facade.state.worktrees.cleanup(info);
  const event = session.log.append("agent.worktree_changed", target, {
    action: cleanup.removed ? "remove" : "keep",
    branch: info.branch,
    path: info.path,
    changedFiles: cleanup.changedFiles,
    ...(cleanup.reason === undefined ? {} : { reason: cleanup.reason }),
  });
  session.apply(event);
  return {
    removed: cleanup.removed,
    branch: info.branch,
    changedFiles: cleanup.changedFiles,
    note: cleanup.removed
      ? `Its worktree was removed; the branch ${info.branch} is kept.`
      : `Its worktree still has uncommitted changes (${cleanup.changedFiles.join(", ")}); it and the branch ${info.branch} are kept.`,
  };
}

/**
 * Discards the worktree of an agent on request (FR-W-5).
 *
 * The worktree and its branch are removed, and the record of the session no
 * longer lists it.
 *
 * @param facade - The operations of the runtime.
 * @param session - The session the agent belongs to.
 * @param target - The canonical path of the agent.
 * @param attached - The worktree the tree carries for the agent.
 * @returns What the discard did.
 */
async function discardWorktree(
  facade: RuntimeFacade,
  session: Session,
  target: string,
  attached: AttachedWorktree,
): Promise<WorktreeOutcome> {
  const info = session.findWorktree(attached.path);
  if (!info) {
    const event = session.log.append("agent.worktree_changed", target, {
      action: "discard",
      branch: attached.branch,
      path: attached.path,
    });
    session.apply(event);
    return {
      removed: false,
      branch: attached.branch,
      changedFiles: [],
      note: "",
    };
  }
  const result = await facade.state.worktrees.discard(info);
  const event = session.log.append("agent.worktree_changed", target, {
    action: "discard",
    branch: info.branch,
    path: info.path,
    removed: result.removed,
    changedFiles: result.changedFiles,
    ...(result.reason === undefined ? {} : { reason: result.reason }),
  });
  session.apply(event);
  return {
    removed: result.removed,
    branch: info.branch,
    changedFiles: result.changedFiles,
    note: result.reason ?? "",
  };
}

/**
 * The tool of a name.
 *
 * @param name - The name the host called.
 * @returns The tool, or null when there is none.
 */
export function findHostTool(name: string): HostToolDefinition | null {
  return HOST_TOOLS.find((tool) => tool.name === name) ?? null;
}

/**
 * What the host may leave out when the tools are registered.
 */
export interface RegisterHostToolsOptions {
  /**
   * The names of the tools that another registration already owns.
   *
   * The App entry tool is registered by the MCP Apps helper, because it also
   * carries the UI metadata; this option keeps it from being registered a
   * second time under the same name.
   */
  readonly skip?: readonly string[];
}

/**
 * Turns the answer of an operation into what an MCP tool returns.
 *
 * Every result carries the structured answer as well as the text fallback,
 * so that a host with the interface can render it and a host without one can
 * still read it (FR-H-1, FR-U-17).
 *
 * @param answer - What the operation answered.
 * @returns The result of the MCP tool.
 */
export function toCallToolResult(answer: OperationResult): CallToolResult {
  return {
    content: [{ type: "text", text: answer.text }],
    structuredContent: answer.structured,
    ...(answer.isError ? { isError: true } : {}),
  };
}

/**
 * The answer of a host tool that threw.
 *
 * The structured answer names a stable code and carries the message, so that
 * a host reads the failure the same way it reads the tool's own refusals.
 *
 * @param error - What the tool threw.
 * @returns The answer to give instead of the exception.
 */
function hostToolFailure(error: unknown): OperationResult {
  const message = error instanceof Error ? error.message : String(error);
  return {
    text: message,
    structured: { error: "tool_failed", message },
    isError: true,
  };
}

/**
 * Registers the host-side tools on an MCP server.
 *
 * @param server - The server to register them on.
 * @param facade - The facade the tools work on.
 * @param options - The tools another registration already owns.
 * @returns The server, with the tools on it.
 */
export function registerHostTools(
  server: McpServer,
  facade: RuntimeFacade,
  options: RegisterHostToolsOptions = {},
): McpServer {
  const skip = new Set(options.skip ?? []);
  for (const tool of HOST_TOOLS) {
    if (skip.has(tool.name)) continue;
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: tool.inputSchema },
      async (args: Record<string, unknown>) => {
        // A tool that throws must not escape the invocation boundary: the
        // failure is answered as a structured error, like every refusal.
        try {
          return toCallToolResult(await tool.call(args, facade));
        } catch (error) {
          return toCallToolResult(hostToolFailure(error));
        }
      },
    );
  }
  return server;
}
