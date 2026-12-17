import { expect, test } from "vitest";
import { feedbackAutomations, filterProblems, isFeedbackAutomation } from "../src/automations.js";
import type { ResolvedAutomation, ResolvedFactory, ResolvedScope } from "../src/resolved-model.js";

const scope: ResolvedScope = {
  worker: "foreman", start: [{ stage: "fix" }],
  stages: {
    fix: { kind: "leaf", name: "fix", worker: "foreman", gates: [], to: [{ stage: "end" }], prompt: "p" },
    wrap: {
      kind: "scope", name: "wrap", worker: "foreman", gates: [], to: [{ stage: "end" }],
      scope: { worker: "foreman", start: [{ stage: "inner" }], stages: { inner: { kind: "leaf", name: "inner", worker: "foreman", gates: [], to: [{ stage: "end" }], prompt: "p" } } },
    },
  },
};
const automation = (over: Partial<ResolvedAutomation> = {}): ResolvedAutomation => ({
  name: "fb", enabled: true, prompt: "Go", stage: "fix", overrides: [],
  triggers: [{ provider: "github", event: "pull_request_review_submitted", filter: { labels: ["factory"], authors: ["me"] } }], ...over,
});
const factory = (automations: ResolvedAutomation[], blueprint: ResolvedScope | null = scope): ResolvedFactory => ({
  resolvedModelVersion: 1, specVersion: "0.2.0", name: "f",
  repositories: [{ owner: "acme", name: "app", codeForge: "github", deferred: false }, { owner: "acme", name: "lab", codeForge: "gitlab", deferred: false }],
  foreman: "foreman", workers: {}, runners: {}, blueprint, secretNames: [], cloudProviders: null,
  declared: { automations: [], webhooks: [], scorers: [], benchmarks: [], integrations: [] }, warnings: [],
  automations: Object.fromEntries(automations.map((a) => [a.name, a])),
});

test("without repos, every github repository counts, and the long form works", () => {
  const f = factory([automation({ triggers: [
    { provider: "github", event: "pull_request_commented", filter: { labels: { in: ["factory"] }, authors: ["me"] } },
    { provider: "github", event: "pull_request_review_submitted", filter: { repos: ["acme/app"], labels: ["a", "b"], authors: { in: ["x"] } } },
  ] })]);
  expect(feedbackAutomations(f)).toEqual([{ name: "fb", stage: "fix", prompt: "Go", triggers: [
    { event: "pull_request_commented", repositories: ["acme/app"], labels: ["factory"], authors: ["me"] },
    { event: "pull_request_review_submitted", repositories: ["acme/app"], labels: ["a", "b"], authors: ["x"] },
  ] }]);
});
test("a disabled automation and one with a filter problem are left out", () => {
  const bad = automation({ name: "bad", triggers: [{ provider: "github", event: "pull_request_commented", filter: { labels: ["x"] } }] });
  const f = factory([automation({ name: "off", enabled: false }), bad, automation({ name: "ok" })]);
  expect(feedbackAutomations(f).map((a) => a.name)).toEqual(["ok"]);
  expect(filterProblems(bad, f)).toEqual([{ trigger: 0, key: "authors", kind: "missing" }]);
});
test("shape: stage in the root scope only, no worker, no overrides, only the two events", () => {
  const f = factory([]);
  expect(isFeedbackAutomation(automation(), f)).toBe(true);
  expect(isFeedbackAutomation(automation({ enabled: false }), f)).toBe(true);
  expect(isFeedbackAutomation(automation({ stage: "inner" }), f)).toBe(false);
  expect(isFeedbackAutomation(automation({ stage: "nowhere" }), f)).toBe(false);
  expect(isFeedbackAutomation(automation({ stage: "__proto__" }), f)).toBe(false);
  expect(isFeedbackAutomation(automation({ stage: undefined }), f)).toBe(false);
  expect(isFeedbackAutomation(automation({ worker: "w" }), f)).toBe(false);
  expect(isFeedbackAutomation(automation({ overrides: ["model"] }), f)).toBe(false);
  expect(isFeedbackAutomation(automation({ triggers: [] }), f)).toBe(false);
  expect(isFeedbackAutomation(automation({ triggers: [{ provider: "github", event: "push", filter: {} }] }), f)).toBe(false);
  expect(isFeedbackAutomation(automation({ triggers: [{ provider: "gitlab", event: "pull_request_commented", filter: {} }] }), f)).toBe(false);
  expect(isFeedbackAutomation(automation(), factory([], null))).toBe(false);
});
test("filter problems: kinds, keys and values; none for an automation that does not run", () => {
  const t = (filter: Record<string, unknown>) => automation({ triggers: [{ provider: "github", event: "pull_request_commented", filter }] });
  const f = factory([]);
  expect(filterProblems(t({ labels: ["a"], authors: ["b"], x: 1, repos: ["acme/zzz", "acme/app"] }), f)).toEqual([
    { trigger: 0, key: "x", kind: "unsupported" }, { trigger: 0, key: "repos", kind: "undeclared", value: "acme/zzz" }]);
  // GitHub ignores case in repository names, and so does the runtime.
  expect(filterProblems(t({ labels: ["a"], authors: ["b"], repos: ["Acme/APP"] }), f)).toEqual([]);
  expect(filterProblems(t({ labels: "a", authors: { in: ["b"], not_in: ["c"] } }), f)).toEqual([
    { trigger: 0, key: "labels", kind: "unsupported" }, { trigger: 0, key: "authors", kind: "unsupported" }]);
  expect(filterProblems(t({ labels: [""], authors: [] }), f)).toEqual([
    { trigger: 0, key: "labels", kind: "unsupported" }, { trigger: 0, key: "authors", kind: "missing" }]);
  expect(filterProblems(automation({ worker: "w", triggers: [{ provider: "github", event: "pull_request_commented", filter: { x: 1 } }] }), f)).toEqual([]);
});
