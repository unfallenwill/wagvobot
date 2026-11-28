/**
 * The WagvoBot MCP App (FR-U-1..FR-U-8, FR-U-13, FR-U-16..FR-U-18).
 *
 * The page is the only part of WagvoBot the user sees. It is a single-file
 * React page rendered by any host that supports MCP Apps. It talks to the
 * runtime exclusively through the standard host bridge (`app.callServerTool`),
 * so it uses no host-specific API (NFR-1).
 *
 * The page restores itself in two steps: one `session_get` snapshot for the
 * structure, then `events_wait` from the cursor it holds for what happened
 * since (FR-L-6). A hidden document pauses the pull; becoming visible again
 * catches up at once (FR-U-13).
 *
 * @file The root component of the WagvoBot MCP App.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  useApp,
  useDocumentTheme,
  useHostStyles,
} from "@modelcontextprotocol/ext-apps/react";
import { CircleAlertIcon } from "lucide-react";

import "@/index.css";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import {
  callTool,
  kindsOf,
  sessionsOf,
  type HostBridge,
  type HostContextLike,
} from "./api.js";
import {
  MESSAGES,
  MessagesProvider,
  formatText,
  resolveLocale,
  useMessages,
} from "./i18n.js";
import { PausedSessionBanner } from "./budget-panel.js";
import {
  asRecord,
  buildActivities,
  buildConversation,
  defaultAgentPath,
  filterActivities,
  type Activity,
  type ActivityFilter,
  type AgentKindView,
  type AgentView,
  type ConversationItem,
  type EventView,
  type PendingItemView,
  type SentMessage,
  type SessionActions,
  type SessionSnapshotView,
  type SessionView,
  type ToolAnswer,
} from "./model.js";
import {
  NewSessionForm,
  SessionBanner,
  SessionList,
  type NewSessionValues,
} from "./session-panels.js";
import { useEvents } from "./use-events.js";
import {
  AgentTreePanel,
  CommandBar,
  ConversationPanel,
  InspectorTabs,
  PendingItemsPanel,
  type DecisionAnswer,
  type InspectorTab,
} from "./workspace-panels.js";

/** The three panes of the narrow layout (FR-U-2). */
type MobilePane = "sessions" | "chat" | "agents";

/** What the App accepts. */
export interface WagvobotAppProps {
  /** How often the page pulls events; the default is 1.5 seconds. */
  readonly pollIntervalMs?: number;
}

function snapshotOf(structured: Record<string, unknown>): SessionSnapshotView {
  return structured as unknown as SessionSnapshotView;
}

async function callChecked(
  app: HostBridge,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{
  text: string;
  failed: boolean;
  structured: Record<string, unknown>;
}> {
  const answer = await callTool(app, name, args);
  return {
    text: answer.text,
    failed: answer.isError,
    structured: answer.structured,
  };
}

/** What the fullscreen control needs. */
interface FullscreenControl {
  /** Whether the host offers fullscreen (FR-U-15). */
  readonly available: boolean;
  /** Whether the page is fullscreen now. */
  readonly fullscreen: boolean;
  /** Switches display mode. */
  readonly onToggle: () => void;
}

function StatusHeader(props: {
  readonly connected: boolean;
  readonly fullscreen: FullscreenControl;
}) {
  const messages = useMessages();
  const fullscreen = props.fullscreen;
  return (
    <header className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
      <div className="flex flex-col">
        <h1 className="font-heading text-lg font-semibold">
          {messages.app.title}
        </h1>
        <p className="text-xs text-muted-foreground">{messages.app.subtitle}</p>
      </div>
      <div className="flex items-center gap-2">
        {fullscreen.available ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            aria-pressed={fullscreen.fullscreen}
            onClick={fullscreen.onToggle}
          >
            {fullscreen.fullscreen
              ? messages.fullscreen.exit
              : messages.fullscreen.enter}
          </Button>
        ) : null}
        <Badge variant={props.connected ? "outline" : "secondary"}>
          {props.connected ? messages.app.connected : messages.app.connecting}
        </Badge>
      </div>
    </header>
  );
}

