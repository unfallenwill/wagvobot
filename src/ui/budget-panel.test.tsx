// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BudgetPanel, PausedSessionBanner, limitRows } from "./budget-panel.js";
import { en } from "./i18n.js";
import type {
  LimitsView,
  SessionActions,
  SessionSnapshotView,
  SessionView,
  ToolAnswer,
} from "./model.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/**
 * One tool answer.
 *
 * @param structured - What the server answered.
 * @param isError - Whether the call failed.
 * @returns The result.
 */
function answer(
  structured: Record<string, unknown> = {},
  isError = false,
): ToolAnswer {
  return { structured, text: JSON.stringify(structured), isError };
}

const LIMITS: LimitsView = {
  concurrency: 4,
  livingAgents: 6,
  depth: 1,
  turnTimeoutMs: 30 * 60_000,
  activeTimeMs: 2 * 60_000,
  maxTokens: 100,
  maxCost: 5,
  waitAgentMinMs: 10_000,
  waitAgentMaxMs: 60 * 60_000,
  waitAgentDefaultMs: 30_000,
  idleUnloadMs: 60_000,
};

/**
 * A snapshot.
 *
 * @param overrides - What differs from the default.
 * @returns The whole view.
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
    usage: {
      tokens: 10,
      cost: 1,
      reported: true,
      agents: [
        {
          path: "/root",
          tokens: 10,
          cost: 1,
          reported: true,
          context: { used: 10, size: 200 },
        },
        { path: "/root/a", tokens: 0, cost: 0, reported: false },
      ],
    },
    activeTimeMs: 65_000,
    pending: { count: 0, items: [] },
    limits: LIMITS,
    markers: { unmanaged: false, interrupted: false },
    board: { channels: [] },
    ...overrides,
  };
}

/**
 * Builds the fake session commands.
 *
 * @returns The actions and their mock.
 */
function budgetActions(): {
  actions: SessionActions;
  run: ReturnType<typeof vi.fn>;
} {
  const run = vi.fn(async () => answer());
  return {
    actions: { sessionId: "s-1", run, refresh: vi.fn() },
    run,
  };
}

