// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BoardPanel } from "./board-panel.js";
import type { ChannelView, SessionActions, ToolAnswer } from "./model.js";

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
  structured: Record<string, unknown>,
  isError = false,
): ToolAnswer {
  return { structured, text: JSON.stringify(structured), isError };
}

const CHANNELS: ChannelView[] = [
  { name: "general", createdAt: "x", threadCount: 2, postCount: 4 },
];

/**
 * The answer to a board post.
 *
 * @param args - What the post carries.
 * @returns The result.
 */
function postAnswer(args: Record<string, unknown>): ToolAnswer {
  return answer({
    post: {
      id: 30,
      channel: args.channel ?? "general",
      thread: args.thread_id ?? 30,
      author: "user",
      time: "now",
      body: String(args.text),
    },
  });
}

/**
 * The answer to a search.
 *
 * @param args - The query and the cursor.
 * @returns The result.
 */
function searchAnswer(args: Record<string, unknown>): ToolAnswer {
  return args.cursor === "r2"
    ? answer({
        view: "search",
        posts: [
          {
            id: 22,
            channel: "general",
            thread: 1,
            author: "user",
            time: "t",
            preview: "second match",
            mentions: [],
          },
        ],
      })
    : answer({
        view: "search",
        posts: [
          {
            id: 21,
            channel: "general",
            thread: 1,
            author: "user",
            time: "t",
            preview: "match preview",
            mentions: [],
          },
        ],
        nextCursor: "r2",
      });
}

/**
 * The answer to a single-post read.
 *
 * @param args - The post number.
 * @returns The result.
 */
function postReadAnswer(args: Record<string, unknown>): ToolAnswer {
  return answer({
    view: "post",
    post: {
      id: args.post_id,
      channel: "general",
      thread: 1,
      author: "user",
      time: "t",
      body: "the whole body",
      mentions: [],
    },
  });
}

/**
 * The answer to a thread read.
 *
 * @param args - The thread number and the cursor.
 * @returns The result.
 */
function threadAnswer(args: Record<string, unknown>): ToolAnswer {
  const second = args.cursor === "p2";
  return answer({
    view: "thread",
    thread: {
      id: args.thread_id,
      channel: "general",
      replyCount: 2,
      posts: [second ? SECOND_POST : FIRST_POST],
      ...(second ? {} : { nextCursor: "p2" }),
    },
  });
}

/**
 * The answer to a channel listing.
 *
 * @param args - The channel and the cursor.
 * @returns The result.
 */
function threadsAnswer(args: Record<string, unknown>): ToolAnswer {
  return args.cursor === "t2"
    ? answer({
        view: "threads",
        threads: [SECOND_THREAD],
        nextCursor: "t3",
      })
    : answer({
        view: "threads",
        threads: [FIRST_THREAD],
        nextCursor: "t2",
      });
}

/**
 * The answer to a board read.
 *
 * @param args - What the read asks for.
 * @returns The result.
 */
function boardReadAnswer(args: Record<string, unknown>): ToolAnswer {
  if (typeof args.query === "string") return searchAnswer(args);
  if (typeof args.post_id === "number") return postReadAnswer(args);
  if (typeof args.thread_id === "number") return threadAnswer(args);
  if (typeof args.channel === "string") return threadsAnswer(args);
  return answer({ view: "channels", channels: CHANNELS });
}

const FIRST_POST = {
  id: 11,
  channel: "general",
  thread: 1,
  author: "user",
  time: "t",
  preview: "hello preview",
  mentions: [],
};

const SECOND_POST = {
  id: 12,
  channel: "general",
  thread: 1,
  author: "user",
  time: "t",
  preview: "second post",
  mentions: [],
};

const FIRST_THREAD = {
  id: 1,
  channel: "general",
  author: "user",
  time: "t",
  preview: "first preview",
  replyCount: 2,
  lastPostAt: "t",
};

const SECOND_THREAD = {
  id: 2,
  channel: "general",
  author: "user",
  time: "t",
  preview: "second preview",
  replyCount: 1,
  lastPostAt: "t",
};

/**
 * Builds the fake session commands of the board.
 *
 * @returns The actions and their mock.
 */
function boardActions(): {
  actions: SessionActions;
  run: ReturnType<typeof vi.fn>;
} {
  const run = vi.fn(async (tool: string, args: Record<string, unknown> = {}) =>
    tool === "board_post" ? postAnswer(args) : boardReadAnswer(args),
  );
  return {
    actions: {
      sessionId: "s-1",
      run,
      refresh: vi.fn(),
    },
    run,
  };
}

