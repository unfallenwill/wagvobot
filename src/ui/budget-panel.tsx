/**
 * The budget tab (FR-U-10, FR-R-3..FR-R-5).
 *
 * The tab shows the tokens, the context size and the cost of every agent, the
 * totals of the session, the active time and every limit in force. An agent
 * that reported nothing is shown as "not reported" instead of a zero that
 * would look like a measurement.
 *
 * When the session is paused, a banner offers exactly two actions: raise the
 * exhausted limit through `session_set_limits` and refresh, or end the session
 * through `session_stop`.
 *
 * @file The budget tab of the inspector.
 */
import { useState } from "react";
import { CircleAlertIcon } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { formatText, useMessages, type Messages } from "./i18n.js";
import {
  formatDuration,
  raisedLimits,
  type AgentUsageView,
  type LimitsView,
  type PauseView,
  type SessionActions,
  type SessionSnapshotView,
} from "./model.js";

/** What the budget tab needs. */
export interface BudgetPanelProps {
  /** The snapshot of the open session. */
  readonly snapshot: SessionSnapshotView;
  /** The session commands, or null when the page has no session. */
  readonly actions?: SessionActions | null;
}

/** One row of the limits table. */
interface LimitRow {
  /** What the row names. */
  readonly label: string;
  /** The value in force, already formatted. */
  readonly value: string;
}

function durationRow(label: string, milliseconds: number): LimitRow {
  return { label, value: formatDuration(milliseconds) };
}

function optionalRow(
  label: string,
  value: number | undefined,
  unlimited: string,
): LimitRow {
  return { label, value: value === undefined ? unlimited : String(value) };
}

/**
 * Lists every limit in force (FR-U-10).
 *
 * @param limits - The limits of the snapshot.
 * @param messages - The dictionary in force.
 * @returns The rows of the table.
 */
export function limitRows(limits: LimitsView, messages: Messages): LimitRow[] {
  return [
    { label: messages.budget.concurrency, value: String(limits.concurrency) },
    {
      label: messages.budget.livingAgents,
      value: String(limits.livingAgents),
    },
    { label: messages.budget.depth, value: String(limits.depth) },
    durationRow(messages.budget.turnTimeout, limits.turnTimeoutMs),
    durationRow(messages.budget.activeTime, limits.activeTimeMs),
    optionalRow(
      messages.budget.maxTokens,
      limits.maxTokens,
      messages.budget.unlimited,
    ),
    optionalRow(
      messages.budget.maxCost,
      limits.maxCost,
      messages.budget.unlimited,
    ),
    ...waitRows(limits, messages),
  ];
}

/**
 * Describes the optional `wait_agent` and unload limits.
 *
 * @param limits - The limits of the snapshot.
 * @param messages - The dictionary in force.
 * @returns The rows that are set.
 */
function waitRows(limits: LimitsView, messages: Messages): LimitRow[] {
  return [
    ...(limits.waitAgentMinMs === undefined
      ? []
      : [durationRow(messages.budget.waitMin, limits.waitAgentMinMs)]),
    ...(limits.waitAgentMaxMs === undefined
      ? []
      : [durationRow(messages.budget.waitMax, limits.waitAgentMaxMs)]),
    ...(limits.waitAgentDefaultMs === undefined
      ? []
      : [durationRow(messages.budget.waitDefault, limits.waitAgentDefaultMs)]),
    ...(limits.idleUnloadMs === undefined
      ? []
      : [durationRow(messages.budget.idleUnload, limits.idleUnloadMs)]),
  ];
}

function AgentUsageRow(props: {
  readonly agent: AgentUsageView;
  readonly messages: Messages;
}) {
  const agent = props.agent;
  const messages = props.messages;
  const tokens = agent.reported
    ? String(agent.tokens)
    : messages.budget.notReported;
  const cost = agent.reported
    ? String(agent.cost)
    : messages.budget.notReported;
  const context =
    agent.context === undefined
      ? messages.budget.notReported
      : `${agent.context.used} / ${agent.context.size}`;
  return (
    <li className="flex flex-wrap justify-between gap-2 border-b border-border py-1">
      <span className="truncate font-mono text-xs">{agent.path}</span>
      <span className="text-xs text-muted-foreground">
        {tokens} token(s) · {messages.budget.context} {context} ·{" "}
        {messages.budget.costOf.replace("{cost}", cost)}
      </span>
    </li>
  );
}

