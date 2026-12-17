import { describe, expect, test } from "vitest";
import { withMarker, type FeedbackAutomation, type FeedbackTrigger, type ReplyKind } from "@ofsc/shared";
import { findItems } from "../src/feedback/items.js";
import type { PrComment, PrThread, PullRequest } from "../src/feedback/source.js";
import { at, by, pull } from "./fakes.js";

const who = { factory: "f", viewer: "me" };
const marked = (id: number, item: string, kind: ReplyKind, author = "me", factory = "f"): PrComment =>
  by(author, id, withMarker(`reply ${id}`, { type: "reply", factory, item, kind }));
const thread = (...comments: PrComment[]): PrThread => ({ resolved: false, path: "src/a.ts", line: 3, comments });
const trigger = (event: FeedbackTrigger["event"], over: Partial<FeedbackTrigger> = {}): FeedbackTrigger =>
  ({ event, repositories: ["o/n"], labels: ["factory"], authors: ["me"], ...over });
const onReview = (over: Partial<FeedbackTrigger> = {}) => trigger("pull_request_review_submitted", over);
const onComment = (over: Partial<FeedbackTrigger> = {}) => trigger("pull_request_commented", over);
const automation = (...triggers: FeedbackTrigger[]): FeedbackAutomation => ({ name: "fb", stage: "fix", prompt: "Go", triggers });
const trusting = (...authors: string[]) => automation(onReview({ authors }), onComment({ authors }));
const find = (over: Partial<PullRequest>, a = trusting("me"), w = who) => findItems(pull(over), a, w);
const states = (found: ReturnType<typeof findItems>) => found.items.map((i) => [i.id, i.state]);
const NOTHING = { items: [], leftOut: 0 };

describe("which items there are", () => {
  test("a review with text is an item, one without is not", () => {
    expect(find({ reviews: [by("me", 1), by("me", 2, " \n")] })).toEqual({
      items: [{ id: "review-1", state: "unanswered", author: "me", url: "https://x/1", path: null, line: null, postedAt: at(1), body: "text 1", context: [] }], leftOut: 0,
    });
  });
  test("every comment in a conversation has its date, also this factory's reply", () => {
    const [item] = find({ threads: [thread(by("me", 1), marked(2, "thread-1", "question"), by("me", 3))] }).items;
    expect([...item!.context.map((c) => c.postedAt), item!.postedAt]).toEqual([at(1), at(2), at(3)]);
  });
  test("a thread is named after its newest comment, with the earlier one as context", () => {
    expect(find({ threads: [thread(by("me", 1), by("me", 2))] }).items).toEqual([{
      id: "thread-2", state: "unanswered", author: "me", url: "https://x/2", path: "src/a.ts", line: 3, postedAt: at(2), body: "text 2",
      context: [{ author: "me", factory: false, postedAt: at(1), text: "text 1" }],
    }]);
  });
  test("a resolved thread is skipped", () => {
    expect(find({ threads: [{ ...thread(by("me", 1), by("stranger", 2)), resolved: true }] })).toEqual(NOTHING);
  });
  test("a notice is not an item", () => {
    expect(find({ comments: [by("me", 1, withMarker("Stopped.", { type: "notice", factory: "f" }))] })).toEqual(NOTHING);
  });
  test("a person who quotes a factory reply, with or without adding a line, is heard", () => {
    const quote = marked(1, "comment-9", "answer").body.split("\n").map((l) => `> ${l}`).join("\n");
    expect(states(find({ comments: [by("me", 2, quote), by("me", 3, `${quote}\n\nNo.`)] }))).toEqual([["comment-2", "unanswered"], ["comment-3", "unanswered"]]);
    expect(states(find({ comments: [by("me", 4, `${marked(1, "comment-9", "answer").body}\nNo.`)] }))).toEqual([["comment-4", "unanswered"]]);
  });
});

