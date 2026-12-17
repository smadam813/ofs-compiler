import { withMarker, type FeedbackAutomation, type ReplyKind } from "@ofsc/shared";
import type { Engine } from "../engine/engine.js";
import type { Task, TaskSource, TaskStatus } from "../records.js";
import type { Store } from "../store/store.js";
import { findItems, findReplies, includes, same, type FeedbackItem } from "./items.js";
import type { PullRequest, PullRequestSource } from "./source.js";
import { feedbackPrompt, missedNotice, stopNotice } from "./text.js";

export interface FeedbackPollerDeps {
  engine: Engine; store: Store; source: PullRequestSource;
  automations: FeedbackAutomation[]; factory: string; maxRounds: number; log: (line: string) => void;
}

type FeedbackTask = Task & { source: TaskSource };

const STOPPED: readonly TaskStatus[] = ["blocked", "failed", "interrupted"];
const isOver = (t: Task): boolean => t.status === "done" || t.status === "cancelled";
/** The values without those that differ from an earlier one only in case. */
const distinct = (values: string[]): string[] => values.filter((v, i) => values.findIndex((x) => same(x, v)) === i);

/** Compares the pull requests with the tasks, and creates, updates, cancels and reports tasks until they agree. */
export class FeedbackPoller {
  private pass: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(private readonly deps: FeedbackPollerDeps) {}

  /** One pass over every repository. Never rejects. A call made during a pass returns that pass. */
  check(): Promise<void> {
    this.pass ??= this.checkAll().finally(() => { this.pass = null; });
    return this.pass;
  }

  /** Checks at once, then waits the interval after each pass ends. Call once. */
  start(intervalMs: number): void {
    void this.check().then(() => {
      if (!this.stopped) this.timer = setTimeout(() => this.start(intervalMs), intervalMs);
    });
  }

  /** For good: a pass in progress ends at its next step. Resolves when no pass is running. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.pass;
  }

  private async checkAll(): Promise<void> {
    for (const a of this.deps.automations) {
      for (const repository of distinct(a.triggers.flatMap((t) => t.repositories))) {
        await this.attempt(`${a.name}, ${repository}`, () => this.checkRepository(a, repository));
      }
    }
  }

  /** Does nothing once the poller is stopped. A failure is logged and ends only this step; the next pass tries again. */
  private async attempt(what: string, step: () => Promise<void>): Promise<void> {
    if (this.stopped) return;
    try {
      await step();
    } catch (e) {
      this.deps.log(`${what}: ${(e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").trim()}`);
    }
  }

  private async checkRepository(a: FeedbackAutomation, repository: string): Promise<void> {
    const { engine, store, source } = this.deps;
    // Tasks first: the pull requests then show everything that a task seen here as finished has posted.
    const tasks = (await store.listTasks()).filter((t): t is FeedbackTask =>
      t.source !== null && !t.source.released && t.source.automation === a.name && same(t.source.repository, repository));
    const viewer = await source.viewer();
    const labels = distinct(a.triggers.filter((t) => includes(t.repositories, repository)).flatMap((t) => t.labels));
    const pulls = await source.list(repository, labels);

    for (const t of tasks) {
      if (pulls.some((pr) => pr.number === t.source.pullRequest)) continue;
      await this.attempt(`${a.name}, cancelling task ${t.id}`, () => engine.release(t.id));
    }
    for (const pr of pulls) {
      await this.attempt(`${a.name}, ${repository}#${pr.number}`, () =>
        this.checkPullRequest(a, pr, tasks.filter((t) => t.source.pullRequest === pr.number), viewer));
    }
  }

