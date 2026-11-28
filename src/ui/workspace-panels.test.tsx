// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ActivityStreamPanel,
  AgentTreePanel,
  CommandBar,
  ConversationPanel,
  InspectorTabs,
  PendingItemsPanel,
  QuestionForm,
} from "./workspace-panels.js";
import type {
  Activity,
  AgentView,
  PendingItemView,
  SessionSnapshotView,
  SessionView,
} from "./model.js";

afterEach(() => {
  cleanup();
});

/**
 * A minimal snapshot.
 *
 * @param overrides - What differs from the default.
 * @returns The whole session view.
 */
function snapshot(
  overrides: Partial<SessionSnapshotView> = {},
): SessionSnapshotView {
  const session: SessionView = {
    id: "s-1",
    title: "S1",
    agentKind: "codex",
    workspace: "/work",
    state: "idle",
    createdAt: "then",
    updatedAt: "now",
    pendingCount: 0,
    gitRepository: true,
  };
  return {
    session,
    agents: [],
    usage: { tokens: 10, cost: 1, reported: true, agents: [] },
    activeTimeMs: 65_000,
    pending: { count: 0, items: [] },
    limits: {
      concurrency: 4,
      livingAgents: 6,
      depth: 1,
      turnTimeoutMs: 1_000,
      activeTimeMs: 120_000,
      maxTokens: 100,
      maxCost: 5,
    },
    markers: { unmanaged: false, interrupted: false },
    board: { channels: [] },
    ...overrides,
  };
}

/**
 * One pending item.
 *
 * @param overrides - The fields to change.
 * @returns The item.
 */
function pending(overrides: Partial<PendingItemView> = {}): PendingItemView {
  return {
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
    ...overrides,
  };
}

/**
 * One agent.
 *
 * @param path - Where the agent sits in the tree.
 * @param overrides - What differs from the default.
 * @returns The agent view.
 */
function agent(path: string, overrides: Partial<AgentView> = {}): AgentView {
  return {
    path,
    name: path.split("/").at(-1) ?? path,
    parent: path === "/root" ? null : "/root",
    depth: path === "/root" ? 0 : 1,
    status: "completed",
    kind: "codex",
    worktree: false,
    pendingCount: 0,
    ...overrides,
  };
}

