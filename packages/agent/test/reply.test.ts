import { describe, expect, test } from "vitest";
import { GitHubError, gitHubApi, readMarker, withMarker, type FetchFn, type GitHubApi } from "@ofsc/shared";
import { reply } from "../src/reply.js";

const TOKEN = "ghp_secretsecret123";
const ENV = { GITHUB_TOKEN: TOKEN, OFS_FACTORY: "my factory" };
const PR = "o/n#7";
const FORBIDDEN = new GitHubError(403, "GitHub refused the query: Resource not accessible by personal access token");

interface Comment { user: { login: string } | null; body: string | null }
interface Script { viewer?: { __typename: string; login: string }; gets?: Record<string, unknown>; lists?: Record<string, Comment[]>; react?: Error; post?: Error }

const marked = (item: string, kind: "answer" | "question", over: { login?: string; factory?: string } = {}): Comment =>
  ({ user: { login: over.login ?? "me" }, body: withMarker("done", { type: "reply", factory: over.factory ?? "my factory", item, kind }) });
const REVIEW_COMMENTS = "/repos/o/n/pulls/7/comments";
const CONVERSATION = "/repos/o/n/issues/7/comments";
const API = "https://api.github.com";
/** Where a review comment and a conversation comment say they belong. A review says it by being found under its pull request. */
const inThread = (pr = 7) => ({ pull_request_url: `${API}/repos/o/n/pulls/${pr}` });
const inConversation = (pr = 7) => ({ issue_url: `${API}/repos/o/n/issues/${pr}` });

/** A scripted GitHub: `lists` are served in pages, `gets` as they are, and anything else is a 404. */
function github(s: Script = {}) {
  const posts: { path: string; body: string }[] = [];
  const reactions: unknown[] = [];
  const read: string[] = [];
  let calls = 0;
  const gets: Record<string, unknown> = {
    "/repos/o/n/pulls/comments/5": { node_id: "THREAD", in_reply_to_id: 3, ...inThread() },
    "/repos/o/n/pulls/7/reviews/5": { node_id: "REVIEW" },
    "/repos/o/n/issues/comments/5": { node_id: "COMMENT", ...inConversation() },
    ...s.gets,
  };
  const api: GitHubApi = {
    async rest(method, path, body) {
      calls++;
      if (method === "POST") {
        if (s.post) throw s.post;
        posts.push({ path, body: (body as { body: string }).body });
        return {};
      }
      const url = new URL(path, "https://x");
      const size = Number(url.searchParams.get("per_page"));
      if (url.pathname === REVIEW_COMMENTS || url.pathname === CONVERSATION) {
        const page = Number(url.searchParams.get("page"));
        return (s.lists?.[url.pathname] ?? []).slice((page - 1) * size, page * size);
      }
      read.push(path);
      if (path in gets) return gets[path];
      throw new GitHubError(404, "GitHub answered 404: Not Found");
    },
    async graphql<T>(query: string, variables: Record<string, unknown>) {
      calls++;
      if (query.includes("viewer")) return { viewer: s.viewer ?? { __typename: "User", login: "me" } } as T;
      if (!query.includes("addReaction") || !query.includes("EYES")) throw new Error(`unscripted query ${query}`);
      if (s.react) throw s.react;
      reactions.push(variables);
      return {} as T;
    },
  };
  return { api, posts, reactions, read, calls: () => calls };
}

async function run(argv: string[], o: { text?: string; env?: Record<string, string | undefined>; api?: GitHubApi } = {}) {
  let out = "", err = "";
  const code = await reply(argv, o.env ?? ENV, async () => o.text ?? "Fixed.", { out: (s) => { out += s; }, err: (s) => { err += s; } }, o.api ?? github().api);
  expect(out + err).not.toContain(TOKEN);
  return { code, out, err };
}

