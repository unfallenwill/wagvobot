// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  NewSessionForm,
  SessionBanner,
  SessionList,
  type NewSessionValues,
} from "./session-panels.js";
import type {
  AgentKindView,
  SessionSnapshotView,
  SessionView,
} from "./model.js";

afterEach(() => {
  cleanup();
});

/**
 * One session as the list shows it.
 *
 * @param overrides - What differs from the default.
 * @returns The session view.
 */
function session(overrides: Partial<SessionView> = {}): SessionView {
  return {
    id: "s-1",
    title: "S1",
    agentKind: "codex",
    workspace: "/work",
    state: "idle",
    createdAt: "then",
    updatedAt: "now",
    pendingCount: 0,
    gitRepository: true,
    ...overrides,
  };
}

/**
 * One agent kind.
 *
 * @param kindName - Which agent kind it is.
 * @param overrides - What differs from the default.
 * @returns The kind descriptor.
 */
function kind(
  kindName: string,
  overrides: Partial<AgentKindView> = {},
): AgentKindView {
  return { kind: kindName, title: kindName, ...overrides };
}

/**
 * A minimal snapshot.
 *
 * @param overrides - What differs from the default.
 * @returns The whole session view.
 */
function snapshot(
  overrides: Partial<SessionSnapshotView> = {},
): SessionSnapshotView {
  return {
    session: session(),
    agents: [],
    usage: { tokens: 0, cost: 0, reported: false, agents: [] },
    activeTimeMs: 0,
    pending: { count: 0, items: [] },
    limits: {
      concurrency: 4,
      livingAgents: 6,
      depth: 1,
      turnTimeoutMs: 1_000,
      activeTimeMs: 2_000,
    },
    markers: { unmanaged: false, interrupted: false },
    board: { channels: [] },
    ...overrides,
  };
}

describe("the session list", () => {
  it("shows the sessions, the pending badge and the new button", () => {
    const onSelect = vi.fn();
    const onNew = vi.fn();
    render(
      <SessionList
        sessions={[
          session({ id: "a", title: "Alpha", pendingCount: 2 }),
          session({ id: "b", title: "Beta", state: "error" }),
        ]}
        selectedId="a"
        onSelect={onSelect}
        onNew={onNew}
      />,
    );
    expect(screen.getByText("2 pending")).toBeTruthy();
    expect(screen.getByText("error")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Beta/ }));
    expect(onSelect).toHaveBeenCalledWith("b");
    fireEvent.click(screen.getByRole("button", { name: /New session/ }));
    expect(onNew).toHaveBeenCalled();
  });

  it("shows the running, paused and ended states", () => {
    render(
      <SessionList
        sessions={[
          session({ id: "a", title: "Run", state: "running" }),
          session({ id: "b", title: "Pause", state: "paused" }),
          session({ id: "c", title: "End", state: "ended" }),
        ]}
        selectedId={null}
        onSelect={() => undefined}
        onNew={() => undefined}
      />,
    );
    expect(screen.getByText("running")).toBeTruthy();
    expect(screen.getByText("paused")).toBeTruthy();
    expect(screen.getByText("ended")).toBeTruthy();
  });

  it("says that there is no session yet", () => {
    render(
      <SessionList
        sessions={[]}
        selectedId={null}
        onSelect={() => undefined}
        onNew={() => undefined}
      />,
    );
    expect(screen.getByText("No session yet.")).toBeTruthy();
  });
});

