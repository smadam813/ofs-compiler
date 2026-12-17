import { afterEach, describe, expect, test, vi } from "vitest";
import { readMarker, withMarker, type FeedbackAutomation, type FeedbackTrigger, type ReplyKind } from "@ofsc/shared";
import { FeedbackPoller } from "../src/feedback/poller.js";
import type { PullRequest } from "../src/feedback/source.js";
import { by, FakePullRequests, leaf, pull } from "./fakes.js";
import { engineEnv, hold, scope } from "./walker-env.js";

const BP = scope("foreman", "a", [leaf("a", "foreman", "end"), leaf("fix", "foreman", "end")]);
const trigger = (over: Partial<FeedbackTrigger> = {}): FeedbackTrigger =>
  ({ event: "pull_request_commented", repositories: ["o/n"], labels: ["factory"], authors: ["me"], ...over });
const automation = (...triggers: FeedbackTrigger[]): FeedbackAutomation => ({ name: "fb", stage: "fix", prompt: "Answer it.", triggers });
const boom = { fail: "error", message: "SECRET REASON" };

function env(over: { pulls?: PullRequest[]; automations?: FeedbackAutomation[]; maxRounds?: number } = {}) {
  const e = engineEnv(BP);
  const source = new FakePullRequests(over.pulls ?? [pull({ comments: [by("me", 1)] })]);
  const log: string[] = [];
  const poller = new FeedbackPoller({
    engine: e.engine, store: e.store, source, automations: over.automations ?? [automation(trigger())],
    factory: "f", maxRounds: over.maxRounds ?? 3, log: (line) => { log.push(line); },
  });
  const pr = source.pulls[0]!;
  return {
    ...e, source, poller, log, pr,
    /** One pass, and then everything it started. */
    async settle() { await poller.check(); await e.engine.idle(); },
    say: (id: number, author = "me") => { pr.comments.push(by(author, id)); },
    reply: (item: string, kind: ReplyKind = "answer") => {
      pr.comments.push(by("me", 500 + pr.comments.length, withMarker("A reply.", { type: "reply", factory: "f", item, kind })));
    },
    tasks: () => e.store.listTasks(),
    texts: () => source.posted.map((p) => readMarker(p.body)!.text),
  };
}
type Env = ReturnType<typeof env>;

/** A check that starts a task, whose turn is held open. */
async function held(e: Env) {
  const h = hold();
  e.channel.on("stage", "fix", h.reply);
  await e.poller.check();
  await h.begun;
  return h;
}
/** Occupies the only slot, so that later tasks stay queued. */
async function busy(e: Env) {
  const h = hold();
  e.channel.on("stage", "a", h.reply);
  const { id } = await e.engine.submit("something else");
  await h.begun;
  return { id, release: h.release };
}

afterEach(() => { vi.useRealTimers(); });

