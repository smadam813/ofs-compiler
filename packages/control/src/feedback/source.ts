/** `author` is null for a deleted account and ends in `[bot]` for a bot. `createdAt` is ISO 8601 in UTC, as GitHub gives it. `seen`: the viewer reacted with 👀. */
export interface PrComment { id: number; author: string | null; body: string; url: string; createdAt: string; seen: boolean }
/** Comments are oldest first. */
export interface PrThread { resolved: boolean; path: string; line: number | null; comments: PrComment[] }
/** `reviews`, `comments` and each thread's `comments` are oldest first, as GitHub lists them. */
export interface PullRequest {
  repository: string; number: number; title: string; url: string; branch: string; headCommit: string; base: string;
  labels: string[]; reviews: PrComment[]; threads: PrThread[]; comments: PrComment[];
}

/** Where pull requests come from. An interface, so that a version that receives webhooks can replace polling. */
export interface PullRequestSource {
  /** The login the token belongs to. */
  viewer(): Promise<string>;
  /** Every open pull request from the repository itself that has one of the labels. Drafted reviews and comments are left out. */
  list(repository: string, labels: string[]): Promise<PullRequest[]>;
  comment(repository: string, pullRequest: number, body: string): Promise<void>;
}
