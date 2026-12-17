import { describe, expect, test } from "vitest";
import type { GitHubApi } from "@ofsc/shared";
import { GitHubError } from "@ofsc/shared";
import { GitHubPullRequests } from "../src/feedback/github-source.js";

type Vars = Record<string, unknown>;
type Call = { query: string; vars: Vars };
/** A scripted GraphQL: each handler is picked by a word in the query, and sees the variables. */
function scripted(handlers: Record<string, (vars: Vars, n: number) => unknown>): { api: GitHubApi; calls: Call[]; rest: { method: string; path: string; body: unknown }[] } {
  const calls: Call[] = [];
  const rest: { method: string; path: string; body: unknown }[] = [];
  const counts: Record<string, number> = {};
  const api: GitHubApi = {
    async rest(method, path, body) { rest.push({ method, path, body }); return null; },
    async graphql<T>(query: string, vars: Vars) {
      calls.push({ query, vars });
      const key = Object.keys(handlers).find((k) => query.includes(`#${k}`));
      if (!key) throw new Error(`unscripted query ${query.slice(0, 60)}`);
      counts[key] = (counts[key] ?? 0) + 1;
      return handlers[key]!(vars, counts[key]!) as T;
    },
  };
  return { api, calls, rest };
}
const page = <T>(nodes: T[], next: string | null = null) => ({ pageInfo: { hasNextPage: next !== null, endCursor: next }, nodes });
const listing = (...prs: { number: number; labels?: string[]; cross?: boolean }[]) => ({
  repository: { pullRequests: page(prs.map((p) => ({ number: p.number, isCrossRepository: p.cross ?? false, labels: page((p.labels ?? ["factory"]).map((name) => ({ name }))) }))) },
});
const author = (login: string, typename = "User") => ({ __typename: typename, login });
const comment = (id: number, over: Record<string, unknown> = {}) => ({
  fullDatabaseId: String(id), author: author("alice"), body: `text ${id}`, url: `https://x/${id}`, publishedAt: "2026-01-02T03:04:05Z", state: "SUBMITTED", reactionGroups: [], ...over,
});
const header = (over: Record<string, unknown> = {}) => ({
  repository: { pullRequest: { title: "T", url: "https://x/pr", headRefName: "br", headRefOid: "abc", baseRefName: "main", state: "OPEN", isCrossRepository: false, labels: page([{ name: "factory" }]), ...over } },
});
const connection = (field: string, value: unknown) => ({ repository: { pullRequest: { [field]: value } } });
const baseHandlers = {
  viewer: () => ({ viewer: { __typename: "User", login: "me" } }),
  list: () => listing({ number: 3 }),
  header: () => header(),
  reviews: () => connection("reviews", page([])),
  comments: () => connection("comments", page([])),
  threads: () => connection("reviewThreads", page([])),
};
const source = (over: Record<string, (vars: Vars, n: number) => unknown> = {}) => {
  const s = scripted({ ...baseHandlers, ...over });
  return { ...s, source: new GitHubPullRequests(s.api) };
};

describe("viewer", () => {
  test("a failed ask is asked again", async () => {
    const { source: s } = source({ viewer: (_v, n) => { if (n === 1) throw new GitHubError(500, "boom"); return { viewer: { __typename: "User", login: "me" } }; } });
    await expect(s.viewer()).rejects.toBeInstanceOf(GitHubError);
    expect(await s.viewer()).toBe("me");
  });
  test("is asked for once and then remembered", async () => {
    const { source: s, calls } = source();
    expect(await s.viewer()).toBe("me");
    expect(await s.viewer()).toBe("me");
    expect(calls.filter((c) => c.query.includes("#viewer"))).toHaveLength(1);
  });
});

