/**
 * The message board tab (FR-U-9, FR-B-1..FR-B-6).
 *
 * The tab lists the channels of the session, the threads of a channel and the
 * posts of a thread. Listings carry previews only (A-22); a post is read in
 * full with a second `board_read` that names its `post_id`. New threads and
 * replies go through `board_post`, which writes them as `user`.
 *
 * The tab owns its tool calls through the narrow `SessionActions` it is given,
 * so the page above it only has to refresh the snapshot when a post lands.
 *
 * @file The board tab of the inspector.
 */
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { formatText, useMessages } from "./i18n.js";
import {
  channelsOf,
  postOf,
  postsOf,
  threadsOf,
  threadOf,
  type BoardPageView,
  type BoardPostPreviewView,
  type BoardPostView,
  type BoardThreadSummaryView,
  type BoardThreadView,
  type ChannelView,
  type SessionActions,
  type ToolAnswer,
} from "./model.js";

/** What the board tab needs. */
export interface BoardPanelProps {
  /** The session commands, or null when the page has no session. */
  readonly actions?: SessionActions | null;
  /** The channels the snapshot already holds. */
  readonly channels: readonly ChannelView[];
  /** Reports a failed call to the page. */
  readonly onError?: (text: string) => void;
}

/**
 * Appends one page to another.
 *
 * @param page - The page read so far.
 * @param next - The page that was just read.
 * @returns The two pages, with the cursor of the newer one.
 * @template T - The type of one item.
 */
function appendPage<T>(
  page: BoardPageView<T>,
  next: BoardPageView<T>,
): BoardPageView<T> {
  return {
    items: [...page.items, ...next.items],
    ...(next.nextCursor === undefined ? {} : { nextCursor: next.nextCursor }),
  };
}

/**
 * The state and the commands of the board tab.
 *
 * @param actions - The session commands.
 * @param initialChannels - The channels of the snapshot.
 * @param onError - Reports a failed call to the page.
 * @returns The state and the handlers the panels use.
 */