describe("where an answer goes", () => {
  test("a reply in a thread goes to the thread's first comment, with a marker naming the item", async () => {
    const gh = github();
    expect((await run([PR, "thread-5", "answer"], { api: gh.api })).code).toBe(0);
    expect(gh.posts).toEqual([{ path: "/repos/o/n/pulls/7/comments/3/replies", body: expect.any(String) }]);
    expect(readMarker(gh.posts[0]!.body)).toEqual({ text: "Fixed.", marker: { type: "reply", factory: "my factory", item: "thread-5", kind: "answer" } });
  });
  test("a comment that is the thread's first gets the reply itself", async () => {
    const gh = github({ gets: { "/repos/o/n/pulls/comments/5": { node_id: "THREAD", ...inThread() } } });
    await run([PR, "thread-5", "question"], { api: gh.api });
    expect(gh.posts.map((p) => p.path)).toEqual(["/repos/o/n/pulls/7/comments/5/replies"]);
    expect(readMarker(gh.posts[0]!.body)!.marker).toMatchObject({ item: "thread-5", kind: "question" });
  });
  test.each(["review-5", "comment-5"])("%s is answered in the conversation", async (item) => {
    const gh = github();
    expect((await run([PR, item, "answer"], { api: gh.api })).code).toBe(0);
    expect(gh.posts.map((p) => p.path)).toEqual([CONVERSATION]);
    expect(readMarker(gh.posts[0]!.body)!.marker).toMatchObject({ item });
  });
});

describe("the text", () => {
  test("arrives unchanged", async () => {
    const gh = github();
    const text = "Use `a $HOME \"b\" 'c'`.\n\n```sh\necho $(x) \\n\n```\r\n  last";
    await run([PR, "comment-5", "answer"], { text, api: gh.api });
    expect(gh.posts[0]!.body.startsWith(`${text}\n\n<!-- `)).toBe(true);
  });
  test("a marker typed in it does not replace the command's own", async () => {
    const gh = github();
    const text = withMarker("x", { type: "reply", factory: "other", item: "comment-9", kind: "question" });
    await run([PR, "comment-5", "answer"], { text, api: gh.api });
    expect(readMarker(gh.posts[0]!.body)).toEqual({ text, marker: { type: "reply", factory: "my factory", item: "comment-5", kind: "answer" } });
  });
});

describe("an item that has the reply already", () => {
  const filler = Array.from({ length: 100 }, () => ({ user: null, body: null }));
  test.each([["thread-5", REVIEW_COMMENTS], ["review-5", CONVERSATION], ["comment-5", CONVERSATION]])("%s: nothing is posted, also when the reply is on the second page", async (item, where) => {
    const gh = github({ lists: { [where]: [...filler, marked(item, "answer")] } });
    const r = await run([PR, item, "answer"], { api: gh.api });
    expect(r.code).toBe(0);
    expect(r.out).toContain("already answered");
    expect(gh.posts).toEqual([]);
  });
  test("a question is not asked twice", async () => {
    const gh = github({ lists: { [CONVERSATION]: [marked("review-5", "question")] } });
    const r = await run([PR, "review-5", "question"], { api: gh.api });
    expect(r.code).toBe(0);
    expect(r.out).toContain("already asked");
    expect(gh.posts).toEqual([]);
  });
  test.each([
    ["the viewer's login in another case", { __typename: "User", login: "ME" }, "me"],
    ["a bot, whose login GraphQL may give without its ending", { __typename: "Bot", login: "foo" }, "foo[bot]"],
    ["a bot, whose login has its ending", { __typename: "Bot", login: "foo[bot]" }, "foo[bot]"],
  ])("%s is the same account", async (_n, viewer, login) => {
    const gh = github({ viewer, lists: { [CONVERSATION]: [marked("comment-5", "answer", { login })] } });
    await run([PR, "comment-5", "answer"], { api: gh.api });
    expect(gh.posts).toEqual([]);
  });
  test.each([
    ["by another account", marked("comment-5", "answer", { login: "eve" })],
    ["of the other kind", marked("comment-5", "question")],
    ["for another item", marked("comment-55", "answer")],
    ["by another factory", marked("comment-5", "answer", { factory: "other" })],
  ])("a reply %s does not count", async (_n, existing) => {
    const gh = github({ lists: { [CONVERSATION]: [existing] } });
    expect((await run([PR, "comment-5", "answer"], { api: gh.api })).code).toBe(0);
    expect(gh.posts).toHaveLength(1);
  });
  test("a user named like the bot is another account", async () => {
    const gh = github({ viewer: { __typename: "Bot", login: "foo" }, lists: { [CONVERSATION]: [marked("comment-5", "answer", { login: "foo" })] } });
    await run([PR, "comment-5", "answer"], { api: gh.api });
    expect(gh.posts).toHaveLength(1);
  });
});