describe("starting a task", () => {
  test("a new comment starts one task at the automation's stage, and a second check starts none", async () => {
    const e = env();
    await e.settle();
    e.reply("comment-1");
    await e.settle();
    const [task, ...rest] = await e.tasks();
    expect(rest).toEqual([]);
    expect(task).toMatchObject({
      stage: "fix", status: "done",
      source: { automation: "fb", repository: "o/n", pullRequest: 7, items: ["comment-1"], released: false },
    });
    for (const s of ["Answer it.", "comment-1", "text 1", "Round 1 of 3"]) expect(task!.prompt).toContain(s);
    expect(e.source.posted).toEqual([]);
    expect(e.log).toEqual([]);
  });

  test("feedback that is answered, or by a stranger only, starts nothing", async () => {
    const e = env({ pulls: [pull({ comments: [by("me", 1, "x", true), by("stranger", 2)] })] });
    await e.settle();
    expect(await e.tasks()).toEqual([]);
  });

  test("a comment made while the task runs waits for the next one, which includes everything unanswered", async () => {
    const e = env();
    const h = await held(e);
    e.say(2);
    await e.poller.check();
    expect(await e.tasks()).toHaveLength(1);
    expect((await e.tasks())[0]).toMatchObject({ status: "running", source: { items: ["comment-1"] } });
    h.release();
    await e.engine.idle();
    await e.settle();
    const [, second, ...rest] = await e.tasks();
    expect(rest).toEqual([]);
    expect(second!.source!.items).toEqual(["comment-1", "comment-2"]);
    expect(second!.prompt).toContain("Round 2 of 3");
  });

  test("a queued task that has not started is brought up to date, in the same round", async () => {
    const e = env();
    const b = await busy(e);
    await e.poller.check();
    e.say(2);
    await e.poller.check();
    const tasks = await e.tasks();
    expect(tasks).toHaveLength(2);
    expect(tasks[1]).toMatchObject({ status: "queued", source: { items: ["comment-1", "comment-2"] } });
    expect(tasks[1]!.prompt).toContain("text 2");
    expect(tasks[1]!.prompt).toContain("Round 1 of 3");
    b.release();
    await e.engine.idle();
  });

  test("an item held back for a question is in the next task beside the new one", async () => {
    const e = env({ pulls: [pull({ comments: [by("me", 1), by("me", 2)] })] });
    await e.settle();
    e.reply("comment-2", "question");
    await e.settle();
    expect(await e.tasks()).toHaveLength(1);
    e.say(3);
    await e.settle();
    const second = (await e.tasks())[1]!;
    expect(second.source!.items).toEqual(["comment-1", "comment-2", "comment-3"]);
    expect(second.prompt).toContain("comment-1 (unanswered)");
    expect(second.prompt).toContain("comment-2 (asked)");
  });

  test("a person who cancels the task is not asked again until there is a new comment", async () => {
    const e = env();
    const h = await held(e);
    await e.engine.cancel((await e.tasks())[0]!.id);
    h.release();
    await e.settle();
    await e.settle();
    expect(await e.tasks()).toHaveLength(1);
    expect(e.source.posted).toEqual([]);
    e.say(2);
    await e.settle();
    expect((await e.tasks())[1]!.source!.items).toEqual(["comment-1", "comment-2"]);
  });

  test("two automations each have their own task for one pull request", async () => {
    const e = env({ automations: [automation(trigger()), { ...automation(trigger()), name: "other" }] });
    await e.settle();
    await e.settle();
    expect((await e.tasks()).map((t) => t.source!.automation)).toEqual(["fb", "other"]);
  });

  test("a repository is read once for all its triggers, with all their labels, whatever the case", async () => {
    const e = env({ automations: [automation(
      trigger({ labels: ["factory", "a"] }), trigger({ repositories: ["O/N"], labels: ["Factory", "b"] }), trigger({ repositories: ["o/other"], labels: ["c"] }),
    )] });
    await e.settle();
    expect(e.source.reads).toEqual([{ repository: "o/n", labels: ["factory", "a", "b"] }, { repository: "o/other", labels: ["c"] }]);
    expect(await e.tasks()).toHaveLength(1);
  });
});