describe("the pending items", () => {
  it("says nothing when nothing waits", () => {
    const { container } = render(
      <PendingItemsPanel items={[]} onRespond={() => undefined} />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("offers only allow once and deny for a permission", () => {
    const onRespond = vi.fn();
    render(<PendingItemsPanel items={[pending()]} onRespond={onRespond} />);
    expect(screen.getByText("Delete the build directory")).toBeTruthy();
    expect(
      screen.getByText(/why it was not auto-approved: delete/),
    ).toBeTruthy();
    expect(screen.getByText(/rm -rf build/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /always/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Allow once" }));
    expect(onRespond).toHaveBeenCalledWith(1, { option: "allow" });
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(onRespond).toHaveBeenCalledWith(1, { option: "deny" });
  });

  it("lists the agent's own options when they cannot be recognised", () => {
    const onRespond = vi.fn();
    render(
      <PendingItemsPanel
        items={[
          pending({
            options: {
              verbatim: [
                { optionId: "a", name: "Approve", kind: "vendor" },
                { optionId: "b", name: "Refuse", kind: "vendor" },
              ],
            },
          }),
        ]}
        onRespond={onRespond}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(onRespond).toHaveBeenCalledWith(1, { option: "a" });
  });

  it("renders a question form and submits the typed fields", () => {
    const onRespond = vi.fn();
    render(
      <PendingItemsPanel
        items={[
          pending({
            kind: "question",
            title: "Tell me more",
            options: undefined,
            fields: {
              type: "object",
              required: ["name"],
              properties: {
                name: { type: "string", title: "Your name" },
                age: { type: "number" },
                okay: { type: "boolean" },
                mode: { enum: ["fast", "slow"] },
              },
            },
          }),
        ]}
        onRespond={onRespond}
      />,
    );
    fireEvent.change(screen.getByLabelText("Your name"), {
      target: { value: "Ada" },
    });
    fireEvent.change(screen.getByLabelText("age"), {
      target: { value: "42" },
    });
    fireEvent.click(screen.getByLabelText("okay"));
    fireEvent.change(screen.getByLabelText("mode"), {
      target: { value: "fast" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Submit answer" }));
    expect(onRespond).toHaveBeenCalledWith(1, {
      answer: { name: "Ada", age: 42, okay: true, mode: "fast" },
    });
  });

  it("renders a free answer when the question names no field", () => {
    const onSubmit = vi.fn();
    render(<QuestionForm fields={null} onSubmit={onSubmit} />);
    fireEvent.change(screen.getByLabelText("Answer"), {
      target: { value: "yes" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Submit answer" }));
    expect(onSubmit).toHaveBeenCalledWith({ answer: "yes" });
  });
});

describe("the conversation", () => {
  it("labels the speakers and says when it is empty", () => {
    const { rerender } = render(<ConversationPanel items={[]} />);
    expect(screen.getByText("No messages yet.")).toBeTruthy();
    rerender(
      <ConversationPanel
        items={[
          { key: "1", role: "user", text: "hello" },
          {
            key: "2",
            role: "agent",
            agent: "/root",
            text: "hi",
            streaming: true,
          },
          { key: "3", role: "system", text: "note" },
        ]}
      />,
    );
    expect(screen.getByText("You")).toBeTruthy();
    expect(screen.getByText(/\/root/)).toBeTruthy();
    expect(screen.getByText("System")).toBeTruthy();
    expect(screen.getByText("hi")).toBeTruthy();
    expect(screen.getByText(/streaming/)).toBeTruthy();
  });
});

describe("the agent tree", () => {
  it("indents, marks and selects the agents", () => {
    const onSelect = vi.fn();
    render(
      <AgentTreePanel
        agents={[
          agent("/root", { status: "running", pendingCount: 1 }),
          agent("/root/a", {
            worktree: true,
            worktreeBranch: "wagvobot/branch",
            status: "shutdown",
          }),
          agent("/root/b", { status: "errored" }),
          agent("/root/c", { status: "completed" }),
        ]}
        selected="/root"
        onSelect={onSelect}
      />,
    );
    expect(screen.getByText("worktree")).toBeTruthy();
    expect(screen.getByText("running")).toBeTruthy();
    expect(screen.getByText("shutdown")).toBeTruthy();
    const shut = screen.getByRole("button", { name: /a/ });
    expect(shut.className).toContain("opacity-50");
    fireEvent.click(screen.getByRole("button", { name: /b/ }));
    expect(onSelect).toHaveBeenCalledWith("/root/b");
  });
});

describe("the activity stream", () => {
  it("filters, expands a cut output and scrolls to the end", () => {
    const onFilterChange = vi.fn();
    const activities: Activity[] = [
      {
        key: "1",
        seq: 1,
        kind: "command_output",
        label: "Command output",
        text: "short…",
        full: "the whole output",
        truncated: true,
      },
      { key: "2", seq: 2, kind: "message", label: "/root", text: "hi" },
    ];
    render(
      <ActivityStreamPanel
        activities={activities}
        filter="all"
        onFilterChange={onFilterChange}
      />,
    );
    expect(screen.getByText("short…")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Show more/ }));
    expect(screen.getByText("the whole output")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show less" }));
    fireEvent.change(screen.getByLabelText("Filter activity"), {
      target: { value: "usage" },
    });
    expect(onFilterChange).toHaveBeenCalledWith("usage");
  });

  it("says when there is no activity", () => {
    render(
      <ActivityStreamPanel
        activities={[]}
        filter="all"
        onFilterChange={() => undefined}
      />,
    );
    expect(screen.getByText("No activity yet.")).toBeTruthy();
  });
});

describe("the command bar", () => {
  it("sends, follows up, interrupts and closes", () => {
    const onSend = vi.fn();
    const onFollowup = vi.fn();
    const onInterrupt = vi.fn();
    const onClose = vi.fn();
    render(
      <CommandBar
        agentPath="/root"
        busy={false}
        onSend={onSend}
        onFollowup={onFollowup}
        onInterrupt={onInterrupt}
        onClose={onClose}
      />,
    );
    const box = screen.getByLabelText("Message to /root");
    fireEvent.change(box, { target: { value: "hello" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).toHaveBeenCalledWith("hello");
    expect((box as HTMLTextAreaElement).value).toBe("");

    fireEvent.change(box, { target: { value: "next" } });
    fireEvent.click(screen.getByRole("button", { name: "Follow up" }));
    expect(onFollowup).toHaveBeenCalledWith("next");
    fireEvent.click(screen.getByRole("button", { name: "Interrupt" }));
    expect(onInterrupt).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalled();
  });

  it("sends nothing when the box is empty", () => {
    const onSend = vi.fn();
    render(
      <CommandBar
        agentPath="/root"
        busy={false}
        onSend={onSend}
        onFollowup={() => undefined}
        onInterrupt={() => undefined}
        onClose={() => undefined}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).not.toHaveBeenCalled();
  });
});

describe("the inspector tabs", () => {
  it("switches between activity, board, budget and settings", () => {
    const onTabChange = vi.fn();
    const { rerender } = render(
      <InspectorTabs
        snapshot={snapshot({
          board: {
            channels: [
              { name: "general", createdAt: "x", threadCount: 1, postCount: 2 },
            ],
          },
          usage: {
            tokens: 10,
            cost: 1,
            reported: true,
            agents: [
              { path: "/root", tokens: 10, cost: 1, reported: true },
              { path: "/root/a", tokens: 0, cost: 0, reported: false },
            ],
          },
        })}
        tab="activity"
        onTabChange={onTabChange}
        activities={[]}
        filter="all"
        onFilterChange={() => undefined}
      />,
    );
    expect(screen.getByText("No activity yet.")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "board" }));
    expect(onTabChange).toHaveBeenCalledWith("board");

    rerender(
      <InspectorTabs
        snapshot={snapshot({
          board: {
            channels: [
              { name: "general", createdAt: "x", threadCount: 1, postCount: 2 },
            ],
          },
          usage: {
            tokens: 10,
            cost: 1,
            reported: true,
            agents: [
              { path: "/root", tokens: 10, cost: 1, reported: true },
              { path: "/root/a", tokens: 0, cost: 0, reported: false },
            ],
          },
          markers: { unmanaged: true, interrupted: false },
        })}
        tab="board"
        onTabChange={onTabChange}
        activities={[]}
        filter="all"
        onFilterChange={() => undefined}
      />,
    );
    expect(screen.getByText("general")).toBeTruthy();

    rerender(
      <InspectorTabs
        snapshot={snapshot({
          usage: {
            tokens: 10,
            cost: 1,
            reported: true,
            agents: [
              { path: "/root", tokens: 10, cost: 1, reported: true },
              { path: "/root/a", tokens: 0, cost: 0, reported: false },
            ],
          },
        })}
        tab="budget"
        onTabChange={onTabChange}
        activities={[]}
        filter="all"
        onFilterChange={() => undefined}
      />,
    );
    expect(screen.getByText(/Tokens: 10/)).toBeTruthy();
    expect(screen.getAllByText(/not reported/).length).toBeGreaterThan(0);
    expect(screen.getByText(/1m 5s/)).toBeTruthy();

    rerender(
      <InspectorTabs
        snapshot={snapshot({
          markers: { unmanaged: true, interrupted: false },
        })}
        tab="settings"
        onTabChange={onTabChange}
        activities={[]}
        filter="all"
        onFilterChange={() => undefined}
      />,
    );
    expect(screen.getByText("Agent kind: codex")).toBeTruthy();
    expect(screen.getByText("This session is unmanaged.")).toBeTruthy();
  });

  it("says when the board has no channel", () => {
    render(
      <InspectorTabs
        snapshot={snapshot()}
        tab="board"
        onTabChange={() => undefined}
        activities={[]}
        filter="all"
        onFilterChange={() => undefined}
      />,
    );
    expect(screen.getByText("The board has no channel yet.")).toBeTruthy();
  });
});
