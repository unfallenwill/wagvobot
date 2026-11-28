/**
 * The session column and the new-session form (FR-U-2, FR-U-3, FR-S-1).
 *
 * The column lists every session with its state and its pending badge, and it
 * opens the form that starts a new one. The form carries the privacy notice
 * of NFR-3, the limits, and the confirmation an unmanaged root needs (A-10).
 *
 * @file The session list and the new-session form.
 */
import { useState } from "react";
import { CircleAlertIcon, PlusIcon } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Spinner } from "@/components/ui/spinner";
import { formatText, useMessages, type Messages } from "./i18n.js";
import {
  isUnmanagedKind,
  parseLimits,
  type AgentKindView,
  type SessionSnapshotView,
  type SessionState,
  type SessionView,
  type LimitFormValues,
} from "./model.js";

function stateVariant(
  state: SessionState,
): "default" | "secondary" | "destructive" | "outline" {
  if (state === "error") return "destructive";
  if (state === "running") return "default";
  if (state === "paused") return "outline";
  return "secondary";
}

/** What the session list needs. */
export interface SessionListProps {
  /** The sessions, most recently active first. */
  readonly sessions: readonly SessionView[];
  /** The session that is open, when one is. */
  readonly selectedId: string | null;
  /** Selects a session. */
  readonly onSelect: (id: string) => void;
  /** Opens the new-session form. */
  readonly onNew: () => void;
}

/**
 * Lists the sessions and the button that starts a new one (FR-S-3).
 *
 * @param props - The sessions and the callbacks.
 * @returns The session column.
 */
