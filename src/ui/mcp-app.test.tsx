// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  useApp,
  useDocumentTheme,
  useHostStyles,
} from "@modelcontextprotocol/ext-apps/react";
import type {
  PendingItemView,
  SessionSnapshotView,
  SessionView,
} from "./model.js";

vi.mock("@modelcontextprotocol/ext-apps/react", () => ({
  useApp: vi.fn(),
  useDocumentTheme: vi.fn(() => "light"),
  useHostStyles: vi.fn(),
}));

vi.mock("react-dom/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-dom/client")>();
  return {
    ...actual,
    createRoot: (container: Element) => {
      // The module mounts itself into "#root" when it is imported. The test
      // renders the component itself, so that mount is replaced by a stub;
      // every other container keeps the real behaviour.
      if (container.id === "root") {
        return {
          render: () => {},
          unmount: () => {},
        } as unknown as ReturnType<typeof actual.createRoot>;
      }
      return actual.createRoot(container);
    },
  };
});

type ToolResultLike = {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: unknown;
  isError?: boolean;
};

type FakeApp = {
  getHostContext: () => unknown;
  callServerTool: ReturnType<typeof vi.fn>;
  getHostCapabilities?: () => unknown;
  downloadFile?: ReturnType<typeof vi.fn>;
  requestDisplayMode?: ReturnType<typeof vi.fn>;
  onhostcontextchanged?: (context: unknown) => void;
  ontoolinput?: (params: unknown) => void;
  ontoolcancelled?: (params: { reason?: string }) => void;
  onteardown?: () => Promise<Record<string, never>>;
};

type ToolHandler = (args: Record<string, unknown>) => ToolResultLike;

let fakeApp: FakeApp;
let appCreated: ((app: FakeApp) => void) | undefined;
let tools: Record<string, ToolHandler>;

/**
 * A tool result.
 *
 * @param structured - What the server answered.
 * @param isError - Whether the call failed.
 * @returns The result.
 */
function answer(
  structured: Record<string, unknown>,
  isError = false,
): ToolResultLike {
  return {
    content: [{ type: "text", text: JSON.stringify(structured) }],
    structuredContent: structured,
    ...(isError ? { isError: true } : {}),
  };
}

/**
 * One session.
 *
 * @param id - How the session is named.
 * @param title - What the user sees in the list.
 * @param state - Where the session stands.
 * @returns The session view.
 */
function session(
  id: string,
  title: string,
  state: SessionView["state"] = "idle",
): SessionView {
  return {
    id,
    title,
    agentKind: "codex",
    workspace: `/work/${id}`,
    state,
    createdAt: "then",
    updatedAt: "now",
    pendingCount: 0,
    gitRepository: true,
  };
}

/** The pending permission the default snapshot carries. */
const PERMISSION: PendingItemView = {
  id: 1,
  sessionId: "s-1",
  agentPath: "/root",
  kind: "permission",
  title: "Delete the build directory",
  description: "The agent asks to delete it.",
  context: { command: "rm -rf build" },
  options: {
    allowOnce: { optionId: "allow", name: "Allow once", kind: "allow_once" },
    reject: { optionId: "deny", name: "Deny", kind: "reject_once" },
    verbatim: [],
  },
  at: "now",
  rule: "delete",
};

/**
 * The snapshot the mock `session_get` answers with.
 *
 * @param overrides - What differs from the default.
 * @returns The whole session view.
 */
function snapshot(
  overrides: Partial<SessionSnapshotView> = {},
): SessionSnapshotView {
  return {
    session: session("s-1", "Alpha"),
    agents: [
      {
        path: "/root",
        name: "root",
        parent: null,
        depth: 0,
        status: "running",
        kind: "codex",
        worktree: false,
        pendingCount: 1,
      },
      {
        path: "/root/child",
        name: "child",
        parent: "/root",
        depth: 1,
        status: "completed",
        kind: "codex",
        worktree: true,
        worktreeBranch: "wagvobot/child",
        pendingCount: 0,
      },
    ],
    usage: {
      tokens: 10,
      cost: 1,
      reported: true,
      agents: [{ path: "/root", tokens: 10, cost: 1, reported: true }],
    },
    activeTimeMs: 1_000,
    pending: { count: 1, items: [PERMISSION] },
    limits: {
      concurrency: 4,
      livingAgents: 6,
      depth: 1,
      turnTimeoutMs: 1_000,
      activeTimeMs: 2_000,
    },
    markers: { unmanaged: false, interrupted: false },
    board: {
      channels: [
        { name: "general", createdAt: "x", threadCount: 0, postCount: 0 },
      ],
    },
    ...overrides,
  };
}