describe("a task that has not started", () => {
  /** A queued task for comment 1, behind one that occupies the only slot. */
  async function queued(e: Env) {
    const b = await busy(e);
    await e.poller.check();
    return { release: b.release, task: async () => (await e.tasks())[1]! };
  }
  const thread = (id: number) => ({ resolved: false, path: "a.ts", line: 1, comments: [by("me", id)] });

  test("gets an edited comment, a moved head commit, and loses a resolved thread, with no new item", async () => {
    const e = env({ pulls: [pull({ comments: [by("me", 1)], threads: [thread(2)] })], automations: [automation(trigger(), trigger({ event: "pull_request_review_submitted" }))] });
    const q = await queued(e);
    e.pr.comments[0]!.body = "edited text";
    await e.poller.check();
    expect((await q.task()).prompt).toContain("edited text");
    expect((await q.task()).prompt).not.toContain("text 1");
    e.pr.headCommit = "moved";
    await e.poller.check();
    expect((await q.task()).prompt).toContain("Head commit: moved");
    e.pr.threads[0]!.resolved = true;
    await e.poller.check();
    expect(await q.task()).toMatchObject({ status: "queued", source: { items: ["comment-1"] } });
    expect((await q.task()).prompt).not.toContain("thread-2");
    expect((await q.task()).prompt).toContain("Round 1 of 3");
    q.release();
    await e.engine.idle();
  });

  test("is not written when nothing changed", async () => {
    const e = env();
    const q = await queued(e);
    const write = vi.spyOn(e.store, "updateTask");
    await e.poller.check();
    expect(write).not.toHaveBeenCalled();
    q.release();
    await e.engine.idle();
  });

  test("is released when no item is open any more, and the comment counts as new if it is opened again", async () => {
    const e = env();
    const q = await queued(e);
    e.pr.comments[0]!.seen = true;
    await e.poller.check();
    expect(await q.task()).toMatchObject({ status: "cancelled", source: { released: true } });
    e.pr.comments[0]!.seen = false;
    await e.poller.check();
    const [, , again, ...rest] = await e.tasks();
    expect(rest).toEqual([]);
    expect(again!.prompt).toContain("Round 1 of 3");
    q.release();
    await e.engine.idle();
    expect(e.channel.calls.filter((c) => c.stage === "fix")).toHaveLength(1);
    expect(e.source.posted).toEqual([]);
  });

  test("held at the round limit, is kept up to date too, and its release gives the round back without a comment", async () => {
    const e = env({ maxRounds: 1 });
    await e.settle();
    e.reply("comment-1");
    e.say(2);
    await e.settle();
    e.pr.comments.find((c) => c.id === 2)!.body = "edited text";
    await e.settle();
    expect((await e.tasks())[1]).toMatchObject({ status: "blocked", prompt: expect.stringContaining("edited text") });
    expect(e.source.posted).toHaveLength(1);
    e.pr.comments = e.pr.comments.filter((c) => c.id !== 2);
    await e.settle();
    expect((await e.tasks())[1]).toMatchObject({ status: "cancelled", source: { released: true } });
    e.say(3);
    await e.settle();
    expect((await e.tasks())[2]!.prompt).toContain("Round 2 of 1");
  });

  test("that reached the round limit and is released in the same check is not reported as stopped", async () => {
    const e = env({ maxRounds: 1 });
    await e.settle();
    e.reply("comment-1");
    e.say(2);
    await e.poller.check();
    e.pr.comments.find((c) => c.id === 2)!.seen = true;
    await e.settle();
    expect((await e.tasks())[1]).toMatchObject({ status: "cancelled" });
    expect(e.source.posted).toEqual([]);
  });

  test("but starts after the read, is left alone", async () => {
    const e = env();
    const q = await queued(e);
    const before = await q.task();
    const h = hold();
    e.channel.on("stage", "fix", h.reply);
    e.pr.comments[0]!.seen = true;
    e.source.afterRead = async () => { e.source.afterRead = null; q.release(); await h.begun; };
    await e.poller.check();
    expect(await q.task()).toMatchObject({ status: "running", prompt: before.prompt, source: before.source });
    h.release();
    await e.engine.idle();
  });

  test("of another automation is not touched", async () => {
    const e = env({
      pulls: [pull({ comments: [by("me", 1)], reviews: [by("me", 2)] })],
      automations: [automation(trigger()), { ...automation(trigger({ event: "pull_request_review_submitted" })), name: "other" }],
    });
    const b = await busy(e);
    await e.poller.check();
    const other = (await e.tasks())[2];
    expect(other!.source!.automation).toBe("other");
    e.pr.comments[0]!.seen = true;
    await e.poller.check();
    expect((await e.tasks())[1]).toMatchObject({ status: "cancelled", source: { automation: "fb", released: true } });
    expect((await e.tasks())[2]).toEqual(other);
    b.release();
    await e.engine.idle();
  });

  test("a running task is not stopped when its last item is answered", async () => {
    const e = env();
    const h = await held(e);
    e.reply("comment-1");
    await e.poller.check();
    expect((await e.tasks())[0]).toMatchObject({ status: "running", source: { released: false } });
    h.release();
    await e.engine.idle();
  });
});

