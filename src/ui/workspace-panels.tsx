/**
 * The conversation column and the inspector (FR-U-2, FR-U-4..FR-U-9).
 *
 * The middle column holds the pending items, the conversation of the selected
 * agent and the command bar. The right column holds the agent tree and the
 * four tabs below it: activity, board, budget and settings.
 *
 * @file The conversation, inspector and command panels.
 */
import { useEffect, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { formatText, useMessages, type Messages } from "./i18n.js";
import {
  ACTIVITY_TEXT_LIMIT,
  isClosed,
  questionFields,
  type Activity,
  type ActivityFilter,
  type AgentView,
  type ConversationItem,
  type PendingItemView,
  type QuestionField,
  type SessionActions,
  type SessionSnapshotView,
} from "./model.js";
import { BoardPanel } from "./board-panel.js";
import { BudgetPanel } from "./budget-panel.js";
import { SettingsPanel } from "./settings-panel.js";

/** What the pending panel sends when an item is answered. */
export interface DecisionAnswer {
  /** The option of a permission request. */
  readonly option?: string;
  /** The fields of a question. */
  readonly answer?: Record<string, unknown>;
}

/** What the pending panel needs. */
export interface PendingItemsPanelProps {
  /** The items that wait for the user. */
  readonly items: readonly PendingItemView[];
  /** Whether a response is in flight. */
  readonly busy?: boolean;
  /** Answers one item. */
  readonly onRespond: (id: number, answer: DecisionAnswer) => void;
}

/**
 * Lists the pending items at the top of the conversation (FR-U-8).
 *
 * A permission request offers only "Allow once" and "Deny" (A-11); when the
 * adapter could not recognise the options, the agent's own options are shown
 * verbatim instead (FR-P-6). A question renders a form from its fields.
 *
 * @param props - The items and the callback.
 * @returns The panel, or null when nothing waits.
 */
export function PendingItemsPanel(props: PendingItemsPanelProps) {
  const messages = useMessages();
  const items = props.items;
  const busy = props.busy ?? false;
  const onRespond = props.onRespond;
  if (items.length === 0) return null;
  return (
    <section
      aria-label={messages.labels.pending}
      className="flex flex-col gap-2"
    >
      <h2 className="font-heading text-base font-semibold">
        {formatText(messages.pending.title, { count: items.length })}
      </h2>
      {items.map((item) => (
        <Card key={item.id} size="sm">
          <CardHeader>
            <CardTitle>{item.title}</CardTitle>
            <CardDescription>{item.description}</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-2">
            <p className="text-xs text-muted-foreground">
              {messages.pending.from}{" "}
              <span className="font-mono">{item.agentPath}</span>
              {item.rule ? (
                <>
                  {" · "}
                  {messages.pending.whyNotAutoApproved}: {item.rule}
                </>
              ) : null}
            </p>
            {item.context ? (
              <pre className="overflow-x-auto rounded bg-muted p-2 font-mono text-xs break-words whitespace-pre-wrap">
                {JSON.stringify(item.context, null, 2)}
              </pre>
            ) : null}
            {item.kind === "permission" ? (
              <PermissionChoices
                item={item}
                busy={busy}
                onRespond={onRespond}
              />
            ) : (
              <QuestionForm
                fields={item.fields}
                busy={busy}
                onSubmit={(answer) => onRespond(item.id, { answer })}
              />
            )}
          </CardContent>
        </Card>
      ))}
    </section>
  );
}

function PermissionChoices(props: {
  readonly item: PendingItemView;
  readonly busy: boolean;
  readonly onRespond: (id: number, answer: DecisionAnswer) => void;
}) {
  const messages = useMessages();
  const item = props.item;
  const busy = props.busy;
  const onRespond = props.onRespond;
  const allow = item.options?.allowOnce;
  const deny = item.options?.reject;
  if (allow && deny) {
    return (
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          disabled={busy}
          onClick={() => onRespond(item.id, { option: allow.optionId })}
        >
          {messages.pending.allowOnce}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="destructive"
          disabled={busy}
          onClick={() => onRespond(item.id, { option: deny.optionId })}
        >
          {messages.pending.deny}
        </Button>
      </div>
    );
  }
  const verbatim = item.options?.verbatim ?? [];
  return (
    <div className="flex flex-wrap gap-2">
      {verbatim.map((option) => (
        <Button
          key={option.optionId}
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => onRespond(item.id, { option: option.optionId })}
        >
          {option.name}
        </Button>
      ))}
    </div>
  );
}

