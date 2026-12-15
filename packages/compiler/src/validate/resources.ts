import type { Diagnostics } from "../diagnostics.js";
import type { RawDoc, RawTree } from "../load/tree.js";
import { allStageNames } from "./blueprint.js";
import { declaredRepos, matchRepo } from "./crossfile.js";
import { isRecord, str } from "./util.js";

const has = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const CREDENTIAL_HEADERS = new Set(["authorization", "proxy-authorization", "cookie", "set-cookie"]);

const sorted = <T>(rec: Record<string, T>): [string, T][] => Object.keys(rec).sort().map((k) => [k, rec[k]!]);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter(str) : []);

/** OFS130 to OFS171. Skips every value of the wrong type, because schema validation may already have failed. */
export function checkResources(tree: RawTree, diags: Diagnostics): void {
  const factory = tree.factory;
  const blueprint = factory && isRecord(factory.data.blueprint) ? factory.data.blueprint : null;
  const stageNames = new Set(blueprint ? allStageNames(blueprint) : []);
  const workerExists = (n: string): boolean => has(tree.workers, n);

  // OFS130 to OFS132: automations.
  for (const [, doc] of sorted(tree.automations)) {
    const d = doc.data;
    if (str(d.worker) && !workerExists(d.worker)) diags.error("OFS130", doc.file, `Automation worker "${d.worker}" does not exist`, { path: "/worker" });
    if (str(d.stage) && !stageNames.has(d.stage)) {
      diags.error("OFS131", doc.file, blueprint ? `Automation stage "${d.stage}" is not in the blueprint` : `Automation stage "${d.stage}" needs a blueprint, and there is none`, { path: "/stage" });
    }
    if (Array.isArray(d.triggers)) {
      const unnamed = d.triggers.filter((t) => isRecord(t) && isRecord(t.schedule) && (t.schedule.name === undefined || t.schedule.name === null || t.schedule.name === "")).length;
      if (unnamed > 1) diags.error("OFS132", doc.file, "At most one inline schedule may omit name", { path: "/triggers" });
    }
  }

  // OFS140: webhooks.
  for (const [, doc] of sorted(tree.webhooks)) {
    const h = doc.data.deliveryIdHeader;
    if (!str(h)) continue;
    if (!HEADER_NAME.test(h)) diags.error("OFS140", doc.file, `deliveryIdHeader "${h}" is not a valid HTTP header name`, { path: "/deliveryIdHeader" });
    else if (CREDENTIAL_HEADERS.has(h.toLowerCase())) diags.error("OFS140", doc.file, `deliveryIdHeader "${h}" names a credential-bearing header`, { path: "/deliveryIdHeader" });
  }

  // OFS150 to OFS153: scorers.
  const scorerNames = new Map<string, string>();
  for (const [, doc] of sorted(tree.scorers)) {
    const d = doc.data;
    if ((doc.body ?? "").trim() === "") diags.error("OFS150", doc.file, "Scorer body (the rubric) is empty");
    checkTargets(doc, strings(d.workers), strings(d.stages), "OFS151", "Scorer");
    if (str(d.name)) {
      if (scorerNames.has(d.name)) diags.error("OFS152", doc.file, `Scorer name "${d.name}" is already used by ${scorerNames.get(d.name)}`, { path: "/name" });
      else scorerNames.set(d.name, doc.file);
    }
    checkLabels(doc);
  }

  // OFS161 to OFS164: benchmark suites.
  const suiteNames = new Map<string, string>();
  for (const [, bench] of sorted(tree.benchmarks)) {
    const suite = bench.suite;
    if (!suite) continue;
    const d = suite.data;
    if (str(d.name)) {
      if (suiteNames.has(d.name)) diags.error("OFS161", suite.file, `Suite name "${d.name}" is already used by ${suiteNames.get(d.name)}`, { path: "/name" });
      else suiteNames.set(d.name, suite.file);
    }
    checkTargets(suite, str(d.worker) ? [d.worker] : [], str(d.stage) ? [d.stage] : [], "OFS162", "Suite");
    if (Array.isArray(d.tasks)) {
      const listed = new Set(strings(d.tasks));
      for (const t of [...listed].sort()) {
        if (!has(bench.tasks, t)) diags.error("OFS163", suite.file, `Suite lists task "${t}" but tasks/${t}.yaml does not exist`, { path: "/tasks" });
      }
      for (const t of Object.keys(bench.tasks).sort()) {
        if (!listed.has(t)) diags.error("OFS163", bench.tasks[t]!.file, `Task file "${t}" is not listed in the suite's tasks`);
      }
    } else if (d.tasks === undefined) {
      for (const t of Object.keys(bench.tasks).sort()) diags.error("OFS163", bench.tasks[t]!.file, `Task file "${t}" is not listed in the suite's tasks`);
    }
    if (Array.isArray(d.configurations)) {
      const seen = new Set<string>();
      d.configurations.forEach((c, i) => {
        if (!isRecord(c)) return;
        if (str(c.name)) {
          if (seen.has(c.name)) diags.error("OFS164", suite.file, `Configuration name "${c.name}" is duplicated`, { path: `/configurations/${i}/name` });
          seen.add(c.name);
        }
        if (!Array.isArray(c.workers)) return;
        c.workers.forEach((w, j) => {
          if (isRecord(w) && str(w.worker) && !workerExists(w.worker)) {
            diags.error("OFS164", suite.file, `Configuration names unknown worker "${w.worker}"`, { path: `/configurations/${i}/workers/${j}/worker` });
          }
        });
      });
    }
  }

  // OFS170 and OFS171: hooks at the top level, in workerDefaults, and on each worker.
  const repos = declaredRepos(tree);
  const checkHooks = (file: string, hooks: unknown, base: string): void => {
    if (!Array.isArray(hooks)) return;
    hooks.forEach((h, i) => {
      if (!isRecord(h)) return;
      const at = `${base}/${i}`;
      const r = h.repository;
      const hasRepo = isRecord(r);
      if (hasRepo && str(r.owner) && str(r.name)) {
        const ref = { owner: r.owner, name: r.name, ...(str(r.codeForge) ? { codeForge: r.codeForge } : {}) };
        if (matchRepo(ref, repos) === "none") diags.error("OFS170", file, `Hook repository ${r.owner}/${r.name} is not a repository of the factory`, { path: `${at}/repository` });
      }
      if (!str(h.path) || (h.repository !== undefined && !hasRepo)) return;
      const p = h.path;
      if (hasRepo) {
        if (p.startsWith("/") || p.includes("\\") || /^[A-Za-z]:/.test(p) || p.split("/").includes("..")) {
          diags.error("OFS171", file, `Hook path "${p}" must be relative to the repository, use "/" and have no ".." segment`, { path: `${at}/path` });
        }
      } else if (!p.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(p)) {
        diags.error("OFS171", file, `Hook path "${p}" must be absolute when no repository is given`, { path: `${at}/path` });
      }
    });
  };
  if (factory) {
    checkHooks(factory.file, factory.data.hooks, "/hooks");
    if (isRecord(factory.data.workerDefaults)) checkHooks(factory.file, factory.data.workerDefaults.hooks, "/workerDefaults/hooks");
  }
  for (const [, w] of sorted(tree.workers)) checkHooks(w.file, w.data.hooks, "/hooks");

  /** Worker and stage targets of a scorer or suite. */
  function checkTargets(doc: RawDoc, workers: string[], stages: string[], code: string, what: string): void {
    for (const w of workers) if (!workerExists(w)) diags.error(code, doc.file, `${what} targets unknown worker "${w}"`);
    for (const s of stages) {
      if (!blueprint) diags.error(code, doc.file, `${what} targets stage "${s}" but there is no blueprint`);
      else if (!stageNames.has(s)) diags.error(code, doc.file, `${what} targets unknown stage "${s}"`);
    }
  }

  function checkLabels(doc: RawDoc): void {
    const { labels, passingScore } = doc.data;
    if (!Array.isArray(labels)) return;
    const values = new Set<string>();
    const scores: number[] = [];
    labels.forEach((l, i) => {
      if (!isRecord(l)) return;
      if (str(l.value)) {
        if (values.has(l.value)) diags.error("OFS153", doc.file, `Label value "${l.value}" is not unique`, { path: `/labels/${i}/value` });
        values.add(l.value);
      }
      if (typeof l.score === "number") scores.push(l.score);
    });
    if (typeof passingScore !== "number" || scores.length === 0) return;
    if (!scores.some((s) => s >= passingScore)) diags.error("OFS153", doc.file, "No label scores at or above passingScore", { path: "/labels" });
    if (!scores.some((s) => s < passingScore)) diags.error("OFS153", doc.file, "No label scores below passingScore", { path: "/labels" });
  }
}
