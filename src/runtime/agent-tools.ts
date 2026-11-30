/**
 * The collaboration tools the agents use (FR-G-3..FR-G-6).
 *
 * The tools are transport-independent: they take the identity of the caller
 * and the session it belongs to, and they answer. The server tier binds them
 * to the MCP server on `/agent`.
 *
 * The identity comes from the token of the caller and from nothing else: a
 * tool argument can never change who the caller is (FR-G-2).
 *
 * @file The collaboration tools of the agents.
 */
import { z } from "zod";
import { BoardError } from "./board.js";
import {
  coordinationState,
  DEFAULT_COORDINATION_POLICY,
} from "./coordination.js";
import {
  DEPTH_LIMITED_TOOL_NAMES,
  depthOfAgent,
  isDescendantPath,
  type CoordinationPolicy,
  type CoordinationState,
} from "./kernel/policy.js";
import { formatMailLine } from "./mail-delivery.js";
import type { Session } from "./session.js";
import { isValidTaskName, type AgentNode } from "./tree.js";
import type { TokenIdentity } from "./tokens.js";
import type { AgentToolErrorCode, PermissionMatcher } from "./types.js";

/**
 * What a tool answers.
 */
export interface AgentToolResult {
  /** The text the caller sees. */
  readonly text: string;
  /** The structured answer, when there is one. */
  readonly structured?: Record<string, unknown>;
  /** Whether the call failed. */
  readonly isError?: boolean;
}

/**
 * What a tool needs to do its work.
 */
export interface AgentToolContext {
  /** Who the caller is; it comes from the token alone. */
  readonly identity: TokenIdentity;
  /** The session the caller belongs to. */
  readonly session: Session;
  /** How the adapter recognises the options of the agent. */
  readonly matchPermission: PermissionMatcher;
  /** The coordination policy the tool consults; the default one otherwise. */
  readonly policy?: CoordinationPolicy;
}

/**
 * The definition of one collaboration tool.
 */
export interface AgentToolDefinition {
  /** The name the agent calls the tool by. */
  readonly name: string;
  /** What the tool does, what it returns and what it raises. */
  readonly description: string;
  /** The shape of the arguments. */
  readonly inputSchema: z.ZodObject<z.ZodRawShape>;
  /** The tool itself. */
  readonly call: (
    args: Record<string, unknown>,
    context: AgentToolContext,
  ) => AgentToolResult | Promise<AgentToolResult>;
}

/**
 * The answer of a tool that failed.
 *
 * @param text - What went wrong.
 * @param code - The error code the agent may branch on, when there is one.
 * @returns The answer.
 */
function failure(text: string, code?: AgentToolErrorCode): AgentToolResult {
  return {
    text,
    isError: true,
    ...(code === undefined ? {} : { structured: { code } }),
  };
}

/**
 * The answer of a tool that worked.
 *
 * @param text - What happened.
 * @param structured - The structured answer.
 * @returns The answer.
 */
function success(
  text: string,
  structured?: Record<string, unknown>,
): AgentToolResult {
  return { text, ...(structured ? { structured } : {}) };
}

/**
 * Whether a path is below another one.
 *
 * @param ancestor - The path of the ancestor.
 * @param path - The path to check.
 * @returns Whether the path is a descendant of the ancestor.
 */
export function isDescendant(ancestor: string, path: string): boolean {
  return isDescendantPath(ancestor, path);
}

/**
 * The policy a tool consults.
 *
 * A context may name its own policy; the default one is the v1 rules.
 *
 * @param context - The context of the call.
 * @returns The policy to consult.
 */
function policyOf(context: AgentToolContext): CoordinationPolicy {
  return context.policy ?? DEFAULT_COORDINATION_POLICY;
}

/**
 * The node of an agent of the tree.
 *
 * @param session - The session the tree belongs to.
 * @param path - The canonical path of the agent.
 * @returns The node, or null when the tree does not hold it.
 */
function nodeOf(session: Session, path: string): AgentNode | null {
  return session.tree.get(path);
}

/**
 * The answer of a board tool that failed.
 *
 * @param error - What the board raised.
 * @returns The answer.
 */
