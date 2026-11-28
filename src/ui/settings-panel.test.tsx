// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { limitFormOf, SettingsPanel } from "./settings-panel.js";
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
  Reflect.deleteProperty(navigator, "clipboard");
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
    usage: { tokens: 10, cost: 1, reported: true, agents: [] },
    activeTimeMs: 1_000,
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
 * @param handler - What the tools answer.
 * @returns The actions and their mock.
 */
function settingsActions(
  handler: (tool: string) => ToolAnswer = () =>
    answer({ markdown: "# export" }),
): { actions: SessionActions; run: ReturnType<typeof vi.fn> } {
  const run = vi.fn(async (tool: string) => handler(tool));
  return {
    actions: { sessionId: "s-1", run, refresh: vi.fn() },
    run,
  };
}

/**
 * Puts a clipboard on the navigator.
 *
 * @param writeText - The function the clipboard exposes.
 */
function setClipboard(writeText: () => Promise<void>): void {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
}

describe("the settings tab", () => {
  it("shows the session information and the unmanaged warning", () => {
    const { actions } = settingsActions();
    render(
      <SettingsPanel
        snapshot={snapshot({
          markers: { unmanaged: true, interrupted: false },
        })}
        actions={actions}
      />,
    );
    expect(screen.getByText("Session id: s-1")).toBeTruthy();
    expect(screen.getByText("Agent kind: codex")).toBeTruthy();
    expect(screen.getByText("Workspace: /work")).toBeTruthy();
    expect(screen.getByText("State: idle")).toBeTruthy();
    expect(screen.getByText("This session is unmanaged.")).toBeTruthy();
  });

  it("prefills the limits and sends only the changed entries", async () => {
    const { actions, run } = settingsActions();
    render(<SettingsPanel snapshot={snapshot()} actions={actions} />);
    expect(
      (screen.getByLabelText("Concurrency") as HTMLInputElement).value,
    ).toBe("4");
    expect(
      (screen.getByLabelText("Turn timeout (minutes)") as HTMLInputElement)
        .value,
    ).toBe("30");

    fireEvent.change(screen.getByLabelText("Concurrency"), {
      target: { value: "2" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save limits" }));
    await waitFor(() => {
      expect(run).toHaveBeenCalledWith("session_set_limits", {
        limits: { concurrency: 2 },
      });
    });
    expect(actions.refresh).toHaveBeenCalled();
    expect(screen.getByText("The limits were saved.")).toBeTruthy();
  });

  it("says when no limit changed", () => {
    const { actions, run } = settingsActions();
    render(<SettingsPanel snapshot={snapshot()} actions={actions} />);
    fireEvent.click(screen.getByRole("button", { name: "Save limits" }));
    expect(run).not.toHaveBeenCalled();
    expect(screen.getByText("No limit was changed.")).toBeTruthy();
  });

  it("rejects an invalid limit", () => {
    const { actions, run } = settingsActions();
    render(<SettingsPanel snapshot={snapshot()} actions={actions} />);
    fireEvent.change(screen.getByLabelText("Depth"), {
      target: { value: "-2" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save limits" }));
    expect(run).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toContain(
      "These limits are not valid",
    );
  });

  it("saves the limits submitted from the keyboard", async () => {
    const { actions, run } = settingsActions();
    render(<SettingsPanel snapshot={snapshot()} actions={actions} />);
    fireEvent.change(screen.getByLabelText("Concurrency"), {
      target: { value: "3" },
    });
    fireEvent.submit(screen.getByRole("form", { name: "Adjust the limits" }));
    await waitFor(() => {
      expect(run).toHaveBeenCalledWith("session_set_limits", {
        limits: { concurrency: 3 },
      });
    });
  });

  it("shows a failed limit change", async () => {
    const { actions } = settingsActions(() =>
      answer({ error: "limits refused" }, true),
    );
    render(<SettingsPanel snapshot={snapshot()} actions={actions} />);
    fireEvent.change(screen.getByLabelText("Concurrency"), {
      target: { value: "2" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save limits" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("limits refused");
    });
    expect(actions.refresh).not.toHaveBeenCalled();
  });

  it("falls back to the text of an export without Markdown", async () => {
    const { actions } = settingsActions(() => ({
      structured: {},
      text: "plain export",
      isError: false,
    }));
    render(<SettingsPanel snapshot={snapshot()} actions={actions} />);
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    await waitFor(() => {
      expect(
        (screen.getByLabelText("Markdown export") as HTMLTextAreaElement).value,
      ).toBe("plain export");
    });
  });

  it("shows a copyable Markdown panel when the host cannot download", async () => {
    const writeText = vi.fn(async () => undefined);
    setClipboard(writeText);
    const { actions } = settingsActions();
    render(<SettingsPanel snapshot={snapshot()} actions={actions} />);
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    await waitFor(() => {
      expect(
        (screen.getByLabelText("Markdown export") as HTMLTextAreaElement).value,
      ).toBe("# export");
    });
    expect(
      screen.getByText(
        "This host has no download capability. Copy the Markdown below.",
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Copy Markdown" }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("# export");
    });
    expect(screen.getByText("Copied.")).toBeTruthy();
  });

  it("reports when the clipboard is missing or refuses", async () => {
    const { actions } = settingsActions();
    const { unmount } = render(
      <SettingsPanel snapshot={snapshot()} actions={actions} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    await waitFor(() => {
      expect(screen.getByLabelText("Markdown export")).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "Copy Markdown" }));
    expect(
      screen.getByText(
        "The clipboard is not available. Select the text instead.",
      ),
    ).toBeTruthy();
    unmount();

    setClipboard(async () => {
      throw new Error("denied");
    });
    render(<SettingsPanel snapshot={snapshot()} actions={actions} />);
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    await waitFor(() => {
      expect(screen.getByLabelText("Markdown export")).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "Copy Markdown" }));
    await waitFor(() => {
      expect(
        screen.getByText(
          "The clipboard is not available. Select the text instead.",
        ),
      ).toBeTruthy();
    });
  });

  it("hands the export to a host that can download", async () => {
    const download = vi.fn(async () => true);
    const { actions } = settingsActions();
    const withDownload: SessionActions = { ...actions, download };
    render(<SettingsPanel snapshot={snapshot()} actions={withDownload} />);
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    await waitFor(() => {
      expect(download).toHaveBeenCalledWith("# export");
    });
    expect(screen.queryByLabelText("Markdown export")).toBeNull();
    expect(screen.getByText("The export was sent to the host.")).toBeTruthy();
  });

  it("falls back to the panel when the host refuses the download", async () => {
    const download = vi.fn(async () => false);
    const { actions } = settingsActions();
    render(
      <SettingsPanel
        snapshot={snapshot()}
        actions={{ ...actions, download }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    await waitFor(() => {
      expect(screen.getByLabelText("Markdown export")).toBeTruthy();
    });
  });

  it("shows a failed export", async () => {
    const { actions } = settingsActions(() =>
      answer({ error: "nothing to export" }, true),
    );
    render(<SettingsPanel snapshot={snapshot()} actions={actions} />);
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain(
        "nothing to export",
      );
    });
    expect(screen.queryByLabelText("Markdown export")).toBeNull();
  });

  it("ends the session after a confirmation", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const { actions, run } = settingsActions();
    render(<SettingsPanel snapshot={snapshot()} actions={actions} />);
    fireEvent.click(screen.getByRole("button", { name: "End session" }));
    await waitFor(() => {
      expect(run).toHaveBeenCalledWith("session_stop");
    });
    expect(actions.refresh).toHaveBeenCalled();
    confirm.mockReturnValue(false);
    fireEvent.click(screen.getByRole("button", { name: "End session" }));
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("shows a failed end", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const { actions } = settingsActions((tool) =>
      tool === "session_stop"
        ? answer({ error: "cannot stop" }, true)
        : answer({ markdown: "# export" }),
    );
    render(<SettingsPanel snapshot={snapshot()} actions={actions} />);
    fireEvent.click(screen.getByRole("button", { name: "End session" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("cannot stop");
    });
    expect(actions.refresh).not.toHaveBeenCalled();
  });

  it("renders without actions", () => {
    render(<SettingsPanel snapshot={snapshot()} />);
    expect(screen.getByText("Agent kind: codex")).toBeTruthy();
    expect(
      screen.getByText("Settings cannot be changed from this page."),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Export" })).toBeNull();
  });

  it("turns the limits into the form values in minutes", () => {
    expect(limitFormOf(LIMITS)).toEqual({
      concurrency: "4",
      livingAgents: "6",
      depth: "1",
      turnTimeoutMinutes: "30",
      activeTimeMinutes: "2",
      maxTokens: "100",
      maxCost: "5",
    });
    expect(
      limitFormOf({ ...LIMITS, maxTokens: undefined, maxCost: undefined }),
    ).toMatchObject({ maxTokens: "", maxCost: "" });
  });
});
