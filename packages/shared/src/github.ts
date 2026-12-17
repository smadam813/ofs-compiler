export type FetchFn = typeof fetch;

/** `status` is 0 when GitHub was not reached. The message never holds the token. */
export class GitHubError extends Error {
  constructor(readonly status: number, message: string) { super(message); this.name = "GitHubError"; }
}

export interface GitHubApi {
  rest(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown>;
  /** A non-empty `errors` is a GitHubError. Its status is 403 for the type FORBIDDEN. */
  graphql<T>(query: string, variables: Record<string, unknown>): Promise<T>;
}

/** The login of an account that GraphQL returned, as REST and people write it: a bot's ends in `[bot]`, once. */
export function accountLogin(account: { __typename: string; login: string }): string {
  return account.__typename === "Bot" && !account.login.endsWith("[bot]") ? `${account.login}[bot]` : account.login;
}

const BASE = "https://api.github.com";
const TIMEOUT_MS = 30_000;
const MAX_MESSAGE = 200;

/** One authenticated GitHub client. Every error it throws is a GitHubError, and none of them holds the token. */
export function gitHubApi(token: string, fetchFn: FetchFn = fetch): GitHubApi {
  /** Removes the token first and cuts afterwards, so that no cut can leave half of it. */
  const clean = (text: string): string => {
    const hidden = token === "" ? text : text.split(token).join("***");
    return hidden.length > MAX_MESSAGE ? `${hidden.slice(0, MAX_MESSAGE)}...` : hidden;
  };

  async function send(method: string, path: string, body: unknown): Promise<unknown> {
    let res: Response;
    let text: string;
    try {
      res = await fetchFn(`${BASE}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "ofs", ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      text = await res.text();
    } catch (e) {
      throw new GitHubError(0, `GitHub was not reached: ${clean(e instanceof Error ? e.message : String(e))}`);
    }
    let data: unknown = null;
    if (text.trim() !== "") {
      try { data = JSON.parse(text); } catch { throw new GitHubError(res.status, `GitHub answered ${res.status} with something that is not JSON: ${clean(text)}`); }
    }
    if (!res.ok) {
      const message = typeof data === "object" && data !== null && "message" in data ? String((data as { message: unknown }).message) : text;
      throw new GitHubError(res.status, `GitHub answered ${res.status}: ${clean(message)}`);
    }
    return data;
  }

  return {
    rest: (method, path, body) => send(method, path, body),
    async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
      const answer = await send("POST", "/graphql", { query, variables }) as { data?: T; errors?: { type?: string; message?: string }[] } | null;
      if (answer?.errors && answer.errors.length > 0) {
        const forbidden = answer.errors.some((e) => e.type === "FORBIDDEN");
        throw new GitHubError(forbidden ? 403 : 200, `GitHub refused the query: ${clean(answer.errors.map((e) => e.message ?? "").join("; "))}`);
      }
      if (answer?.data === undefined || answer.data === null) throw new GitHubError(200, "GitHub answered the query without data");
      return answer.data;
    },
  };
}