function boardFailure(error: unknown): AgentToolResult {
  if (error instanceof BoardError) return failure(error.message);
  return failure(error instanceof Error ? error.message : String(error));
}

/**
 * Reads a positive post or thread number from the arguments.
 *
 * @param value - What the caller handed in.
 * @returns The number, or null when it is not a positive integer.
 */
function positiveNumber(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Reads the paging arguments of a board tool.
 *
 * @param args - The arguments of the call.
 * @returns The cursor and the page size, when they were given.
 */
function paging(args: Record<string, unknown>): {
  cursor?: string;
  limit?: number;
} {
  const cursor = typeof args.cursor === "string" ? args.cursor : undefined;
  const limit = typeof args.limit === "number" ? args.limit : undefined;
  return {
    ...(cursor === undefined ? {} : { cursor }),
    ...(limit === undefined ? {} : { limit }),
  };
}

/**
 * Reads the mentions of a board post.
 *
 * @param value - What the caller handed in.
 * @returns The agent paths, or null when the value is not a list of strings.
 */
function mentions(value: unknown): readonly string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  if (!value.every((entry) => typeof entry === "string")) return null;
  return value as string[];
}

/**
 * The target a board post names.
 */
interface PostTarget {
  /** The channel of a new thread, when one is named. */
  readonly channel?: string;
  /** The thread of a reply, when a valid one is named. */
  readonly thread?: number;
  /** Why the target cannot be used, when it cannot. */
  readonly error?: string;
}

/**
 * Reads and checks the target of a board post.
 *
 * @param args - The arguments of the call.
 * @returns The channel, the thread, or the reason the target is not usable.
 */
function postTarget(args: Record<string, unknown>): PostTarget {
  const channel = typeof args.channel === "string" ? args.channel : undefined;
  const asked = args.thread_id;
  const thread = asked === undefined ? undefined : positiveNumber(asked);
  if ((channel === undefined) === (thread === undefined)) {
    return {
      error:
        "Name exactly one target for a post: a channel for a new thread, or a thread_id for a reply.",
    };
  }
  if (asked !== undefined && thread === null) {
    return { error: "A thread_id has to be a positive integer." };
  }
  return {
    ...(channel === undefined ? {} : { channel }),
    ...(thread === undefined || thread === null ? {} : { thread }),
  };
}

/**
 * Writes one post through the board_post tool.
 *
 * @param args - The arguments of the call.
 * @param context - Who is posting and in which session.
 * @returns The answer of the tool.
 */
function boardPost(
  args: Record<string, unknown>,
  context: AgentToolContext,
): AgentToolResult {
  const target = postTarget(args);
  if (target.error !== undefined) return failure(target.error);
  const named = mentions(args.mentions);
  if (named === null) {
    return failure("The mentions have to be a list of agent paths.");
  }
  try {
    const outcome = context.session.postToBoard({
      author: context.identity.agentPath,
      body: String(args.text ?? ""),
      ...(target.channel === undefined ? {} : { channel: target.channel }),
      ...(target.thread === undefined ? {} : { thread: target.thread }),
      mentions: named,
    });
    return success(
      `The post ${outcome.post.id} was written to ${outcome.post.channel} in thread ${outcome.post.thread}.`,
      { post: outcome.post, notified: outcome.notified },
    );
  } catch (error) {
    return boardFailure(error);
  }
}

/**
 * The tools of the message board (FR-G-3).
 *
 * The identity of the caller comes from the token-bound context, so a call
 * can never post under another name (FR-G-2). Every tool validates its input
 * and answers with a structured result and a text fallback.
 *
 * @returns The definitions of the board tools.
 */