describe("which pull requests", () => {
  test("a fork, a pull request without the label, and an unrelated label are dropped; labels compare ignoring case", async () => {
    const { source: s, calls } = source({
      list: () => listing({ number: 1, cross: true }, { number: 2, labels: ["other"] }, { number: 3, labels: ["Factory"] }),
      header: (v) => { expect(v.number).toBe(3); return header(); },
    });
    const prs = await s.list("o/n", ["factory"]);
    expect(prs.map((p) => p.number)).toEqual([3]);
    expect(calls.filter((c) => c.query.includes("#header"))).toHaveLength(1);
  });
  test("reads the details", async () => {
    const { source: s } = source();
    expect(await s.list("o/n", ["factory"])).toEqual([{
      repository: "o/n", number: 3, title: "T", url: "https://x/pr", branch: "br", headCommit: "abc", base: "main",
      labels: ["factory"], reviews: [], threads: [], comments: [],
    }]);
  });
  test("a pull request closed while it was read is dropped", async () => {
    const { source: s } = source({ header: () => header({ state: "CLOSED" }) });
    expect(await s.list("o/n", ["factory"])).toEqual([]);
  });
  test("a repository that is not owner/name is refused", async () => {
    const { source: s } = source();
    await expect(s.list("nonsense", ["factory"])).rejects.toBeInstanceOf(GitHubError);
  });
});

describe("what is read", () => {
  test("drafts are dropped: a pending review and a pending thread comment", async () => {
    const { source: s } = source({
      reviews: () => connection("reviews", page([comment(1), comment(2, { state: "PENDING" })])),
      threads: () => connection("reviewThreads", page([{
        id: "T1", isResolved: false, path: "a.ts", line: 4, comments: page([comment(3), comment(4, { state: "PENDING" })]),
      }])),
    });
    const [pr] = await s.list("o/n", ["factory"]);
    expect(pr!.reviews.map((r) => r.id)).toEqual([1]);
    expect(pr!.threads[0]!.comments.map((c) => c.id)).toEqual([3]);
    expect(pr!.threads[0]).toMatchObject({ resolved: false, path: "a.ts", line: 4 });
  });
  test("a bot gets [bot] exactly once, a deleted account is null", async () => {
    const { source: s } = source({
      comments: () => connection("comments", page([
        comment(1, { author: author("foo", "Bot") }), comment(2, { author: author("bar[bot]", "Bot") }),
        comment(3, { author: null }), comment(4, { author: author("foo", "User") }),
      ])),
    });
    const [pr] = await s.list("o/n", ["factory"]);
    expect(pr!.comments.map((c) => c.author)).toEqual(["foo[bot]", "bar[bot]", null, "foo"]);
  });
  test("the viewer is written the way an author is", async () => {
    const { source: s } = source({ viewer: () => ({ viewer: { __typename: "Bot", login: "app" } }) });
    expect(await s.viewer()).toBe("app[bot]");
  });
  test("seen is true only for the EYES group the viewer reacted with", async () => {
    const { source: s } = source({
      comments: () => connection("comments", page([
        comment(1, { reactionGroups: [{ content: "EYES", viewerHasReacted: true }] }),
        comment(2, { reactionGroups: [{ content: "EYES", viewerHasReacted: false }] }),
        comment(3, { reactionGroups: [{ content: "THUMBS_UP", viewerHasReacted: true }] }),
        comment(4),
      ])),
    });
    const [pr] = await s.list("o/n", ["factory"]);
    expect(pr!.comments.map((c) => c.seen)).toEqual([true, false, false, false]);
  });
  test("ids and links come from the full database id and the url", async () => {
    const { source: s } = source({ comments: () => connection("comments", page([comment(12345678901)])) });
    const [pr] = await s.list("o/n", ["factory"]);
    expect(pr!.comments[0]).toEqual({ id: 12345678901, author: "alice", body: "text 12345678901", url: "https://x/12345678901", postedAt: "2026-01-02T03:04:05Z", seen: false });
  });
  test("the date is when others could read it: a review has its own field for that", async () => {
    const { source: s } = source({
      reviews: () => connection("reviews", page([comment(1, { submittedAt: "2026-01-03T00:00:00Z", publishedAt: undefined })])),
      comments: () => connection("comments", page([comment(2)])),
    });
    const [pr] = await s.list("o/n", ["factory"]);
    expect([pr!.reviews[0]!.postedAt, pr!.comments[0]!.postedAt]).toEqual(["2026-01-03T00:00:00Z", "2026-01-02T03:04:05Z"]);
  });
  test("each query asks for its date, and a comment without one is an error", async () => {
    const thread = { id: "T", isResolved: false, path: "a.ts", line: 1, comments: page([comment(1)], "c1") };
    const { source: s, calls } = source({ threads: () => connection("reviewThreads", page([thread])), threadComments: () => ({ node: { comments: page([comment(2)]) } }) });
    await s.list("o/n", ["factory"]);
    const query = (key: string): string => calls.find((c) => c.query.startsWith(`#${key}\n`))!.query;
    expect(query("reviews")).toContain("submittedAt");
    for (const key of ["comments", "threads", "threadComments"]) expect(query(key)).toContain("publishedAt");
    const { source: bad } = source({ comments: () => connection("comments", page([comment(7, { publishedAt: null })])) });
    await expect(bad.list("o/n", ["factory"])).rejects.toThrow("comment 7 no date");
  });
});