/** What the question form needs. */
export interface QuestionFormProps {
  /** The schema the agent sent. */
  readonly fields: unknown;
  /** Whether an answer is in flight. */
  readonly busy?: boolean;
  /** Submits the answer. */
  readonly onSubmit: (answer: Record<string, unknown>) => void;
}

/**
 * Renders a form from the fields of a question (FR-U-8).
 *
 * @param props - The schema and the callback.
 * @returns The controls the user fills in.
 */
export function QuestionForm(props: QuestionFormProps) {
  const messages = useMessages();
  const fields = props.fields;
  const busy = props.busy ?? false;
  const onSubmit = props.onSubmit;
  const definitions = questionFields(fields);
  const [values, setValues] = useState<Record<string, string>>({});
  if (definitions.length === 0) {
    return (
      <form
        className="flex items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit({ answer: values.answer ?? "" });
        }}
      >
        <div className="flex flex-1 flex-col gap-1">
          <Label htmlFor="question-answer">{messages.pending.answer}</Label>
          <Input
            id="question-answer"
            value={values.answer ?? ""}
            onChange={(event) =>
              setValues({ ...values, answer: event.target.value })
            }
          />
        </div>
        <Button type="submit" size="sm" disabled={busy}>
          {messages.pending.submitAnswer}
        </Button>
      </form>
    );
  }
  return (
    <form
      aria-label={messages.labels.question}
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit(collectAnswer(definitions, values));
      }}
    >
      {definitions.map((field) => (
        <QuestionFieldInput
          key={field.name}
          field={field}
          value={values[field.name] ?? ""}
          onChange={(value) => setValues({ ...values, [field.name]: value })}
        />
      ))}
      <Button type="submit" size="sm" disabled={busy}>
        {messages.pending.submitAnswer}
      </Button>
    </form>
  );
}

