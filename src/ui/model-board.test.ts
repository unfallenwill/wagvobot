import { describe, expect, it } from "vitest";
import {
  channelsOf,
  changedLimits,
  postOf,
  postsOf,
  raisedLimits,
  threadsOf,
  threadOf,
  type LimitsView,
  type ToolAnswer,
} from "./model.js";

/**
 * One tool answer.
 *
 * @param structured - What the server answered.
 * @returns The result.
 */
function answer(structured: Record<string, unknown>): ToolAnswer {
  return { structured, text: "", isError: false };
}

const LIMITS: LimitsView = {
  concurrency: 4,
  livingAgents: 6,
  depth: 1,
  turnTimeoutMs: 1_800_000,
  activeTimeMs: 120_000,
};

describe("the board readers", () => {
  it("reads channels and pages with safe defaults", () => {
    expect(
      channelsOf(
        answer({
          channels: [
            { name: "general", threadCount: 2, postCount: 3 },
            { name: 7, threadCount: "x" },
          ],
        }),
      ),
    ).toEqual([
      { name: "general", createdAt: "", threadCount: 2, postCount: 3 },
      { name: "", createdAt: "", threadCount: 0, postCount: 0 },
    ]);
    expect(channelsOf(answer({}))).toEqual([]);
  });

  it("reads a page of threads and a page of posts", () => {
    const threads = threadsOf(
      answer({
        threads: [
          {
            id: 1,
            channel: "general",
            author: "user",
            time: "t",
            preview: "p",
            replyCount: 2,
            lastPostAt: "l",
          },
        ],
        nextCursor: "n",
      }),
    );
    expect(threads.items[0].preview).toBe("p");
    expect(threads.nextCursor).toBe("n");

    const posts = postsOf(
      answer({
        posts: [
          {
            id: 2,
            channel: "general",
            thread: 1,
            author: "user",
            time: "t",
            preview: "q",
            mentions: ["/root", 3],
          },
        ],
      }),
    );
    expect(posts.items[0].mentions).toEqual(["/root"]);
    expect(posts.nextCursor).toBeUndefined();
  });

  it("reads a thread and a post, or nothing when absent", () => {
    const thread = threadOf(
      answer({
        thread: {
          id: 1,
          channel: "general",
          replyCount: 1,
          posts: [{ id: 2, preview: "p" }],
        },
      }),
    );
    expect(thread?.posts[0].id).toBe(2);
    expect(threadOf(answer({}))).toBeNull();

    const post = postOf(
      answer({ post: { id: 3, body: "full", mentions: [] } }),
    );
    expect(post?.body).toBe("full");
    expect(postOf(answer({}))).toBeNull();
  });

  it("keeps safe defaults for malformed entries", () => {
    expect(threadsOf(answer({ threads: [{ id: "x" }] })).items[0].id).toBe(0);
    expect(postOf(answer({ post: { id: 1, body: 5 } }))?.body).toBe("");
    const malformed = threadOf(
      answer({ thread: { id: "x", posts: [{ id: "y" }] } }),
    );
    expect(malformed?.id).toBe(0);
    expect(malformed?.posts[0].id).toBe(0);
  });
});

describe("the budget helpers", () => {
  it("doubles the exhausted limit", () => {
    expect(raisedLimits(LIMITS, "tokens")).toEqual({ maxTokens: 1 });
    expect(raisedLimits({ ...LIMITS, maxTokens: 50 }, "tokens")).toEqual({
      maxTokens: 100,
    });
    expect(raisedLimits({ ...LIMITS, maxCost: 2 }, "cost")).toEqual({
      maxCost: 4,
    });
    expect(raisedLimits(LIMITS, "cost")).toEqual({ maxCost: 1 });
    expect(raisedLimits(LIMITS, "active_time")).toEqual({
      activeTimeMs: 240_000,
    });
    expect(
      raisedLimits({ ...LIMITS, activeTimeMs: 1_000 }, "active_time"),
    ).toEqual({ activeTimeMs: 60_000 });
  });

  it("sends only the entries that changed", () => {
    expect(
      changedLimits(LIMITS, {
        concurrency: 4,
        depth: 2,
        maxTokens: 9,
      }),
    ).toEqual({ depth: 2, maxTokens: 9 });
    expect(changedLimits(LIMITS, {})).toEqual({});
  });
});