/**
 * The default handlers of the fake server.
 *
 * @returns The handlers, by tool name.
 */
function defaultTools(): Record<string, ToolHandler> {
  return {
    session_list: () =>
      answer({ sessions: [session("s-1", "Alpha"), session("s-2", "Beta")] }),
    host_status: () => answer({ ui: { locale: "en-US" } }),
    agents_list: () =>
      answer({
        agents: [
          { kind: "codex", title: "Codex" },
          { kind: "pi", title: "pi", unmanaged: true },
        ],
      }),
    session_get: (args) =>
      answer({
        ...snapshot(),
        session: session(
          String(args.session_id),
          String(args.session_id) === "s-2" ? "Beta" : "Alpha",
        ),
      }),
    events_wait: () => answer({ events: [] }),
    session_send: (args) => answer({ target: args.target, queued: false }),
    decision_respond: (args) => answer({ item: { id: args.request_id } }),
    agent_action: (args) =>
      answer({
        path: args.path,
        status: args.action === "close" ? "shutdown" : "interrupted",
      }),
    session_resume: () => answer({ resumed: true, mode: "fresh" }),
    session_create: () => answer({ session: session("s-3", "Gamma") }),
    board_read: (args) =>
      answer(
        typeof args.channel === "string"
          ? { view: "threads", threads: [] }
          : { view: "channels", channels: [] },
      ),
    board_post: (args) =>
      answer({
        post: {
          id: 30,
          channel: args.channel ?? "general",
          thread: args.thread_id ?? 30,
          author: "user",
          time: "now",
          body: String(args.text),
        },
        notified: [],
      }),
    session_export: () => answer({ markdown: "# export" }),
    session_set_limits: (args) => answer({ limits: args.limits }),
    session_stop: () => answer({ sessionId: "s-1" }),
  };
}

/** Imports the module under test with the mocked host bridge in place. */
async function loadApp() {
  return import("./mcp-app.js");
}

beforeEach(() => {
  const root = document.createElement("div");
  root.id = "root";
  document.body.appendChild(root);
  document.documentElement.className = "";

  tools = defaultTools();
  fakeApp = {
    getHostContext: () => ({ theme: "light" }),
    callServerTool: vi.fn(async (params: unknown) => {
      const { name, arguments: args } = params as {
        name: string;
        arguments: Record<string, unknown>;
      };
      const handler = tools[name];
      return (handler ? handler(args) : answer({})) as never;
    }),
  };
  appCreated = undefined;

  vi.mocked(useApp).mockImplementation(((options: {
    onAppCreated?: (app: FakeApp) => void;
  }) => {
    appCreated = options.onAppCreated;
    return { app: fakeApp, isConnected: true, error: undefined };
  }) as never);
  vi.mocked(useDocumentTheme).mockReturnValue("light");
});

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
  document.documentElement.className = "";
  vi.restoreAllMocks();
});