describe("paging", () => {
  const twoPages = (field: string, ids: [number[], number[]]) => (v: Vars) =>
    v.cursor === null ? connection(field, page(ids[0].map((i) => comment(i)), "C1")) : (expect(v.cursor).toBe("C1"), connection(field, page(ids[1].map((i) => comment(i)))));

  test("pull requests, reviews and conversation comments arrive from every page, in order", async () => {
    const { source: s } = source({
      list: (v, n) => {
        if (n === 1) { expect(v.cursor).toBeNull(); return { repository: { pullRequests: { ...page([{ number: 1, isCrossRepository: false, labels: page([{ name: "factory" }]) }], "P1") } } }; }
        expect(v.cursor).toBe("P1");
        return listing({ number: 2 });
      },
      header: (v) => header({ title: `pr ${String(v.number)}` }),
      reviews: twoPages("reviews", [[1, 2], [3]]),
      comments: twoPages("comments", [[4, 5], [6]]),
    });
    const prs = await s.list("o/n", ["factory"]);
    expect(prs.map((p) => p.number)).toEqual([1, 2]);
    for (const pr of prs) {
      expect(pr.reviews.map((r) => r.id)).toEqual([1, 2, 3]);
      expect(pr.comments.map((r) => r.id)).toEqual([4, 5, 6]);
    }
  });
  test("labels of a pull request, and of the listing, are paged", async () => {
    const { source: s } = source({
      list: () => ({ repository: { pullRequests: page([{ number: 3, isCrossRepository: false, labels: page([{ name: "a" }], "L1") }]) } }),
      labels: (v) => { expect(v.cursor).toBe("L1"); return connection("labels", page([{ name: "factory" }])); },
      header: () => header({ labels: page([{ name: "a" }], "L1") }),
    });
    const [pr] = await s.list("o/n", ["factory"]);
    expect(pr!.labels).toEqual(["a", "factory"]);
  });
  test("threads, and the comments inside one thread, arrive from every page, in order", async () => {
    const thread = (id: string, comments: ReturnType<typeof page>) => ({ id, isResolved: false, path: `${id}.ts`, line: null, comments });
    const { source: s } = source({
      threads: (v, n) => n === 1
        ? connection("reviewThreads", page([thread("T1", page([comment(1), comment(2)], "K1")), thread("T2", page([comment(5)]))], "C1"))
        : (expect(v.cursor).toBe("C1"), connection("reviewThreads", page([thread("T3", page([comment(6)]))]))),
      threadComments: (v) => {
        expect(v).toMatchObject({ id: "T1", cursor: "K1" });
        return { node: { comments: page([comment(3), comment(4)]) } };
      },
    });
    const [pr] = await s.list("o/n", ["factory"]);
    expect(pr!.threads.map((t) => t.path)).toEqual(["T1.ts", "T2.ts", "T3.ts"]);
    expect(pr!.threads[0]!.comments.map((c) => c.id)).toEqual([1, 2, 3, 4]);
    expect(pr!.threads[0]!.line).toBeNull();
  });
  test("a page that claims more but gives no cursor fails instead of looping", async () => {
    const { source: s } = source({ reviews: () => connection("reviews", { pageInfo: { hasNextPage: true, endCursor: null }, nodes: [comment(1)] }) });
    await expect(s.list("o/n", ["factory"])).rejects.toBeInstanceOf(GitHubError);
  });
  test("a page that repeats its cursor fails instead of looping", async () => {
    const { source: s } = source({ reviews: () => connection("reviews", page([comment(1)], "SAME")) });
    await expect(s.list("o/n", ["factory"])).rejects.toBeInstanceOf(GitHubError);
  });
});

