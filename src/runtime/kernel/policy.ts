/**
 * The coordination rules behind one interface (FR-K-8, S-9).
 *
 * The runtime used to make these decisions inline: which parent a turn-end
 * notice goes to, whether a recipient may be addressed, whether an agent may
 * spawn, which agents may be closed or interrupted, and which collaboration
 * tools an agent is shown. The decisions are gathered here so that another
 * policy can reproduce them without touching the runtime.
 *
 * The module is pure and kernel-legal: it imports nothing, reads no clock and
 * draws no random numbers. The state it reads is a small read-only view the
 * runtime adapts from the folded tree and the limits. A policy never writes.
 *
 * The `RootTreePolicy` reproduces the v1 rules. The notification it returns for
 * a finished turn is the mail the runtime posted before this interface
 * existed: the parent receives a `turn_ended` piece with the agent path, the
 * end state and the worktree handoff, reported as busy when the parent is
 * executing, with the reason `child_turn_ended` and the cause of the turn end.
 * Since S-9 it also delivers the last message and wakes an idle parent
 * (FR-K-10). The `V1Policy` keeps the delivery behaviour v1 had, so that the
 * scenarios recorded before FR-K-10 can still be reproduced (S-9c).
 *
 * @file The coordination policy of the runtime.
 */
import type { MailKind } from "./mailbox.js";
import { ROOT_PATH } from "./tree.js";

/**
 * The collaboration tools an agent may be offered, in the order of the table
 * of FR-G-3.
 *
 * The kernel cannot import the runtime's tool definitions, so the names live
 * here as the policy's own copy. A runtime test pins the copy to the
 * definitions, so the two cannot drift apart silently.
 */
export const COORDINATION_TOOL_NAMES: readonly string[] = [
  "spawn_agent",
  "send_message",
  "followup_task",
  "wait_agent",
  "list_agents",
  "close_agent",
  "interrupt_agent",
  "board_create_channel",
  "board_list_channels",
  "board_list_threads",
  "board_post",
  "board_read_thread",
  "board_read_post",
  "board_search",
  "board_subscribe",
  "board_unsubscribe",
];

/**
 * The tools that manage descendants (FR-T-3).
 *
 * An agent at the depth limit cannot have descendants, so these three tools
 * are left out of the set it is offered.
 */
export const DEPTH_LIMITED_TOOL_NAMES: ReadonlySet<string> = new Set([
  "spawn_agent",
  "close_agent",
  "interrupt_agent",
]);

/**
 * The part of an agent the policy reads.
 *
 * It is the smallest view the five decisions need: where the agent sits in
 * the tree, whether it is executing, and how deep it is. The runtime's
 * `TreeNode` has this shape, so a session passes its folded nodes directly.
 */
export interface PolicyAgent {
  /** The canonical path of the agent. */
  readonly path: string;
  /** The canonical path of the parent, or null for the root. */
  readonly parent: string | null;
  /** The state of the agent; `running` means it is executing a turn. */
  readonly status: string;
  /** How deep the agent is; the root is zero. */
  readonly depth: number;
}

/**
 * What the policy reads.
 */
export interface CoordinationState {
  /** The agents of the tree, by their canonical path. */
  readonly agents: ReadonlyMap<string, PolicyAgent>;
  /** How deep the tree may grow below the root. */
  readonly depthLimit: number;
}

/**
 * What a worktree agent hands over when its turn ends normally (FR-W-3).
 */
export interface TurnEndedHandoff {
  /** The branch the worktree is on. */
  readonly branch: string;
  /** Where the worktree lives. */
  readonly path: string;
  /** The files that changed relative to the start commit. */
  readonly files: readonly string[];
}

/**
 * A turn that ended, as the policy sees it.
 */
export interface TurnEndedEvent {
  /** The canonical path of the agent whose turn ended. */
  readonly agent: string;
  /** The state the turn ended in. */
  readonly status: string;
  /** What a worktree agent hands over, when it has a worktree. */
  readonly worktree?: TurnEndedHandoff;
  /** The last message of a turn that ended normally (FR-K-10.3). */
  readonly lastMessage?: string;
  /** Whether the last message was cut short at the size limit (FR-L-4). */
  readonly truncated?: boolean;
  /** The sequence number of the `agent.turn_ended` event (A-39). */
  readonly cause?: number;
}

