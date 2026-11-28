/**
 * The settings tab (FR-U-19, FR-U-11).
 *
 * The tab shows the session's kind, workspace and unmanaged state, lets the
 * user adjust every limit, exports the session as Markdown and ends the
 * session. The export goes to the host's download capability when the host
 * reports one; otherwise the Markdown is shown in a copyable panel. It never
 * writes to disk (A-18).
 *
 * @file The settings tab of the inspector.
 */
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { formatText, useMessages } from "./i18n.js";
import {
  changedLimits,
  parseLimits,
  type LimitFormValues,
  type LimitsView,
  type SessionActions,
  type SessionSnapshotView,
} from "./model.js";

/** What the settings tab needs. */
export interface SettingsPanelProps {
  /** The snapshot of the open session. */
  readonly snapshot: SessionSnapshotView;
  /** The session commands, or null when the page has no session. */
  readonly actions?: SessionActions | null;
}

/**
 * Turns the limits in force into the values of the form.
 *
 * The two durations are shown in minutes, the way the form asks for them.
 *
 * @param limits - The limits in force.
 * @returns The form values.
 */
export function limitFormOf(limits: LimitsView): Required<LimitFormValues> {
  return {
    concurrency: String(limits.concurrency),
    livingAgents: String(limits.livingAgents),
    depth: String(limits.depth),
    turnTimeoutMinutes: String(limits.turnTimeoutMs / 60_000),
    activeTimeMinutes: String(limits.activeTimeMs / 60_000),
    maxTokens: limits.maxTokens === undefined ? "" : String(limits.maxTokens),
    maxCost: limits.maxCost === undefined ? "" : String(limits.maxCost),
  };
}

function LimitField(props: {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
}) {
  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor={props.id} className="text-xs">
        {props.label}
      </Label>
      <Input
        id={props.id}
        inputMode="decimal"
        value={props.value}
        onChange={(event) => props.onChange(event.target.value)}
      />
    </div>
  );
}

function LimitsForm(props: {
  readonly values: Required<LimitFormValues>;
  readonly onChange: (values: Required<LimitFormValues>) => void;
  readonly busy: boolean;
  readonly onSubmit: () => void;
}) {
  const messages = useMessages();
  const set = (key: keyof LimitFormValues, value: string): void =>
    props.onChange({ ...props.values, [key]: value });
  return (
    <form
      aria-label={messages.settings.limitsTitle}
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        props.onSubmit();
      }}
    >
      <h4 className="text-sm font-medium">{messages.settings.limitsTitle}</h4>
      <div className="grid grid-cols-2 gap-2">
        <LimitField
          id="settings-limit-concurrency"
          label={messages.newSession.concurrency}
          value={props.values.concurrency}
          onChange={(value) => set("concurrency", value)}
        />
        <LimitField
          id="settings-limit-living"
          label={messages.newSession.livingAgents}
          value={props.values.livingAgents}
          onChange={(value) => set("livingAgents", value)}
        />
        <LimitField
          id="settings-limit-depth"
          label={messages.newSession.depth}
          value={props.values.depth}
          onChange={(value) => set("depth", value)}
        />
        <LimitField
          id="settings-limit-turn"
          label={messages.newSession.turnTimeoutMinutes}
          value={props.values.turnTimeoutMinutes}
          onChange={(value) => set("turnTimeoutMinutes", value)}
        />
        <LimitField
          id="settings-limit-active"
          label={messages.newSession.activeTimeMinutes}
          value={props.values.activeTimeMinutes}
          onChange={(value) => set("activeTimeMinutes", value)}
        />
        <LimitField
          id="settings-limit-tokens"
          label={messages.newSession.tokenBudget}
          value={props.values.maxTokens}
          onChange={(value) => set("maxTokens", value)}
        />
        <LimitField
          id="settings-limit-cost"
          label={messages.newSession.costBudget}
          value={props.values.maxCost}
          onChange={(value) => set("maxCost", value)}
        />
      </div>
      <Button type="submit" size="sm" disabled={props.busy}>
        {messages.settings.saveLimits}
      </Button>
    </form>
  );
}

function ExportPanel(props: {
  readonly markdown: string;
  readonly notice: string | null;
  readonly onCopy: () => void;
}) {
  const messages = useMessages();
  return (
    <section aria-label={messages.export.panel} className="flex flex-col gap-1">
      <h4 className="text-sm font-medium">{messages.export.fallbackTitle}</h4>
      <p className="text-xs text-muted-foreground">
        {messages.export.fallbackHint}
      </p>
      <textarea
        aria-label={messages.export.markdownLabel}
        className="min-h-32 rounded-lg border border-input bg-transparent p-2 font-mono text-xs"
        readOnly
        value={props.markdown}
      />
      <Button type="button" size="xs" onClick={props.onCopy}>
        {messages.export.copy}
      </Button>
      {props.notice ? (
        <p role="status" className="text-xs text-muted-foreground">
          {props.notice}
        </p>
      ) : null}
    </section>
  );
}