describe("the round limit", () => {
  test("the fourth task is blocked and gets one stop comment, and no comment of the factory counts as feedback", async () => {
    const e = env({ maxRounds: 3 });
    for (const id of [1, 2, 3]) {
      if (id > 1) e.say(id);
      await e.settle();
      e.reply(`comment-${id}`);
    }
    e.say(4);
    await e.settle();
    const fourth = (await e.tasks())[3]!;
    expect(fourth).toMatchObject({ status: "blocked", cursor: null });
    expect(fourth.reason).toContain("OFS_MAX_FEEDBACK_ROUNDS");
    for (let i = 0; i < 3; i++) await e.settle();
    expect(e.source.posted).toHaveLength(1);
    expect(e.source.posted[0]).toMatchObject({ repository: "o/n", pullRequest: 7 });
    expect(readMarker(e.source.posted[0]!.body)!.marker).toEqual({ type: "notice", factory: "f" });
    expect(e.texts()[0]).toContain(`Task ${fourth.id} is blocked`);
    expect(await e.tasks()).toHaveLength(4);
  });

  test("a blocked task gets later feedback, stays blocked and is not reported again", async () => {
    const e = env({ maxRounds: 1 });
    await e.settle();
    e.reply("comment-1");
    e.say(2);
    await e.settle();
    await e.settle();
    e.say(3);
    await e.settle();
    await e.settle();
    const tasks = await e.tasks();
    expect(tasks).toHaveLength(2);
    expect(tasks[1]).toMatchObject({ status: "blocked", source: { items: ["comment-2", "comment-3"] } });
    expect(tasks[1]!.prompt).toContain("Round 2 of 1");
    expect(e.source.posted).toHaveLength(1);
  });

  describe("a task that only asked a question", () => {
    /** The last task: whether it is held at the limit, and its round. */
    const last = async (e: Env) => {
      const t = (await e.tasks()).at(-1)!;
      return [t.status, /Round \d+ of \d+/.exec(t.prompt)![0]];
    };

    test("uses no round, and the one that then answers does", async () => {
      const e = env({ maxRounds: 1, pulls: [pull({ comments: [by("me", 1), by("me", 2)] })] });
      await e.settle();
      e.reply("comment-2", "question");
      e.say(3);
      await e.settle();
      expect((await e.tasks())[1]!.source!.items).toEqual(["comment-1", "comment-2", "comment-3"]);
      expect(await last(e)).toEqual(["done", "Round 1 of 1"]);
      for (const id of [1, 2, 3]) e.reply(`comment-${id}`);
      e.say(4);
      await e.settle();
      expect(await e.tasks()).toHaveLength(3);
      expect(await last(e)).toEqual(["blocked", "Round 2 of 1"]);
    });

    test("uses no round when the answer is in the question's thread", async () => {
      const thread = { resolved: false, path: "a.ts", line: 1, comments: [by("me", 2)] };
      const e = env({
        maxRounds: 1, pulls: [pull({ comments: [by("me", 1)], threads: [thread] })],
        automations: [automation(trigger(), trigger({ event: "pull_request_review_submitted" }))],
      });
      await e.settle();
      thread.comments.push(by("me", 3, withMarker("Which one?", { type: "reply", factory: "f", item: "thread-2", kind: "question" })), by("me", 4));
      await e.settle();
      expect(await e.tasks()).toHaveLength(2);
      expect(await last(e)).toEqual(["done", "Round 1 of 1"]);
    });

    test("uses one if it answered another comment too", async () => {
      const e = env({ maxRounds: 1, pulls: [pull({ comments: [by("me", 1), by("me", 2)] })] });
      await e.settle();
      e.reply("comment-1");
      e.reply("comment-2", "question");
      e.say(3);
      await e.settle();
      expect(await last(e)).toEqual(["blocked", "Round 2 of 1"]);
    });

    test("does not make an earlier task free that answered its comments", async () => {
      const e = env();
      await e.settle();
      e.reply("comment-1");
      e.say(2);
      await e.settle();
      e.reply("comment-2", "question");
      e.say(3);
      await e.settle();
      expect(await e.tasks()).toHaveLength(3);
      expect(await last(e)).toEqual(["done", "Round 2 of 3"]);
    });

    test("uses one if it answered what an earlier task held back or asked about", async () => {
      const e = env({ pulls: [pull({ comments: [by("me", 1), by("me", 2)] })] });
      await e.settle();
      e.reply("comment-2", "question");
      e.say(3);
      await e.settle();
      e.reply("comment-1");
      e.reply("comment-2");
      e.reply("comment-3", "question");
      e.say(4);
      await e.settle();
      expect(await e.tasks()).toHaveLength(3);
      expect(await last(e)).toEqual(["done", "Round 2 of 3"]);
    });

    test("uses no round when the question's thread is resolved instead", async () => {
      const thread = { resolved: false, path: "a.ts", line: 1, comments: [by("me", 2)] };
      const e = env({
        maxRounds: 1, pulls: [pull({ comments: [by("me", 1)], threads: [thread] })],
        automations: [automation(trigger(), trigger({ event: "pull_request_review_submitted" }))],
      });
      await e.settle();
      thread.comments.push(by("me", 3, withMarker("Which one?", { type: "reply", factory: "f", item: "thread-2", kind: "question" })));
      thread.resolved = true;
      e.say(4);
      await e.settle();
      expect(await e.tasks()).toHaveLength(2);
      expect(await last(e)).toEqual(["done", "Round 1 of 1"]);
    });

    test("uses one if it did not finish", async () => {
      const e = env({ maxRounds: 1 });
      e.channel.on("stage", "fix", boom, boom);
      await e.settle();
      e.reply("comment-1", "question");
      await e.engine.cancel((await e.tasks())[0]!.id);
      e.say(2);
      await e.settle();
      expect(await last(e)).toEqual(["blocked", "Round 2 of 1"]);
    });

    test("is free only as often as the limit, so that a worker that asks and also posts without the marker is stopped", async () => {
      const e = env({ maxRounds: 2 });
      for (let id = 1; id <= 4; id++) {
        await e.settle();
        expect(await last(e)).toEqual(["done", `Round ${Math.max(1, id - 2)} of 2`]);
        e.reply(`comment-${id}`, "question");
        e.say(id + 1);
      }
      await e.settle();
      expect(await e.tasks()).toHaveLength(5);
      expect(await last(e)).toEqual(["blocked", "Round 3 of 2"]);
    });

    test("leaves the next task its round while that one waits to start", async () => {
      const e = env();
      await e.settle();
      e.reply("comment-1", "question");
      const other = await busy(e);
      e.say(2);
      await e.poller.check();
      e.say(3);
      await e.poller.check();
      expect((await e.tasks()).at(-1)!.source!.items).toEqual(["comment-1", "comment-2", "comment-3"]);
      expect(await last(e)).toEqual(["queued", "Round 1 of 3"]);
      other.release();
      await e.engine.idle();
    });
  });
});