function useBoard(
  actions: SessionActions | null,
  initialChannels: readonly ChannelView[],
  onError: ((text: string) => void) | undefined,
) {
  const [channels, setChannels] =
    useState<readonly ChannelView[]>(initialChannels);
  const [channel, setChannel] = useState<string | null>(null);
  const [threads, setThreads] = useState<BoardPageView<BoardThreadSummaryView>>(
    { items: [] },
  );
  const [thread, setThread] = useState<BoardThreadView | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<BoardPageView<BoardPostPreviewView>>({
    items: [],
  });
  const [bodies, setBodies] = useState<Readonly<Record<number, BoardPostView>>>(
    {},
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setChannels(initialChannels);
  }, [initialChannels]);

  useEffect(() => {
    if (!actions) return undefined;
    let cancelled = false;
    void (async () => {
      const answer = await actions.run("board_read", {});
      if (!cancelled && !answer.isError) setChannels(channelsOf(answer));
    })();
    return () => {
      cancelled = true;
    };
  }, [actions?.sessionId]);

  const fail = (answer: ToolAnswer): null => {
    setError(answer.text);
    onError?.(answer.text);
    return null;
  };

  const read = async (
    args: Record<string, unknown>,
  ): Promise<ToolAnswer | null> => {
    if (!actions) return null;
    const answer = await actions.run("board_read", args);
    return answer.isError ? fail(answer) : answer;
  };

  const openChannel = async (name: string): Promise<void> => {
    setChannel(name);
    setThread(null);
    setSearchOpen(false);
    setQuery("");
    const answer = await read({ channel: name });
    if (answer) setThreads(threadsOf(answer));
  };

  const loadMoreThreads = async (): Promise<void> => {
    if (!channel || threads.nextCursor === undefined) return;
    const answer = await read({ channel, cursor: threads.nextCursor });
    if (answer) setThreads((page) => appendPage(page, threadsOf(answer)));
  };

  const openThread = async (id: number): Promise<void> => {
    setSearchOpen(false);
    const answer = await read({ thread_id: id });
    if (answer) setThread(threadOf(answer));
  };

  const loadMorePosts = async (): Promise<void> => {
    if (!thread || thread.nextCursor === undefined) return;
    const answer = await read({
      thread_id: thread.id,
      cursor: thread.nextCursor,
    });
    const next = answer ? threadOf(answer) : null;
    if (!next) return;
    setThread((current) =>
      current === null
        ? next
        : {
            id: current.id,
            channel: current.channel,
            replyCount: current.replyCount,
            posts: [...current.posts, ...next.posts],
            ...(next.nextCursor === undefined
              ? {}
              : { nextCursor: next.nextCursor }),
          },
    );
  };

  const loadBody = async (postId: number): Promise<void> => {
    const answer = await read({ post_id: postId });
    if (!answer) return;
    const post = postOf(answer);
    if (post) setBodies((current) => ({ ...current, [postId]: post }));
  };

  const runSearch = async (): Promise<void> => {
    const text = query.trim();
    if (text.length === 0) return;
    setSearchOpen(true);
    setThread(null);
    const answer = await read({ query: text });
    if (answer) setResults(postsOf(answer));
  };

  const loadMoreResults = async (): Promise<void> => {
    if (!searchOpen || results.nextCursor === undefined) return;
    const answer = await read({
      query: query.trim(),
      cursor: results.nextCursor,
    });
    if (answer) setResults((page) => appendPage(page, postsOf(answer)));
  };

  const submit = async (
    args: Record<string, unknown>,
    after: () => Promise<void>,
  ): Promise<boolean> => {
    if (!actions) return false;
    setBusy(true);
    const answer = await actions.run("board_post", args);
    setBusy(false);
    if (answer.isError) {
      fail(answer);
      return false;
    }
    await after();
    await actions.refresh();
    return true;
  };

  const postThread = async (text: string): Promise<boolean> => {
    if (!channel) return false;
    return submit({ channel, text }, async () => {
      const answer = await read({ channel });
      if (answer) setThreads(threadsOf(answer));
    });
  };

  const postReply = async (text: string): Promise<boolean> => {
    if (!thread) return false;
    return submit({ thread_id: thread.id, text }, async () => {
      const answer = await read({ thread_id: thread.id });
      if (answer) setThread(threadOf(answer));
    });
  };

  return {
    channels,
    channel,
    threads,
    thread,
    searchOpen,
    query,
    results,
    bodies,
    error,
    busy,
    setQuery,
    setSearchOpen,
    openChannel,
    loadMoreThreads,
    openThread,
    loadMorePosts,
    loadBody,
    runSearch,
    loadMoreResults,
    postThread,
    postReply,
  };
}

/** One post row with its preview and its whole body. */
interface PostRowProps {
  /** The post of the listing. */
  readonly post: BoardPostPreviewView;
  /** The whole post, once it was read. */
  readonly body?: BoardPostView;
  /** Reads the whole post. */
  readonly onLoad: (postId: number) => void;
}

function PostRow(props: PostRowProps) {
  const messages = useMessages();
  const post = props.post;
  const body = props.body;
  const [open, setOpen] = useState(false);
  const full = open && body !== undefined;
  return (
    <li className="flex flex-col gap-1 rounded border border-border p-2">
      <span className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>{formatText(messages.board.by, { author: post.author })}</span>
        <span>{post.time}</span>
      </span>
      <pre className="font-mono text-xs break-words whitespace-pre-wrap">
        {full ? body.body : post.preview}
      </pre>
      <Button
        type="button"
        size="xs"
        variant="ghost"
        onClick={() => {
          if (body === undefined) props.onLoad(post.id);
          setOpen((current) => !current);
        }}
      >
        {full ? messages.board.hideFull : messages.board.showFull}
      </Button>
    </li>
  );
}

function ChannelList(props: {
  readonly channels: readonly ChannelView[];
  readonly channel: string | null;
  readonly onOpen: (name: string) => void;
}) {
  const messages = useMessages();
  if (props.channels.length === 0) {
    return <p className="text-muted-foreground">{messages.board.noChannel}</p>;
  }
  return (
    <ul aria-label={messages.board.channels} className="flex flex-wrap gap-1">
      {props.channels.map((channel) => (
        <li key={channel.name}>
          <Button
            type="button"
            size="xs"
            variant={props.channel === channel.name ? "secondary" : "outline"}
            aria-pressed={props.channel === channel.name}
            onClick={() => props.onOpen(channel.name)}
          >
            {channel.name}
            <span className="text-muted-foreground">
              {channel.threadCount}/{channel.postCount}
            </span>
          </Button>
        </li>
      ))}
    </ul>
  );
}