describe("the state of an item", () => {
  test("a thread is answered by a reply that names its newest comment", () => {
    expect(states(find({ threads: [thread(by("me", 1), marked(2, "thread-1", "answer"))] }))).toEqual([["thread-1", "answered"]]);
    expect(states(find({ threads: [thread(by("me", 1), marked(2, "thread-1", "answer"), by("me", 3))] }))).toEqual([["thread-3", "unanswered"]]);
  });
  test("a question in a thread is its context", () => {
    const [item] = find({ threads: [thread(by("me", 1), marked(2, "thread-1", "question"))] }).items;
    expect(item).toMatchObject({ id: "thread-1", state: "asked", context: [{ author: "me", factory: true, text: "reply 2" }] });
  });
  test("the answer to a question is a new item", () => {
    const [item] = find({ threads: [thread(by("me", 1), marked(2, "thread-1", "question"), by("me", 3))] }).items;
    expect(item).toMatchObject({ id: "thread-3", state: "unanswered", context: [
      { author: "me", factory: false, text: "text 1" }, { author: "me", factory: true, text: "reply 2" },
    ] });
  });
  test("a conversation comment is asked, then answered", () => {
    const asked = [by("me", 1), marked(2, "comment-1", "question")];
    const { items } = find({ comments: asked });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: "comment-1", state: "asked", context: [{ author: "me", factory: true, text: "reply 2" }] });
    expect(states(find({ comments: [...asked, marked(3, "comment-1", "answer")] }))).toEqual([["comment-1", "answered"]]);
  });
  test("a review is answered in the conversation, also when only reviews are followed", () => {
    const pr = { reviews: [by("me", 1)], comments: [marked(2, "review-1", "question")] };
    expect(find(pr, automation(onReview())).items).toMatchObject([{ id: "review-1", state: "asked", context: [{ factory: true, text: "reply 2" }] }]);
  });
  test("a comment the viewer reacted to with 👀 is answered", () => {
    const seen = find({ reviews: [by("me", 1, "a", true)], threads: [thread(by("me", 2, "b", true))], comments: [by("me", 3, "c", true)] });
    expect(seen.items.map((i) => i.state)).toEqual(["answered", "answered", "answered"]);
    expect(states(find({ threads: [thread(by("me", 1, "a", true), by("me", 2))] }))).toEqual([["thread-2", "unanswered"]]);
  });
  test("a marker by another account counts for nothing", () => {
    expect(find({ comments: [by("me", 1), marked(2, "comment-1", "answer", "stranger")] })).toMatchObject({ items: [{ id: "comment-1", state: "unanswered", context: [] }], leftOut: 1 });
  });
  test("what a factory posted with a listed author's account is no feedback, and answers nothing", () => {
    // The token moved from "me" to "bot": the replies and notices made before are still by "me", who is listed.
    const now = { factory: "f", viewer: "bot" };
    const reply = (id: number, item: string) => marked(id, item, "answer", "me");
    const notice = by("me", 4, withMarker("Stopped.", { type: "notice", factory: "f" }));
    expect(find({ comments: [by("me", 1), reply(2, "comment-1"), notice, marked(5, "comment-1", "answer", "me", "g")] }, trusting("me"), now))
      .toMatchObject({ items: [{ id: "comment-1", state: "unanswered", context: [] }], leftOut: 0 });
    expect(find({ threads: [thread(by("me", 1), reply(2, "thread-1"))] }, trusting("me"), now))
      .toMatchObject({ items: [{ id: "thread-1", state: "unanswered", context: [] }], leftOut: 0 });
    expect(find({ threads: [thread(by("me", 1), reply(2, "thread-1"), by("me", 3))] }, trusting("me"), now))
      .toMatchObject({ items: [{ id: "thread-3", context: [{ text: "text 1" }] }], leftOut: 0 });
  });
  test("a person who quotes a reply of another listed account is heard", () => {
    const quote = marked(1, "comment-9", "answer").body.split("\n").map((l) => `> ${l}`).join("\n");
    expect(states(find({ comments: [by("me", 2, quote)] }, trusting("me"), { factory: "f", viewer: "bot" }))).toEqual([["comment-2", "unanswered"]]);
  });
  test("another factory's reply answers nothing, is not an item and is not context", () => {
    const other = marked(2, "thread-1", "answer", "me", "g");
    expect(find({ threads: [thread(by("me", 1), other)] })).toMatchObject({ items: [{ id: "thread-1", state: "unanswered", context: [] }], leftOut: 0 });
    expect(find({ comments: [other] })).toEqual(NOTHING);
  });
});