function boardTools(): AgentToolDefinition[] {
  return [
    {
      name: "board_create_channel",
      description:
        "Creates a channel on the message board of the session. Returns the name and the creation time of the channel. Raises an error when the name is not lowercase letters, digits, underscores or dashes, or when the channel already exists.",
      inputSchema: z.object({
        name: z.string().describe("The name of the new channel."),
      }),
      call: (args, context) => {
        const name = String(args.name ?? "");
        try {
          const created = context.session.createBoardChannel(
            name,
            context.identity.agentPath,
          );
          return success(`The channel ${created.name} was created.`, {
            channel: created,
          });
        } catch (error) {
          return boardFailure(error);
        }
      },
    },
    {
      name: "board_list_channels",
      description:
        "Lists the channels of the message board, with their creation time and how many threads and posts they hold. Returns a page of channels and the cursor of the next page; the page holds 20 channels unless another limit is given.",
      inputSchema: z.object({
        cursor: z.string().optional().describe("The cursor of the page."),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("The page size."),
      }),
      call: (args, context) => {
        try {
          const page = context.session.board.listChannels(...pageArgs(args));
          return success(
            `The board holds ${page.items.length} channel(s) on this page.`,
            {
              channels: page.items,
              ...(page.nextCursor === undefined
                ? {}
                : { nextCursor: page.nextCursor }),
            },
          );
        } catch (error) {
          return boardFailure(error);
        }
      },
    },
    {
      name: "board_list_threads",
      description:
        "Lists the threads of a channel, the most recently active first, with the author and a preview of the root post and how many replies the thread holds. Returns a page of threads and the cursor of the next page. Raises an error when the channel does not exist.",
      inputSchema: z.object({
        channel: z.string().describe("The channel to list."),
        cursor: z.string().optional().describe("The cursor of the page."),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("The page size."),
      }),
      call: (args, context) => {
        try {
          const page = context.session.board.listThreads(
            String(args.channel ?? ""),
            ...pageArgs(args),
          );
          return success(
            `The channel ${String(args.channel ?? "")} holds ${page.items.length} thread(s) on this page.`,
            {
              channel: String(args.channel ?? ""),
              threads: page.items,
              ...(page.nextCursor === undefined
                ? {}
                : { nextCursor: page.nextCursor }),
            },
          );
        } catch (error) {
          return boardFailure(error);
        }
      },
    },
    {
      name: "board_post",
      description:
        "Writes a post to the message board: a new thread in a channel, or a reply in an existing thread. Returns the number of the post, its channel and its thread. Raises an error when neither or both of channel and thread_id are given, when the body is empty, or when the channel or thread does not exist. Your post subscribes you to its thread and notifies the subscribers and the agents you name.",
      inputSchema: z.object({
        text: z.string().describe("The body of the post."),
        channel: z.string().optional().describe("The channel of a new thread."),
        thread_id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("The thread of a reply."),
        mentions: z
          .array(z.string())
          .optional()
          .describe("The agents to notify once."),
      }),
      call: (args, context) => boardPost(args, context),
    },
    {
      name: "board_read_thread",
      description:
        "Reads one thread of the message board, oldest post first, with previews of the bodies and the number of replies. Returns the thread and a page of its posts with the cursor of the next page. Raises an error when the thread does not exist.",
      inputSchema: z.object({
        thread_id: z
          .number()
          .int()
          .positive()
          .describe("The number of the thread."),
        cursor: z.string().optional().describe("The cursor of the page."),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("The page size."),
      }),
      call: (args, context) => {
        const threadId = positiveNumber(args.thread_id);
        if (threadId === null) {
          return failure("A thread_id has to be a positive integer.");
        }
        try {
          const thread = context.session.board.readThread(
            threadId,
            ...pageArgs(args),
          );
          return success(
            `The thread ${thread.id} holds ${thread.posts.length} post(s) on this page and ${thread.replyCount} repl(ies).`,
            { thread },
          );
        } catch (error) {
          return boardFailure(error);
        }
      },
    },
    {
      name: "board_read_post",
      description:
        "Reads one post of the message board with its whole body, its author, its channel and its thread. Returns the post. Raises an error when the post does not exist.",
      inputSchema: z.object({
        post_id: z
          .number()
          .int()
          .positive()
          .describe("The number of the post."),
      }),
      call: (args, context) => {
        const postId = positiveNumber(args.post_id);
        if (postId === null) {
          return failure("A post_id has to be a positive integer.");
        }
        try {
          const post = context.session.board.readPost(postId);
          return success(
            `The post ${post.id} was written by ${post.author} in ${post.channel}.`,
            { post },
          );
        } catch (error) {
          return boardFailure(error);
        }
      },
    },
    {
      name: "board_search",
      description:
        "Searches the bodies of the posts of the message board, without case, the newest match first. Returns a page of matching posts with previews and the cursor of the next page. The whole body comes from board_read_post. Raises an error when the query is empty.",
      inputSchema: z.object({
        query: z.string().describe("The text to look for."),
        cursor: z.string().optional().describe("The cursor of the page."),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("The page size."),
      }),
      call: (args, context) => {
        try {
          const page = context.session.board.search(
            String(args.query ?? ""),
            ...pageArgs(args),
          );
          return success(`${page.items.length} post(s) match on this page.`, {
            posts: page.items,
            ...(page.nextCursor === undefined
              ? {}
              : { nextCursor: page.nextCursor }),
          });
        } catch (error) {
          return boardFailure(error);
        }
      },
    },
    {
      name: "board_subscribe",
      description:
        "Subscribes you to a channel, so that a new thread in it notifies you, or to a thread, so that a new reply notifies you. Returns the channels and the threads you follow. Raises an error when neither target is named or the target does not exist.",
      inputSchema: z.object({
        channel: z.string().optional().describe("The channel to follow."),
        thread_id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("The thread to follow."),
      }),
      call: (args, context) => {
        try {
          const subscription = context.session.subscribeBoard(
            context.identity.agentPath,
            subscriptionTarget(args),
          );
          return success("You subscribed to the target.", { subscription });
        } catch (error) {
          return boardFailure(error);
        }
      },
    },
    {
      name: "board_unsubscribe",
      description:
        "Stops you following a channel or a thread of the message board. Returns the channels and the threads you still follow. Raises an error when neither target is named.",
      inputSchema: z.object({
        channel: z
          .string()
          .optional()
          .describe("The channel to stop following."),
        thread_id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("The thread to stop following."),
      }),
      call: (args, context) => {
        try {
          const subscription = context.session.unsubscribeBoard(
            context.identity.agentPath,
            subscriptionTarget(args),
          );
          return success("You unsubscribed from the target.", { subscription });
        } catch (error) {
          return boardFailure(error);
        }
      },
    },
  ];
}