describe("the board tab", () => {
  it("lists the channels, the threads and the next page", async () => {
    const { actions, run } = boardActions();
    const onError = vi.fn();
    render(
      <BoardPanel actions={actions} channels={CHANNELS} onError={onError} />,
    );
    await waitFor(() => {
      expect(run).toHaveBeenCalledWith("board_read", {});
    });
    expect(screen.getByText("general")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /general/ }));
    await waitFor(() => {
      expect(screen.getByText("first preview")).toBeTruthy();
    });
    expect(screen.getByText("2 repl(ies)")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await waitFor(() => {
      expect(screen.getByText("second preview")).toBeTruthy();
    });
    expect(run).toHaveBeenCalledWith("board_read", {
      channel: "general",
      cursor: "t2",
    });
    expect(onError).not.toHaveBeenCalled();
  });

  it("opens a thread and reads the whole body of a post", async () => {
    const { actions } = boardActions();
    render(<BoardPanel actions={actions} channels={CHANNELS} />);
    fireEvent.click(screen.getByRole("button", { name: /general/ }));
    await waitFor(() => {
      expect(screen.getByText("first preview")).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: /first preview/ }));
    await waitFor(() => {
      expect(screen.getByText("hello preview")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Show full text" }));
    await waitFor(() => {
      expect(screen.getByText("the whole body")).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "Show less" }));
    expect(screen.queryByText("the whole body")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await waitFor(() => {
      expect(screen.getByText("second post")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await waitFor(() => {
      expect(screen.getByText("first preview")).toBeTruthy();
    });
  });

  it("posts a new thread and a reply as the user", async () => {
    const { actions, run } = boardActions();
    render(<BoardPanel actions={actions} channels={CHANNELS} />);
    fireEvent.click(screen.getByRole("button", { name: /general/ }));
    await waitFor(() => {
      expect(screen.getByText("first preview")).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "Post thread" }));
    expect(run).not.toHaveBeenCalledWith("board_post", {
      channel: "general",
      text: "",
    });

    fireEvent.change(screen.getByLabelText("New thread"), {
      target: { value: "a new question" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Post thread" }));
    await waitFor(() => {
      expect(run).toHaveBeenCalledWith("board_post", {
        channel: "general",
        text: "a new question",
      });
    });
    expect(actions.refresh).toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /first preview/ }));
    await waitFor(() => {
      expect(screen.getByText("hello preview")).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "Post reply" }));
    expect(run).not.toHaveBeenCalledWith("board_post", {
      thread_id: 1,
      text: "",
    });
    fireEvent.change(screen.getByLabelText("Reply"), {
      target: { value: "an answer" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Post reply" }));
    await waitFor(() => {
      expect(run).toHaveBeenCalledWith("board_post", {
        thread_id: 1,
        text: "an answer",
      });
    });
  });

  it("searches the board and reads a match in full", async () => {
    const { actions, run } = boardActions();
    render(<BoardPanel actions={actions} channels={CHANNELS} />);
    fireEvent.change(screen.getByLabelText("Search"), {
      target: { value: "hello" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => {
      expect(screen.getByText("match preview")).toBeTruthy();
    });
    expect(run).toHaveBeenCalledWith("board_read", { query: "hello" });

    fireEvent.click(screen.getByRole("button", { name: "Show full text" }));
    await waitFor(() => {
      expect(screen.getByText("the whole body")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await waitFor(() => {
      expect(screen.getByText("second match")).toBeTruthy();
    });
    expect(run).toHaveBeenCalledWith("board_read", {
      query: "hello",
      cursor: "r2",
    });
  });

  it("runs a search submitted from the keyboard", async () => {
    const { actions, run } = boardActions();
    render(<BoardPanel actions={actions} channels={CHANNELS} />);
    fireEvent.change(screen.getByLabelText("Search"), {
      target: { value: "hello" },
    });
    fireEvent.submit(screen.getByRole("form", { name: "Search the board" }));
    await waitFor(() => {
      expect(run).toHaveBeenCalledWith("board_read", { query: "hello" });
    });
  });

  it("says when a search matches nothing", async () => {
    const { actions } = boardActions();
    const overridden: SessionActions = {
      ...actions,
      run: vi.fn(async () => answer({ view: "search", posts: [] })),
    };
    render(<BoardPanel actions={overridden} channels={CHANNELS} />);
    fireEvent.change(screen.getByLabelText("Search"), {
      target: { value: "nothing" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => {
      expect(screen.getByText("No post matches.")).toBeTruthy();
    });
  });

  it("reports a failed read and keeps the page usable", async () => {
    const { actions } = boardActions();
    const onError = vi.fn();
    const overridden: SessionActions = {
      ...actions,
      run: vi.fn(async () => answer({ error: "the board is away" }, true)),
    };
    render(
      <BoardPanel actions={overridden} channels={CHANNELS} onError={onError} />,
    );
    fireEvent.click(screen.getByRole("button", { name: /general/ }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain(
        "the board is away",
      );
    });
    expect(onError).toHaveBeenCalled();
  });

  it("lists the snapshot channels without actions", () => {
    render(<BoardPanel channels={CHANNELS} />);
    expect(screen.getByText("general")).toBeTruthy();
    expect(
      screen.getByText("The board cannot be reached from this page."),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /general/ }));
    expect(screen.getByText("This channel has no thread yet.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("New thread"), {
      target: { value: "ignored" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Post thread" }));
    expect(screen.getByText("This channel has no thread yet.")).toBeTruthy();
  });

  it("does nothing for an empty search", () => {
    const { actions, run } = boardActions();
    render(<BoardPanel actions={actions} channels={CHANNELS} />);
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(run).not.toHaveBeenCalledWith("board_read", { query: "" });
  });

  it("reports a failed post", async () => {
    const { actions } = boardActions();
    const overridden: SessionActions = {
      ...actions,
      run: vi.fn(async (tool: string) =>
        tool === "board_post"
          ? answer({ error: "the post was refused" }, true)
          : boardReadAnswer({ channel: "general" }),
      ),
    };
    render(<BoardPanel actions={overridden} channels={CHANNELS} />);
    fireEvent.click(screen.getByRole("button", { name: /general/ }));
    await waitFor(() => {
      expect(screen.getByText("first preview")).toBeTruthy();
    });
    fireEvent.change(screen.getByLabelText("New thread"), {
      target: { value: "hello" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Post thread" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain(
        "the post was refused",
      );
    });
  });

  it("says when the board has no channel", () => {
    render(<BoardPanel channels={[]} />);
    expect(screen.getByText("The board has no channel yet.")).toBeTruthy();
  });
});