describe("reporting how a task ended", () => {
  test("each failure gets one stop comment, which never gives the reason", async () => {
    const e = env();
    e.channel.on("stage", "fix", boom, boom, boom, boom);
    await e.settle();
    const [task] = await e.tasks();
    expect(task).toMatchObject({ status: "failed" });
    expect(task!.reason).toContain("SECRET REASON");
    await e.settle();
    await e.settle();
    expect(e.source.posted).toHaveLength(1);
    await e.engine.retry(task!.id);
    await e.engine.idle();
    expect((await e.tasks())[0]!.status).toBe("failed");
    await e.settle();
    await e.settle();
    expect(e.source.posted).toHaveLength(2);
    for (const p of e.source.posted) {
      expect(p.body).toContain(`Task ${task!.id} is failed`);
      expect(p.body).not.toContain("SECRET");
    }
    expect(await e.tasks()).toHaveLength(1);
  });

  test("a finished task that left an item unanswered gets one comment with that item's link", async () => {
    const e = env({ pulls: [pull({ comments: [by("me", 1), by("me", 2)] })] });
    await e.settle();
    e.reply("comment-1");
    await e.settle();
    await e.settle();
    expect(e.texts()).toEqual([`Task ${(await e.tasks())[0]!.id} finished without answering:\n- https://x/2`]);
    expect(await e.tasks()).toHaveLength(1);
  });

  test("a finished task is not blamed for an item it did not include", async () => {
    const e = env();
    const h = await held(e);
    e.reply("comment-1");
    e.say(2);
    h.release();
    await e.engine.idle();
    await e.settle();
    expect(e.source.posted).toEqual([]);
    expect((await e.tasks())[1]!.source!.items).toEqual(["comment-2"]);
  });

  describe("while a question is open", () => {
    /** A finished task that asked about a thread and so held back comment 1. No check has seen the question yet. */
    async function asked() {
      const e = env({
        pulls: [pull({ comments: [by("me", 1)], threads: [{ resolved: false, path: "a.ts", line: 1, comments: [by("me", 2)] }] })],
        automations: [automation(trigger(), trigger({ event: "pull_request_review_submitted" }))],
      });
      await e.settle();
      const [thread] = e.pr.threads;
      thread!.comments.push(by("me", 3, withMarker("Which one?", { type: "reply", factory: "f", item: "thread-2", kind: "question" })));
      return { ...e, thread: thread! };
    }

    test("a held-back comment is not missed, and the task is looked at again later", async () => {
      const e = await asked();
      await e.settle();
      await e.settle();
      expect(await e.tasks()).toHaveLength(1);
      expect(e.source.posted).toEqual([]);
      expect((await e.tasks())[0]).toMatchObject({ status: "done", source: { reported: null } });
    });

    test.each([["before a check has seen the question", 0], ["later", 2]])("a reply to it %s starts the next task, and nothing is reported as missed", async (_when, checks) => {
      const e = await asked();
      for (let i = 0; i < checks; i++) await e.settle();
      e.thread.comments.push(by("me", 4));
      const h = await held(e);
      const second = (await e.tasks())[1]!;
      expect(second.source!.items).toEqual(["thread-4", "comment-1"]);
      // While the next task runs and answers one item after the other, the old one has missed nothing.
      await e.poller.check();
      e.thread.comments.push(by("me", 5, withMarker("Done.", { type: "reply", factory: "f", item: "thread-4", kind: "answer" })));
      await e.poller.check();
      e.reply("comment-1");
      h.release();
      await e.engine.idle();
      await e.settle();
      await e.settle();
      expect(e.source.posted).toEqual([]);
      expect(await e.tasks()).toHaveLength(2);
      for (const t of await e.tasks()) expect(t.source!.reported).toBe(t.queuedAt);
    });

    test("resolving its thread instead reports the held-back comment, once", async () => {
      const e = await asked();
      await e.settle();
      e.thread.resolved = true;
      await e.settle();
      await e.settle();
      expect(e.texts()).toEqual([`Task ${(await e.tasks())[0]!.id} finished without answering:\n- https://x/1`]);
      expect(await e.tasks()).toHaveLength(1);
    });

    test("of two finished tasks, only the later one is blamed for an item in both", async () => {
      const e = env({ pulls: [pull({ comments: [by("me", 1), by("me", 2)] })] });
      await e.settle();
      e.reply("comment-2", "question");
      e.say(3);
      await e.settle();
      await e.settle();
      expect((await e.tasks()).map((t) => [t.status, t.source!.reported])).toEqual([["done", null], ["done", null]]);
      e.reply("comment-2");
      e.reply("comment-3");
      await e.settle();
      await e.settle();
      expect(e.texts()).toEqual([`Task ${(await e.tasks())[1]!.id} finished without answering:\n- https://x/1`]);
    });

    test("a task that stopped is still reported", async () => {
      const e = env({ pulls: [pull({ comments: [by("me", 1), by("me", 2)] })] });
      e.channel.on("stage", "fix", boom, boom);
      await e.settle();
      e.reply("comment-2", "question");
      await e.settle();
      await e.settle();
      expect(e.texts()).toEqual([expect.stringContaining("is failed")]);
    });
  });

  test("a comment that cannot be posted is posted at the next check", async () => {
    const e = env();
    e.channel.on("stage", "fix", boom, boom);
    await e.settle();
    e.source.failComment = new Error("GitHub answered 502");
    await e.settle();
    expect(e.log).toEqual([expect.stringContaining("GitHub answered 502")]);
    e.source.failComment = null;
    await e.settle();
    await e.settle();
    expect(e.source.posted).toHaveLength(1);
  });
});