/**
 * The mail one turn end produces.
 *
 * The fields are exactly the arguments the runtime posts the mail with, so a
 * policy that reproduces v1 produces byte-identical `mail.posted` events.
 */
export interface TurnEndedNotification {
  /** The canonical path of the agent that receives the notice. */
  readonly recipient: string;
  /** The kind of mail. */
  readonly kind: "turn_ended";
  /** What the mail carries. */
  readonly payload: {
    /** The canonical path of the agent whose turn ended. */
    readonly agent: string;
    /** The state the turn ended in. */
    readonly status: string;
    /** What a worktree agent hands over, when it has a worktree. */
    readonly worktree?: TurnEndedHandoff;
    /** The last message of a turn that ended normally (FR-K-10.3). */
    readonly lastMessage?: string;
    /** Whether the last message was cut short at the size limit (FR-L-4). */
    readonly truncated?: boolean;
  };
  /** Whether the recipient is executing a turn when the notice is posted. */
  readonly busy: boolean;
  /** Whether the notice would wake an idle recipient. */
  readonly wakes: boolean;
  /** Why the mail was sent. */
  readonly reason: "child_turn_ended";
  /** The sequence number of the event that caused the mail (A-39). */
  readonly cause?: number;
}

/**
 * Why a coordination decision refused a request.
 *
 * The runtime turns a code into the sentence the agent sees, so the wording
 * of a tool error stays where it was and a policy stays free of tool text.
 */
export type PolicyRefusalCode =
  "root" | "unknown_agent" | "not_descendant" | "depth_exceeded";

/**
 * What a coordination decision answers.
 */
export type PolicyDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly code: PolicyRefusalCode };

/**
 * The coordination rules of the runtime (FR-K-8).
 */
export interface CoordinationPolicy {
  /**
   * Says who is told that a turn ended, and with what mail (FR-T-11).
   *
   * @param state - What the policy reads.
   * @param event - The turn that ended.
   * @returns The mail the end produces; empty when nobody is told.
   */
  onTurnEnded(
    state: CoordinationState,
    event: TurnEndedEvent,
  ): TurnEndedNotification[];

  /**
   * Says whether a message or a task may be addressed to an agent (FR-G-4).
   *
   * @param state - What the policy reads.
   * @param from - The canonical path of the sender.
   * @param to - The canonical path of the recipient.
   * @returns Whether the recipient may be addressed, and why not.
   */
  mayAddress(
    state: CoordinationState,
    from: string,
    to: string,
  ): PolicyDecision;

  /**
   * Says whether an agent may spawn a child (FR-T-3).
   *
   * Only the depth limit belongs to the policy; the resource admission
   * (concurrency, living agents, the process limit) stays with the session.
   *
   * @param state - What the policy reads.
   * @param from - The canonical path of the agent that would spawn.
   * @returns Whether it may spawn, and why not.
   */
  maySpawn(state: CoordinationState, from: string): PolicyDecision;

  /**
   * Says whether an agent may close or interrupt a target (FR-T-9, FR-T-10).
   *
   * @param state - What the policy reads.
   * @param from - The canonical path of the agent that would act.
   * @param target - The canonical path of the agent acted on.
   * @returns Whether the action is allowed, and why not.
   */
  mayControl(
    state: CoordinationState,
    from: string,
    target: string,
  ): PolicyDecision;

  /**
   * The collaboration tools an agent is offered (FR-T-3).
   *
   * @param state - What the policy reads.
   * @param agentPath - The canonical path of the agent.
   * @returns The names of the tools, in the order of the table of FR-G-3.
   */
  toolsFor(state: CoordinationState, agentPath: string): string[];

  /**
   * Whether a kind of mail starts a turn of an idle recipient (FR-K-10.1).
   *
   * The `mail.posted` event still records the waking flag of the kind, so a
   * policy that does not wake anyone can say so here without changing the
   * event the runtime writes (S-9c).
   *
   * @param kind - The kind of mail that arrived.
   * @returns Whether an idle recipient is woken.
   */
  wakesIdle(kind: MailKind): boolean;

