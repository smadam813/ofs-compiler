import { readMarker, type FeedbackAutomation, type FeedbackEvent, type Marker } from "@ofsc/shared";
import type { PrComment, PrThread, PullRequest } from "./source.js";

export interface FeedbackItem {
  id: string; state: "answered" | "asked" | "unanswered"; author: string; url: string;
  path: string | null; line: number | null; postedAt: string; body: string;
  context: { author: string; factory: boolean; postedAt: string; text: string }[];   // oldest first, markers removed
}

type ContextEntry = FeedbackItem["context"][number];
type Trusted = PrComment & { author: string };
type Reply = Extract<Marker, { type: "reply" }>;
/** The factory's name, and the account its token belongs to. */
type Self = { factory: string; viewer: string };

// GitHub ignores case in logins, labels and repository names.
export const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
export const includes = (list: string[], value: string): boolean => list.some((x) => same(x, value));

const isOneOf = (list: Trusted[], c: PrComment): c is Trusted => list.some((x) => x === c);

/** Whose comments count for an event on this pull request, or null when no trigger for the event applies to it. */
function trustedAuthors(pr: PullRequest, a: FeedbackAutomation, event: FeedbackEvent): string[] | null {
  const applies = a.triggers.filter((t) => t.event === event && includes(t.repositories, pr.repository) && pr.labels.some((l) => includes(t.labels, l)));
  return applies.length === 0 ? null : applies.flatMap((t) => t.authors);
}

const isViewer = (c: PrComment, who: Self): boolean => c.author !== null && same(c.author, who.viewer);

/** This factory's reply, with what it says. Null for a notice, for another factory's reply and for a marker by any other account. */
function replyOf(c: PrComment, who: Self): { marker: Reply; entry: ContextEntry } | null {
  const p = isViewer(c, who) ? readMarker(c.body) : null;
  if (p?.marker.type !== "reply" || p.marker.factory !== who.factory) return null;
  return { marker: p.marker, entry: { author: c.author!, factory: true, postedAt: c.postedAt, text: p.text } };
}

/** This factory's replies, wherever they are: a review is answered in the conversation, also when only reviews are followed. */
export function findReplies(pr: PullRequest, who: Self): { marker: Reply; entry: ContextEntry }[] {
  return [...pr.comments, ...pr.threads.flatMap((t) => t.comments)].flatMap((c) => replyOf(c, who) ?? []);
}

/**
 * The feedback in a pull request, answered or not. This is where trust is enforced: what anyone outside
 * a trigger's `authors` wrote is only counted in `leftOut`. The one exception is this factory's own
 * replies, which become context whether or not the viewer is listed. A comment that ends in a marker is
 * never feedback, also when a listed author's account posted it: the token may have been theirs before,
 * or is theirs in another factory.
 */
export function findItems(pr: PullRequest, a: FeedbackAutomation, who: Self): { items: FeedbackItem[]; leftOut: number } {
  const items: FeedbackItem[] = [];
  let leftOut = 0;

  /** The comments that people wrote whose feedback counts, and how many strangers wrote. What a factory posted is neither. */
  const sortOut = (comments: PrComment[], authors: string[]): { trusted: Trusted[]; strangers: number } => {
    const isListed = (c: PrComment): c is Trusted => c.author !== null && includes(authors, c.author);
    const isPosted = (c: PrComment): boolean => (isViewer(c, who) || isListed(c)) && readMarker(c.body) !== null;
    // Replying in a thread creates a review with no text.
    const written = comments.filter((c) => c.body.trim() !== "" && !isPosted(c));
    const trusted = written.filter(isListed);
    return { trusted, strangers: written.length - trusted.length };
  };

  const replies = findReplies(pr, who);
  const repliesTo = (id: string) => replies.filter((r) => r.marker.item === id);
  const add = (id: string, c: Trusted, thread: PrThread | null, context: ContextEntry[]): void => {
    const kinds = repliesTo(id).map((r) => r.marker.kind);
    items.push({
      id, state: c.seen || kinds.includes("answer") ? "answered" : kinds.includes("question") ? "asked" : "unanswered",
      author: c.author, url: c.url, path: thread?.path ?? null, line: thread?.line ?? null, postedAt: c.postedAt, body: c.body, context,
    });
  };
  const addEach = (prefix: "review" | "comment", comments: PrComment[], authors: string[]): void => {
    const { trusted, strangers } = sortOut(comments, authors);
    leftOut += strangers;
    for (const c of trusted) {
      const id = `${prefix}-${c.id}`;
      add(id, c, null, repliesTo(id).map((r) => r.entry));
    }
  };

  const reviewers = trustedAuthors(pr, a, "pull_request_review_submitted");
  if (reviewers) {
    addEach("review", pr.reviews, reviewers);
    for (const t of pr.threads) {
      if (t.resolved) continue;
      const { trusted, strangers } = sortOut(t.comments, reviewers);
      leftOut += strangers;
      const newest = trusted.at(-1);
      if (!newest) continue;
      const context = t.comments.flatMap((c): ContextEntry[] => {
        const reply = replyOf(c, who);
        if (reply) return [reply.entry];
        if (c === newest || !isOneOf(trusted, c)) return [];
        return [{ author: c.author, factory: false, postedAt: c.postedAt, text: c.body }];
      });
      add(`thread-${newest.id}`, newest, t, context);
    }
  }
  const commenters = trustedAuthors(pr, a, "pull_request_commented");
  if (commenters) addEach("comment", pr.comments, commenters);
  return { items, leftOut };
}
