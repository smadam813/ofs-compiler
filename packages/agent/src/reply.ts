#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { text as readAll } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { FACTORY_NAME_VARIABLE, GitHubError, gitHubApi, ITEM_ID, readMarker, withMarker, type GitHubApi, type ReplyKind } from "@ofsc/shared";

export interface ReplyIO { out(s: string): void; err(s: string): void }

const USAGE = `Usage:
  ofs-reply <owner>/<name>#<number> <item> answer     the text comes from standard input
  ofs-reply <owner>/<name>#<number> <item> question   the text comes from standard input
  ofs-reply <owner>/<name>#<number> <item> nothing    reacts with 👀
An item is thread-<id>, review-<id> or comment-<id>.
`;

// The names go into a request's path, so neither may be `.` or `..`.
const PULL_REQUEST = /^((?!\.{1,2}\/)[\w.-]+\/(?!\.{1,2}#)[\w.-]+)#([1-9][0-9]*)$/;
const PAGE = 100;
const VIEWER = `query { viewer { __typename login } }`;
const REACT = `mutation($id: ID!) { addReaction(input: { subjectId: $id, content: EYES }) { clientMutationId } }`;
const NOTHING = "Nothing to change.";

/** `name` is the id the marker holds, and `id` is GitHub's number in it. */
interface Item { name: string; sort: "thread" | "review" | "comment"; id: string }
interface RawComment { user: { login: string } | null; body: string | null }

/** One pull request, as the account of the token sees it. */
class Replies {
  constructor(private readonly api: GitHubApi, private readonly repository: string, private readonly pullRequest: string, private readonly factory: string) {}

  /** Posts the text with its marker. False, and nothing is posted, when the item already has a reply of this kind. */
  async post(item: Item, kind: ReplyKind, text: string): Promise<boolean> {
    if (await this.has(item, kind)) return false;
    const body = withMarker(text, { type: "reply", factory: this.factory, item: item.name, kind });
    await this.api.rest("POST", await this.replyPath(item), { body });
    return true;
  }

  /** Reacts with 👀, which changes nothing when it is there already. False when GitHub does not let the token react. */
  async react(item: Item): Promise<boolean> {
    const { node_id: id } = await this.api.rest("GET", this.itemPath(item)) as { node_id: string };
    try {
      await this.api.graphql(REACT, { id });
      return true;
    } catch (e) {
      if (e instanceof GitHubError && e.status === 403) return false;
      throw e;
    }
  }

  /** Where the item's replies are listed, and where one to a review or a conversation comment is posted. */
  private listPath(item: Item): string {
    return `/repos/${this.repository}/${item.sort === "thread" ? "pulls" : "issues"}/${this.pullRequest}/comments`;
  }

  private itemPath(item: Item): string {
    switch (item.sort) {
      case "thread": return `/repos/${this.repository}/pulls/comments/${item.id}`;
      case "review": return `/repos/${this.repository}/pulls/${this.pullRequest}/reviews/${item.id}`;
      case "comment": return `/repos/${this.repository}/issues/comments/${item.id}`;
    }
  }

  /** A thread item is named after the thread's newest comment, but GitHub takes replies to the first one only. */
  private async replyPath(item: Item): Promise<string> {
    if (item.sort !== "thread") return this.listPath(item);
    const comment = await this.api.rest("GET", this.itemPath(item)) as { in_reply_to_id?: number };
    return `${this.listPath(item)}/${comment.in_reply_to_id ?? item.id}/replies`;
  }

  /** Anyone can write a marker, so one counts only when the token's own account posted it. */
  private async has(item: Item, kind: ReplyKind): Promise<boolean> {
    const viewer = (await this.viewer()).toLowerCase();
    for (let page = 1; ; page++) {
      const comments = await this.api.rest("GET", `${this.listPath(item)}?per_page=${PAGE}&page=${page}`);
      if (!Array.isArray(comments)) throw new GitHubError(200, "GitHub did not answer with a list of comments");
      for (const c of comments as RawComment[]) {
        if (c.user?.login.toLowerCase() !== viewer) continue;
        const m = readMarker(c.body ?? "")?.marker;
        if (m?.type === "reply" && m.factory === this.factory && m.item === item.name && m.kind === kind) return true;
      }
      if (comments.length < PAGE) return false;
    }
  }

  /** The token's account, written as REST writes an author: a bot ends in `[bot]`. */
  private async viewer(): Promise<string> {
    const { viewer } = await this.api.graphql<{ viewer: { __typename: string; login: string } }>(VIEWER, {});
    return viewer.__typename === "Bot" && !viewer.login.endsWith("[bot]") ? `${viewer.login}[bot]` : viewer.login;
  }
}

/** Answers one feedback item, once. Resolves to the process exit code. */
export async function reply(
  argv: string[], env: Record<string, string | undefined>, stdin: () => Promise<string>, io: ReplyIO, api?: GitHubApi,
): Promise<number> {
  const usage = (problem: string): number => { io.err(`ofs-reply: ${problem}\n${USAGE}`); return 2; };
  const [pr, name, kind] = argv;
  if (pr === undefined || name === undefined || kind === undefined || argv.length !== 3) return usage("it takes three arguments");
  const where = PULL_REQUEST.exec(pr);
  if (!where) return usage("the pull request is not written <owner>/<name>#<number>");
  if (!ITEM_ID.test(name)) return usage("the item is not written as below");
  if (kind !== "answer" && kind !== "question" && kind !== "nothing") return usage("the last argument is not answer, question or nothing");

  const token = env.GITHUB_TOKEN;
  const factory = env[FACTORY_NAME_VARIABLE];
  if (!token || !factory) {
    io.err(`ofs-reply: missing environment: ${["GITHUB_TOKEN", FACTORY_NAME_VARIABLE].filter((n) => !env[n]).join(", ")}\n`);
    return 1;
  }
  const text = kind === "nothing" ? NOTHING : await stdin();
  if (text.trim() === "") return usage("there is no text on standard input");

  const [sort, id] = name.split("-") as [Item["sort"], string];
  const item: Item = { name, sort, id };
  const replies = new Replies(api ?? gitHubApi(token), where[1]!, where[2]!, factory);
  try {
    if (kind === "nothing" && await replies.react(item)) {
      io.out(`${name}: marked as seen.\n`);
      return 0;
    }
    // A token may be allowed to comment and not to react: then "nothing" is an answer that says so.
    const asks = kind === "question";
    const done = asks ? "asked" : "answered";
    const posted = await replies.post(item, asks ? "question" : "answer", text);
    io.out(posted ? `${name}: ${done}.\n` : `${name}: already ${done}, so nothing was posted.\n`);
    return 0;
  } catch (e) {
    if (!(e instanceof GitHubError)) throw e;
    io.err(`ofs-reply: ${e.message}\n`);
    return 1;
  }
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  process.exitCode = await reply(process.argv.slice(2), process.env, () => readAll(process.stdin), {
    out: (s) => void process.stdout.write(s),
    err: (s) => void process.stderr.write(s),
  });
}
