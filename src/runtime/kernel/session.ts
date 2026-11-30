/**
 * The pure fold of the session metadata and its limits (FR-L-3, FR-L-8,
 * FR-K-2, S-5).
 *
 * The metadata the interface shows is derived from the session events: the
 * creation names the workspace, the kind and the limits, `session.state_changed`
 * changes the state, `session.paused` and `session.resumed` carry the pause,
 * `agent.unmanaged` carries the permission mark, and `daemon.stopped` and a
 * recovered `daemon.started` carry the interruption marker.
 *
 * The snapshot on disk stays a cached projection of this state; reading it is
 * how a listing avoids folding a log, not how the state is defined.
 *
 * @file The pure fold of the session metadata and limits.
 */
import type { KernelEvent } from "./event.js";
import { KERNEL_DEFAULT_LIMITS, type KernelLimits } from "./limits.js";

/**
 * Why a session was paused.
 */
export interface SessionPauseState {
  /** The limit that was reached. */
  readonly reason: string;
  /** When the session was paused. */
  readonly since: string;
  /** The summary that was written to the runtime channel. */
  readonly summary: string;
}

/**
 * The metadata of a session as the fold holds it.
 */
export interface SessionStateData {
  /** The title the user gave it. */
  title: string;
  /** The kind of agent the session runs. */
  agentKind: string;
  /** The working directory of the session. */
  workspace: string;
  /** The state of the session. */
  state: string;
  /** When the session was created. */
  createdAt: string;
  /** When the session last changed. */
  updatedAt: string;
  /** Whether the working directory is a git repository. */
  gitRepository: boolean;
  /** The branch the working directory was on. */
  branch?: string;
  /** Why the session failed, when it failed. */
  error?: string;
  /** Whether the daemon stopped while the session was alive. */
  interrupted?: boolean;
  /** When the daemon stopped under the session. */
  interruptedAt?: string;
  /** Whether the root cannot be governed by the permission rules. */
  unmanaged?: boolean;
  /** Why the root cannot be governed. */
  unmanagedReason?: string;
  /** Why the session is paused, when it is. */
  paused?: SessionPauseState;
  /** How the root was continued the last time it was resumed. */
  resumeMode?: string;
  /** The limits the session runs with. */
  limits: KernelLimits;
}

/**
 * Builds the metadata of a session no event has described yet.
 *
 * @param limits - The limits to start with.
 * @returns The initial metadata.
 */
export function emptySessionState(
  limits: KernelLimits = { ...KERNEL_DEFAULT_LIMITS },
): SessionStateData {
  return {
    title: "",
    agentKind: "",
    workspace: "",
    state: "starting",
    createdAt: "",
    updatedAt: "",
    gitRepository: false,
    limits: { ...limits },
  };
}

/**
 * Folds one metadata event into the state.
 *
 * @param state - The metadata to change.
 * @param event - The event to read.
 * @returns Whether the event was one of the metadata.
 */
export function applySessionEvent(
  state: SessionStateData,
  event: KernelEvent,
): boolean {
  const handler = SESSION_HANDLERS[event.type];
  if (handler === undefined) return false;
  handler(state, event);
  return true;
}

/**
 * The metadata events and the functions that fold them.
 */
const SESSION_HANDLERS: Readonly<
  Record<string, (state: SessionStateData, event: KernelEvent) => void>
> = {
  "session.created": applyCreated,
  "session.state_changed": applyState,
  "session.limits_changed": applyLimits,
  "session.paused": applyPaused,
  "session.resumed": clearPaused,
  "agent.unmanaged": applyUnmanaged,
  "agent.resumed": applyAgentResumed,
  "daemon.started": applyDaemonStarted,
  "daemon.stopped": applyDaemonStopped,
};

/**
 * Clears the pause of the metadata.
 *
 * @param state - The metadata to change.
 * @param event - The resume event.
 */
function clearPaused(state: SessionStateData, event: KernelEvent): void {
  delete state.paused;
  state.updatedAt = event.ts;
}