describe("nothing", () => {
  test.each([["thread-5", "THREAD"], ["review-5", "REVIEW"], ["comment-5", "COMMENT"]])("%s gets a reaction and no reply", async (item, id) => {
    const gh = github();
    expect((await run([PR, item, "nothing"], { api: gh.api })).code).toBe(0);
    expect(gh.reactions).toEqual([{ id }]);
    expect(gh.posts).toEqual([]);
  });
  test("a token that may not react answers instead, in the item's own place", async () => {
    const gh = github({ react: FORBIDDEN });
    expect((await run([PR, "thread-5", "nothing"], { api: gh.api })).code).toBe(0);
    expect(gh.posts.map((p) => p.path)).toEqual(["/repos/o/n/pulls/7/comments/3/replies"]);
    expect(readMarker(gh.posts[0]!.body)).toEqual({ text: "Nothing to change.", marker: { type: "reply", factory: "my factory", item: "thread-5", kind: "answer" } });
  });
  test("that answer is not posted twice", async () => {
    const gh = github({ react: FORBIDDEN, lists: { [CONVERSATION]: [marked("comment-5", "answer")] } });
    expect((await run([PR, "comment-5", "nothing"], { api: gh.api })).code).toBe(0);
    expect(gh.posts).toEqual([]);
  });
  test("any other failure to react is a failure", async () => {
    const gh = github({ react: new GitHubError(502, "GitHub answered 502: bad gateway") });
    const r = await run([PR, "comment-5", "nothing"], { api: gh.api });
    expect(r.code).toBe(1);
    expect(r.err).toContain("502");
    expect(gh.posts).toEqual([]);
  });
  test("standard input is not read", async () => {
    const code = await reply([PR, "comment-5", "nothing"], ENV, () => Promise.reject(new Error("read")), { out: () => {}, err: () => {} }, github().api);
    expect(code).toBe(0);
  });
});

describe("an item that is not on the pull request", () => {
  const KINDS = ["answer", "question", "nothing"];
  const each = (items: string[]) => items.flatMap((item) => KINDS.map((kind): [string, string] => [item, kind]));
  async function refused(item: string, kind: string, s: Script = {}) {
    const gh = github(s);
    const r = await run([PR, item, kind], { api: gh.api });
    expect(r).toMatchObject({ code: 1, out: "" });
    expect(r.err).toContain(`${item} is not on ${PR}`);
    expect(gh.posts).toEqual([]);
    expect(gh.reactions).toEqual([]);
  }
  test.each(each(["thread-6", "review-6", "comment-6"]))("%s, which does not exist: %s posts nothing", async (item, kind) => {
    await refused(item, kind);
  });
  // 77 ends like 7.
  test.each(each(["thread-8", "thread-9", "comment-8", "comment-9"]))("%s, which is on another one: %s posts nothing", async (item, kind) => {
    await refused(item, kind, { gets: {
      "/repos/o/n/pulls/comments/8": { node_id: "X", ...inThread(77) }, "/repos/o/n/pulls/comments/9": { node_id: "X", ...inThread(1) },
      "/repos/o/n/issues/comments/8": { node_id: "X", ...inConversation(77) }, "/repos/o/n/issues/comments/9": { node_id: "X", ...inConversation(1) },
    } });
  });
  test("a comment that does not say where it belongs is refused", async () => {
    await refused("thread-8", "answer", { gets: { "/repos/o/n/pulls/comments/8": { node_id: "X" } } });
  });
  test("GitHub failing is not taken for a missing item", async () => {
    const gh = github();
    const api: GitHubApi = { ...gh.api, rest: async () => { throw new GitHubError(502, "GitHub answered 502: bad gateway"); } };
    const r = await run([PR, "comment-5", "answer"], { api });
    expect(r.code).toBe(1);
    expect(r.err).toContain("502");
    expect(r.err).not.toContain("is not on");
  });
  test.each(each(["thread-5", "review-5", "comment-5"]))("%s is read only once for %s", async (item, kind) => {
    const gh = github({ react: FORBIDDEN });
    expect((await run([PR, item, kind], { api: gh.api })).code).toBe(0);
    expect(gh.read).toHaveLength(1);
  });
});