function ErrorBanner(props: {
  readonly message: string | null;
  readonly onDismiss: () => void;
}) {
  const messages = useMessages();
  if (!props.message) return null;
  return (
    <Alert variant="destructive" role="alert">
      <CircleAlertIcon />
      <AlertTitle>{messages.errors.title}</AlertTitle>
      <AlertDescription className="flex items-center justify-between gap-2">
        <span>{props.message}</span>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          onClick={props.onDismiss}
        >
          {messages.common.dismiss}
        </Button>
      </AlertDescription>
    </Alert>
  );
}

function MobileNav(props: {
  readonly pane: MobilePane;
  readonly onChange: (pane: MobilePane) => void;
}) {
  const messages = useMessages();
  const panes: readonly MobilePane[] = ["sessions", "chat", "agents"];
  return (
    <nav aria-label={messages.labels.panes} className="flex gap-1 lg:hidden">
      {panes.map((name) => (
        <Button
          key={name}
          type="button"
          size="sm"
          variant={props.pane === name ? "secondary" : "ghost"}
          aria-pressed={props.pane === name}
          onClick={() => props.onChange(name)}
        >
          {messages.panes[name]}
        </Button>
      ))}
    </nav>
  );
}

function paneClass(pane: MobilePane, name: MobilePane): string {
  return pane === name
    ? "flex flex-col gap-3"
    : "hidden flex-col gap-3 lg:flex";
}

function pendingOf(
  snapshot: SessionSnapshotView | null,
): readonly PendingItemView[] {
  return snapshot?.pending.items ?? [];
}

function agentsOf(snapshot: SessionSnapshotView | null): readonly AgentView[] {
  return snapshot?.agents ?? [];
}

function errorOf(
  pageError: string | null,
  eventError: string | null,
  connectionError: Error | null,
): string | null {
  return pageError ?? eventError ?? connectionError?.message ?? null;
}

function eventsOptions(
  app: HostBridge | null,
  sessionId: string | null,
  pollIntervalMs: number | undefined,
): {
  app: HostBridge | null;
  sessionId: string | null;
  pollIntervalMs?: number;
} {
  return {
    app,
    sessionId,
    ...(pollIntervalMs === undefined ? {} : { pollIntervalMs }),
  };
}

function SessionColumn(props: {
  readonly sessions: readonly SessionView[];
  readonly selectedSessionId: string | null;
  readonly onSelect: (id: string) => void;
  readonly onNew: () => void;
  readonly formOpen: boolean;
  readonly kinds: readonly AgentKindView[];
  readonly createBusy: boolean;
  readonly createError: string | null;
  readonly needsAuth: string | null;
  readonly onCancel: () => void;
  readonly onCreate: (values: NewSessionValues) => void;
}) {
  return (
    <>
      <SessionList
        sessions={props.sessions}
        selectedId={props.selectedSessionId}
        onSelect={props.onSelect}
        onNew={props.onNew}
      />
      {props.formOpen ? (
        <NewSessionForm
          kinds={props.kinds}
          busy={props.createBusy}
          error={props.createError}
          needsAuth={props.needsAuth}
          onCancel={props.onCancel}
          onSubmit={props.onCreate}
        />
      ) : null}
    </>
  );
}