  /**
   * Whether the content of mail reaches the agent that receives it
   * (FR-K-10.2, FR-K-10.4).
   *
   * When it is false, the runtime does not hand pending mail over as the text
   * of a turn, a turn-ended notice carries no last message, and `wait_agent`
   * answers with the senders alone (S-9c).
   *
   * @returns Whether the content of mail is delivered.
   */
  deliversMailContent(): boolean;
}

/**
 * Whether a path is below another one.
 *
 * @param ancestor - The path the other one must sit below.
 * @param path - The path whose descent is checked.
 * @returns Whether the path is a descendant of the ancestor.
 */
export function isDescendantPath(ancestor: string, path: string): boolean {
  return path.startsWith(`${ancestor}/`);
}

/**
 * How deep an agent is.
 *
 * The tree is the source when it holds the agent. A path the tree does not
 * hold is measured by its segments, so a token always yields a depth, just as
 * the runtime measured it before this policy existed.
 *
 * @param agents - The agents the policy reads.
 * @param agentPath - The canonical path of the agent.
 * @returns The depth of the agent; the root is zero.
 */
export function depthOfAgent(
  agents: ReadonlyMap<string, PolicyAgent>,
  agentPath: string,
): number {
  const node = agents.get(agentPath);
  if (node) return node.depth;
  return Math.max(0, agentPath.split("/").filter(Boolean).length - 1);
}

/**
 * The coordination rules of v1 (S-9).
 */
export class RootTreePolicy implements CoordinationPolicy {
  /**
   * Tells the parent of an agent that its turn ended (FR-T-11).
   *
   * The parent is woken when it is idle (A-3). A parent that is executing
   * receives the notice at its next message boundary. This reproduces the
   * mail the runtime posted before the policy existed.
   *
   * @param state - What the policy reads.
   * @param event - The turn that ended.
   * @returns The notice to the parent, or nothing when there is no parent.
   */
  onTurnEnded(
    state: CoordinationState,
    event: TurnEndedEvent,
  ): TurnEndedNotification[] {
    const node = state.agents.get(event.agent);
    const recipient = node?.parent;
    if (!recipient) return [];
    const parent = state.agents.get(recipient);
    const busy = parent?.status === "running";
    return [
      {
        recipient,
        kind: "turn_ended",
        payload: {
          agent: event.agent,
          status: event.status,
          ...(event.worktree === undefined ? {} : { worktree: event.worktree }),
          ...(event.lastMessage === undefined
            ? {}
            : { lastMessage: event.lastMessage }),
          ...(event.truncated === undefined
            ? {}
            : { truncated: event.truncated }),
        },
        busy,
        wakes: !busy,
        reason: "child_turn_ended",
        ...(event.cause === undefined ? {} : { cause: event.cause }),
      },
    ];
  }

  /**
   * Says whether a message or a task may be addressed to an agent (FR-G-4).
   *
   * Any agent in the tree but the root may be addressed. The sender does not
   * narrow the set: a sibling and a parent are addressed just like a child.
   *
   * @param state - What the policy reads.
   * @param _from - The canonical path of the sender; it does not narrow the set.
   * @param to - The canonical path of the recipient.
   * @returns Whether the recipient may be addressed, and why not.
   */
  mayAddress(
    state: CoordinationState,
    _from: string,
    to: string,
  ): PolicyDecision {
    if (to === ROOT_PATH) return { allowed: false, code: "root" };
    if (!state.agents.has(to)) {
      return { allowed: false, code: "unknown_agent" };
    }
    return { allowed: true };
  }

  /**
   * Says whether an agent may spawn a child (FR-T-3).
   *
   * Only the depth limit is checked here. The resource admission stays with
   * the session, exactly as it did before. An agent the tree does not hold
   * counts as the root, which is how v1 measured a caller it could not find.
   *
   * @param state - What the policy reads.
   * @param from - The canonical path of the agent that would spawn.
   * @returns Whether it may spawn, and why not.
   */
  maySpawn(state: CoordinationState, from: string): PolicyDecision {
    const depth = state.agents.get(from)?.depth ?? 0;
    if (depth >= state.depthLimit) {
      return { allowed: false, code: "depth_exceeded" };
    }
    return { allowed: true };
  }

