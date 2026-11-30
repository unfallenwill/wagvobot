/**
 * The runtime side of the coordination policy (FR-K-8, S-9).
 *
 * The policy itself lives in the kernel and reads only its small view. This
 * module adapts a session to that view and is the one place the runtime posts
 * the mail a turn end produces, so the live runtime and a test reach the
 * policy the same way.
 *
 * @file The coordination policy as the runtime uses it.
 */
import {
  RootTreePolicy,
  type CoordinationPolicy,
  type CoordinationState,
  type PolicyAgent,
  type TurnEndedEvent,
} from "./kernel/policy.js";
import type { Session } from "./session.js";
import { DEFAULT_LIMITS } from "./types.js";

/**
 * The policy the runtime uses unless one is given.
 *
 * S-9a extracts the rules only; the profile that selects a policy is wired
 * with the second policy, not here.
 */
export const DEFAULT_COORDINATION_POLICY: CoordinationPolicy =
  new RootTreePolicy();

/** The view of a session that holds no agent. */
const NO_AGENTS: ReadonlyMap<string, PolicyAgent> = new Map();

/**
 * Adapts a session to the view the policy reads.
 *
 * The folded tree is passed as it is: its nodes hold the path, the parent,
 * the state and the depth the policy needs. A session that is not known yet
 * presents an empty tree and the default depth limit, which is what the
 * opening prompt of an agent without a session used before.
 *
 * @param session - The session, when there is one.
 * @param depthLimit - The depth limit to read; the session's by default.
 * @returns The view the policy reads.
 */
export function coordinationState(
  session: Session | undefined,
  depthLimit: number = session?.tracker.limits.depth ?? DEFAULT_LIMITS.depth,
): CoordinationState {
  return { agents: session?.tree.state.nodes ?? NO_AGENTS, depthLimit };
}

/**
 * Posts the mail a turn end produces.
 *
 * The policy decides the recipient, the payload and whether the mail waits
 * for the next message boundary; the session records the `mail.posted` event
 * exactly as it did when the decision was made inline.
 *
 * @param session - The session whose tree the turn belongs to.
 * @param event - The turn that ended.
 * @param policy - The policy to consult; the default one by default.
 */
export function postTurnEnded(
  session: Session,
  event: TurnEndedEvent,
  policy: CoordinationPolicy = DEFAULT_COORDINATION_POLICY,
): void {
  const state = coordinationState(session);
  for (const notice of policy.onTurnEnded(state, event)) {
    session.postMail(
      notice.recipient,
      notice.kind,
      notice.payload,
      notice.busy,
      notice.reason,
      notice.cause,
    );
    session.settleMail(notice.recipient);
  }
}