function ThreadList(props: {
  readonly channel: string;
  readonly page: BoardPageView<BoardThreadSummaryView>;
  readonly onOpen: (id: number) => void;
  readonly onMore: () => void;
}) {
  const messages = useMessages();
  const page = props.page;
  return (
    <section aria-label={props.channel} className="flex flex-col gap-2">
      {page.items.length === 0 ? (
        <p className="text-muted-foreground">{messages.board.noThreads}</p>
      ) : (
        <ul className="flex flex-col gap-1">
          {page.items.map((thread) => (
            <li key={thread.id}>
              <button
                type="button"
                className="flex w-full flex-col gap-1 rounded border border-border p-2 text-left text-sm hover:bg-muted/60"
                onClick={() => props.onOpen(thread.id)}
              >
                <span className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                  <span>{thread.author}</span>
                  <span>{thread.time}</span>
                </span>
                <span className="break-words whitespace-pre-wrap">
                  {thread.preview}
                </span>
                <span className="text-xs text-muted-foreground">
                  {formatText(messages.board.replies, {
                    count: thread.replyCount,
                  })}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {page.nextCursor === undefined ? null : (
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={props.onMore}
        >
          {messages.board.loadMore}
        </Button>
      )}
    </section>
  );
}

function ThreadDetail(props: {
  readonly thread: BoardThreadView;
  readonly bodies: Readonly<Record<number, BoardPostView>>;
  readonly busy: boolean;
  readonly onLoad: (id: number) => void;
  readonly onBack: () => void;
  readonly onMore: () => void;
  readonly onReply: (text: string) => void;
}) {
  const messages = useMessages();
  const thread = props.thread;
  const [text, setText] = useState("");
  return (
    <section
      aria-label={formatText(messages.board.threadLabel, { id: thread.id })}
      className="flex flex-col gap-2"
    >
      <Button type="button" size="xs" variant="ghost" onClick={props.onBack}>
        {messages.board.back}
      </Button>
      <ul aria-label={messages.board.posts} className="flex flex-col gap-1">
        {thread.posts.map((post) => (
          <PostRow
            key={post.id}
            post={post}
            body={props.bodies[post.id]}
            onLoad={props.onLoad}
          />
        ))}
      </ul>
      {thread.nextCursor === undefined ? null : (
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={props.onMore}
        >
          {messages.board.loadMore}
        </Button>
      )}
      <form
        aria-label={messages.board.sendReply}
        className="flex flex-col gap-1"
        onSubmit={(event) => {
          event.preventDefault();
          const body = text.trim();
          if (body.length === 0) return;
          props.onReply(body);
          setText("");
        }}
      >
        <Label htmlFor="board-reply">{messages.board.reply}</Label>
        <textarea
          id="board-reply"
          className="min-h-12 rounded-lg border border-input bg-transparent p-2 text-sm"
          value={text}
          placeholder={messages.board.replyPlaceholder}
          onChange={(event) => setText(event.target.value)}
        />
        <Button type="submit" size="xs" disabled={props.busy}>
          {messages.board.sendReply}
        </Button>
      </form>
    </section>
  );
}

function SearchResults(props: {
  readonly page: BoardPageView<BoardPostPreviewView>;
  readonly bodies: Readonly<Record<number, BoardPostView>>;
  readonly onLoad: (id: number) => void;
  readonly onMore: () => void;
}) {
  const messages = useMessages();
  const page = props.page;
  if (page.items.length === 0) {
    return <p className="text-muted-foreground">{messages.board.noResults}</p>;
  }
  return (
    <section
      aria-label={messages.board.runSearch}
      className="flex flex-col gap-2"
    >
      <ul className="flex flex-col gap-1">
        {page.items.map((post) => (
          <PostRow
            key={post.id}
            post={post}
            body={props.bodies[post.id]}
            onLoad={props.onLoad}
          />
        ))}
      </ul>
      {page.nextCursor === undefined ? null : (
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={props.onMore}
        >
          {messages.board.loadMore}
        </Button>
      )}
    </section>
  );
}

function NewThread(props: {
  readonly channel: string;
  readonly busy: boolean;
  readonly onPost: (text: string) => void;
}) {
  const messages = useMessages();
  const [text, setText] = useState("");
  return (
    <form
      aria-label={messages.board.createThread}
      className="flex flex-col gap-1"
      onSubmit={(event) => {
        event.preventDefault();
        const body = text.trim();
        if (body.length === 0) return;
        props.onPost(body);
        setText("");
      }}
    >
      <Label htmlFor="board-new-thread">{messages.board.newThread}</Label>
      <textarea
        id="board-new-thread"
        className="min-h-12 rounded-lg border border-input bg-transparent p-2 text-sm"
        value={text}
        placeholder={formatText(messages.board.newThreadPlaceholder, {
          channel: props.channel,
        })}
        onChange={(event) => setText(event.target.value)}
      />
      <Button type="submit" size="xs" disabled={props.busy}>
        {messages.board.createThread}
      </Button>
    </form>
  );
}

function SearchForm(props: {
  readonly query: string;
  readonly onChange: (query: string) => void;
  readonly onSubmit: () => void;
}) {
  const messages = useMessages();
  return (
    <form
      aria-label={messages.board.searchPlaceholder}
      className="flex items-end gap-1"
      onSubmit={(event) => {
        event.preventDefault();
        props.onSubmit();
      }}
    >
      <div className="flex flex-1 flex-col gap-1">
        <Label htmlFor="board-search">{messages.board.search}</Label>
        <Input
          id="board-search"
          value={props.query}
          placeholder={messages.board.searchPlaceholder}
          onChange={(event) => props.onChange(event.target.value)}
        />
      </div>
      <Button type="submit" size="xs">
        {messages.board.runSearch}
      </Button>
    </form>
  );
}

/**
 * The board tab (FR-U-9).
 *
 * @param props - The session commands, the snapshot channels and the error
 *   reporter.
 * @returns The channel list and the view that is open.
 */
export function BoardPanel(props: BoardPanelProps) {
  const messages = useMessages();
  const actions = props.actions ?? null;
  const board = useBoard(actions, props.channels, props.onError);
  return (
    <div className="flex flex-col gap-2">
      <h3 className="font-medium">{messages.board.title}</h3>
      {actions === null ? (
        <p className="text-xs text-muted-foreground">
          {messages.board.unavailable}
        </p>
      ) : null}
      <ChannelList
        channels={board.channels}
        channel={board.channel}
        onOpen={(name) => void board.openChannel(name)}
      />
      <SearchForm
        query={board.query}
        onChange={board.setQuery}
        onSubmit={() => void board.runSearch()}
      />
      {board.error ? (
        <p role="alert" className="text-xs text-destructive">
          {board.error}
        </p>
      ) : null}
      {board.searchOpen ? (
        <SearchResults
          page={board.results}
          bodies={board.bodies}
          onLoad={(id) => void board.loadBody(id)}
          onMore={() => void board.loadMoreResults()}
        />
      ) : null}
      {board.thread === null ? null : (
        <ThreadDetail
          thread={board.thread}
          bodies={board.bodies}
          busy={board.busy}
          onLoad={(id) => void board.loadBody(id)}
          onBack={() => board.openChannel(board.thread?.channel ?? "")}
          onMore={() => void board.loadMorePosts()}
          onReply={(text) => void board.postReply(text)}
        />
      )}
      {board.thread !== null ||
      board.searchOpen ||
      board.channel === null ? null : (
        <>
          <ThreadList
            channel={board.channel}
            page={board.threads}
            onOpen={(id) => void board.openThread(id)}
            onMore={() => void board.loadMoreThreads()}
          />
          <NewThread
            channel={board.channel}
            busy={board.busy}
            onPost={(text) => void board.postThread(text)}
          />
        </>
      )}
    </div>
  );
}