/**
 * The cursor and page size of a board call.
 *
 * @param args - The arguments of the call.
 * @returns The cursor and the page size, in the order the board takes them.
 */
function pageArgs(args: Record<string, unknown>): [string?, number?] {
  const { cursor, limit } = paging(args);
  return [cursor, limit];
}

/**
 * The channel or thread a subscription names.
 *
 * @param args - The arguments of the call.
 * @returns The channel and the thread the arguments name, either of which
 *   may be absent.
 * @throws BoardError when a thread id is given but is not a positive integer.
 */
function subscriptionTarget(args: Record<string, unknown>): {
  channel?: string;
  thread?: number;
} {
  const channel =
    typeof args.channel === "string" ? { channel: args.channel } : {};
  const thread = positiveNumber(args.thread_id);
  if (args.thread_id !== undefined && thread === null) {
    throw new BoardError(
      "invalid_thread",
      "A thread_id has to be a positive integer.",
    );
  }
  return { ...channel, ...(thread === null ? {} : { thread }) };
}

/**
 * The collaboration tools of the agents.
 *
 * The names are the ones of the table of FR-G-3; the table holds sixteen of
 * them, in ten rows.
 */
export const AGENT_TOOLS: readonly AgentToolDefinition[] = [
  {
    name: "spawn_agent",
    description:
      "Spawns a child agent that works on a task of its own. Returns the canonical path of the new agent, which is the only way to address it. Raises an error when the tree is at its depth limit, when the session has no concurrency slot or no room for another agent, or when the kind of the agent is not known. A spawned agent notifies you when it finishes; close an agent that is no longer needed.",
    inputSchema: z.object({
      task_name: z.string().describe("The name of the task."),
      message: z.string().describe("What the agent is to do."),
      worktree: z
        .boolean()
        .optional()
        .describe("Whether the agent works in a worktree of its own."),
    }),
    call: async (args, context) => {
      if (context.session.metadata.state === "paused") {
        return failure(
          "The session is paused because its budget is spent; no agent may be spawned (budget_exhausted).",
          "budget_exhausted",
        );
      }
      const name = String(args.task_name ?? "");
      if (!isValidTaskName(name)) {
        return failure(
          `A task name may only hold lowercase letters, digits and underscores: ${name}`,
        );
      }
      const caller = context.identity.agentPath;
      const limits = context.session.tracker.limits;
      const verdict = policyOf(context).maySpawn(
        coordinationState(context.session),
        caller,
      );
      if (!verdict.allowed) {
        return failure(
          `The tree is at its depth limit of ${limits.depth}; this agent may not spawn another one.`,
        );
      }
      // The session starts the child, creates its worktree when one was asked
      // for, and records the `agent.spawned` event itself; the tool only maps
      // the refusal, so the tree and the process never disagree.
      const result = await context.session.spawn(
        caller,
        name,
        String(args.message ?? ""),
        args.worktree === true,
      );
      if ("code" in result) {
        return failure(`The agent was not spawned: ${result.reason}.`);
      }
      return success(`The agent ${result.path} was spawned.`, {
        path: result.path,
        status: result.status,
      });
    },
  },
  {
    name: "send_message",
    description:
      "Sends a message to another agent of the tree without waking it; the message reaches it at the next message boundary. Returns the path of the agent the message went to. Raises an error when the target is the root or is not in the tree. Your own last message is shown to the user, so a message you send is not shown to them again.",
    inputSchema: z.object({
      target: z.string().describe("The path of the agent."),
      message: z.string().describe("What to say."),
    }),
    call: (args, context) => {
      if (context.session.metadata.state === "paused") {
        return failure(
          "The session is paused because its budget is spent; no message may be sent (budget_exhausted).",
          "budget_exhausted",
        );
      }
      const target = String(args.target ?? "");
      const from = context.identity.agentPath;
      const verdict = policyOf(context).mayAddress(
        coordinationState(context.session),
        from,
        target,
      );
      if (!verdict.allowed) {
        if (verdict.code === "root") {
          return failure(
            "The root is the user; a message cannot be sent to it.",
          );
        }
        return failure(`There is no agent at ${target}.`);
      }
      const text = String(args.message ?? "");
      context.session.postMail(
        target,
        "message",
        { text, from },
        false,
        "inter_agent_message",
      );
      context.session.log.append("message.sent", from, {
        from,
        to: target,
        text,
        via: "send_message",
      });
      return success(`The message went to ${target}.`, { target });
    },
  },
  {
    name: "followup_task",
    description:
      "Adds a task to another agent of the tree. An idle agent starts working on it at once; a busy agent receives it at the next message boundary. Returns the path of the agent the task went to. Raises an error when the target is the root or is not in the tree.",
    inputSchema: z.object({
      target: z.string().describe("The path of the agent."),
      message: z.string().describe("What to do."),
    }),
    call: (args, context) => {
      if (context.session.metadata.state === "paused") {
        return failure(
          "The session is paused because its budget is spent; no task may be added (budget_exhausted).",
          "budget_exhausted",
        );
      }
      const target = String(args.target ?? "");
      const from = context.identity.agentPath;
      const verdict = policyOf(context).mayAddress(
        coordinationState(context.session),
        from,
        target,
      );
      if (!verdict.allowed) {
        if (verdict.code === "root") {
          return failure("The root is the user; a task cannot be sent to it.");
        }
        return failure(`There is no agent at ${target}.`);
      }
      const node = nodeOf(context.session, target);
      if (!node) {
        return failure(`There is no agent at ${target}.`);
      }
      const text = String(args.message ?? "");
      const busy = node.status === "running";
      const posted = context.session.postMail(
        target,
        "task",
        { text, from },
        busy,
        "followup_task",
      );
      context.session.log.append("message.sent", from, {
        from,
        to: target,
        text,
        via: "followup_task",
      });
      // An idle agent starts at once (FR-T-13); a busy one gets the task at
      // its next message boundary.
      if (!busy) {
        const handle = context.session.handles.get(target);
        if (handle) {
          // Under the v1 rules the task text is sent but the mail is not
          // treated as delivered and its content is not repeated (S-9c).
          if (policyOf(context).deliversMailContent()) {
            // The task is the input itself, so it counts as delivered now and
            // must not also be treated as waiting waking mail.
            context.session.deliver(target, [posted.item], posted.event.seq);
          }
          void handle.send(text, "followup_task").catch(() => undefined);
        }
      }
      return success(`The task went to ${target}.`, { target, queued: busy });
    },
  },
  {
    name: "wait_agent",
    description:
      "Waits until your own mailbox has something new and tells you who sent it, with the content of every piece that arrived. The timeout is between 10 seconds and 1 hour and is 30 seconds when none is given; a timeout that is out of range is an error.",
    inputSchema: z.object({
      timeout_ms: z.number().optional().describe("How long to wait."),
    }),
    call: async (args, context) => {
      const limits = context.session.tracker.limits;
      const asked = Number(args.timeout_ms ?? limits.waitAgentDefaultMs);
      if (
        !Number.isFinite(asked) ||
        asked < limits.waitAgentMinMs ||
        asked > limits.waitAgentMaxMs
      ) {
        return failure(
          `The timeout must be between ${limits.waitAgentMinMs} and ${limits.waitAgentMaxMs} milliseconds.`,
        );
      }
      const mailbox = context.session.mailbox(context.identity.agentPath);
      await context.session.waitForMail(context.identity.agentPath, asked);
      // The text of an input is the input itself, so a piece that an earlier
      // input carried is not news: it is neither delivered nor reported again.
      const items = mailbox.pending();
      if (items.length > 0) {
        const delivered = context.session.log.append(
          "mail.delivered",
          context.identity.agentPath,
          {
            recipient: context.identity.agentPath,
            mail: items.map((item) => ({ id: item.id, kind: item.kind })),
          },
        );
        context.session.apply(delivered);
      }
      const senders = [
        ...new Set(
          items.map(
            (item) =>
              (item.payload as { from?: string } | undefined)?.from ??
              "the runtime",
          ),
        ),
      ];
      if (senders.length === 0) {
        return success("Nothing arrived before the time was up.", { senders });
      }
      // The v1 rules tell the caller who has news, not what the news is
      // (S-9c); the default rules return the content of every piece.
      const text = policyOf(context).deliversMailContent()
        ? `Something arrived from ${senders.join(", ")}.\n\n${items
            .map(formatMailLine)
            .join("\n")}`
        : `Something arrived from ${senders.join(", ")}.`;
      return success(text, { senders });
    },
  },
  {
    name: "list_agents",
    description:
      "Lists the agents of the tree with their canonical path, their state, their depth and whether they work in a worktree. Returns the list; it never changes anything.",
    inputSchema: z.object({}),
    call: (_args, context) => {
      const agents = context.session.tree.list().map((node) => ({
        path: node.path,
        status: node.status,
        depth: node.depth,
        worktree: node.worktree !== undefined,
      }));
      const paths = agents.map((agent) => agent.path).join(", ");
      return success(`The tree holds ${agents.length} agent(s): ${paths}.`, {
        agents,
      });
    },
  },
  {
    name: "close_agent",
    description:
      "Closes one of your own descendants and frees its place. Returns the path of the agent that was closed. Raises an error when the target is not a descendant of yours; you may not close the root, an agent of another branch, or yourself.",
    inputSchema: z.object({
      target: z.string().describe("The path of the agent."),
    }),
    call: async (args, context) => {
      const target = String(args.target ?? "");
      const caller = context.identity.agentPath;
      const verdict = policyOf(context).mayControl(
        coordinationState(context.session),
        caller,
        target,
      );
      if (!verdict.allowed) {
        if (verdict.code === "not_descendant") {
          return failure(
            `You may only close your own descendants; ${target} is not one of them.`,
          );
        }
        return failure(`There is no agent at ${target}.`);
      }
      const handle = context.session.handles.get(target);
      if (handle) {
        await context.session.closeHandle(target, handle);
        context.session.handles.delete(target);
      }
      context.session.setAgentStatus(target, "shutdown");
      context.session.postRuntimeSummary(
        `The agent ${target} was closed.`,
        undefined,
        target,
      );
      return success(`The agent ${target} was closed.`, { target });
    },
  },
  {
    name: "interrupt_agent",
    description:
      "Stops the turn one of your own descendants is running; the agent stays usable. Returns the path of the agent that was interrupted. Raises an error when the target is not a descendant of yours.",
    inputSchema: z.object({
      target: z.string().describe("The path of the agent."),
    }),
    call: async (args, context) => {
      const target = String(args.target ?? "");
      const caller = context.identity.agentPath;
      const verdict = policyOf(context).mayControl(
        coordinationState(context.session),
        caller,
        target,
      );
      if (!verdict.allowed) {
        if (verdict.code === "not_descendant") {
          return failure(
            `You may only interrupt your own descendants; ${target} is not one of them.`,
          );
        }
        return failure(`There is no agent at ${target}.`);
      }
      // The agent stays usable: the cancel stops the running turn, not the
      // process, so the handle is kept. A rejected cancel is recorded as
      // `runtime.effect_failed` and does not fail the tool (D-38).
      await context.session.handles
        .get(target)
        ?.interrupt()
        .catch((error: unknown) => {
          context.session.recordEffectFailure("cancel", target, error, target);
        });
      context.session.setAgentStatus(target, "interrupted");
      return success(`The agent ${target} was interrupted.`, { target });
    },
  },
  ...boardTools(),
];