describe("whose comments count", () => {
  test("strangers and deleted accounts are only counted", () => {
    const found = find({ threads: [thread(by("me", 1), by("stranger", 2, "evil"), by(null, 3, "evil"))] });
    expect(found).toMatchObject({ items: [{ id: "thread-1", context: [] }], leftOut: 2 });
    expect(JSON.stringify(found)).not.toContain("evil");
    expect(find({ reviews: [by("stranger", 1), by("stranger", 2, "")], threads: [thread(by("stranger", 3))], comments: [by(null, 4)] })).toEqual({ items: [], leftOut: 3 });
  });
  test("the viewer is not trusted unless listed, but its factory replies are context", () => {
    const pr = { threads: [thread(by("pal", 1), marked(2, "thread-1", "question"), by("me", 3))] };
    expect(find(pr, trusting("pal"))).toMatchObject({ items: [{ id: "thread-1", state: "asked", context: [{ factory: true }] }], leftOut: 1 });
  });
  test("a person is not the bot of the same name", () => {
    expect(find({ comments: [by("foo", 1)] }, trusting("foo[bot]"))).toEqual({ items: [], leftOut: 1 });
    expect(find({ comments: [by("foo[bot]", 1)] }, trusting("foo"))).toEqual({ items: [], leftOut: 1 });
    expect(states(find({ comments: [by("foo[bot]", 1)] }, trusting("foo[bot]")))).toEqual([["comment-1", "unanswered"]]);
  });
  test("logins ignore case", () => {
    expect(states(find({ comments: [by("me", 1)] }, trusting("Me")))).toEqual([["comment-1", "unanswered"]]);
    expect(states(find({ comments: [by("me", 1), marked(2, "comment-1", "answer")] }, trusting("me"), { factory: "f", viewer: "ME" }))).toEqual([["comment-1", "answered"]]);
  });
});

describe("triggers", () => {
  const all = { reviews: [by("me", 1), by("stranger", 2)], threads: [thread(by("me", 3))], comments: [by("me", 4), by("stranger", 5), by("stranger", 6)] };
  test("each one covers only its own kind of comment", () => {
    const reviews = find(all, automation(onReview()));
    expect([states(reviews).map(([id]) => id), reviews.leftOut]).toEqual([["review-1", "thread-3"], 1]);
    const comments = find(all, automation(onComment()));
    expect([states(comments).map(([id]) => id), comments.leftOut]).toEqual([["comment-4"], 2]);
  });
  test("each one applies only to a pull request with one of its labels, in its repositories", () => {
    const a = automation(onReview({ labels: ["x", "r"] }), onComment({ labels: ["c"] }));
    const ids = (labels: string[]) => find({ ...all, labels }, a).items.map((i) => i.id);
    expect(ids(["r"])).toEqual(["review-1", "thread-3"]);
    expect(ids(["c"])).toEqual(["comment-4"]);
    expect(ids(["c", "r"])).toEqual(["review-1", "thread-3", "comment-4"]);
    expect(find({ ...all, labels: [] }, a)).toEqual(NOTHING);
    expect(find(all, automation(onReview({ repositories: ["o/other"] })))).toEqual(NOTHING);
  });
  test("an author trusted by one is not trusted by another, unless both apply to the event", () => {
    const pr = { reviews: [by("pal", 1)], comments: [by("pal", 2)] };
    expect(find(pr, automation(onReview(), onComment({ authors: ["pal"] })))).toMatchObject({ items: [{ id: "comment-2" }], leftOut: 1 });
    const second = onReview({ authors: ["pal"], labels: ["other"] });
    expect(find(pr, automation(onReview(), second))).toEqual({ items: [], leftOut: 1 });
    expect(find({ ...pr, labels: ["factory", "other"] }, automation(onReview(), second))).toMatchObject({ items: [{ id: "review-1" }], leftOut: 0 });
  });
});