describe("the new-session form", () => {
  it("shows the privacy notice and submits the values", () => {
    const onSubmit = vi.fn();
    render(
      <NewSessionForm
        kinds={[kind("codex", { title: "Codex" })]}
        busy={false}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );
    expect(screen.getByRole("note").textContent).toContain(
      "sends the conversation and the contents of the working directory",
    );
    fireEvent.change(screen.getByLabelText("Working directory"), {
      target: { value: "/work" },
    });
    fireEvent.change(screen.getByLabelText("Title (optional)"), {
      target: { value: "Mine" },
    });
    fireEvent.change(screen.getByLabelText("Concurrency"), {
      target: { value: "2" },
    });
    fireEvent.change(screen.getByLabelText("Turn timeout (minutes)"), {
      target: { value: "5" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create session" }));
    expect(onSubmit).toHaveBeenCalledWith({
      agentKind: "codex",
      workspace: "/work",
      title: "Mine",
      limits: { concurrency: 2, turnTimeoutMs: 300_000 },
    } satisfies NewSessionValues);
  });

  it("requires the confirmation of an unmanaged root", () => {
    const onSubmit = vi.fn();
    render(
      <NewSessionForm
        kinds={[
          kind("codex", { title: "Codex" }),
          kind("pi", { title: "pi", unmanaged: true }),
        ]}
        busy={false}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );
    fireEvent.change(screen.getByLabelText("Working directory"), {
      target: { value: "/work" },
    });
    fireEvent.change(screen.getByLabelText("Agent kind"), {
      target: { value: "pi" },
    });
    const create = screen.getByRole("button", {
      name: "Create session",
    }) as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(/cannot be governed/));
    expect(create.disabled).toBe(false);
    fireEvent.click(create);
    expect(onSubmit).toHaveBeenCalledWith({
      agentKind: "pi",
      workspace: "/work",
      confirmUnmanaged: true,
    });
  });

  it("submits without limits when none is given, and reads every limit input", () => {
    const onSubmit = vi.fn();
    render(
      <NewSessionForm
        kinds={[kind("codex")]}
        busy={false}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );
    fireEvent.change(screen.getByLabelText("Working directory"), {
      target: { value: "/work" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create session" }));
    expect(onSubmit).toHaveBeenLastCalledWith({
      agentKind: "codex",
      workspace: "/work",
    });

    const inputs: readonly [string, string][] = [
      ["Living agents", "3"],
      ["Depth", "1"],
      ["Active time (minutes)", "2"],
      ["Token budget", "50"],
      ["Cost budget", "1.5"],
    ];
    for (const [label, value] of inputs) {
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    }
    fireEvent.click(screen.getByRole("button", { name: "Create session" }));
    expect(onSubmit).toHaveBeenLastCalledWith({
      agentKind: "codex",
      workspace: "/work",
      limits: {
        livingAgents: 3,
        depth: 1,
        activeTimeMs: 120_000,
        maxTokens: 50,
        maxCost: 1.5,
      },
    });
  });

  it("falls back to the first kind when codex is not there", () => {
    render(
      <NewSessionForm
        kinds={[kind("pi", { title: "pi" })]}
        busy={false}
        onCancel={() => undefined}
        onSubmit={() => undefined}
      />,
    );
    expect(
      (screen.getByLabelText("Agent kind") as HTMLSelectElement).value,
    ).toBe("pi");
  });

  it("refuses a missing directory and an invalid limit", () => {
    const onSubmit = vi.fn();
    render(
      <NewSessionForm
        kinds={[kind("codex")]}
        busy={false}
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Create session" }));
    expect(screen.getByText("A working directory is required.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Working directory"), {
      target: { value: "/work" },
    });
    fireEvent.change(screen.getByLabelText("Concurrency"), {
      target: { value: "zero" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create session" }));
    expect(
      screen.getByText("These limits are not valid: concurrency."),
    ).toBeTruthy();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("shows the sign-in guidance and retries the last values", () => {
    const onSubmit = vi.fn();
    render(
      <NewSessionForm
        kinds={[kind("codex")]}
        busy={false}
        needsAuth="The agent is not signed in."
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );
    expect(screen.getByRole("alert").textContent).toContain(
      "Sign in with the agent's own command, then retry.",
    );
    fireEvent.change(screen.getByLabelText("Working directory"), {
      target: { value: "/work" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create session" }));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(onSubmit.mock.calls[1][0]).toEqual(onSubmit.mock.calls[0][0]);
  });

  it("shows the error and cancels", () => {
    const onCancel = vi.fn();
    render(
      <NewSessionForm
        kinds={[kind("codex")]}
        busy
        error="it failed"
        onCancel={onCancel}
        onSubmit={() => undefined}
      />,
    );
    expect(screen.getByText("it failed")).toBeTruthy();
    expect(screen.getByText("Creating…")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalled();
  });
});

describe("the session banner", () => {
  it("says nothing when there is no marker", () => {
    const { container } = render(
      <SessionBanner snapshot={snapshot()} onResume={() => undefined} />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("shows each marker on its own", () => {
    const { rerender } = render(
      <SessionBanner
        snapshot={snapshot({
          markers: {
            unmanaged: true,
            unmanagedReason: "no mode",
            interrupted: false,
          },
        })}
        onResume={() => undefined}
      />,
    );
    expect(screen.getByText("This session is unmanaged")).toBeTruthy();
    expect(screen.queryByText("The session was interrupted")).toBeNull();

    rerender(
      <SessionBanner
        snapshot={snapshot({
          markers: { unmanaged: false, interrupted: true },
        })}
        onResume={() => undefined}
      />,
    );
    expect(screen.getByText("The session was interrupted")).toBeTruthy();

    rerender(
      <SessionBanner
        snapshot={snapshot({
          markers: {
            unmanaged: false,
            interrupted: false,
            paused: { reason: "cost", since: "x", summary: "too costly" },
          },
        })}
        onResume={() => undefined}
      />,
    );
    expect(screen.queryByText("too costly")).toBeNull();
  });

  it("shows the unmanaged, interrupted and paused markers", () => {
    const onResume = vi.fn();
    render(
      <SessionBanner
        snapshot={snapshot({
          markers: {
            unmanaged: true,
            unmanagedReason: "no mode",
            interrupted: true,
            resumeMode: "load",
            paused: {
              reason: "tokens",
              since: "then",
              summary: "out of tokens",
            },
          },
        })}
        onResume={onResume}
      />,
    );
    expect(screen.getByText("This session is unmanaged")).toBeTruthy();
    expect(screen.getByText("no mode")).toBeTruthy();
    expect(screen.getByText("The session was interrupted")).toBeTruthy();
    expect(screen.queryByText("out of tokens")).toBeNull();
    const resume = screen.getAllByRole("button", { name: "Resume session" });
    expect(resume).toHaveLength(1);
    fireEvent.click(resume[0]);
    expect(onResume).toHaveBeenCalled();
  });
});