/**
 * The tool of a name.
 *
 * @param name - The name the agent called.
 * @returns The tool, or null when there is none.
 */
export function findAgentTool(name: string): AgentToolDefinition | null {
  return AGENT_TOOLS.find((tool) => tool.name === name) ?? null;
}

/**
 * The tools an agent at the depth limit does not get (FR-T-3).
 *
 * An agent at the limit cannot have descendants, so the three tools that
 * manage descendants are not offered to it at all. The set is the policy's.
 */
export const DEPTH_LIMITED_AGENT_TOOLS: ReadonlySet<string> =
  DEPTH_LIMITED_TOOL_NAMES;

/**
 * The depth of an agent in the tree of its session.
 *
 * The tree is the source when it holds the agent. A path that the tree does
 * not hold is measured by its segments, so that a token always yields a depth.
 *
 * @param session - The session the agent belongs to, when it is known.
 * @param agentPath - The canonical path of the agent.
 * @returns The depth of the agent; the root is zero.
 */
export function agentDepth(
  session: Session | undefined,
  agentPath: string,
): number {
  return depthOfAgent(coordinationState(session).agents, agentPath);
}

/**
 * The tools the policy names, in the order of the tool definitions.
 *
 * @param names - The names the policy returned.
 * @returns The definitions of those tools.
 */