describe("a task that changes during the check", () => {
  test("a task that answers and finishes after the read is neither reported nor repeated", async () => {
    const e = env();
    const h = await held(e);
    e.say(2);
    e.source.afterRead = async () => {
      e.source.afterRead = null;
      e.reply("comment-1");
      e.reply("comment-2");
      h.release();
      await e.engine.idle();
    };
    await e.settle();
    await e.settle();
    expect(e.source.posted).toEqual([]);
    expect(await e.tasks()).toHaveLength(1);
  });

  test("a failed task that a person retries after the read is not reported as stopped", async () => {
    const e = env();
    e.channel.on("stage", "fix", boom, boom);
    await e.settle();
    const h = hold();
    e.channel.on("stage", "fix", h.reply);
    e.source.afterRead = async () => {
      e.source.afterRead = null;
      await e.engine.retry((await e.tasks())[0]!.id);
      await h.begun;
    };
    await e.poller.check();
    expect(e.source.posted).toEqual([]);
    e.reply("comment-1");
    h.release();
    await e.engine.idle();
    await e.settle();
    expect(e.source.posted).toEqual([]);
  });

  test("a task that a person deletes after the read is logged, and the next check goes on", async () => {
    const e = env({ maxRounds: 1 });
    await e.settle();
    e.reply("comment-1");
    e.say(2);
    await e.settle();
    await e.settle();
    e.say(3);
    const { id } = (await e.tasks())[1]!;
    e.source.afterRead = async () => {
      e.source.afterRead = null;
      await e.engine.cancel(id);
      await e.engine.remove(id);
    };
    await e.poller.check();
    expect(e.log).toEqual([expect.stringContaining(`There is no task ${id}`)]);
    await e.poller.check();
    expect((await e.tasks())[1]!.source!.items).toEqual(["comment-2", "comment-3"]);
  });
});