function ChatColumn(props: {
  readonly snapshot: SessionSnapshotView | null;
  readonly pending: readonly PendingItemView[];
  readonly conversation: readonly ConversationItem[];
  readonly selectedAgent: string;
  readonly commandBusy: boolean;
  readonly createBusy: boolean;
  readonly onResume: () => void;
  readonly onRespond: (id: number, answer: DecisionAnswer) => void;
  readonly onSend: (text: string) => void;
  readonly onFollowup: (text: string) => void;
  readonly onInterrupt: () => void;
  readonly onClose: () => void;
}) {
  const messages = useMessages();
  if (!props.snapshot) {
    return (
      <p className="text-sm text-muted-foreground">
        {props.createBusy ? <Spinner data-icon="inline-start" /> : null}
        {messages.sessionList.selectHint}
      </p>
    );
  }
  return (
    <>
      <SessionBanner snapshot={props.snapshot} onResume={props.onResume} />
      <PendingItemsPanel
        items={props.pending}
        busy={props.commandBusy}
        onRespond={props.onRespond}
      />
      <ConversationPanel items={props.conversation} />
      <CommandBar
        agentPath={props.selectedAgent}
        busy={props.commandBusy}
        onSend={props.onSend}
        onFollowup={props.onFollowup}
        onInterrupt={props.onInterrupt}
        onClose={props.onClose}
      />
    </>
  );
}

function InspectorColumn(props: {
  readonly snapshot: SessionSnapshotView | null;
  readonly agents: readonly AgentView[];
  readonly selectedAgent: string;
  readonly onSelectAgent: (path: string) => void;
  readonly tab: InspectorTab;
  readonly onTabChange: (tab: InspectorTab) => void;
  readonly activities: readonly Activity[];
  readonly filter: ActivityFilter;
  readonly onFilterChange: (filter: ActivityFilter) => void;
  readonly actions: SessionActions | null;
}) {
  if (!props.snapshot) return null;
  return (
    <>
      <AgentTreePanel
        agents={props.agents}
        selected={props.selectedAgent}
        onSelect={props.onSelectAgent}
      />
      <InspectorTabs
        snapshot={props.snapshot}
        tab={props.tab}
        onTabChange={props.onTabChange}
        activities={props.activities}
        filter={props.filter}
        onFilterChange={props.onFilterChange}
        actions={props.actions}
      />
    </>
  );
}

/**
 * The WagvoBot MCP App.
 *
 * @param props - The polling interval, for tests.
 * @returns The page.
 */