describe("the budget tab", () => {
  it("shows the usage, the context and every limit", () => {
    const { actions } = budgetActions();
    render(<BudgetPanel snapshot={snapshot()} actions={actions} />);
    expect(screen.getByText("Tokens: 10")).toBeTruthy();
    expect(screen.getByText("Cost: 1")).toBeTruthy();
    expect(screen.getByText(/10 \/ 200/)).toBeTruthy();
    expect(screen.getByText(/not reported token\(s\)/)).toBeTruthy();
    expect(screen.getByText("Active time: 1m 5s of 2m 0s")).toBeTruthy();
    expect(screen.getByText("Concurrency")).toBeTruthy();
    expect(screen.getByText("Shortest wait")).toBeTruthy();
    expect(screen.getByText("Longest wait")).toBeTruthy();
    expect(screen.getByText("Default wait")).toBeTruthy();
    expect(screen.getByText("Idle unload")).toBeTruthy();
  });

  it("marks the session totals when nothing was reported", () => {
    const { actions } = budgetActions();
    render(
      <BudgetPanel
        snapshot={snapshot({
          usage: {
            tokens: 0,
            cost: 0,
            reported: false,
            agents: [{ path: "/root", tokens: 0, cost: 0, reported: false }],
          },
        })}
        actions={actions}
      />,
    );
    expect(screen.getAllByText(/not reported/).length).toBeGreaterThan(0);
  });

  it("lists every limit and says when one is unlimited", () => {
    const rows = limitRows(
      { ...LIMITS, maxTokens: undefined, maxCost: undefined },
      en,
    );
    expect(rows).toContainEqual({ label: "Token budget", value: "unlimited" });
    expect(rows).toContainEqual({ label: "Cost budget", value: "unlimited" });

    const minimal = limitRows(
      {
        concurrency: 1,
        livingAgents: 1,
        depth: 0,
        turnTimeoutMs: 1_000,
        activeTimeMs: 1_000,
      },
      en,
    );
    expect(minimal.map((row) => row.label)).not.toContain("Shortest wait");
    expect(minimal.map((row) => row.label)).not.toContain("Idle unload");
  });

  it("offers exactly raise and end while paused, and raises the limit", async () => {
    const { actions, run } = budgetActions();
    render(
      <PausedSessionBanner
        snapshot={snapshot({
          session: { ...snapshot().session, state: "paused" },
          markers: {
            unmanaged: false,
            interrupted: false,
            paused: {
              reason: "tokens",
              since: "then",
              summary: "out of tokens",
            },
          },
        })}
        actions={actions}
      />,
    );
    const banner = screen.getByRole("alert");
    expect(within(banner).getAllByRole("button")).toHaveLength(2);
    expect(within(banner).getByText("out of tokens")).toBeTruthy();

    fireEvent.click(
      within(banner).getByRole("button", { name: "Raise limits" }),
    );
    await waitFor(() => {
      expect(run).toHaveBeenCalledWith("session_set_limits", {
        limits: { maxTokens: 200 },
      });
    });
    expect(actions.refresh).toHaveBeenCalled();
  });

  it("raises active time and cost when those are exhausted", async () => {
    const { actions, run } = budgetActions();
    const { rerender } = render(
      <PausedSessionBanner
        snapshot={snapshot({
          markers: {
            unmanaged: false,
            interrupted: false,
            paused: { reason: "active_time", since: "t", summary: "time" },
          },
        })}
        actions={actions}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Raise limits" }));
    await waitFor(() => {
      expect(run).toHaveBeenCalledWith("session_set_limits", {
        limits: { activeTimeMs: 240_000 },
      });
    });

    rerender(
      <PausedSessionBanner
        snapshot={snapshot({
          markers: {
            unmanaged: false,
            interrupted: false,
            paused: { reason: "cost", since: "t", summary: "cost" },
          },
        })}
        actions={actions}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Raise limits" }));
    await waitFor(() => {
      expect(run).toHaveBeenCalledWith("session_set_limits", {
        limits: { maxCost: 10 },
      });
    });
  });

  it("ends the paused session after a confirmation", async () => {
    const { actions, run } = budgetActions();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    render(
      <PausedSessionBanner
        snapshot={snapshot({
          markers: {
            unmanaged: false,
            interrupted: false,
            paused: { reason: "tokens", since: "t", summary: "tokens" },
          },
        })}
        actions={actions}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "End session" }));
    await waitFor(() => {
      expect(run).toHaveBeenCalledWith("session_stop");
    });
    expect(actions.refresh).toHaveBeenCalled();

    confirm.mockReturnValue(false);
    fireEvent.click(screen.getByRole("button", { name: "End session" }));
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("shows a failed action without crashing", async () => {
    const { actions } = budgetActions();
    const overridden: SessionActions = {
      ...actions,
      run: vi.fn(async () => answer({ error: "refused" }, true)),
    };
    render(
      <PausedSessionBanner
        snapshot={snapshot({
          markers: {
            unmanaged: false,
            interrupted: false,
            paused: { reason: "tokens", since: "t", summary: "tokens" },
          },
        })}
        actions={overridden}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Raise limits" }));
    await waitFor(() => {
      expect(screen.getAllByRole("alert")[1].textContent).toContain("refused");
    });
    expect(overridden.refresh).not.toHaveBeenCalled();
  });

  it("reports a failed end without refreshing", async () => {
    const { actions } = budgetActions();
    const overridden: SessionActions = {
      ...actions,
      run: vi.fn(async () => answer({ error: "cannot stop" }, true)),
    };
    vi.spyOn(window, "confirm").mockReturnValue(true);
    render(
      <PausedSessionBanner
        snapshot={snapshot({
          markers: {
            unmanaged: false,
            interrupted: false,
            paused: { reason: "tokens", since: "t", summary: "tokens" },
          },
        })}
        actions={overridden}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "End session" }));
    await waitFor(() => {
      expect(screen.getAllByRole("alert")[1].textContent).toContain(
        "cannot stop",
      );
    });
    expect(overridden.refresh).not.toHaveBeenCalled();
  });

  it("does not render the paused banner inside the budget tab", () => {
    const { actions } = budgetActions();
    render(
      <BudgetPanel
        snapshot={snapshot({
          markers: {
            unmanaged: false,
            interrupted: false,
            paused: { reason: "tokens", since: "t", summary: "tokens" },
          },
        })}
        actions={actions}
      />,
    );
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("Tokens: 10")).toBeTruthy();
  });

  it("renders without actions", () => {
    render(<BudgetPanel snapshot={snapshot()} />);
    expect(screen.getByText("Tokens: 10")).toBeTruthy();
  });

  it("leaves the paused actions inert without actions", () => {
    render(
      <PausedSessionBanner
        snapshot={snapshot({
          markers: {
            unmanaged: false,
            interrupted: false,
            paused: { reason: "tokens", since: "t", summary: "tokens" },
          },
        })}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Raise limits" }));
    fireEvent.click(screen.getByRole("button", { name: "End session" }));
    expect(screen.getByText("tokens")).toBeTruthy();
  });
});