describe("a pull request that is taken back", () => {
  test("its running task is cancelled without a comment, and it starts again at round 1 when it returns", async () => {
    const e = env();
    const h = await held(e);
    e.pr.labels = [];
    await e.poller.check();
    expect((await e.tasks())[0]).toMatchObject({ status: "cancelled", source: { released: true } });
    await e.settle();
    expect(e.source.posted).toEqual([]);
    h.release();
    e.pr.labels = ["factory"];
    await e.settle();
    const tasks = await e.tasks();
    expect(tasks).toHaveLength(2);
    expect(tasks[1]!.prompt).toContain("Round 1 of 3");
    expect(tasks[1]!.source!.items).toEqual(["comment-1"]);
  });

  test("a sandbox that cannot be removed is logged, and the other pull requests are still looked at", async () => {
    const e = env();
    const h = await held(e);
    e.pr.labels = [];
    e.source.pulls.push(pull({ number: 8, comments: [by("me", 2)] }));
    e.runs.destroyAll = async () => { throw new Error("no such sandbox"); };
    await e.poller.check();
    h.release();
    expect(e.log).toEqual([expect.stringContaining("no such sandbox")]);
    expect((await e.tasks()).map((t) => [t.source!.pullRequest, t.source!.released])).toEqual([[7, true], [8, false]]);
    await e.engine.idle();
  });

  test("tasks that came from elsewhere are left alone", async () => {
    const e = env({ pulls: [] });
    const other = { automation: "fb", repository: "o/n", pullRequest: 7, items: [], released: false, reported: null };
    await e.store.createTask("p", { status: "blocked" });
    await e.store.createTask("p", { status: "blocked", source: { ...other, automation: "gone" } });
    await e.store.createTask("p", { status: "blocked", source: { ...other, repository: "o/elsewhere" } });
    const before = await e.tasks();
    await e.poller.check();
    expect(e.source.reads).toHaveLength(1);
    expect(await e.tasks()).toEqual(before);
  });
});