export function WagvobotApp(props: WagvobotAppProps = {}) {
  const [sessions, setSessions] = useState<readonly SessionView[]>([]);
  const [kinds, setKinds] = useState<readonly AgentKindView[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(
    null,
  );
  const [snapshot, setSnapshot] = useState<SessionSnapshotView | null>(null);
  const [selectedAgent, setSelectedAgent] = useState("/root");
  const [sent, setSent] = useState<readonly SentMessage[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [createBusy, setCreateBusy] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [needsAuth, setNeedsAuth] = useState<string | null>(null);
  const [commandBusy, setCommandBusy] = useState(false);
  const [tab, setTab] = useState<InspectorTab>("activity");
  const [filter, setFilter] = useState<ActivityFilter>("all");
  const [pane, setPane] = useState<MobilePane>("chat");
  const [requestedSessionId, setRequestedSessionId] = useState<string | null>(
    null,
  );
  const [hostContext, setHostContext] = useState<HostContextLike>({});
  const [configLocale, setConfigLocale] = useState<string | null>(null);

  const {
    app,
    isConnected,
    error: connectionError,
  } = useApp({
    appInfo: { name: "WagvoBot", version: "1.0.0" },
    capabilities: {},
    onAppCreated: (created) => {
      created.ontoolinput = (params) => {
        const id = asRecord(params).session_id;
        if (typeof id === "string") setRequestedSessionId(id);
      };
      created.ontoolcancelled = (params) => {
        setError(params.reason ?? "The tool call was cancelled by the host.");
      };
      created.onhostcontextchanged = (context) => {
        setHostContext(context as HostContextLike);
      };
      created.onteardown = async () => ({});
    },
  });

  useHostStyles(app, app?.getHostContext());
  const theme = useDocumentTheme();
  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
  }, [theme]);

  useEffect(() => {
    const context = app?.getHostContext?.();
    if (context) setHostContext(context);
  }, [app]);

  // The host's locale wins; when it reports none, the configured `ui.locale`
  // is the fallback (D-19, FR-U-14).
  const locale = resolveLocale(
    hostContext.locale,
    configLocale ?? snapshot?.ui?.locale,
  );
  const messages = MESSAGES[locale];

  const loadSessions = useCallback(async (): Promise<
    readonly SessionView[]
  > => {
    if (!app) return [];
    const answer = await callTool(app, "session_list");
    if (answer.isError) {
      setError(answer.text);
      return [];
    }
    const list = sessionsOf(answer) as SessionView[];
    setSessions(list);
    return list;
  }, [app]);

  const loadKinds = useCallback(async (): Promise<void> => {
    if (!app) return;
    const answer = await callTool(app, "agents_list");
    if (answer.isError) {
      setError(answer.text);
      return;
    }
    setKinds(kindsOf(answer) as AgentKindView[]);
  }, [app]);

  const loadHostStatus = useCallback(async (): Promise<void> => {
    if (!app) return;
    const answer = await callTool(app, "host_status");
    if (answer.isError) return;
    const ui = asRecord(answer.structured.ui);
    if (typeof ui.locale === "string") setConfigLocale(ui.locale);
  }, [app]);

  const loadSnapshot = useCallback(
    async (sessionId: string): Promise<void> => {
      if (!app) return;
      const answer = await callTool(app, "session_get", {
        session_id: sessionId,
      });
      if (answer.isError) {
        setError(answer.text);
        return;
      }
      setSnapshot(snapshotOf(answer.structured));
      const ui = asRecord(answer.structured.ui);
      if (typeof ui.locale === "string") setConfigLocale(ui.locale);
    },
    [app],
  );

  useEffect(() => {
    if (!app) return;
    void loadSessions();
    void loadKinds();
    void loadHostStatus();
  }, [app, loadSessions, loadKinds, loadHostStatus]);

  useEffect(() => {
    if (!app || !selectedSessionId) return;
    void loadSnapshot(selectedSessionId);
  }, [app, selectedSessionId, loadSnapshot]);

  useEffect(() => {
    setSent([]);
    setSelectedAgent("/root");
  }, [selectedSessionId]);

  const eventsState = useEvents(
    eventsOptions(app, selectedSessionId, props.pollIntervalMs),
  );

  useEffect(() => {
    if (app && selectedSessionId && eventsState.cursor > 0) {
      void loadSnapshot(selectedSessionId);
    }
  }, [app, selectedSessionId, eventsState.cursor, loadSnapshot]);

  useEffect(() => {
    if (!snapshot) return;
    setSelectedAgent((current) =>
      snapshot.agents.some((agent) => agent.path === current)
        ? current
        : defaultAgentPath(snapshot.agents),
    );
  }, [snapshot]);

  // The entry tool may name the session to open (FR-U-1).
  useEffect(() => {
    if (!requestedSessionId || sessions.length === 0) return;
    if (sessions.some((session) => session.id === requestedSessionId)) {
      setSelectedSessionId(requestedSessionId);
    }
    setRequestedSessionId(null);
  }, [sessions, requestedSessionId]);

  // With no session named and none chosen, the first one is opened (FR-U-1).
  useEffect(() => {
    if (selectedSessionId || sessions.length === 0) return;
    if (requestedSessionId) return;
    setSelectedSessionId(sessions[0].id);
  }, [sessions, selectedSessionId, requestedSessionId]);

  const events: readonly EventView[] = eventsState.events;
  const conversation = useMemo(
    () => buildConversation(events, selectedAgent, sent),
    [events, selectedAgent, sent],
  );
  const activities = useMemo(
    () => buildActivities(events, selectedAgent),
    [events, selectedAgent],
  );
  const visibleActivities = useMemo(
    () => filterActivities(activities, filter),
    [activities, filter],
  );

  const report = (text: string, failed: boolean): void => {
    if (failed) setError(text);
  };

  const startSession = async (values: NewSessionValues): Promise<void> => {
    if (!app) return;
    setCreateBusy(true);
    setCreateError(null);
    setNeedsAuth(null);
    const answer = await callChecked(app, "session_create", {
      agent_kind: values.agentKind,
      workspace: values.workspace,
      ...(values.title === undefined ? {} : { title: values.title }),
      ...(values.limits === undefined ? {} : { limits: values.limits }),
      ...(values.confirmUnmanaged ? { confirm_unmanaged: true } : {}),
    });
    setCreateBusy(false);
    if (answer.failed) {
      setCreateError(answer.text);
      return;
    }
    const created = asRecord(
      answer.structured.session,
    ) as unknown as SessionView;
    if (created.state === "error") {
      setNeedsAuth(created.error ?? answer.text);
      void loadSessions();
      return;
    }
    setFormOpen(false);
    await loadSessions();
    if (typeof created.id === "string") setSelectedSessionId(created.id);
  };

  const selectSession = (id: string): void => {
    setSelectedSessionId(id);
    setFormOpen(false);
    setError(null);
  };

  const sendToAgent = async (text: string): Promise<void> => {
    if (!app || !selectedSessionId) return;
    setCommandBusy(true);
    const answer = await callChecked(app, "session_send", {
      session_id: selectedSessionId,
      target: selectedAgent,
      text,
    });
    setCommandBusy(false);
    report(answer.text, answer.failed);
    if (answer.failed) return;
    setSent((current) => [...current, { agentPath: selectedAgent, text }]);
    await loadSnapshot(selectedSessionId);
  };

  const agentAction = async (action: "interrupt" | "close"): Promise<void> => {
    if (!app || !selectedSessionId) return;
    if (
      action === "close" &&
      !window.confirm(
        formatText(messages.commands.confirmClose, { agent: selectedAgent }),
      )
    ) {
      return;
    }
    setCommandBusy(true);
    const answer = await callChecked(app, "agent_action", {
      session_id: selectedSessionId,
      path: selectedAgent,
      action,
    });
    setCommandBusy(false);
    report(answer.text, answer.failed);
    await loadSnapshot(selectedSessionId);
  };

  const resumeSession = async (): Promise<void> => {
    if (!app || !selectedSessionId) return;
    const answer = await callChecked(app, "session_resume", {
      session_id: selectedSessionId,
    });
    report(answer.text, answer.failed);
    await loadSnapshot(selectedSessionId);
    await loadSessions();
  };

  const respond = async (id: number, answer: DecisionAnswer): Promise<void> => {
    if (!app || !selectedSessionId) return;
    const result = await callChecked(app, "decision_respond", {
      session_id: selectedSessionId,
      request_id: id,
      ...(answer.option === undefined ? {} : { option: answer.option }),
      ...(answer.answer === undefined ? {} : { answer: answer.answer }),
    });
    report(result.text, result.failed);
    await loadSnapshot(selectedSessionId);
  };

  const run = useCallback(
    async (
      tool: string,
      args: Record<string, unknown> = {},
    ): Promise<ToolAnswer> => {
      if (!app || !selectedSessionId) {
        return {
          structured: { error: "no session" },
          text: "There is no session to run the tool against.",
          isError: true,
        };
      }
      return callTool(app, tool, { session_id: selectedSessionId, ...args });
    },
    [app, selectedSessionId],
  );

  const refresh = useCallback(async (): Promise<void> => {
    if (!selectedSessionId) return;
    await loadSnapshot(selectedSessionId);
    await loadSessions();
  }, [selectedSessionId, loadSnapshot, loadSessions]);

  const download = useMemo(() => {
    if (!app) return undefined;
    const capabilities = app.getHostCapabilities?.();
    const downloadFile = app.downloadFile?.bind(app);
    if (
      capabilities?.downloadFile === undefined ||
      downloadFile === undefined
    ) {
      return undefined;
    }
    return async (markdown: string): Promise<boolean> => {
      try {
        const result = await downloadFile({
          contents: [
            {
              type: "resource" as const,
              resource: {
                uri: "file:///wagvobot-export.md",
                mimeType: "text/markdown",
                text: markdown,
              },
            },
          ],
        });
        return result.isError !== true;
      } catch {
        return false;
      }
    };
  }, [app]);

  const actions: SessionActions | null = useMemo(
    () =>
      selectedSessionId === null
        ? null
        : {
            sessionId: selectedSessionId,
            run,
            refresh,
            ...(download === undefined ? {} : { download }),
          },
    [selectedSessionId, run, refresh, download],
  );

  const toggleFullscreen = async (): Promise<void> => {
    if (!app?.requestDisplayMode) return;
    const target =
      hostContext.displayMode === "fullscreen" ? "inline" : "fullscreen";
    const result = await app.requestDisplayMode({ mode: target });
    setHostContext((current) => ({
      ...current,
      displayMode: result.mode ?? target,
    }));
  };

  const availableModes = hostContext.availableDisplayModes ?? [];
  const fullscreen: FullscreenControl = {
    available:
      availableModes.includes("fullscreen") ||
      hostContext.displayMode === "fullscreen",
    fullscreen: hostContext.displayMode === "fullscreen",
    onToggle: () => void toggleFullscreen(),
  };

  const pending = pendingOf(snapshot);
  const agents = agentsOf(snapshot);

  return (
    <MessagesProvider locale={locale}>
      <main className="mx-auto flex w-full max-w-[1400px] flex-col gap-3 p-4">
        <StatusHeader connected={isConnected} fullscreen={fullscreen} />
        <ErrorBanner
          message={errorOf(error, eventsState.error, connectionError)}
          onDismiss={() => setError(null)}
        />
        {snapshot ? (
          <PausedSessionBanner snapshot={snapshot} actions={actions} />
        ) : null}
        <MobileNav pane={pane} onChange={setPane} />
        <div className="grid gap-4 lg:grid-cols-[minmax(180px,240px)_minmax(0,1fr)_minmax(220px,320px)]">
          <aside className={paneClass(pane, "sessions")}>
            <SessionColumn
              sessions={sessions}
              selectedSessionId={selectedSessionId}
              onSelect={selectSession}
              onNew={() => {
                setFormOpen(true);
                setCreateError(null);
                setNeedsAuth(null);
              }}
              formOpen={formOpen}
              kinds={kinds}
              createBusy={createBusy}
              createError={createError}
              needsAuth={needsAuth}
              onCancel={() => setFormOpen(false)}
              onCreate={(values) => void startSession(values)}
            />
          </aside>
          <section className={paneClass(pane, "chat")}>
            <ChatColumn
              snapshot={snapshot}
              pending={pending}
              conversation={conversation}
              selectedAgent={selectedAgent}
              commandBusy={commandBusy}
              createBusy={createBusy}
              onResume={() => void resumeSession()}
              onRespond={(id, answer) => void respond(id, answer)}
              onSend={(text) => void sendToAgent(text)}
              onFollowup={(text) => void sendToAgent(text)}
              onInterrupt={() => void agentAction("interrupt")}
              onClose={() => void agentAction("close")}
            />
          </section>
          <aside className={paneClass(pane, "agents")}>
            <InspectorColumn
              snapshot={snapshot}
              agents={agents}
              selectedAgent={selectedAgent}
              onSelectAgent={setSelectedAgent}
              tab={tab}
              onTabChange={setTab}
              activities={visibleActivities}
              filter={filter}
              onFilterChange={setFilter}
              actions={actions}
            />
          </aside>
        </div>
      </main>
    </MessagesProvider>
  );
}

const container = document.getElementById("root");
if (!container) {
  throw new Error("Root element #root was not found");
}

createRoot(container).render(<WagvobotApp />);