describe("the WagvoBot page", () => {
  it("restores the session list, the snapshot and the tree", async () => {
    const { WagvobotApp } = await loadApp();
    render(<WagvobotApp pollIntervalMs={60_000} />);

    await waitFor(() => {
      expect(screen.getByText("Alpha")).toBeTruthy();
    });
    await waitFor(() => {
      expect(screen.getByLabelText("Agent tree")).toBeTruthy();
    });
    expect(screen.getByText("connected")).toBeTruthy();
    const tree = screen.getByLabelText("Agent tree");
    expect(within(tree).getByText("worktree")).toBeTruthy();
    expect(useHostStyles).toHaveBeenCalled();
    expect(fakeApp.callServerTool).toHaveBeenCalledWith({
      name: "session_get",
      arguments: { session_id: "s-1" },
    });
  });

  it("selects a session named by the entry tool", async () => {
    const { WagvobotApp } = await loadApp();
    render(<WagvobotApp pollIntervalMs={60_000} />);
    await waitFor(() => {
      expect(screen.getByText("Alpha")).toBeTruthy();
    });
    expect(appCreated).toBeDefined();
    act(() => {
      appCreated?.(fakeApp);
      fakeApp.ontoolinput?.({ session_id: "s-2" });
    });
    await waitFor(() => {
      expect(fakeApp.callServerTool).toHaveBeenCalledWith({
        name: "session_get",
        arguments: { session_id: "s-2" },
      });
    });
  });

  it("selects an agent and sends the message to it", async () => {
    const { WagvobotApp } = await loadApp();
    render(<WagvobotApp pollIntervalMs={60_000} />);
    await waitFor(() => {
      expect(screen.getByLabelText("Agent tree")).toBeTruthy();
    });
    const tree = screen.getByLabelText("Agent tree");
    fireEvent.click(within(tree).getByRole("button", { name: /child/ }));

    const box = screen.getByLabelText("Message to /root/child");
    fireEvent.change(box, { target: { value: "go on" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(fakeApp.callServerTool).toHaveBeenCalledWith({
        name: "session_send",
        arguments: {
          session_id: "s-1",
          target: "/root/child",
          text: "go on",
        },
      });
    });
    await waitFor(() => {
      expect(screen.getByText("go on")).toBeTruthy();
    });
  });

  it("creates a session with the confirmation and the limits", async () => {
    const { WagvobotApp } = await loadApp();
    render(<WagvobotApp pollIntervalMs={60_000} />);
    await waitFor(() => {
      expect(screen.getByText("Alpha")).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "New session" }));
    expect(screen.getByRole("note").textContent).toContain(
      "sends the conversation and the contents of the working directory",
    );
    fireEvent.change(screen.getByLabelText("Working directory"), {
      target: { value: "/work" },
    });
    fireEvent.change(screen.getByLabelText("Agent kind"), {
      target: { value: "pi" },
    });
    fireEvent.change(screen.getByLabelText("Title (optional)"), {
      target: { value: "Mine" },
    });
    fireEvent.change(screen.getByLabelText("Concurrency"), {
      target: { value: "2" },
    });
    fireEvent.click(screen.getByLabelText(/cannot be governed/));
    fireEvent.click(screen.getByRole("button", { name: "Create session" }));

    await waitFor(() => {
      expect(fakeApp.callServerTool).toHaveBeenCalledWith({
        name: "session_create",
        arguments: {
          agent_kind: "pi",
          workspace: "/work",
          title: "Mine",
          limits: { concurrency: 2 },
          confirm_unmanaged: true,
        },
      });
    });
    await waitFor(() => {
      expect(screen.queryByRole("form", { name: "New session" })).toBeNull();
    });
  });

  it("shows the sign-in guidance and retries", async () => {
    tools.session_create = () =>
      answer({
        session: {
          ...session("s-3", "Gamma", "error"),
          error: "The agent is not signed in.",
        },
      });
    const { WagvobotApp } = await loadApp();
    render(<WagvobotApp pollIntervalMs={60_000} />);
    await waitFor(() => {
      expect(screen.getByText("Alpha")).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "New session" }));
    fireEvent.change(screen.getByLabelText("Working directory"), {
      target: { value: "/work" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create session" }));

    await waitFor(() => {
      expect(screen.getByText("The agent is not signed in")).toBeTruthy();
    });
    expect(
      screen.getByText(/Sign in with the agent's own command, then retry/),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      const calls = fakeApp.callServerTool.mock.calls.filter(
        (call) => call[0].name === "session_create",
      );
      expect(calls).toHaveLength(2);
    });
  });

  it("answers a pending permission with allow once or deny", async () => {
    const { WagvobotApp } = await loadApp();
    render(<WagvobotApp pollIntervalMs={60_000} />);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Allow once" })).toBeTruthy();
    });
    expect(screen.queryByRole("button", { name: /always/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Allow once" }));
    await waitFor(() => {
      expect(fakeApp.callServerTool).toHaveBeenCalledWith({
        name: "decision_respond",
        arguments: { session_id: "s-1", request_id: 1, option: "allow" },
      });
    });
  });

  it("appends the streamed events and advances the cursor", async () => {
    let pulls = 0;
    tools.events_wait = () => {
      pulls += 1;
      return pulls === 1
        ? answer({
            events: [
              {
                seq: 1,
                ts: "t",
                type: "agent.message",
                agent: "/root",
                data: { text: "Hello from the agent" },
              },
            ],
          })
        : answer({ events: [] });
    };
    const { WagvobotApp } = await loadApp();
    render(<WagvobotApp pollIntervalMs={20} />);

    await waitFor(() => {
      expect(
        screen.getAllByText("Hello from the agent").length,
      ).toBeGreaterThan(0);
    });
    await waitFor(() => {
      const waits = fakeApp.callServerTool.mock.calls.filter(
        (call) => call[0].name === "events_wait",
      );
      const afters = waits.map((call) => call[0].arguments.after);
      expect(afters).toContain(0);
      expect(afters).toContain(1);
    });
  });

  it("shows an error without crashing", async () => {
    tools.session_list = () => answer({ error: "the runtime is away" }, true);
    const { WagvobotApp } = await loadApp();
    render(<WagvobotApp pollIntervalMs={60_000} />);
    await waitFor(() => {
      expect(screen.getAllByText(/the runtime is away/).length).toBeGreaterThan(
        0,
      );
    });
    expect(screen.getByText("Something went wrong")).toBeTruthy();
  });

  it("confirms a close before it asks the runtime", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const { WagvobotApp } = await loadApp();
    render(<WagvobotApp pollIntervalMs={60_000} />);
    await waitFor(() => {
      expect(screen.getByLabelText("Agent tree")).toBeTruthy();
    });
    const closed = () =>
      fakeApp.callServerTool.mock.calls.filter(
        (call) =>
          call[0].name === "agent_action" &&
          call[0].arguments.action === "close",
      );
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(closed()).toHaveLength(0);
    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => {
      expect(closed()).toHaveLength(1);
    });
  });

  it("switches the inspector tabs and applies the host theme", async () => {
    vi.mocked(useDocumentTheme).mockReturnValue("dark");
    const { WagvobotApp } = await loadApp();
    render(<WagvobotApp pollIntervalMs={60_000} />);
    await waitFor(() => {
      expect(screen.getByLabelText("Agent tree")).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("tab", { name: "budget" }));
    expect(screen.getByText("Budget")).toBeTruthy();
    expect(document.documentElement.classList.contains("dark")).toBe(true);
  });

  it("starts empty when there is no session yet", async () => {
    tools.session_list = () => answer({ sessions: [] });
    const { WagvobotApp } = await loadApp();
    render(<WagvobotApp />);
    await waitFor(() => {
      expect(screen.getByText("No session yet.")).toBeTruthy();
    });
    expect(screen.getByText("Select a session, or create one.")).toBeTruthy();
    expect(screen.queryByLabelText("Agent tree")).toBeNull();
  });

  it("follows up, interrupts and resumes", async () => {
    const { WagvobotApp } = await loadApp();
    render(<WagvobotApp pollIntervalMs={60_000} />);
    await waitFor(() => {
      expect(screen.getByLabelText("Agent tree")).toBeTruthy();
    });
    fireEvent.change(screen.getByLabelText("Message to /root"), {
      target: { value: "more work" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Follow up" }));
    await waitFor(() => {
      expect(fakeApp.callServerTool).toHaveBeenCalledWith({
        name: "session_send",
        arguments: {
          session_id: "s-1",
          target: "/root",
          text: "more work",
        },
      });
    });
    fireEvent.click(screen.getByRole("button", { name: "Interrupt" }));
    await waitFor(() => {
      expect(fakeApp.callServerTool).toHaveBeenCalledWith({
        name: "agent_action",
        arguments: {
          session_id: "s-1",
          path: "/root",
          action: "interrupt",
        },
      });
    });
  });

  it("resumes an interrupted session", async () => {
    const interrupted = snapshot();
    tools.session_get = () =>
      answer({
        ...interrupted,
        markers: { unmanaged: false, interrupted: true, resumeMode: "fresh" },
      });
    const { WagvobotApp } = await loadApp();
    render(<WagvobotApp pollIntervalMs={60_000} />);
    await waitFor(() => {
      expect(screen.getByText("The session was interrupted")).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "Resume session" }));
    await waitFor(() => {
      expect(fakeApp.callServerTool).toHaveBeenCalledWith({
        name: "session_resume",
        arguments: { session_id: "s-1" },
      });
    });
  });

  it("answers a pending question", async () => {
    tools.session_get = () =>
      answer({
        ...snapshot(),
        pending: {
          count: 1,
          items: [
            {
              ...PERMISSION,
              id: 2,
              kind: "question",
              title: "Which one?",
              options: undefined,
              fields: {
                type: "object",
                properties: { choice: { type: "string", title: "Choice" } },
              },
            },
          ],
        },
      });
    const { WagvobotApp } = await loadApp();
    render(<WagvobotApp pollIntervalMs={60_000} />);
    await waitFor(() => {
      expect(screen.getByText("Which one?")).toBeTruthy();
    });
    fireEvent.change(screen.getByLabelText("Choice"), {
      target: { value: "the first" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Submit answer" }));
    await waitFor(() => {
      expect(fakeApp.callServerTool).toHaveBeenCalledWith({
        name: "decision_respond",
        arguments: {
          session_id: "s-1",
          request_id: 2,
          answer: { choice: "the first" },
        },
      });
    });
  });

  it("shows a failed create and a failed snapshot", async () => {
    tools.session_create = () => answer({ error: "no such agent kind" }, true);
    const { WagvobotApp } = await loadApp();
    const { unmount } = render(<WagvobotApp pollIntervalMs={60_000} />);
    await waitFor(() => {
      expect(screen.getByText("Alpha")).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "New session" }));
    fireEvent.change(screen.getByLabelText("Working directory"), {
      target: { value: "/work" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create session" }));
    await waitFor(() => {
      expect(screen.getAllByText(/no such agent kind/).length).toBeGreaterThan(
        0,
      );
    });
    unmount();

    tools.session_get = () => answer({ error: "the snapshot is gone" }, true);
    render(<WagvobotApp pollIntervalMs={60_000} />);
    await waitFor(() => {
      expect(
        screen.getAllByText(/the snapshot is gone/).length,
      ).toBeGreaterThan(0);
    });
  });

  it("shows the progress of a slow create", async () => {
    let release: (() => void) | undefined;
    tools.session_create = () =>
      new Promise((resolve) => {
        release = () => resolve(answer({ session: session("s-3", "Gamma") }));
      }) as unknown as ToolResultLike;
    const { WagvobotApp } = await loadApp();
    render(<WagvobotApp pollIntervalMs={60_000} />);
    await waitFor(() => {
      expect(screen.getByText("Alpha")).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "New session" }));
    fireEvent.change(screen.getByLabelText("Working directory"), {
      target: { value: "/work" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create session" }));
    await waitFor(() => {
      expect(screen.getByText("Creating…")).toBeTruthy();
    });
    await act(async () => {
      release?.();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.queryByRole("form", { name: "New session" })).toBeNull();
    });
  });

  it("falls back to the first agent when the root is gone", async () => {
    tools.session_get = () =>
      answer({
        ...snapshot(),
        agents: [
          {
            path: "/root/child",
            name: "child",
            parent: "/root",
            depth: 1,
            status: "completed",
            kind: "codex",
            worktree: false,
            pendingCount: 0,
          },
        ],
      });
    const { WagvobotApp } = await loadApp();
    render(<WagvobotApp pollIntervalMs={60_000} />);
    await waitFor(() => {
      expect(screen.getByLabelText("Message to /root/child")).toBeTruthy();
    });
  });

  it("shows a failed command and dismisses it", async () => {
    tools.session_send = () =>
      answer({ error: "the message was refused" }, true);
    const { WagvobotApp } = await loadApp();
    render(<WagvobotApp pollIntervalMs={60_000} />);
    await waitFor(() => {
      expect(screen.getByLabelText("Agent tree")).toBeTruthy();
    });
    fireEvent.change(screen.getByLabelText("Message to /root"), {
      target: { value: "hello" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => {
      expect(
        screen.getAllByText(/the message was refused/).length,
      ).toBeGreaterThan(0);
    });
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => {
      expect(screen.queryByText("Something went wrong")).toBeNull();
    });
  });

  it("keeps a connection failure visible and the page usable", async () => {
    vi.mocked(useApp).mockImplementation((() => ({
      app: fakeApp,
      isConnected: false,
      error: new Error("the host did not answer"),
    })) as never);
    const { WagvobotApp } = await loadApp();
    render(<WagvobotApp pollIntervalMs={60_000} />);
    await waitFor(() => {
      expect(
        screen.getAllByText(/the host did not answer/).length,
      ).toBeGreaterThan(0);
    });
    expect(screen.getByText("connecting…")).toBeTruthy();
  });

  it("has a label on every control of the core flows", async () => {
    const { WagvobotApp } = await loadApp();
    render(<WagvobotApp pollIntervalMs={60_000} />);
    await waitFor(() => {
      expect(screen.getByLabelText("Agent tree")).toBeTruthy();
    });
    expect(screen.getByLabelText("Conversation")).toBeTruthy();
    expect(screen.getByLabelText("Pending items")).toBeTruthy();
    expect(screen.getByLabelText("Inspector tabs")).toBeTruthy();
    expect(screen.getByLabelText("Message to /root")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Interrupt" })).toBeTruthy();
  });

  it("falls back to the configured ui.locale when the host reports none", async () => {
    fakeApp.getHostContext = () => ({ theme: "light" });
    tools.host_status = () => answer({ ui: { locale: "zh-CN" } });
    const { WagvobotApp } = await loadApp();
    render(<WagvobotApp pollIntervalMs={60_000} />);
    await waitFor(() => {
      expect(screen.getByText("新建会话")).toBeTruthy();
    });
    await waitFor(() => {
      expect(screen.getByLabelText("Agent 树")).toBeTruthy();
    });
  });

  it("speaks Chinese when the host reports a Chinese locale", async () => {
    fakeApp.getHostContext = () => ({ theme: "light", locale: "zh-CN" });
    tools.events_wait = () =>
      answer({
        events: [
          {
            seq: 1,
            ts: "t",
            type: "agent.message",
            agent: "/root",
            data: { text: "agent output stays verbatim" },
          },
        ],
      });
    const { WagvobotApp } = await loadApp();
    render(<WagvobotApp pollIntervalMs={60_000} />);
    await waitFor(() => {
      expect(screen.getByText("新建会话")).toBeTruthy();
    });
    await waitFor(() => {
      expect(screen.getByLabelText("Agent 树")).toBeTruthy();
    });
    expect(await screen.findByText("已连接")).toBeTruthy();
    expect(
      (await screen.findAllByText("agent output stays verbatim")).length,
    ).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("tab", { name: "消息板" }));
    expect(screen.getAllByText("消息板").length).toBeGreaterThan(0);
  });

  it("switches the single-column panes from the top tabs", async () => {
    const { WagvobotApp } = await loadApp();
    render(<WagvobotApp pollIntervalMs={60_000} />);
    await waitFor(() => {
      expect(screen.getByText("Alpha")).toBeTruthy();
    });
    const agents = screen.getByRole("button", { name: "Agents" });
    expect(agents.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(agents);
    expect(agents.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Sessions" }));
    expect(
      screen
        .getByRole("button", { name: "Sessions" })
        .getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("shows fullscreen only when the host reports the capability", async () => {
    const { WagvobotApp } = await loadApp();
    const first = render(<WagvobotApp pollIntervalMs={60_000} />);
    await waitFor(() => {
      expect(screen.getByText("Alpha")).toBeTruthy();
    });
    expect(screen.queryByRole("button", { name: "Fullscreen" })).toBeNull();
    first.unmount();

    fakeApp.getHostContext = () => ({
      theme: "light",
      locale: "en",
      displayMode: "inline",
      availableDisplayModes: ["inline", "fullscreen"],
    });
    fakeApp.requestDisplayMode = vi.fn(async () => ({}));
    render(<WagvobotApp pollIntervalMs={60_000} />);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Fullscreen" })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "Fullscreen" }));
    await waitFor(() => {
      expect(fakeApp.requestDisplayMode).toHaveBeenCalledWith({
        mode: "fullscreen",
      });
    });
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Exit fullscreen" }),
      ).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "Exit fullscreen" }));
    await waitFor(() => {
      expect(fakeApp.requestDisplayMode).toHaveBeenCalledWith({
        mode: "inline",
      });
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Fullscreen" })).toBeTruthy();
    });
  });

  it("follows a locale change reported by the host", async () => {
    const { WagvobotApp } = await loadApp();
    render(<WagvobotApp pollIntervalMs={60_000} />);
    await waitFor(() => {
      expect(screen.getByText("Alpha")).toBeTruthy();
    });
    act(() => {
      appCreated?.(fakeApp);
      fakeApp.onhostcontextchanged?.({ theme: "light", locale: "zh-CN" });
    });
    await waitFor(() => {
      expect(screen.getByText("新建会话")).toBeTruthy();
    });
  });

  it("falls back when a download is refused or missing", async () => {
    fakeApp.getHostCapabilities = () => ({ downloadFile: {} });
    fakeApp.downloadFile = vi.fn(async () => {
      throw new Error("denied");
    });
    const { WagvobotApp } = await loadApp();
    const first = render(<WagvobotApp pollIntervalMs={60_000} />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "settings" })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("tab", { name: "settings" }));
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    await waitFor(() => {
      expect(screen.getByLabelText("Markdown export")).toBeTruthy();
    });
    first.unmount();

    fakeApp.getHostCapabilities = () => ({ downloadFile: {} });
    Reflect.deleteProperty(fakeApp, "downloadFile");
    render(<WagvobotApp pollIntervalMs={60_000} />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "settings" })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("tab", { name: "settings" }));
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    await waitFor(() => {
      expect(screen.getByLabelText("Markdown export")).toBeTruthy();
    });
  });

  it("keeps the unmanaged warning until the snapshot clears it", async () => {
    tools.session_get = () =>
      answer({
        ...snapshot(),
        markers: {
          unmanaged: true,
          unmanagedReason: "no mode",
          interrupted: false,
        },
      });
    const { WagvobotApp } = await loadApp();
    render(<WagvobotApp pollIntervalMs={60_000} />);
    await waitFor(() => {
      expect(screen.getByText("This session is unmanaged")).toBeTruthy();
    });
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();

    tools.session_get = () => answer({ ...snapshot() });
    fireEvent.change(screen.getByLabelText("Message to /root"), {
      target: { value: "hello" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => {
      expect(screen.queryByText("This session is unmanaged")).toBeNull();
    });
  });

  it("reads and writes the board through the host bridge", async () => {
    const channels = [
      { name: "general", createdAt: "x", threadCount: 1, postCount: 3 },
    ];
    tools.session_get = () => answer({ ...snapshot(), board: { channels } });
    tools.board_read = (args) => {
      if (typeof args.query === "string") {
        return answer({
          view: "search",
          posts: [
            {
              id: 9,
              channel: "general",
              thread: 1,
              author: "user",
              time: "t",
              preview: "a match",
              mentions: [],
            },
          ],
        });
      }
      if (typeof args.channel === "string") {
        return answer({
          view: "threads",
          threads: [
            {
              id: 1,
              channel: "general",
              author: "user",
              time: "t",
              preview: "a thread",
              replyCount: 1,
              lastPostAt: "t",
            },
          ],
        });
      }
      return answer({ view: "channels", channels });
    };
    const { WagvobotApp } = await loadApp();
    render(<WagvobotApp pollIntervalMs={60_000} />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "board" })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("tab", { name: "board" }));
    await waitFor(() => {
      expect(fakeApp.callServerTool).toHaveBeenCalledWith({
        name: "board_read",
        arguments: { session_id: "s-1" },
      });
    });
    fireEvent.click(screen.getByRole("button", { name: /general/ }));
    await waitFor(() => {
      expect(screen.getByText("a thread")).toBeTruthy();
    });
    fireEvent.change(screen.getByLabelText("New thread"), {
      target: { value: "a new thread" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Post thread" }));
    await waitFor(() => {
      expect(fakeApp.callServerTool).toHaveBeenCalledWith({
        name: "board_post",
        arguments: {
          session_id: "s-1",
          channel: "general",
          text: "a new thread",
        },
      });
    });

    fireEvent.change(screen.getByLabelText("Search"), {
      target: { value: "match" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => {
      expect(screen.getByText("a match")).toBeTruthy();
    });
    expect(fakeApp.callServerTool).toHaveBeenCalledWith({
      name: "board_read",
      arguments: { session_id: "s-1", query: "match" },
    });
  });

  it("shows the paused banner on every tab and raises and ends it", async () => {
    const limits = {
      concurrency: 4,
      livingAgents: 6,
      depth: 1,
      turnTimeoutMs: 1_000,
      activeTimeMs: 2_000,
      maxTokens: 100,
    };
    tools.session_get = () =>
      answer({
        ...snapshot(),
        limits,
        markers: {
          unmanaged: false,
          interrupted: false,
          paused: {
            reason: "tokens",
            since: "t",
            summary: "out of tokens",
          },
        },
      });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const { WagvobotApp } = await loadApp();
    render(<WagvobotApp pollIntervalMs={60_000} />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "activity" })).toBeTruthy();
    });
    expect(screen.getAllByText("out of tokens")).toHaveLength(1);
    for (const name of ["board", "settings", "budget", "activity"]) {
      fireEvent.click(screen.getByRole("tab", { name }));
      expect(screen.getAllByText("out of tokens")).toHaveLength(1);
    }
    fireEvent.click(screen.getByRole("button", { name: "Raise limits" }));
    await waitFor(() => {
      expect(fakeApp.callServerTool).toHaveBeenCalledWith({
        name: "session_set_limits",
        arguments: { session_id: "s-1", limits: { maxTokens: 200 } },
      });
    });
    fireEvent.click(screen.getByRole("button", { name: "End session" }));
    await waitFor(() => {
      expect(fakeApp.callServerTool).toHaveBeenCalledWith({
        name: "session_stop",
        arguments: { session_id: "s-1" },
      });
    });
    expect(confirm).toHaveBeenCalled();
  });

  it("saves limits, exports and ends from the settings tab", async () => {
    fakeApp.getHostCapabilities = () => ({ downloadFile: {} });
    fakeApp.downloadFile = vi.fn(async () => ({ isError: false }));
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const { WagvobotApp } = await loadApp();
    render(<WagvobotApp pollIntervalMs={60_000} />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "settings" })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("tab", { name: "settings" }));
    await waitFor(() => {
      expect(screen.getByText("Agent kind: codex")).toBeTruthy();
    });
    fireEvent.change(screen.getByLabelText("Concurrency"), {
      target: { value: "2" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save limits" }));
    await waitFor(() => {
      expect(fakeApp.callServerTool).toHaveBeenCalledWith({
        name: "session_set_limits",
        arguments: { session_id: "s-1", limits: { concurrency: 2 } },
      });
    });

    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    await waitFor(() => {
      expect(fakeApp.downloadFile).toHaveBeenCalled();
    });
    const params = fakeApp.downloadFile?.mock.calls[0][0] as {
      contents: Array<{ resource: { text: string; mimeType: string } }>;
    };
    expect(params.contents[0].resource.text).toBe("# export");
    expect(params.contents[0].resource.mimeType).toBe("text/markdown");

    fireEvent.click(screen.getByRole("button", { name: "End session" }));
    await waitFor(() => {
      expect(fakeApp.callServerTool).toHaveBeenCalledWith({
        name: "session_stop",
        arguments: { session_id: "s-1" },
      });
    });
  });

  it("shows the copy fallback when the host cannot download", async () => {
    fakeApp.getHostCapabilities = () => ({});
    tools.session_export = () => answer({ markdown: "# copy me" });
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const { WagvobotApp } = await loadApp();
    render(<WagvobotApp pollIntervalMs={60_000} />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "settings" })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("tab", { name: "settings" }));
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    await waitFor(() => {
      expect(screen.getByLabelText("Markdown export")).toBeTruthy();
    });
    expect(
      (screen.getByLabelText("Markdown export") as HTMLTextAreaElement).value,
    ).toBe("# copy me");
    fireEvent.click(screen.getByRole("button", { name: "Copy Markdown" }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("# copy me");
    });
    Reflect.deleteProperty(navigator, "clipboard");
  });

  it("labels the board and settings controls", async () => {
    const { WagvobotApp } = await loadApp();
    render(<WagvobotApp pollIntervalMs={60_000} />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "board" })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("tab", { name: "board" }));
    expect(screen.getByLabelText("Search")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "settings" }));
    expect(screen.getByLabelText("Concurrency")).toBeTruthy();
    expect(screen.getByLabelText("Token budget")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Export" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "End session" })).toBeTruthy();
  });

  it("shows a cancelled tool call without a reason", async () => {
    const { WagvobotApp } = await loadApp();
    render(<WagvobotApp pollIntervalMs={60_000} />);
    await waitFor(() => {
      expect(screen.getByText("Alpha")).toBeTruthy();
    });
    act(() => {
      appCreated?.(fakeApp);
      fakeApp.ontoolcancelled?.({});
    });
    await waitFor(() => {
      expect(
        screen.getAllByText(/cancelled by the host/).length,
      ).toBeGreaterThan(0);
    });
  });

  it("uses the text of a failed create without an error field", async () => {
    tools.session_create = () =>
      answer({ session: session("s-3", "Gamma", "error") });
    const { WagvobotApp } = await loadApp();
    render(<WagvobotApp pollIntervalMs={60_000} />);
    await waitFor(() => {
      expect(screen.getByText("Alpha")).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "New session" }));
    fireEvent.change(screen.getByLabelText("Working directory"), {
      target: { value: "/work" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create session" }));
    await waitFor(() => {
      expect(screen.getByText("The agent is not signed in")).toBeTruthy();
    });
  });
});
