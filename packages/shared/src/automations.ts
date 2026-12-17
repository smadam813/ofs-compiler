import type { ResolvedAutomation, ResolvedFactory } from "./resolved-model.js";

export type FeedbackEvent = "pull_request_review_submitted" | "pull_request_commented";
export interface FeedbackTrigger { event: FeedbackEvent; repositories: string[]; labels: string[]; authors: string[] }   // repositories are "owner/name"
export interface FeedbackAutomation { name: string; stage: string; prompt: string; triggers: FeedbackTrigger[] }
export type FilterProblem = { trigger: number; key: string; kind: "unsupported" | "missing" | "undeclared"; value?: string };

const EVENTS: readonly string[] = ["pull_request_review_submitted", "pull_request_commented"];
const KEYS = ["repos", "labels", "authors"];
const has = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string" && x !== "");

/** A filter value as a list: the list itself, or `in` of `{ in: [...] }`. Null for any other form, `not_in` included. */
function listOf(v: unknown): string[] | null {
  if (isList(v)) return v;
  if (isRecord(v) && Object.keys(v).length === 1 && isList(v.in)) return v.in;
  return null;
}

/** Enabled or not, whether its shape (stage, events, no overrides) is one a feedback runtime runs. Ignores filters. */
export function isFeedbackAutomation(a: ResolvedAutomation, f: ResolvedFactory): boolean {
  return a.stage !== undefined && f.blueprint !== null && has(f.blueprint.stages, a.stage)
    && a.worker === undefined && a.overrides.length === 0
    && a.triggers.length > 0 && a.triggers.every((t) => t.provider === "github" && EVENTS.includes(t.event));
}

const githubRepositories = (f: ResolvedFactory): string[] =>
  f.repositories.filter((r) => r.codeForge === "github").map((r) => `${r.owner}/${r.name}`);

/** What the runtime cannot apply in the filters of an automation that runs. Empty for one that does not. */
export function filterProblems(a: ResolvedAutomation, f: ResolvedFactory): FilterProblem[] {
  if (!isFeedbackAutomation(a, f)) return [];
  const declared = githubRepositories(f);
  const out: FilterProblem[] = [];
  a.triggers.forEach((t, trigger) => {
    for (const key of Object.keys(t.filter)) {
      if (!KEYS.includes(key)) out.push({ trigger, key, kind: "unsupported" });
    }
    for (const key of KEYS) {
      if (!has(t.filter, key)) {
        if (key !== "repos") out.push({ trigger, key, kind: "missing" });
        continue;
      }
      const list = listOf(t.filter[key]);
      if (list === null) out.push({ trigger, key, kind: "unsupported" });
      else if (key === "repos") {
        for (const value of list) if (!declared.some((d) => d.toLowerCase() === value.toLowerCase())) out.push({ trigger, key, kind: "undeclared", value });
      } else if (list.length === 0) out.push({ trigger, key, kind: "missing" });
    }
  });
  return out;
}

/** The enabled ones with no filter problems, by name. `repositories` is every github repository when there is no `repos` filter. */
export function feedbackAutomations(f: ResolvedFactory): FeedbackAutomation[] {
  const all = githubRepositories(f);
  return Object.keys(f.automations).sort().flatMap((name): FeedbackAutomation[] => {
    const a = f.automations[name]!;
    if (!a.enabled || !isFeedbackAutomation(a, f) || filterProblems(a, f).length > 0) return [];
    return [{
      name, stage: a.stage!, prompt: a.prompt,
      triggers: a.triggers.map((t) => ({
        event: t.event as FeedbackEvent,
        repositories: has(t.filter, "repos") ? listOf(t.filter.repos)! : all,
        labels: listOf(t.filter.labels)!,
        authors: listOf(t.filter.authors)!,
      })),
    }];
  });
}