  /**
   * Says whether an agent may close or interrupt a target (FR-T-9, FR-T-10).
   *
   * Only an agent's own descendants may be controlled. The root, the agent
   * itself and another branch are refused; a descendant the tree does not
   * hold is refused as unknown, after the descendant test, in the order v1
   * answered.
   *
   * @param state - What the policy reads.
   * @param from - The canonical path of the agent that would act.
   * @param target - The canonical path of the agent acted on.
   * @returns Whether the action is allowed, and why not.
   */
  mayControl(
    state: CoordinationState,
    from: string,
    target: string,
  ): PolicyDecision {
    if (!isDescendantPath(from, target)) {
      return { allowed: false, code: "not_descendant" };
    }
    if (!state.agents.has(target)) {
      return { allowed: false, code: "unknown_agent" };
    }
    return { allowed: true };
  }

  /**
   * The collaboration tools an agent is offered (FR-T-3).
   *
   * An agent below the depth limit gets the whole set. An agent at the limit
   * gets the set without the three tools that manage descendants.
   *
   * @param state - What the policy reads.
   * @param agentPath - The canonical path of the agent.
   * @returns The names of the tools.
   */
  toolsFor(state: CoordinationState, agentPath: string): string[] {
    if (depthOfAgent(state.agents, agentPath) < state.depthLimit) {
      return [...COORDINATION_TOOL_NAMES];
    }
    return COORDINATION_TOOL_NAMES.filter(
      (name) => !DEPTH_LIMITED_TOOL_NAMES.has(name),
    );
  }

  /**
   * Whether a kind of mail starts a turn of an idle recipient (FR-K-10.1).
   *
   * A task and a child's turn-ended notice wake an idle agent; the other four
   * kinds wait for the next turn. This is the delivery table of FR-C-2, kept
   * here as the policy's own copy; a runtime test pins the two together so
   * they cannot drift apart silently.
   *
   * @param kind - The kind of mail that arrived.
   * @returns Whether an idle recipient is woken.
   */
  wakesIdle(kind: MailKind): boolean {
    return kind === "task" || kind === "turn_ended";
  }

  /**
   * Whether the content of mail reaches the agent that receives it.
   *
   * The runtime's own rules deliver it (FR-K-10).
   *
   * @returns True.
   */
  deliversMailContent(): boolean {
    return true;
  }
}

/**
 * The coordination rules of v1, kept selectable (S-9, FR-K-8).
 *
 * v1 recorded the waking flag of a piece of mail but never started a turn
 * from it, and the content of mail never reached the agent: a turn-ended
 * notice carried no last message and `wait_agent` returned the senders alone.
 * The addressing, spawn, control and tool-set rules are the ones of
 * {@link RootTreePolicy}; only the two delivery decisions differ, so v1 can be
 * selected from a profile and the scenarios of S-1 can be replayed under it.
 */
export class V1Policy extends RootTreePolicy {
  /**
   * Tells the parent that its turn ended, without the last message.
   *
   * The notice keeps the fields v1 posted: the agent path, the end state and
   * the worktree handoff. The last message and its truncation flag belong to
   * the mail delivery of FR-K-10 and are left out.
   *
   * @param state - What the policy reads.
   * @param event - The turn that ended.
   * @returns The notice, with the v1 payload.
   */
  override onTurnEnded(
    state: CoordinationState,
    event: TurnEndedEvent,
  ): TurnEndedNotification[] {
    return super.onTurnEnded(state, event).map((notice) => ({
      ...notice,
      payload: {
        agent: notice.payload.agent,
        status: notice.payload.status,
        ...(notice.payload.worktree === undefined
          ? {}
          : { worktree: notice.payload.worktree }),
      },
    }));
  }

  /**
   * No mail starts a turn of an idle agent.
   *
   * The `mail.posted` event keeps the waking flag of the kind, as v1 recorded
   * it; only the turn that the flag promised is never started.
   *
   * @param _kind - The kind of mail that arrived.
   * @returns False.
   */
  override wakesIdle(_kind: MailKind): boolean {
    return false;
  }

  /**
   * The content of mail does not reach the agent that receives it.
   *
   * @returns False.
   */
  override deliversMailContent(): boolean {
    return false;
  }
}