  /** `counted`: this pull request's tasks that were not released, as they were before it was read. */
  private async checkPullRequest(a: FeedbackAutomation, pr: PullRequest, counted: FeedbackTask[], viewer: string): Promise<void> {
    const { engine, factory, maxRounds } = this.deps;
    const found = findItems(pr, a, { factory, viewer });
    const open = found.items.filter((i) => i.state !== "answered").map((i) => i.id);
    const used = roundsUsed(counted, findReplies(pr, { factory, viewer }).map((r) => r.marker), maxRounds);
    const promptFor = (n: number): string => feedbackPrompt(a, pr, found, { n, max: maxRounds });

    // Comes before the reports, so that a task released here is not reported as stopped.
    const unfinished = counted.find((t) => !isOver(t));
    /** Whether a task that has not started holds every open item, or is created with them below. */
    let pending: boolean;
    if (!unfinished) pending = open.some((id) => !counted.some((t) => t.source.items.includes(id)));
    else if (open.length === 0) pending = await engine.releasePending(unfinished.id);
    else pending = await engine.replacePending(unfinished.id, promptFor(used), open);

    const asked = found.items.some((i) => i.state === "asked");
    for (const t of counted) {
      if (t.source.reported === t.queuedAt) continue;
      if (STOPPED.includes(t.status)) {
        await this.report(a, t, pr, stopNotice(t.id, t.status));
      } else if (t.status === "done" && !asked) {
        // While a question is open, the other items are held back on purpose: a later check looks at the task again.
        await this.report(a, t, pr, pending ? null : missed(t, found.items, counted));
      }
    }

    if (unfinished || !pending || this.stopped) return;
    const round = used + 1;
    await engine.submitFor({
      prompt: promptFor(round), stage: a.stage,
      source: { automation: a.name, repository: pr.repository, pullRequest: pr.number, items: open, released: false, reported: null },
      blocked: round > maxRounds ? `${pr.repository}#${pr.number} reached the limit of ${maxRounds} feedback rounds that start by themselves (OFS_MAX_FEEDBACK_ROUNDS)` : null,
    });
  }

  /** Posts the text, if there is one, about a task that stopped or finished, and records that this was dealt with. */
  private report(a: FeedbackAutomation, t: FeedbackTask, pr: PullRequest, text: string | null): Promise<void> {
    const { engine, store, source, factory } = this.deps;
    return this.attempt(`${a.name}, reporting task ${t.id}`, async () => {
      const now = await store.getTask(t.id);
      // A person continued, cancelled or deleted it while the pull request was read, or it was released just now.
      if (now?.status !== t.status || now.queuedAt !== t.queuedAt) return;
      // The marker keeps the notice from being read as feedback: it is posted with a person's account.
      if (text !== null) await source.comment(pr.repository, pr.number, withMarker(text, { type: "notice", factory }));
      await engine.setReported(t.id, t.queuedAt);
    });
  }
}

/**
 * How many rounds these tasks used. A finished one used none if one of its items has a question and it posted
 * no answer itself: it asked, or still waits for a person, and the next task starts only after a new comment. But what a
 * worker posts without the marker looks like a person's comment too, so no more than `max` of them are free.
 * An item that a later task includes was still open after this one, so an answer to it is the later one's.
 */
function roundsUsed(counted: FeedbackTask[], replies: { item: string; kind: ReplyKind }[], max: number): number {
  const onlyAsked = counted.filter((t) => {
    const isLater = (item: string): boolean => counted.some((later) => later.id > t.id && later.source.items.includes(item));
    const own = replies.filter((r) => t.source.items.includes(r.item));
    return t.status === "done" && own.some((r) => r.kind === "question") && !own.some((r) => r.kind === "answer" && !isLater(r.item));
  });
  return counted.length - Math.min(onlyAsked.length, max);
}

/** What a finished task left unanswered and no later one includes. Null when that is nothing. */
function missed(t: FeedbackTask, items: FeedbackItem[], counted: FeedbackTask[]): string | null {
  const isLeft = (id: string): boolean => t.source.items.includes(id) && !counted.some((later) => later.id > t.id && later.source.items.includes(id));
  const urls = items.filter((i) => i.state === "unanswered" && isLeft(i.id)).map((i) => i.url);
  return urls.length > 0 ? missedNotice(t.id, urls) : null;
}