function QuestionFieldInput(props: {
  readonly field: QuestionField;
  readonly value: string;
  readonly onChange: (value: string) => void;
}) {
  const messages = useMessages();
  const field = props.field;
  const value = props.value;
  const onChange = props.onChange;
  const id = `question-${field.name}`;
  if (field.type === "boolean") {
    return (
      <div className="flex items-center gap-2">
        <input
          id={id}
          type="checkbox"
          checked={value === "true"}
          onChange={(event) => onChange(String(event.target.checked))}
        />
        <Label htmlFor={id}>{field.label}</Label>
      </div>
    );
  }
  if (field.type === "enum") {
    return (
      <div className="flex flex-col gap-1">
        <Label htmlFor={id}>{field.label}</Label>
        <select
          id={id}
          className="h-8 rounded-lg border border-input bg-transparent px-2 text-sm"
          value={value}
          onChange={(event) => onChange(event.target.value)}
        >
          <option value="">{messages.pending.choose}</option>
          {(field.options ?? []).map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor={id}>{field.label}</Label>
      <Input
        id={id}
        type={field.type === "number" ? "number" : "text"}
        value={value}
        required={field.required}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  );
}

function collectAnswer(
  fields: readonly QuestionField[],
  values: Record<string, string>,
): Record<string, unknown> {
  const answer: Record<string, unknown> = {};
  for (const field of fields) {
    const raw = values[field.name];
    if (raw === undefined || raw === "") continue;
    answer[field.name] =
      field.type === "number"
        ? Number(raw)
        : field.type === "boolean"
          ? raw === "true"
          : raw;
  }
  return answer;
}

/** What the conversation panel needs. */
export interface ConversationPanelProps {
  /** The conversation, oldest first. */
  readonly items: readonly ConversationItem[];
}

/**
 * Shows the conversation of the selected agent (FR-U-4).
 *
 * @param props - The conversation items.
 * @returns The messages, oldest first.
 */
export function ConversationPanel(props: ConversationPanelProps) {
  const messages = useMessages();
  const items = props.items;
  return (
    <section
      aria-label={messages.conversation.label}
      className="flex min-h-40 flex-col gap-2 overflow-y-auto rounded-lg border border-border p-3"
    >
      {items.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {messages.conversation.empty}
        </p>
      ) : (
        items.map((item) => (
          <article key={item.key} className="flex flex-col gap-1">
            <span className="text-xs font-medium text-muted-foreground">
              {item.role === "user"
                ? messages.conversation.you
                : item.role === "system"
                  ? messages.conversation.system
                  : (item.agent ?? messages.conversation.agentFallback)}
              {item.streaming ? ` · ${messages.conversation.streaming}` : ""}
            </span>
            <p className="text-sm break-words whitespace-pre-wrap">
              {item.text}
            </p>
          </article>
        ))
      )}
    </section>
  );
}

/** What the agent tree needs. */
export interface AgentTreePanelProps {
  /** The agents of the snapshot. */
  readonly agents: readonly AgentView[];
  /** The selected agent path. */
  readonly selected: string;
  /** Selects an agent. */
  readonly onSelect: (path: string) => void;
}

/**
 * Shows the agent tree, indented by depth (FR-U-5).
 *
 * @param props - The agents and the callback.
 * @returns The nested agents.
 */
export function AgentTreePanel(props: AgentTreePanelProps) {
  const messages = useMessages();
  const agents = props.agents;
  const selected = props.selected;
  const onSelect = props.onSelect;
  return (
    <section aria-label={messages.tree.label} className="flex flex-col gap-2">
      <h2 className="font-heading text-base font-semibold">
        {messages.tree.title}
      </h2>
      <ul className="flex flex-col gap-1">
        {agents.map((agent) => {
          const closed = isClosed(agent.status);
          return (
            <li key={agent.path}>
              <button
                type="button"
                onClick={() => onSelect(agent.path)}
                aria-current={agent.path === selected ? "true" : undefined}
                className={
                  "flex w-full items-center gap-2 rounded-lg border p-1.5 text-left text-sm " +
                  (agent.path === selected
                    ? "border-ring bg-muted"
                    : "border-border hover:bg-muted/60") +
                  (closed ? " opacity-50" : "")
                }
                style={{ paddingLeft: 6 + agent.depth * 12 }}
              >
                <span className="truncate font-mono text-xs">{agent.name}</span>
                <Badge variant={statusVariant(agent.status)}>
                  {messages.status[agent.status]}
                </Badge>
                {agent.worktree ? (
                  <Badge variant="outline" title={agent.worktreeBranch}>
                    {messages.tree.worktree}
                  </Badge>
                ) : null}
                {agent.pendingCount > 0 ? (
                  <Badge variant="destructive">{agent.pendingCount}</Badge>
                ) : null}
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function statusVariant(
  status: AgentView["status"],
): "default" | "secondary" | "destructive" | "outline" {
  if (status === "errored" || status === "crashed") return "destructive";
  if (status === "running") return "default";
  if (status === "shutdown") return "outline";
  return "secondary";
}

/** What the activity stream needs. */
export interface ActivityStreamPanelProps {
  /** The activities of the selected agent. */
  readonly activities: readonly Activity[];
  /** The filter in force. */
  readonly filter: ActivityFilter;
  /** Changes the filter. */
  readonly onFilterChange: (filter: ActivityFilter) => void;
}

/** The filters the activity stream offers (FR-U-6). */
const ACTIVITY_FILTERS: readonly ActivityFilter[] = [
  "all",
  "message",
  "tool_call",
  "command_output",
  "plan",
  "usage",
];

/**
 * Shows the activity stream of the selected agent (FR-U-6).
 *
 * It scrolls to the newest entry, filters by type, and lets a cut command
 * output be expanded.
 *
 * @param props - The activities and the filter.
 * @returns The list of activities.
 */
export function ActivityStreamPanel(props: ActivityStreamPanelProps) {
  const messages = useMessages();
  const activities = props.activities;
  const filter = props.filter;
  const onFilterChange = props.onFilterChange;
  const selected =
    filter === "all"
      ? activities
      : activities.filter((activity) => activity.kind === filter);
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (end.current) end.current.scrollIntoView?.({ block: "end" });
  }, [selected.length]);
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <Label htmlFor="activity-filter" className="text-xs">
          {messages.activity.filter}
        </Label>
        <select
          id="activity-filter"
          aria-label={messages.activity.filterLabel}
          className="h-7 rounded-lg border border-input bg-transparent px-2 text-xs"
          value={filter}
          onChange={(event) =>
            onFilterChange(event.target.value as ActivityFilter)
          }
        >
          {ACTIVITY_FILTERS.map((option) => (
            <option key={option} value={option}>
              {messages.activity.filters[option]}
            </option>
          ))}
        </select>
      </div>
      <ul aria-label={messages.labels.activity} className="flex flex-col gap-1">
        {selected.length === 0 ? (
          <li className="text-sm text-muted-foreground">
            {messages.activity.empty}
          </li>
        ) : (
          selected.map((activity) => (
            <ActivityRow key={activity.key} activity={activity} />
          ))
        )}
      </ul>
      <div ref={end} />
    </div>
  );
}

function activityLabel(activity: Activity, messages: Messages): string {
  if (activity.kind === "command_output")
    return messages.activity.commandOutput;
  if (activity.kind === "thought") return messages.activity.thought;
  if (activity.kind === "plan") return messages.activity.plan;
  if (activity.kind === "usage") return messages.activity.usage;
  return activity.label;
}

function ActivityRow(props: { readonly activity: Activity }) {
  const messages = useMessages();
  const activity = props.activity;
  const [expanded, setExpanded] = useState(false);
  const cut = activity.truncated === true && activity.full !== undefined;
  return (
    <li className="rounded border border-border p-1.5 text-xs">
      <span className="flex items-center justify-between gap-2">
        <span className="font-medium">{activityLabel(activity, messages)}</span>
        <Badge variant="outline">{activity.kind}</Badge>
      </span>
      <pre className="overflow-x-auto font-mono break-words whitespace-pre-wrap">
        {expanded ? activity.full : activity.text}
      </pre>
      {cut ? (
        <Button
          type="button"
          size="xs"
          variant="ghost"
          onClick={() => setExpanded((current) => !current)}
        >
          {expanded
            ? messages.activity.showLess
            : `${messages.activity.showMore} (${ACTIVITY_TEXT_LIMIT}+)`}
        </Button>
      ) : null}
    </li>
  );
}

/** What the command bar needs. */
export interface CommandBarProps {
  /** The selected agent. */
  readonly agentPath: string;
  /** Whether a command is in flight. */
  readonly busy: boolean;
  /** Sends a message to the agent (FR-U-4). */
  readonly onSend: (text: string) => void;
  /** Gives the agent a follow-up task (FR-U-7). */
  readonly onFollowup: (text: string) => void;
  /** Interrupts the agent (FR-U-7). */
  readonly onInterrupt: () => void;
  /** Closes the agent, after a confirmation (FR-U-7). */
  readonly onClose: () => void;
}

/**
 * The commands the user can give the selected agent (FR-U-7).
 *
 * @param props - The agent and the callbacks.
 * @returns The controls to command the agent.
 */
export function CommandBar(props: CommandBarProps) {
  const messages = useMessages();
  const agentPath = props.agentPath;
  const busy = props.busy;
  const onSend = props.onSend;
  const onFollowup = props.onFollowup;
  const onInterrupt = props.onInterrupt;
  const onClose = props.onClose;
  const [text, setText] = useState("");
  const run = (action: (text: string) => void): void => {
    const body = text.trim();
    if (body.length === 0) return;
    action(body);
    setText("");
  };
  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor="command-text">
        {formatText(messages.commands.messageTo, { agent: agentPath })}
      </Label>
      <textarea
        id="command-text"
        className="min-h-16 rounded-lg border border-input bg-transparent p-2 text-sm"
        value={text}
        onChange={(event) => setText(event.target.value)}
      />
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          disabled={busy}
          onClick={() => run(onSend)}
        >
          {messages.commands.send}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => run(onFollowup)}
        >
          {messages.commands.followUp}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={onInterrupt}
        >
          {messages.commands.interrupt}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="destructive"
          disabled={busy}
          onClick={onClose}
        >
          {messages.commands.close}
        </Button>
      </div>
    </div>
  );
}

/** The four tabs under the agent tree (FR-U-2). */
export type InspectorTab = "activity" | "board" | "budget" | "settings";

/** What the inspector needs. */
export interface InspectorTabsProps {
  /** The snapshot of the open session. */
  readonly snapshot: SessionSnapshotView;
  /** The tab in force. */
  readonly tab: InspectorTab;
  /** Changes the tab. */
  readonly onTabChange: (tab: InspectorTab) => void;
  /** The activities of the selected agent. */
  readonly activities: readonly Activity[];
  /** The activity filter. */
  readonly filter: ActivityFilter;
  /** Changes the activity filter. */
  readonly onFilterChange: (filter: ActivityFilter) => void;
  /** The session commands the board, budget and settings tabs use. */
  readonly actions?: SessionActions | null;
}

/** The tabs the inspector shows. */
const INSPECTOR_TABS: readonly InspectorTab[] = [
  "activity",
  "board",
  "budget",
  "settings",
];

/**
 * Shows the four tabs below the agent tree (FR-U-2).
 *
 * The activity tab is functional; the board, budget and settings tabs show
 * the data the snapshot already holds and are extended by the next milestone.
 *
 * @param props - The snapshot, the tab and the activity state.
 * @returns The four panels below the tree.
 */
export function InspectorTabs(props: InspectorTabsProps) {
  const messages = useMessages();
  const snapshot = props.snapshot;
  const tab = props.tab;
  const onTabChange = props.onTabChange;
  const activities = props.activities;
  const filter = props.filter;
  const onFilterChange = props.onFilterChange;
  const actions = props.actions ?? null;
  return (
    <section
      aria-label={messages.labels.inspector}
      className="flex flex-col gap-2"
    >
      <div
        role="tablist"
        aria-label={messages.tabs.label}
        className="flex flex-wrap gap-1"
      >
        {INSPECTOR_TABS.map((name) => (
          <Button
            key={name}
            type="button"
            size="xs"
            variant={tab === name ? "secondary" : "ghost"}
            role="tab"
            aria-selected={tab === name}
            onClick={() => onTabChange(name)}
          >
            {messages.tabs[name]}
          </Button>
        ))}
      </div>
      <div role="tabpanel" className="text-sm">
        {tab === "activity" ? (
          <ActivityStreamPanel
            activities={activities}
            filter={filter}
            onFilterChange={onFilterChange}
          />
        ) : null}
        {tab === "board" ? (
          <BoardPanel actions={actions} channels={snapshot.board.channels} />
        ) : null}
        {tab === "budget" ? (
          <BudgetPanel snapshot={snapshot} actions={actions} />
        ) : null}
        {tab === "settings" ? (
          <SettingsPanel snapshot={snapshot} actions={actions} />
        ) : null}
      </div>
    </section>
  );
}