describe("wrong use exits 2 and calls nothing", () => {
  test.each<[string, string[], string?]>([
    ["no arguments", []],
    ["too many arguments", [PR, "thread-5", "answer", "text"]],
    ["an unknown kind", [PR, "thread-5", "resolve"]],
    ["an item with no number", [PR, "thread", "answer"]],
    ["an item of an unknown sort", [PR, "issue-5", "answer"]],
    ["a pull request with no number", ["o/n", "thread-5", "answer"]],
    ["a pull request with no owner", ["n#7", "thread-5", "answer"]],
    ["a pull request number 0", ["o/n#0", "thread-5", "answer"]],
    ["a name that would leave the path", ["o/..#7", "thread-5", "answer"]],
    ["an owner that would leave the path", ["../n#7", "thread-5", "answer"]],
    ["a name with a query", ["o/n?x#7", "thread-5", "answer"]],
    ["empty text", [PR, "thread-5", "answer"], ""],
    ["blank text", [PR, "thread-5", "question"], " \n\n"],
  ])("%s", async (_n, argv, text) => {
    const gh = github();
    const r = await run(argv, { text: text ?? "Fixed.", api: gh.api });
    expect(r.code).toBe(2);
    expect(r.err).toContain("ofs-reply <owner>/<name>#<number> <item> answer");
    expect(gh.calls()).toBe(0);
  });
});

describe("a failure exits 1", () => {
  test.each(["GITHUB_TOKEN", "OFS_FACTORY"])("%s is missing", async (name) => {
    const gh = github();
    const r = await run([PR, "thread-5", "answer"], { env: { ...ENV, [name]: undefined }, api: gh.api });
    expect(r.code).toBe(1);
    expect(r.err).toContain(name);
    expect(gh.calls()).toBe(0);
  });
  test("GitHub refuses the comment", async () => {
    const r = await run([PR, "thread-5", "answer"], { api: github({ post: new GitHubError(422, "GitHub answered 422: Validation Failed") }).api });
    expect(r.code).toBe(1);
    expect(r.err).toContain("422");
    expect(r.out).toBe("");
  });
  test("a list that is not one posts nothing, because the reply could be there", async () => {
    const gh = github();
    const api: GitHubApi = { ...gh.api, rest: async (m, p, b) => (p.startsWith(CONVERSATION) && m === "GET" ? { message: "?" } : gh.api.rest(m, p, b)) };
    expect((await run([PR, "comment-5", "answer"], { api })).code).toBe(1);
    expect(gh.posts).toEqual([]);
  });
  test("GitHub's answer quotes the token, and the output does not", async () => {
    const echo: FetchFn = async () => new Response(`{"message":"Bad credentials ${TOKEN}"}`, { status: 401 });
    const r = await run([PR, "thread-5", "answer"], { api: gitHubApi(TOKEN, echo) });
    expect(r.code).toBe(1);
    expect(r.err).toContain("Bad credentials ***");
  });
});
