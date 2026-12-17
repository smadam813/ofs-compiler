import { withMarker, type FeedbackAutomation } from "@ofsc/shared";
import type { Engine } from "../engine/engine.js";
import type { Task, TaskSource, TaskStatus } from "../records.js";
import type { Store } from "../store/store.js";
import { findItems, includes, same, type FeedbackItem } from "./items.js";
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
    for (const t of counted) {
      if (t.source.reported === t.queuedAt || !(t.status === "done" || STOPPED.includes(t.status))) continue;
      await this.attempt(`${a.name}, reporting task ${t.id}`, () => this.report(t, pr, found.items));
    }

    const open = found.items.filter((i) => i.state !== "answered").map((i) => i.id);
    if (open.every((id) => counted.some((t) => t.source.items.includes(id)))) return;
    const promptFor = (n: number): string => feedbackPrompt(a, pr, found, { n, max: maxRounds });
    const unfinished = counted.find((t) => !isOver(t));
    if (unfinished) {
      // Refused once the task has started: the new items then wait for the next task.
      await engine.replacePending(unfinished.id, promptFor(counted.length), open);
      return;
    }
    const round = counted.length + 1;
    await engine.submitFor({
      prompt: promptFor(round), stage: a.stage,
      source: { automation: a.name, repository: pr.repository, pullRequest: pr.number, items: open, released: false, reported: null },
      blocked: round > maxRounds ? `${pr.repository}#${pr.number} reached the limit of ${maxRounds} feedback tasks that start by themselves (OFS_MAX_FEEDBACK_ROUNDS)` : null,
    });
  }

  /** Posts what is due about a task that stopped or finished, and records that this was done. */
  private async report(t: FeedbackTask, pr: PullRequest, items: FeedbackItem[]): Promise<void> {
    const { engine, store, source, factory } = this.deps;
    const now = await store.getTask(t.id);
    // A person continued, cancelled or deleted it while the pull request was read.
    if (now?.status !== t.status || now.queuedAt !== t.queuedAt) return;
    const text = t.status === "done" ? missed(t, items) : stopNotice(t.id, t.status);
    // The marker keeps the notice from being read as feedback: it is posted with a person's account.
    if (text !== null) await source.comment(pr.repository, pr.number, withMarker(text, { type: "notice", factory }));
    await engine.setReported(t.id, t.queuedAt);
  }
}

/** Null when nothing was missed. While a question is open, the other items are held back on purpose. */
function missed(t: FeedbackTask, items: FeedbackItem[]): string | null {
  if (items.some((i) => i.state === "asked")) return null;
  const urls = items.filter((i) => i.state === "unanswered" && t.source.items.includes(i.id)).map((i) => i.url);
  return urls.length > 0 ? missedNotice(t.id, urls) : null;
}
