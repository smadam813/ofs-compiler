import { describe, expect, test } from "vitest";
import { accountLogin, GitHubError, gitHubApi, type FetchFn } from "../src/github.js";

const TOKEN = "ghp_secretsecret123";
const reply = (status: number, body: string | null): FetchFn => async () => new Response(body, { status });
const failure = async (p: Promise<unknown>): Promise<GitHubError> => {
  const e = await p.then(() => null, (x: unknown) => x);
  expect(e).toBeInstanceOf(GitHubError);
  return e as GitHubError;
};

describe("a request", () => {
  test("sends the token, the method and the body, and returns the parsed answer", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const fetchFn: FetchFn = async (url, init) => { seen.push({ url: String(url), init: init! }); return new Response('{"ok":1}', { status: 201 }); };
    expect(await gitHubApi(TOKEN, fetchFn).rest("POST", "/repos/o/n/issues/1/comments", { body: "hi" })).toEqual({ ok: 1 });
    expect(seen[0]!.url).toBe("https://api.github.com/repos/o/n/issues/1/comments");
    expect(seen[0]!.init.method).toBe("POST");
    expect(seen[0]!.init.body).toBe('{"body":"hi"}');
    expect((seen[0]!.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
  });
  test("an empty answer is null", async () => {
    expect(await gitHubApi(TOKEN, reply(204, null)).rest("GET", "/x")).toBeNull();
  });
  test("graphql returns data and sends the query and variables", async () => {
    let sent = "";
    const fetchFn: FetchFn = async (_u, init) => { sent = String(init!.body); return new Response('{"data":{"a":1}}'); };
    expect(await gitHubApi(TOKEN, fetchFn).graphql<{ a: number }>("query Q", { v: 1 })).toEqual({ a: 1 });
    expect(JSON.parse(sent)).toEqual({ query: "query Q", variables: { v: 1 } });
  });
});

describe("a failure", () => {
  test("a 401 that quotes the token does not put it in the message", async () => {
    const e = await failure(gitHubApi(TOKEN, reply(401, `{"message":"Bad credentials ${TOKEN}"}`)).rest("GET", "/x"));
    expect(e.status).toBe(401);
    expect(e.message).not.toContain(TOKEN);
  });
  test("the token is removed before the text is cut, so no part of it is left", async () => {
    const e = await failure(gitHubApi(TOKEN, reply(401, `${"a".repeat(190)}${TOKEN}`)).rest("GET", "/x"));
    expect(e.message).not.toContain(TOKEN.slice(0, 8));
  });
  test("an error thrown by fetch has status 0 and does not hold the token", async () => {
    const fetchFn: FetchFn = async () => { throw new Error(`connect failed for ${TOKEN}`); };
    const e = await failure(gitHubApi(TOKEN, fetchFn).rest("GET", "/x"));
    expect(e.status).toBe(0);
    expect(e.message).not.toContain(TOKEN);
  });
  test.each([403, 500])("a %i has that status", async (status) => {
    expect((await failure(gitHubApi(TOKEN, reply(status, '{"message":"no"}')).rest("GET", "/x"))).status).toBe(status);
  });
  test("a body that is not JSON has the status of the response", async () => {
    expect((await failure(gitHubApi(TOKEN, reply(502, "<html>bad gateway</html>")).rest("GET", "/x"))).status).toBe(502);
    expect((await failure(gitHubApi(TOKEN, reply(200, "<html>")).rest("GET", "/x"))).status).toBe(200);
  });
  test("graphql errors are a GitHubError, FORBIDDEN is 403, and the token is redacted", async () => {
    const other = await failure(gitHubApi(TOKEN, reply(200, `{"errors":[{"message":"boom ${TOKEN}"}]}`)).graphql("q", {}));
    expect(other.status).toBe(200);
    expect(other.message).toContain("boom");
    expect(other.message).not.toContain(TOKEN);
    expect((await failure(gitHubApi(TOKEN, reply(200, '{"errors":[{"type":"FORBIDDEN","message":"no"}]}')).graphql("q", {}))).status).toBe(403);
  });
  test("graphql with an empty errors list and data is fine, with no data it fails", async () => {
    expect(await gitHubApi(TOKEN, reply(200, '{"errors":[],"data":{"a":1}}')).graphql("q", {})).toEqual({ a: 1 });
    await failure(gitHubApi(TOKEN, reply(200, "{}")).graphql("q", {}));
  });
});

test.each([
  ["User", "foo", "foo"],
  ["Bot", "foo", "foo[bot]"],
  ["Bot", "foo[bot]", "foo[bot]"],
])("the login of a %s that GraphQL calls %s is %s", (__typename, login, expected) => {
  expect(accountLogin({ __typename, login })).toBe(expected);
});