function PausedBanner(props: {
  readonly paused: PauseView;
  readonly busy: boolean;
  readonly onRaise: () => void;
  readonly onEnd: () => void;
}) {
  const messages = useMessages();
  return (
    <Alert
      variant="destructive"
      role="alert"
      aria-label={messages.budget.pausedTitle}
    >
      <CircleAlertIcon />
      <AlertTitle>{messages.budget.pausedTitle}</AlertTitle>
      <AlertDescription className="flex flex-col gap-2">
        <span>{props.paused.summary}</span>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            disabled={props.busy}
            onClick={props.onRaise}
          >
            {messages.budget.raise}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="destructive"
            disabled={props.busy}
            onClick={props.onEnd}
          >
            {messages.budget.end}
          </Button>
        </div>
      </AlertDescription>
    </Alert>
  );
}

/**
 * The budget tab (FR-U-10).
 *
 * @param props - The snapshot and the session commands.
 * @returns The usage, the active time, the limits and the paused banner.
 */
export function BudgetPanel(props: BudgetPanelProps) {
  const messages = useMessages();
  const snapshot = props.snapshot;
  const actions = props.actions ?? null;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const paused = snapshot.markers.paused;

  const raise = async (): Promise<void> => {
    if (!actions || !paused) return;
    setBusy(true);
    const answer = await actions.run("session_set_limits", {
      limits: raisedLimits(snapshot.limits, paused.reason),
    });
    setBusy(false);
    if (answer.isError) {
      setError(answer.text);
      return;
    }
    setError(null);
    await actions.refresh();
  };

  const end = async (): Promise<void> => {
    if (!actions || !window.confirm(messages.budget.confirmEnd)) return;
    setBusy(true);
    const answer = await actions.run("session_stop");
    setBusy(false);
    if (answer.isError) {
      setError(answer.text);
      return;
    }
    setError(null);
    await actions.refresh();
  };

  const usage = snapshot.usage;
  return (
    <div className="flex flex-col gap-2">
      <h3 className="font-medium">{messages.budget.title}</h3>
      {paused ? (
        <PausedBanner
          paused={paused}
          busy={busy}
          onRaise={() => void raise()}
          onEnd={() => void end()}
        />
      ) : null}
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      <p className="text-sm">
        {formatText(messages.budget.tokensOf, {
          tokens: usage.reported ? usage.tokens : messages.budget.notReported,
        })}
      </p>
      <p className="text-sm">
        {formatText(messages.budget.costOf, {
          cost: usage.reported ? usage.cost : messages.budget.notReported,
        })}
      </p>
      <p className="text-sm">
        {formatText(messages.budget.activeTimeOf, {
          active: formatDuration(snapshot.activeTimeMs),
          limit: formatDuration(snapshot.limits.activeTimeMs),
        })}
      </p>
      <h4 className="text-sm font-medium">{messages.budget.perAgent}</h4>
      <ul aria-label={messages.budget.perAgent} className="flex flex-col">
        {usage.agents.map((agent) => (
          <AgentUsageRow key={agent.path} agent={agent} messages={messages} />
        ))}
      </ul>
      <h4 className="text-sm font-medium">{messages.budget.limitsTitle}</h4>
      <dl
        aria-label={messages.budget.limitsTitle}
        className="grid grid-cols-2 gap-1 text-xs"
      >
        {limitRows(snapshot.limits, messages).map((row) => (
          <div key={row.label} className="flex justify-between gap-2">
            <dt className="text-muted-foreground">{row.label}</dt>
            <dd>{row.value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
