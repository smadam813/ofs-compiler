import { accountLogin, GitHubError, type GitHubApi } from "@ofsc/shared";
import type { PrComment, PrThread, PullRequest, PullRequestSource } from "./source.js";

interface Connection<N> { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: N[] }
interface Actor { __typename: string; login: string }
interface RawComment {
  fullDatabaseId: string | null; author: Actor | null; body: string; url: string; state?: string;   // a conversation comment has no state
  submittedAt?: string | null; publishedAt?: string | null;   // a review has the first, a comment the second
  reactionGroups: { content: string; viewerHasReacted: boolean }[] | null;
}
interface RawThread { id: string; isResolved: boolean; path: string; line: number | null; comments: Connection<RawComment> }
interface RawHeader {
  title: string; url: string; headRefName: string; headRefOid: string; baseRefName: string; state: string; isCrossRepository: boolean;
  labels: Connection<{ name: string }>;
}
type Variables = Record<string, unknown>;

const PAGE = 100;
const COMMENT = `fullDatabaseId author { __typename login } body url reactionGroups { content viewerHasReacted }`;
/** Reviews and review comments can be drafts; conversation comments cannot. */
const DRAFTABLE = `${COMMENT} state`;
const PAGE_INFO = `pageInfo { hasNextPage endCursor }`;
const ON_PULL_REQUEST = `query($owner: String!, $name: String!, $number: Int!, $cursor: String)`;

// The `#word` in each query names it, and makes a scripted test easy to write.
const VIEWER = `#viewer\nquery { viewer { __typename login } }`;
const LIST = `#list
query($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: ${PAGE}, after: $cursor) {
      ${PAGE_INFO} nodes { number isCrossRepository labels(first: ${PAGE}) { ${PAGE_INFO} nodes { name } } }
    }
  }
}`;
const HEADER = `#header
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      title url headRefName headRefOid baseRefName state isCrossRepository
      labels(first: ${PAGE}) { ${PAGE_INFO} nodes { name } }
    }
  }
}`;
const LABELS = `#labels
${ON_PULL_REQUEST} { repository(owner: $owner, name: $name) { pullRequest(number: $number) { labels(first: ${PAGE}, after: $cursor) { ${PAGE_INFO} nodes { name } } } } }`;
const REVIEWS = `#reviews
${ON_PULL_REQUEST} { repository(owner: $owner, name: $name) { pullRequest(number: $number) { reviews(first: ${PAGE}, after: $cursor) { ${PAGE_INFO} nodes { ${DRAFTABLE} submittedAt } } } } }`;
const COMMENTS = `#comments
${ON_PULL_REQUEST} { repository(owner: $owner, name: $name) { pullRequest(number: $number) { comments(first: ${PAGE}, after: $cursor) { ${PAGE_INFO} nodes { ${COMMENT} publishedAt } } } } }`;
const THREADS = `#threads
${ON_PULL_REQUEST} {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: ${PAGE}, after: $cursor) {
        ${PAGE_INFO}
        nodes { id isResolved path line comments(first: ${PAGE}) { ${PAGE_INFO} nodes { ${DRAFTABLE} publishedAt } } }
      }
    }
  }
}`;
const THREAD_COMMENTS = `#threadComments
query($id: ID!, $cursor: String) { node(id: $id) { ... on PullRequestReviewThread { comments(first: ${PAGE}, after: $cursor) { ${PAGE_INFO} nodes { ${DRAFTABLE} publishedAt } } } } }`;

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** Every node of a connection, following its cursor. A page that claims more without a new cursor is an error, never a loop. */
async function drain<N>(first: Connection<N>, more: (cursor: string) => Promise<Connection<N>>): Promise<N[]> {
  const nodes = [...first.nodes];
  const used = new Set<string>();
  for (let page = first; page.pageInfo.hasNextPage;) {
    const cursor = page.pageInfo.endCursor;
    if (cursor === null || used.has(cursor)) throw new GitHubError(0, "GitHub says there is more, but gave no new place to continue from");
    used.add(cursor);
    page = await more(cursor);
    nodes.push(...page.nodes);
  }
  return nodes;
}

/** Pull requests read through GitHub's GraphQL API. Any failure rejects the call: a list is complete or it is not returned. */
export class GitHubPullRequests implements PullRequestSource {
  private who: Promise<string> | null = null;

  constructor(private readonly api: GitHubApi) {}

  viewer(): Promise<string> {
    // A failure is not remembered, so a later call asks again.
    this.who ??= this.api.graphql<{ viewer: Actor }>(VIEWER, {}).then((d) => accountLogin(d.viewer));
    this.who.catch(() => { this.who = null; });
    return this.who;
  }