/**
 * Folds the unmanaged mark into the metadata.
 *
 * @param state - The metadata to change.
 * @param event - Why the root cannot be governed.
 */
function applyUnmanaged(state: SessionStateData, event: KernelEvent): void {
  state.unmanaged = true;
  if (typeof event.data.reason === "string") {
    state.unmanagedReason = event.data.reason;
  }
  state.updatedAt = event.ts;
}

/**
 * Folds the resume of the root into the metadata.
 *
 * @param state - The metadata to change.
 * @param event - How the root was continued.
 */
function applyAgentResumed(state: SessionStateData, event: KernelEvent): void {
  state.interrupted = false;
  if (typeof event.data.mode === "string") state.resumeMode = event.data.mode;
  state.updatedAt = event.ts;
}

/**
 * Folds a recovered start into the metadata.
 *
 * @param state - The metadata to change.
 * @param event - Whether the start read the sessions again.
 */
function applyDaemonStarted(state: SessionStateData, event: KernelEvent): void {
  if (event.data.recovered !== true) return;
  state.interrupted = true;
  state.interruptedAt = event.ts;
  state.updatedAt = event.ts;
}

/**
 * Folds a daemon stop into the metadata.
 *
 * @param state - The metadata to change.
 * @param event - Why the daemon stopped.
 */
function applyDaemonStopped(state: SessionStateData, event: KernelEvent): void {
  state.interrupted = true;
  state.interruptedAt = event.ts;
  state.updatedAt = event.ts;
}

/**
 * Folds the creation event into the metadata.
 *
 * @param state - The metadata to change.
 * @param event - The creation event.
 */
function applyCreated(state: SessionStateData, event: KernelEvent): void {
  state.state = "starting";
  state.createdAt = event.ts;
  state.updatedAt = event.ts;
  if (typeof event.data.title === "string") {
    state.title = event.data.title;
  } else {
    state.title = "";
  }
  state.agentKind =
    typeof event.data.agentKind === "string" ? event.data.agentKind : "";
  state.workspace =
    typeof event.data.workspace === "string" ? event.data.workspace : "";
  state.gitRepository = event.data.gitRepository === true;
  if (typeof event.data.branch === "string") state.branch = event.data.branch;
  else delete state.branch;
  if (typeof event.data.limits === "object" && event.data.limits !== null) {
    state.limits = {
      ...state.limits,
      ...(event.data.limits as Partial<KernelLimits>),
    };
  }
  if (event.data.unmanaged === true) {
    state.unmanaged = true;
    if (typeof event.data.unmanagedReason === "string") {
      state.unmanagedReason = event.data.unmanagedReason;
    }
  }
}

/**
 * Folds a state change into the metadata.
 *
 * @param state - The metadata to change.
 * @param event - What the state changed to, and why it failed.
 */
function applyState(state: SessionStateData, event: KernelEvent): void {
  if (typeof event.data.state === "string") state.state = event.data.state;
  if (typeof event.data.error === "string") state.error = event.data.error;
  state.updatedAt = event.ts;
}

/**
 * Folds a change of the limits into the metadata.
 *
 * @param state - The metadata to change.
 * @param event - The limits to put in force.
 */
function applyLimits(state: SessionStateData, event: KernelEvent): void {
  if (typeof event.data.limits === "object" && event.data.limits !== null) {
    state.limits = {
      ...state.limits,
      ...(event.data.limits as Partial<KernelLimits>),
    };
  }
  state.updatedAt = event.ts;
}

/**
 * Folds a pause into the metadata.
 *
 * @param state - The metadata to change.
 * @param event - The pause event.
 */
function applyPaused(state: SessionStateData, event: KernelEvent): void {
  state.paused = {
    reason:
      typeof event.data.reason === "string" ? event.data.reason : "unknown",
    since: event.ts,
    summary: typeof event.data.summary === "string" ? event.data.summary : "",
  };
  state.updatedAt = event.ts;
}
