/**
 * The types of the capability probe (FR-S-9, spec section 9).
 *
 * The probe answers one question per capability: does the agent support it,
 * does it not support it, or was it not determined? The answer never depends
 * on what the agent says about itself; it depends on what the probe observed.
 *
 * @file The types of the capability probe.
 */
import type { AgentKind } from "../types.js";

/**
 * What the probe found out about one capability.
 *
 * `untested` is the honest answer when the probe could not find out; it is
 * never a claim that the agent cannot do it.
 */
export type ProbeVerdict = "supported" | "unsupported" | "untested";

/**
 * The capabilities the specification asks about (spec section 9).
 */
export type ProbeCapability =
  "V-1" | "V-2" | "V-3" | "V-4" | "V-5" | "V-6" | "V-7" | "V-9";

/**
 * What the probe saw.
 *
 * The verdict is derived from the observation, so that a verdict can never
 * contradict the evidence it is written with.
 */
export type ProbeObservation = "positive" | "negative" | "none";

/**
 * How strong an observation is.
 *
 * A positive observation beats a negative one, and a negative one beats no
 * observation at all.
 */
export const OBSERVATION_STRENGTH: Readonly<Record<ProbeObservation, number>> =
  {
    positive: 2,
    negative: 1,
    none: 0,
  };

/**
 * The verdict that belongs to an observation.
 */
export const VERDICT_BY_OBSERVATION: Readonly<
  Record<ProbeObservation, ProbeVerdict>
> = {
  positive: "supported",
  negative: "unsupported",
  none: "untested",
};

/**
 * What the probe did and what it saw.
 */
export interface CapabilityFinding {
  /** The capability the finding is about. */
  readonly capability: ProbeCapability;
  /** What the probe saw. */
  readonly observation: ProbeObservation;
  /** The verdict of the probe; it follows from the observation. */
  readonly verdict: ProbeVerdict;
  /** How the capability was tested, in one sentence. */
  readonly method: string;
  /** What the probe observed, in one sentence. */
  readonly evidence: string;
  /** The raw material of the finding, for the report and the matrix. */
  readonly details: Readonly<Record<string, unknown>>;
}

/**
 * How the probe run went as a whole.
 *
 * `needs_auth` is the answer when the agent is not signed in: the cells that
 * need a live agent stay untested, and the reason is recorded.
 */
export type ProbeOutcome = "ok" | "needs_auth" | "failed";

/**
 * The result of probing one agent kind.
 */
export interface ProbeReport {
  /** The kind of agent that was probed. */
  readonly kind: AgentKind;
  /** The version of the agent, when the probe found one. */
  readonly version?: string;
  /** Whether the agent is signed in. */
  readonly signedIn: boolean;
  /** When the probe ran. */
  readonly probedAt: string;
  /** How the run went. */
  readonly outcome: ProbeOutcome;
  /** The findings, one per capability. */
  readonly findings: readonly CapabilityFinding[];
  /** What the probe could not do, and why. */
  readonly notes: readonly string[];
}

/**
 * The capabilities the probe covers, in the order of the specification.
 */
export const PROBE_CAPABILITIES: readonly ProbeCapability[] = [
  "V-1",
  "V-2",
  "V-3",
  "V-4",
  "V-5",
  "V-6",
  "V-7",
  "V-9",
];

/**
 * The Chinese words the matrix uses for the verdicts.
 *
 * The specification writes 未测 for a cell that was not tested; this
 * milestone's contract writes 未探测. The matrix follows the contract and
 * says which text uses which word.
 */
export const VERDICT_LABELS: Readonly<Record<ProbeVerdict, string>> = {
  supported: "支持",
  unsupported: "不支持",
  untested: "未探测",
};