  async list(repository: string, labels: string[]): Promise<PullRequest[]> {
    const where = this.where(repository);
    const open = await drain(await this.listPage(where, null), (cursor) => this.listPage(where, cursor));
    const matching: number[] = [];
    for (const pr of open) {
      if (pr.isCrossRepository) continue;
      const names = await this.labelNames(where, pr.number, pr.labels);
      if (names.some((n) => labels.some((l) => same(l, n)))) matching.push(pr.number);
    }
    const found: PullRequest[] = [];
    for (const number of matching) {
      const pr = await this.read(repository, where, number);
      if (pr) found.push(pr);
    }
    return found;
  }

  async comment(repository: string, pullRequest: number, body: string): Promise<void> {
    this.where(repository);
    await this.api.rest("POST", `/repos/${repository}/issues/${pullRequest}/comments`, { body });
  }

  private where(repository: string): Variables {
    const [owner, name, ...rest] = repository.split("/");
    if (!owner || !name || rest.length > 0) throw new GitHubError(0, `${repository} is not written owner/name`);
    return { owner, name };
  }

  private async listPage(where: Variables, cursor: string | null) {
    const d = await this.api.graphql<{ repository: { pullRequests: Connection<{ number: number; isCrossRepository: boolean; labels: Connection<{ name: string }> }> } | null }>(LIST, { ...where, cursor });
    if (!d.repository) throw new GitHubError(404, `Repository ${String(where.owner)}/${String(where.name)} was not found`);
    return d.repository.pullRequests;
  }

  private async labelNames(where: Variables, number: number, first: Connection<{ name: string }>): Promise<string[]> {
    const nodes = await drain(first, async (cursor) => (await this.connection<{ labels: Connection<{ name: string }> }>(LABELS, where, number, cursor)).labels);
    return nodes.map((n) => n.name);
  }

  /** One connection of a pull request. A pull request that has gone is an error: the call has to fail, not return less. */
  private async connection<T>(query: string, where: Variables, number: number, cursor?: string | null): Promise<T> {
    const d = await this.api.graphql<{ repository: { pullRequest: T | null } | null }>(query, { ...where, number, ...(cursor === undefined ? {} : { cursor }) });
    if (!d.repository?.pullRequest) throw new GitHubError(404, `Pull request ${number} was not found while it was being read`);
    return d.repository.pullRequest;
  }

  private async read(repository: string, where: Variables, number: number): Promise<PullRequest | null> {
    const head = await this.connection<RawHeader>(HEADER, where, number);
    if (head.state !== "OPEN" || head.isCrossRepository) return null;
    const page = <K extends string>(query: string, key: K) => (cursor: string | null) =>
      this.connection<Record<K, Connection<RawComment>>>(query, where, number, cursor).then((p) => p[key]);
    const all = async (query: string, key: string): Promise<RawComment[]> => {
      const next = page(query, key);
      return drain(await next(null), next);
    };
    const nextThreads = (cursor: string | null) => this.connection<{ reviewThreads: Connection<RawThread> }>(THREADS, where, number, cursor).then((p) => p.reviewThreads);
    const [reviews, comments, threads, labels] = [
      await all(REVIEWS, "reviews"),
      await all(COMMENTS, "comments"),
      await drain(await nextThreads(null), nextThreads),
      await this.labelNames(where, number, head.labels),
    ];
    return {
      repository, number, title: head.title, url: head.url, branch: head.headRefName, headCommit: head.headRefOid, base: head.baseRefName, labels,
      reviews: reviews.filter(submitted).map(toComment),
      threads: await Promise.all(threads.map((t) => this.toThread(t))),
      comments: comments.filter(submitted).map(toComment),
    };
  }

  private async toThread(t: RawThread): Promise<PrThread> {
    const raw = await drain(t.comments, async (cursor) => {
      const d = await this.api.graphql<{ node: { comments: Connection<RawComment> } | null }>(THREAD_COMMENTS, { id: t.id, cursor });
      if (!d.node) throw new GitHubError(404, "A review thread was not found while it was being read");
      return d.node.comments;
    });
    return { resolved: t.isResolved, path: t.path, line: t.line, comments: raw.filter(submitted).map(toComment) };
  }
}

/** A draft is visible to its author's token only, and is not feedback yet. */
const submitted = (c: RawComment): boolean => c.state !== "PENDING";

function toComment(c: RawComment): PrComment {
  const id = Number(c.fullDatabaseId);
  if (c.fullDatabaseId === null || !Number.isSafeInteger(id) || id <= 0) throw new GitHubError(200, `GitHub gave a comment the id ${String(c.fullDatabaseId)}`);
  // For a drafted review, `createdAt` (and the review's own `publishedAt`) is when the draft was started.
  const postedAt = c.submittedAt ?? c.publishedAt;
  if (!postedAt) throw new GitHubError(200, `GitHub gave comment ${id} no date`);
  return { id, author: c.author === null ? null : accountLogin(c.author), body: c.body, url: c.url, postedAt,
    seen: (c.reactionGroups ?? []).some((g) => g.content === "EYES" && g.viewerHasReacted) };
}
