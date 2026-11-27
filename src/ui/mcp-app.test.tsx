// @vitest-environment jsdom
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  useApp,
  useDocumentTheme,
  useHostStyles,
} from "@modelcontextprotocol/ext-apps/react";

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
      // The module of mcp-app.tsx mounts itself into "#root" when it is
      // imported. The test renders the component itself, so that mount is
      // replaced by a stub; every other container keeps the real behaviour.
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
};

type FakeApp = {
  getHostContext: () => unknown;
  callServerTool: ReturnType<typeof vi.fn>;
  ontoolinput?: (params: unknown) => void;
  ontoolresult?: (result: ToolResultLike) => void;
  ontoolcancelled?: (params: { reason?: string }) => void;
  onteardown?: () => Promise<Record<string, never>>;
};

let fakeApp: FakeApp;
let appCreated: ((app: FakeApp) => void) | undefined;

/** Imports the module under test with the mocked host bridge in place. */
async function loadApp() {
  return import("./mcp-app.js");
}

beforeEach(() => {
  const root = document.createElement("div");
  root.id = "root";
  document.body.appendChild(root);

  fakeApp = {
    getHostContext: () => ({ theme: "light" }),
    callServerTool: vi.fn(),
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
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("describeResult", () => {
  it("joins the text parts of the result", async () => {
    const { describeResult } = await loadApp();
    expect(
      describeResult({
        content: [
          { type: "text", text: "first" },
          { type: "text", text: "second" },
        ],
      }),
    ).toBe("first\nsecond");
  });

  it("marks the parts that are not text", async () => {
    const { describeResult } = await loadApp();
    expect(describeResult({ content: [{ type: "image" }] } as never)).toBe(
      "[image]",
    );
  });

  it("falls back to the structured content", async () => {
    const { describeResult } = await loadApp();
    expect(describeResult({ structuredContent: { a: 1 } } as never)).toBe(
      JSON.stringify({ a: 1 }, null, 2),
    );
  });
});

describe("WagvobotApp", () => {
  it("shows the connected phase and calls the demo tool", async () => {
    const { WagvobotApp } = await loadApp();
    fakeApp.callServerTool.mockResolvedValue({
      content: [{ type: "text", text: "the answer" }],
    });
    render(<WagvobotApp />);

    await waitFor(() => {
      expect(screen.getByText("connected")).toBeTruthy();
    });
    expect(useHostStyles).toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /Call wagvobot-demo/ }));

    await waitFor(() => {
      expect(screen.getByText("the answer")).toBeTruthy();
    });
    expect(screen.getByText("done")).toBeTruthy();
    expect(fakeApp.callServerTool).toHaveBeenCalledWith({
      name: "wagvobot-demo",
      arguments: { message: "hello from the wagvobot scaffold" },
    });
  });

  it("shows the error phase when the tool call fails", async () => {
    const { WagvobotApp } = await loadApp();
    fakeApp.callServerTool.mockRejectedValue(new Error("the tool failed"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    render(<WagvobotApp />);

    await waitFor(() => {
      expect(screen.getByText("connected")).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: /Call wagvobot-demo/ }));

    await waitFor(() => {
      expect(screen.getByText("the tool failed")).toBeTruthy();
    });
    expect(screen.getByText("error")).toBeTruthy();
  });

  it("registers the host handlers when the app is created", async () => {
    const { WagvobotApp } = await loadApp();
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    render(<WagvobotApp />);

    await waitFor(() => {
      expect(appCreated).toBeDefined();
    });
    act(() => {
      appCreated?.(fakeApp);
    });

    expect(typeof fakeApp.ontoolinput).toBe("function");
    expect(typeof fakeApp.ontoolresult).toBe("function");
    expect(typeof fakeApp.ontoolcancelled).toBe("function");
    expect(typeof fakeApp.onteardown).toBe("function");

    act(() => {
      fakeApp.ontoolinput?.({ message: "hello" });
    });
    expect(info).toHaveBeenCalled();
  });

  it("shows the result the host delivers", async () => {
    const { WagvobotApp } = await loadApp();
    vi.spyOn(console, "info").mockImplementation(() => {});
    render(<WagvobotApp />);

    await waitFor(() => {
      expect(appCreated).toBeDefined();
    });
    act(() => {
      appCreated?.(fakeApp);
    });
    act(() => {
      fakeApp.ontoolresult?.({
        content: [{ type: "text", text: "from the host" }],
      });
    });

    await waitFor(() => {
      expect(screen.getByText("from the host")).toBeTruthy();
    });
    expect(screen.getByText("done")).toBeTruthy();
  });

  it("shows the cancelled phase when the host cancels the call", async () => {
    const { WagvobotApp } = await loadApp();
    vi.spyOn(console, "info").mockImplementation(() => {});
    render(<WagvobotApp />);

    await waitFor(() => {
      expect(appCreated).toBeDefined();
    });
    act(() => {
      appCreated?.(fakeApp);
    });
    act(() => {
      fakeApp.ontoolcancelled?.({ reason: "the host cancelled the call" });
    });

    await waitFor(() => {
      expect(screen.getByText("the host cancelled the call")).toBeTruthy();
    });
    expect(screen.getByText("cancelled")).toBeTruthy();
    expect(screen.getByText("Tool call cancelled")).toBeTruthy();
  });

  it("uses a default message when the host cancels without a reason", async () => {
    const { WagvobotApp } = await loadApp();
    vi.spyOn(console, "info").mockImplementation(() => {});
    render(<WagvobotApp />);

    await waitFor(() => {
      expect(appCreated).toBeDefined();
    });
    act(() => {
      appCreated?.(fakeApp);
    });
    act(() => {
      fakeApp.ontoolcancelled?.({});
    });

    await waitFor(() => {
      expect(
        screen.getByText("The tool call was cancelled by the host."),
      ).toBeTruthy();
    });
  });

  it("answers the teardown request of the host", async () => {
    const { WagvobotApp } = await loadApp();
    vi.spyOn(console, "info").mockImplementation(() => {});
    render(<WagvobotApp />);

    await waitFor(() => {
      expect(appCreated).toBeDefined();
    });
    act(() => {
      appCreated?.(fakeApp);
    });

    await expect(fakeApp.onteardown?.()).resolves.toEqual({});
  });

  it("shows the error phase when the connection fails", async () => {
    vi.mocked(useApp).mockImplementation((() => {
      return {
        app: fakeApp,
        isConnected: false,
        error: new Error("the host did not answer"),
      };
    }) as never);
    const { WagvobotApp } = await loadApp();
    render(<WagvobotApp />);

    await waitFor(() => {
      expect(screen.getByText("the host did not answer")).toBeTruthy();
    });
    expect(screen.getByText("error")).toBeTruthy();
  });

  it("sends the text the user typed", async () => {
    const { WagvobotApp } = await loadApp();
    fakeApp.callServerTool.mockResolvedValue({
      content: [{ type: "text", text: "pong" }],
    });
    render(<WagvobotApp />);

    await waitFor(() => {
      expect(screen.getByText("connected")).toBeTruthy();
    });
    const input = screen.getByLabelText("Message to echo");
    fireEvent.change(input, { target: { value: "ping" } });
    fireEvent.click(screen.getByRole("button", { name: /Call wagvobot-demo/ }));

    await waitFor(() => {
      expect(fakeApp.callServerTool).toHaveBeenCalledWith({
        name: "wagvobot-demo",
        arguments: { message: "ping" },
      });
    });
  });

  it("applies the dark theme of the host", async () => {
    vi.mocked(useDocumentTheme).mockReturnValue("dark");
    const { WagvobotApp } = await loadApp();
    render(<WagvobotApp />);

    await waitFor(() => {
      expect(document.documentElement.classList.contains("dark")).toBe(true);
    });
  });
});
