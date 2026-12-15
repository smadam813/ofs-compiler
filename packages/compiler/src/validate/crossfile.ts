import type { RepoRef } from "@ofsc/shared";
import type { Diagnostics } from "../diagnostics.js";
import type { RawTree } from "../load/tree.js";
import { isRecord } from "./util.js";

const str = (v: unknown): v is string => typeof v === "string" && v !== "";

/** The one worker whose `workerRole` is "foreman", else null (none, or more than one). */
export function findForeman(tree: RawTree): string | null {
  const names = Object.keys(tree.workers).filter((n) => tree.workers[n]!.data.workerRole === "foreman");
  return names.length === 1 ? names[0]! : null;
}

/** Repositories of factory.yaml, each with `codeForge` defaulted: the single `codeForges` entry, else the first one, else github. */
export function declaredRepos(tree: RawTree): RepoRef[] {
  const data = tree.factory?.data;
  if (!data || !Array.isArray(data.repositories)) return [];
  const forges = Array.isArray(data.codeForges) ? data.codeForges.filter(str) : [];
  const fallback = forges[0] ?? "github";
  const repos: RepoRef[] = [];
  for (const r of data.repositories) {
    if (!isRecord(r) || !str(r.owner) || !str(r.name)) continue;
    repos.push({ owner: r.owner, name: r.name, codeForge: str(r.codeForge) ? r.codeForge : fallback });
  }
  return repos;
}

/** Finds the declared repository a reference names. Without `codeForge`, a name declared on several forges is ambiguous. */
export function matchRepo(ref: { owner: string; name: string; codeForge?: string }, repos: RepoRef[]): RepoRef | "none" | "ambiguous" {
  const hits = repos.filter(
    (r) => r.owner === ref.owner && r.name === ref.name && (ref.codeForge === undefined || r.codeForge === ref.codeForge),
  );
  return hits.length === 0 ? "none" : hits.length === 1 ? hits[0]! : "ambiguous";
}

/** OFS100 to OFS105. Skips every value of the wrong type, because schema validation may already have failed. */
export function checkCrossFile(tree: RawTree, diags: Diagnostics): void {
  const factory = tree.factory;
  const repos = declaredRepos(tree);

  // OFS100: several forges and a repository that does not say which.
  if (factory && Array.isArray(factory.data.codeForges) && factory.data.codeForges.length > 1 && Array.isArray(factory.data.repositories)) {
    factory.data.repositories.forEach((r, i) => {
      if (isRecord(r) && r.codeForge === undefined) {
        diags.error("OFS100", factory.file, "Repository must declare codeForge when more than one codeForges entry exists", { path: `/repositories/${i}` });
      }
    });
  }

  // OFS101: requiredRepos on workers and automations.
  const checkRepos = (file: string, list: unknown): void => {
    if (!Array.isArray(list)) return;
    list.forEach((r, i) => {
      if (!isRecord(r) || !str(r.owner) || !str(r.name)) return;
      const ref = { owner: r.owner, name: r.name, ...(str(r.codeForge) ? { codeForge: r.codeForge } : {}) };
      const m = matchRepo(ref, repos);
      if (m === "none") diags.error("OFS101", file, `requiredRepos entry ${r.owner}/${r.name} matches no declared repository`, { path: `/requiredRepos/${i}` });
      else if (m === "ambiguous") diags.error("OFS101", file, `requiredRepos entry ${r.owner}/${r.name} matches several repositories; add codeForge`, { path: `/requiredRepos/${i}` });
    });
  };
  for (const name of Object.keys(tree.workers).sort()) checkRepos(tree.workers[name]!.file, tree.workers[name]!.data.requiredRepos);
  for (const name of Object.keys(tree.automations).sort()) checkRepos(tree.automations[name]!.file, tree.automations[name]!.data.requiredRepos);

  // OFS102: every runner reference names a runners/<name>.yaml.
  const checkRunner = (file: string, owner: unknown, path: string): void => {
    if (!isRecord(owner)) return;
    const ref = owner.runner;
    if (!str(ref)) return;
    if (!Object.prototype.hasOwnProperty.call(tree.runners, ref)) {
      diags.error("OFS102", file, `Runner "${ref}" has no runners/${ref}.yaml`, { path });
    }
  };
  if (factory) {
    checkRunner(factory.file, factory.data.workerDefaults, "/workerDefaults/runner");
    checkRunner(factory.file, factory.data.scorerDefaults, "/scorerDefaults/runner");
  }
  for (const name of Object.keys(tree.workers).sort()) checkRunner(tree.workers[name]!.file, tree.workers[name]!.data, "/runner");
  for (const name of Object.keys(tree.automations).sort()) checkRunner(tree.automations[name]!.file, tree.automations[name]!.data, "/runner");
  for (const name of Object.keys(tree.scorers).sort()) checkRunner(tree.scorers[name]!.file, tree.scorers[name]!.data, "/runner");
  for (const slug of Object.keys(tree.benchmarks).sort()) {
    const suite = tree.benchmarks[slug]!.suite;
    if (suite) checkRunner(suite.file, suite.data.correctnessScorer, "/correctnessScorer/runner");
  }

  // OFS103: exactly one foreman.
  const foremen = Object.keys(tree.workers).filter((n) => tree.workers[n]!.data.workerRole === "foreman");
  if (foremen.length !== 1) {
    diags.error("OFS103", factory?.file ?? "factory.yaml", `Expected exactly one worker with workerRole foreman, found ${foremen.length}`);
  }

  // OFS104 and OFS105: spawnableBy.
  const hasBlueprint = factory !== null && factory.data.blueprint !== undefined;
  for (const name of Object.keys(tree.workers).sort()) {
    const w = tree.workers[name]!;
    const list = w.data.spawnableBy;
    if (list === undefined) continue;
    if (hasBlueprint) diags.error("OFS105", w.file, "spawnableBy is not allowed when factory.yaml declares a blueprint", { path: "/spawnableBy" });
    if (!Array.isArray(list)) continue;
    list.forEach((n, i) => {
      if (str(n) && !Object.prototype.hasOwnProperty.call(tree.workers, n)) {
        diags.error("OFS104", w.file, `spawnableBy names unknown worker "${n}"`, { path: `/spawnableBy/${i}` });
      }
    });
  }
}