/**
 * The settings tab (FR-U-19).
 *
 * @param props - The snapshot and the session commands.
 * @returns The session information, the limits, the export and the end button.
 */
export function SettingsPanel(props: SettingsPanelProps) {
  const messages = useMessages();
  const snapshot = props.snapshot;
  const actions = props.actions ?? null;
  const [values, setValues] = useState<Required<LimitFormValues>>(() =>
    limitFormOf(snapshot.limits),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [markdown, setMarkdown] = useState<string | null>(null);

  useEffect(() => {
    setValues(limitFormOf(snapshot.limits));
  }, [snapshot.session.id]);

  const save = async (): Promise<void> => {
    if (!actions) return;
    const parsed = parseLimits(values);
    if (parsed.invalid.length > 0) {
      setError(
        `${messages.settings.invalidLimits}: ${parsed.invalid.join(", ")}.`,
      );
      return;
    }
    const changed = changedLimits(snapshot.limits, parsed.limits);
    if (Object.keys(changed).length === 0) {
      setError(null);
      setNotice(messages.settings.noLimitChange);
      return;
    }
    setBusy(true);
    const answer = await actions.run("session_set_limits", { limits: changed });
    setBusy(false);
    if (answer.isError) {
      setError(answer.text);
      return;
    }
    setError(null);
    setNotice(messages.settings.limitsSaved);
    await actions.refresh();
  };

  const exportNow = async (): Promise<void> => {
    if (!actions) return;
    setBusy(true);
    const answer = await actions.run("session_export");
    setBusy(false);
    if (answer.isError) {
      setError(answer.text);
      return;
    }
    setError(null);
    const text =
      typeof answer.structured.markdown === "string"
        ? answer.structured.markdown
        : answer.text;
    if (actions.download !== undefined) {
      const downloaded = await actions.download(text);
      if (downloaded) {
        setMarkdown(null);
        setNotice(messages.export.downloaded);
        return;
      }
    }
    setMarkdown(text);
    setNotice(null);
  };

  const copy = async (): Promise<void> => {
    if (markdown === null) return;
    const clipboard = navigator.clipboard;
    if (clipboard === undefined || typeof clipboard.writeText !== "function") {
      setNotice(messages.export.copyFailed);
      return;
    }
    try {
      await clipboard.writeText(markdown);
      setNotice(messages.export.copied);
    } catch {
      setNotice(messages.export.copyFailed);
    }
  };

  const end = async (): Promise<void> => {
    if (!actions || !window.confirm(messages.settings.confirmEnd)) return;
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

  return (
    <div className="flex flex-col gap-2">
      <h3 className="font-medium">{messages.settings.title}</h3>
      <p className="text-xs">
        {formatText(messages.settings.idOf, { id: snapshot.session.id })}
      </p>
      <p className="text-xs">
        {formatText(messages.settings.agentKindOf, {
          kind: snapshot.session.agentKind,
        })}
      </p>
      <p className="text-xs break-words">
        {formatText(messages.settings.workspaceOf, {
          workspace: snapshot.session.workspace,
        })}
      </p>
      <p className="text-xs">
        {formatText(messages.settings.stateOf, {
          state: messages.status[snapshot.session.state],
        })}
      </p>
      <p
        className={
          snapshot.markers.unmanaged
            ? "text-xs text-destructive"
            : "text-xs text-muted-foreground"
        }
      >
        {snapshot.markers.unmanaged
          ? messages.settings.unmanaged
          : messages.settings.managed}
      </p>
      {actions === null ? (
        <p className="text-xs text-muted-foreground">
          {messages.settings.unavailable}
        </p>
      ) : (
        <>
          <LimitsForm
            values={values}
            onChange={setValues}
            busy={busy}
            onSubmit={() => void save()}
          />
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              disabled={busy}
              onClick={() => void exportNow()}
            >
              {busy ? messages.export.exporting : messages.export.button}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="destructive"
              disabled={busy}
              onClick={() => void end()}
            >
              {messages.settings.endSession}
            </Button>
          </div>
          {markdown === null ? null : (
            <ExportPanel
              markdown={markdown}
              notice={notice}
              onCopy={() => void copy()}
            />
          )}
        </>
      )}
      {notice !== null && markdown === null ? (
        <p role="status" className="text-xs text-muted-foreground">
          {notice}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