describe("failure", () => {
  test("a failure on a late page rejects the whole call", async () => {
    const { source: s } = source({
      list: () => listing({ number: 1 }, { number: 2 }),
      comments: (v) => { if (v.number === 2) throw new GitHubError(500, "boom"); return connection("comments", page([])); },
    });
    await expect(s.list("o/n", ["factory"])).rejects.toMatchObject({ status: 500 });
  });
  test("a failure on the second page of a connection rejects the call", async () => {
    const { source: s } = source({
      reviews: (v) => { if (v.cursor !== null) throw new GitHubError(502, "boom"); return connection("reviews", page([comment(1)], "C1")); },
    });
    await expect(s.list("o/n", ["factory"])).rejects.toMatchObject({ status: 502 });
  });
  test("a pull request whose header is missing rejects the call", async () => {
    const { source: s } = source({ header: () => ({ repository: { pullRequest: null } }) });
    await expect(s.list("o/n", ["factory"])).rejects.toBeInstanceOf(GitHubError);
  });
  test("a header whose repository is missing rejects the call", async () => {
    const { source: s } = source({ header: () => ({ repository: null }) });
    await expect(s.list("o/n", ["factory"])).rejects.toBeInstanceOf(GitHubError);
  });
  test("a thread that is gone while its comments are read rejects the call", async () => {
    const { source: s } = source({
      threads: () => connection("reviewThreads", page([{ id: "T1", isResolved: false, path: "a.ts", line: 1, comments: page([comment(1)], "K1") }])),
      threadComments: () => ({ node: null }),
    });
    await expect(s.list("o/n", ["factory"])).rejects.toBeInstanceOf(GitHubError);
  });
  test("a comment without a usable id rejects the call", async () => {
    for (const fullDatabaseId of [null, "0", "abc", "9007199254740993"]) {
      const { source: s } = source({ comments: () => connection("comments", page([comment(1, { fullDatabaseId })])) });
      await expect(s.list("o/n", ["factory"])).rejects.toBeInstanceOf(GitHubError);
    }
  });
  test("null reactions mean no reactions", async () => {
    const { source: s } = source({ comments: () => connection("comments", page([comment(1, { reactionGroups: null })])) });
    const [pr] = await s.list("o/n", ["factory"]);
    expect(pr!.comments[0]!.seen).toBe(false);
  });
  test("a missing repository is a GitHubError", async () => {
    const { source: s } = source({ list: () => ({ repository: null }) });
    await expect(s.list("o/n", ["factory"])).rejects.toBeInstanceOf(GitHubError);
  });
});

describe("comment", () => {
  test("posts to the conversation of the pull request", async () => {
    const { source: s, rest } = source();
    await s.comment("o/n", 7, "hello");
    expect(rest).toEqual([{ method: "POST", path: "/repos/o/n/issues/7/comments", body: { body: "hello" } }]);
  });
});