function toolsOfNames(
  names: readonly string[],
): readonly AgentToolDefinition[] {
  const wanted = new Set(names);
  return AGENT_TOOLS.filter((tool) => wanted.has(tool.name));
}

/**
 * The collaboration tools an agent at a depth may use (FR-T-3).
 *
 * It builds the smallest view of a single agent and asks the policy, so the
 * rule has one definition.
 *
 * @param depth - The depth of the agent in its session.
 * @param depthLimit - How deep the tree may grow below the root.
 * @param policy - The policy to consult; the default one by default.
 * @returns The tools the agent may use.
 */
export function agentToolsFor(
  depth: number,
  depthLimit: number,
  policy: CoordinationPolicy = DEFAULT_COORDINATION_POLICY,
): readonly AgentToolDefinition[] {
  const state: CoordinationState = {
    agents: new Map([
      ["/agent", { path: "/agent", parent: null, status: "running", depth }],
    ]),
    depthLimit,
  };
  return toolsOfNames(policy.toolsFor(state, "/agent"));
}

/**
 * The collaboration tools an agent of a session may use (FR-T-3).
 *
 * The state comes from the session's folded tree; the policy decides which
 * tools the agent is offered.
 *
 * @param session - The session the agent belongs to, when there is one.
 * @param agentPath - The canonical path of the agent.
 * @param policy - The policy to consult; the default one by default.
 * @returns The tools the agent may use.
 */
export function agentToolsForAgent(
  session: Session | undefined,
  agentPath: string,
  policy: CoordinationPolicy = DEFAULT_COORDINATION_POLICY,
): readonly AgentToolDefinition[] {
  return toolsOfNames(policy.toolsFor(coordinationState(session), agentPath));
}