export function SessionList(props: SessionListProps) {
  const messages = useMessages();
  const sessions = props.sessions;
  const selectedId = props.selectedId;
  const onSelect = props.onSelect;
  const onNew = props.onNew;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-heading text-base font-semibold">
          {messages.sessionList.title}
        </h2>
        <Button type="button" size="sm" onClick={onNew}>
          <PlusIcon data-icon="inline-start" />
          {messages.sessionList.newSession}
        </Button>
      </div>
      {sessions.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {messages.sessionList.empty}
        </p>
      ) : (
        <ul
          className="flex flex-col gap-1"
          aria-label={messages.labels.sessionList}
        >
          {sessions.map((session) => (
            <li key={session.id}>
              <button
                type="button"
                onClick={() => onSelect(session.id)}
                aria-current={session.id === selectedId ? "true" : undefined}
                className={
                  "flex w-full flex-col gap-1 rounded-lg border p-2 text-left text-sm " +
                  (session.id === selectedId
                    ? "border-ring bg-muted"
                    : "border-border hover:bg-muted/60")
                }
              >
                <span className="flex items-center justify-between gap-2">
                  <span className="truncate font-medium">{session.title}</span>
                  <Badge variant={stateVariant(session.state)}>
                    {messages.status[session.state]}
                  </Badge>
                </span>
                <span className="flex items-center gap-2 text-xs text-muted-foreground">
                  <span>{session.agentKind}</span>
                  <span className="truncate">{session.workspace}</span>
                  {session.pendingCount > 0 ? (
                    <Badge variant="destructive">
                      {session.pendingCount} {messages.sessionList.pending}
                    </Badge>
                  ) : null}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** What the new-session form submits. */
export interface NewSessionValues {
  /** The kind of agent the root runs. */
  readonly agentKind: string;
  /** The working directory. */
  readonly workspace: string;
  /** The title, when one was typed. */
  readonly title?: string;
  /** The limits that were set, when any. */
  readonly limits?: Record<string, number>;
  /** Whether the unmanaged root was confirmed (A-10). */
  readonly confirmUnmanaged?: boolean;
}

/** What the new-session form needs. */
export interface NewSessionFormProps {
  /** The kinds `agents_list` answered with. */
  readonly kinds: readonly AgentKindView[];
  /** Whether a create is in flight. */
  readonly busy: boolean;
  /** Why the last create failed. */
  readonly error?: string | null;
  /** The message of a create that needs the agent to sign in first. */
  readonly needsAuth?: string | null;
  /** Closes the form. */
  readonly onCancel: () => void;
  /** Starts the session. */
  readonly onSubmit: (values: NewSessionValues) => void;
}

/** The initial agent kind (D-9). */
const DEFAULT_KIND = "codex";

/**
 * The form that starts a session (FR-U-3, FR-S-1, NFR-3).
 *
 * @param props - The kinds, the progress and the callbacks.
 * @returns The controls the user fills in.
 */
export function NewSessionForm(props: NewSessionFormProps) {
  const messages = useMessages();
  const kinds = props.kinds;
  const busy = props.busy;
  const error = props.error;
  const needsAuth = props.needsAuth;
  const onCancel = props.onCancel;
  const onSubmit = props.onSubmit;
  const [agentKind, setAgentKind] = useState(kindOrDefault(kinds));
  const [workspace, setWorkspace] = useState("");
  const [title, setTitle] = useState("");
  const [limits, setLimits] = useState<LimitFormValues>({});
  const [confirmed, setConfirmed] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [last, setLast] = useState<NewSessionValues | null>(null);
  const unmanaged = isUnmanagedKind(kinds, agentKind);

  const submit = (values: NewSessionValues): void => {
    setLast(values);
    onSubmit(values);
  };

  const handleSubmit = (): void => {
    const outcome = buildNewSessionValues(
      {
        agentKind,
        workspace,
        title,
        limits,
        confirmed,
        unmanaged,
      },
      messages,
    );
    if (typeof outcome === "string") {
      setFormError(outcome);
      return;
    }
    setFormError(null);
    submit(outcome);
  };

  return (
    <form
      aria-label={messages.labels.newSessionForm}
      className="flex flex-col gap-3 rounded-lg border border-border p-3"
      onSubmit={(event) => {
        event.preventDefault();
        handleSubmit();
      }}
    >
      <h2 className="font-heading text-base font-semibold">
        {messages.newSession.title}
      </h2>

      <div className="flex flex-col gap-1">
        <Label htmlFor="agent-kind">{messages.newSession.agentKind}</Label>
        <select
          id="agent-kind"
          className="h-8 rounded-lg border border-input bg-transparent px-2 text-sm"
          value={agentKind}
          onChange={(event) => {
            setAgentKind(event.target.value);
            setConfirmed(false);
          }}
        >
          {kinds.map((kind) => (
            <option key={kind.kind} value={kind.kind}>
              {kind.title}
            </option>
          ))}
        </select>
      </div>

      <div className="flex flex-col gap-1">
        <Label htmlFor="workspace">{messages.newSession.workspace}</Label>
        <Input
          id="workspace"
          value={workspace}
          onChange={(event) => setWorkspace(event.target.value)}
          placeholder={messages.newSession.workspacePlaceholder}
          autoComplete="off"
        />
      </div>

      <div className="flex flex-col gap-1">
        <Label htmlFor="session-title">
          {messages.newSession.titleOptional}
        </Label>
        <Input
          id="session-title"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          autoComplete="off"
        />
      </div>

      <fieldset className="grid grid-cols-2 gap-2">
        <legend className="mb-1 text-sm font-medium">
          {messages.newSession.limitsOptional}
        </legend>
        <LimitInput
          id="limit-concurrency"
          label={messages.newSession.concurrency}
          value={limits.concurrency}
          onChange={(value) => setLimits({ ...limits, concurrency: value })}
        />
        <LimitInput
          id="limit-living"
          label={messages.newSession.livingAgents}
          value={limits.livingAgents}
          onChange={(value) => setLimits({ ...limits, livingAgents: value })}
        />
        <LimitInput
          id="limit-depth"
          label={messages.newSession.depth}
          value={limits.depth}
          onChange={(value) => setLimits({ ...limits, depth: value })}
        />
        <LimitInput
          id="limit-turn"
          label={messages.newSession.turnTimeoutMinutes}
          value={limits.turnTimeoutMinutes}
          onChange={(value) =>
            setLimits({ ...limits, turnTimeoutMinutes: value })
          }
        />
        <LimitInput
          id="limit-active"
          label={messages.newSession.activeTimeMinutes}
          value={limits.activeTimeMinutes}
          onChange={(value) =>
            setLimits({ ...limits, activeTimeMinutes: value })
          }
        />
        <LimitInput
          id="limit-tokens"
          label={messages.newSession.tokenBudget}
          value={limits.maxTokens}
          onChange={(value) => setLimits({ ...limits, maxTokens: value })}
        />
        <LimitInput
          id="limit-cost"
          label={messages.newSession.costBudget}
          value={limits.maxCost}
          onChange={(value) => setLimits({ ...limits, maxCost: value })}
        />
      </fieldset>

      <p role="note" className="text-xs text-muted-foreground">
        {messages.newSession.privacy}
      </p>

      {unmanaged ? (
        <UnmanagedConfirmation confirmed={confirmed} onChange={setConfirmed} />
      ) : null}

      <FormAlerts
        messages={messages}
        needsAuth={needsAuth}
        error={error}
        formError={formError}
      />

      <FormFooter
        messages={messages}
        busy={busy}
        disabled={isSubmitDisabled(busy, unmanaged, confirmed)}
        canRetry={Boolean(needsAuth) && last !== null}
        onRetry={() => {
          if (last) submit(last);
        }}
        onCancel={onCancel}
      />
    </form>
  );
}

function buildNewSessionValues(
  input: {
    readonly agentKind: string;
    readonly workspace: string;
    readonly title: string;
    readonly limits: LimitFormValues;
    readonly confirmed: boolean;
    readonly unmanaged: boolean;
  },
  messages: Messages,
): NewSessionValues | string {
  const parsed = parseLimits(input.limits);
  if (parsed.invalid.length > 0) {
    return `${messages.newSession.invalidLimits}: ${parsed.invalid.join(", ")}.`;
  }
  if (input.workspace.trim().length === 0) {
    return messages.newSession.workspaceRequired;
  }
  if (input.unmanaged && !input.confirmed) {
    return messages.newSession.unmanagedRequired;
  }
  const title = input.title.trim();
  return {
    agentKind: input.agentKind,
    workspace: input.workspace.trim(),
    ...(title.length === 0 ? {} : { title }),
    ...(Object.keys(parsed.limits).length === 0
      ? {}
      : { limits: parsed.limits }),
    ...(input.confirmed ? { confirmUnmanaged: true } : {}),
  };
}

function isSubmitDisabled(
  busy: boolean,
  unmanaged: boolean,
  confirmed: boolean,
): boolean {
  return busy || (unmanaged && !confirmed);
}

function UnmanagedConfirmation(props: {
  readonly confirmed: boolean;
  readonly onChange: (confirmed: boolean) => void;
}) {
  const messages = useMessages();
  return (
    <div className="flex items-start gap-2 rounded-lg border border-destructive/40 p-2">
      <input
        id="confirm-unmanaged"
        type="checkbox"
        checked={props.confirmed}
        onChange={(event) => props.onChange(event.target.checked)}
      />
      <Label htmlFor="confirm-unmanaged" className="text-xs">
        {messages.newSession.unmanagedConfirm}
      </Label>
    </div>
  );
}

function FormAlerts(props: {
  readonly messages: Messages;
  readonly needsAuth: string | null | undefined;
  readonly error: string | null | undefined;
  readonly formError: string | null;
}) {
  return (
    <>
      {props.needsAuth ? (
        <NeedsAuthAlert messages={props.messages} message={props.needsAuth} />
      ) : null}
      {props.error ? <Alert variant="destructive">{props.error}</Alert> : null}
      {props.formError ? (
        <Alert variant="destructive">
          <CircleAlertIcon />
          <AlertDescription>{props.formError}</AlertDescription>
        </Alert>
      ) : null}
    </>
  );
}

function FormFooter(props: {
  readonly messages: Messages;
  readonly busy: boolean;
  readonly disabled: boolean;
  readonly canRetry: boolean;
  readonly onRetry: () => void;
  readonly onCancel: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        type="submit"
        disabled={props.disabled}
        aria-label={props.messages.newSession.create}
      >
        {props.busy ? <Spinner data-icon="inline-start" /> : null}
        {props.busy
          ? props.messages.newSession.creating
          : props.messages.newSession.create}
      </Button>
      {props.canRetry ? (
        <Button
          type="button"
          variant="outline"
          disabled={props.busy}
          onClick={props.onRetry}
        >
          {props.messages.newSession.retry}
        </Button>
      ) : null}
      <Button type="button" variant="ghost" onClick={props.onCancel}>
        {props.messages.newSession.cancel}
      </Button>
    </div>
  );
}

function kindOrDefault(kinds: readonly AgentKindView[]): string {
  return kinds.some((kind) => kind.kind === DEFAULT_KIND)
    ? DEFAULT_KIND
    : (kinds[0]?.kind ?? DEFAULT_KIND);
}

/** What a limit input needs. */
interface LimitInputProps {
  /** The id of the input. */
  readonly id: string;
  /** The label. */
  readonly label: string;
  /** What the input holds. */
  readonly value: string | undefined;
  /** Called with the new value. */
  readonly onChange: (value: string) => void;
}

function LimitInput(props: LimitInputProps) {
  const id = props.id;
  const label = props.label;
  const value = props.value;
  const onChange = props.onChange;
  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor={id} className="text-xs">
        {label}
      </Label>
      <Input
        id={id}
        inputMode="decimal"
        value={value ?? ""}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  );
}

function NeedsAuthAlert(props: {
  readonly messages: Messages;
  readonly message: string;
}) {
  const message = props.message;
  const messages = props.messages;
  return (
    <Alert variant="destructive" role="alert">
      <CircleAlertIcon />
      <AlertTitle>{messages.newSession.needsAuthTitle}</AlertTitle>
      <AlertDescription>
        {message} {messages.newSession.needsAuthHint}
      </AlertDescription>
    </Alert>
  );
}

/** What the session banner needs. */
export interface SessionBannerProps {
  /** The snapshot of the open session. */
  readonly snapshot: SessionSnapshotView;
  /** Continues an interrupted or paused session. */
  readonly onResume: () => void;
}

/**
 * The banners of a session: unmanaged, interrupted and paused (FR-P-2, FR-L-8).
 *
 * @param props - The snapshot and the resume callback.
 * @returns The banners, or null when there is nothing to say.
 */
export function SessionBanner(props: SessionBannerProps) {
  const messages = useMessages();
  const snapshot = props.snapshot;
  const onResume = props.onResume;
  const { markers } = snapshot;
  if (!markers.unmanaged && !markers.interrupted) {
    return null;
  }
  return (
    <div className="flex flex-col gap-2">
      {markers.unmanaged ? (
        <Alert variant="destructive">
          <CircleAlertIcon />
          <AlertTitle>{messages.banner.unmanagedTitle}</AlertTitle>
          <AlertDescription>
            {markers.unmanagedReason ?? messages.banner.unmanagedFallback}
          </AlertDescription>
        </Alert>
      ) : null}
      {markers.interrupted ? (
        <Alert>
          <AlertTitle>{messages.banner.interruptedTitle}</AlertTitle>
          <AlertDescription className="flex flex-col gap-2">
            <span>
              {formatText(messages.banner.interruptedBody, {
                mode: markers.resumeMode ?? "fresh",
              })}
            </span>
            <Button type="button" size="sm" onClick={onResume}>
              {messages.banner.resume}
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}
    </div>
  );
}