describe("GitHub fails", () => {
  const list = (e: Env, error: Error | null) => { if (error) e.source.failing.set("o/n", error); else e.source.failing.clear(); };
  const viewer = (e: Env, error: Error | null) => { e.source.failViewer = error; };
  test.each([["the list", list], ["the account", viewer]] as const)("reading %s: nothing changes, and the next good check carries on", async (_what, fail) => {
    const e = env();
    const h = await held(e);
    e.pr.labels = [];
    fail(e, new Error("GitHub answered 502:\n  bad gateway"));
    await e.poller.check();
    expect((await e.tasks())[0]!.status).toBe("running");
    expect(e.log).toEqual([expect.stringMatching(/o\/n.*GitHub answered 502: bad gateway$/)]);
    e.pr.labels = ["factory"];
    fail(e, null);
    e.say(2);
    h.release();
    await e.engine.idle();
    await e.settle();
    expect((await e.tasks()).map((t) => t.status)).toEqual(["done", "done"]);
  });

  test("a repository that cannot be read does not keep the next from being read", async () => {
    const e = env({ pulls: [pull({ repository: "o/two", comments: [by("me", 1)] })], automations: [automation(trigger({ repositories: ["o/one", "o/two"] }))] });
    e.source.failing.set("o/one", new Error("down"));
    await e.settle();
    expect((await e.tasks()).map((t) => t.source!.repository)).toEqual(["o/two"]);
    expect(e.log).toHaveLength(1);
  });

  test("a store that fails is logged, and the check does not reject", async () => {
    const e = env();
    e.store.listTasks = async () => { throw new Error("no database"); };
    await e.poller.check();
    expect(e.log).toEqual([expect.stringContaining("no database")]);
  });
});

describe("when it checks", () => {
  test("a check made during another is that one", async () => {
    const e = env();
    await Promise.all([e.poller.check(), e.poller.check()]);
    await e.engine.idle();
    expect(e.source.reads).toHaveLength(1);
    expect(await e.tasks()).toHaveLength(1);
  });

  test("it checks at once, and waits the interval after a check has ended, however long that took", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const e = env({ pulls: [pull()] });
    const h = hold();
    e.source.afterRead = async () => { await h.reply(); };
    e.poller.start(1000);
    await h.begun;
    await vi.advanceTimersByTimeAsync(5000);
    expect(e.source.reads).toHaveLength(1);
    e.source.afterRead = null;
    h.release();
    await vi.advanceTimersByTimeAsync(999);
    expect(e.source.reads).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(e.source.reads).toHaveLength(2);
    await e.poller.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(e.source.reads).toHaveLength(2);
  });

  test("stop waits for the check in progress, which then changes nothing more, and no other follows", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const e = env();
    const h = hold();
    e.source.afterRead = async () => { await h.reply(); };
    e.poller.start(1000);
    await h.begun;
    let stopped = false;
    const stopping = e.poller.stop().then(() => { stopped = true; });
    await vi.advanceTimersByTimeAsync(10);
    expect(stopped).toBe(false);
    h.release();
    await stopping;
    await vi.advanceTimersByTimeAsync(5000);
    expect(e.source.reads).toHaveLength(1);
    expect(await e.tasks()).toEqual([]);
  });

  test("a stop during a report ends the check before it creates a task", async () => {
    const e = env();
    await e.settle();
    e.reply("comment-1");
    e.say(2);
    const setReported = e.engine.setReported.bind(e.engine);
    let stopping = Promise.resolve();
    e.engine.setReported = async (...args) => { stopping = e.poller.stop(); await setReported(...args); };
    await e.poller.check();
    await stopping;
    expect((await e.tasks()).map((t) => t.source!.reported)).toEqual([expect.any(String)]);
  });
});
