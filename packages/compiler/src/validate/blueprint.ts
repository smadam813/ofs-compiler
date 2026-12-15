import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { Diagnostics } from "../diagnostics.js";
import { normaliseText } from "../load/frontmatter.js";
import type { RawTree } from "../load/tree.js";
import { findForeman } from "./crossfile.js";
import { isRecord, str } from "./util.js";

export interface ScopeVisit { path: string[]; scope: Record<string, unknown>; depth: number }

const WHOLE_NUMBER = /^(0|[1-9][0-9]*)$/;

const has = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

/** Stages of a scope when `stages` is a mapping, else an empty list. Entries that are not mappings are kept; callers skip them. */
const stagesOf = (scope: Record<string, unknown>): [string, unknown][] => (isRecord(scope.stages) ? Object.entries(scope.stages) : []);

/** The root scope first, then each nested scope depth first. `path` holds the names of the wrapper stages from the root. */
export function walkScopes(blueprint: Record<string, unknown>): ScopeVisit[] {
  const out: ScopeVisit[] = [];
  const visit = (scope: Record<string, unknown>, path: string[]): void => {
    out.push({ path, scope, depth: path.length });
    for (const [name, stage] of stagesOf(scope)) {
      if (isRecord(stage) && isRecord(stage.stages)) visit(stage, [...path, name]);
    }
  };
  visit(blueprint, []);
  return out;
}

/** Every stage name in every scope, in walk order. */
export function allStageNames(blueprint: Record<string, unknown>): string[] {
  return walkScopes(blueprint).flatMap((v) => stagesOf(v.scope).map(([name]) => name));
}

/** Target names of an `to` value (a string, or a list of { stage }); values of the wrong type are skipped. */
function targets(to: unknown): string[] {
  if (str(to)) return [to];
  if (!Array.isArray(to)) return [];
  return to.flatMap((e) => (isRecord(e) && str(e.stage) ? [e.stage] : []));
}

const pointer = (path: string[]): string => "/blueprint" + path.map((p) => `/stages/${p}`).join("");

/** Why a prompt file is unusable, or null. Each path segment is checked with lstat, so links are never followed. */
function promptProblem(root: string, file: string): string | null {
  if (isAbsolute(file)) return "is outside the Factory root";
  const abs = resolve(root, file);
  const rel = relative(root, abs);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return "is outside the Factory root";
  let cur = root;
  const parts = rel.split(sep);
  for (let i = 0; i < parts.length; i++) {
    cur = resolve(cur, parts[i]!);
    let st;
    try { st = lstatSync(cur); } catch { return "does not exist"; }
    if (st.isSymbolicLink()) return "is a symbolic link or goes through one, so it is not a regular file";
    if (i < parts.length - 1) { if (!st.isDirectory()) return "is not a regular file"; }
    else if (!st.isFile()) return "is not a regular file";
  }
  let text;
  try { text = readFileSync(abs, "utf8"); } catch { return "cannot be read"; }
  return normaliseText(text).trim() === "" ? "is empty" : null;
}

/** OFS120 to OFS127. Skips every value of the wrong type, because schema validation may already have failed. */
export function checkBlueprint(tree: RawTree, diags: Diagnostics): void {
  const factory = tree.factory;
  if (!factory || !isRecord(factory.data.blueprint)) return;
  const file = factory.file;
  const blueprint = factory.data.blueprint;
  const foreman = findForeman(tree);
  const visits = walkScopes(blueprint);

  // OFS120: the root scope's worker is the foreman.
  if (str(blueprint.worker) && foreman !== null && blueprint.worker !== foreman) {
    diags.error("OFS120", file, `Root scope's worker "${blueprint.worker}" is not the foreman "${foreman}"`, { path: "/blueprint/worker" });
  }

  // OFS121: a stage's or nested scope's worker is declared.
  const checkWorker = (owner: Record<string, unknown>, path: string): void => {
    if (str(owner.worker) && !has(tree.workers, owner.worker)) {
      diags.error("OFS121", file, `Worker "${owner.worker}" is not a declared worker`, { path: `${path}/worker` });
    }
  };

  checkWorker(blueprint, "/blueprint");

  // OFS122: stage names are unique across the whole blueprint.
  const seen = new Set<string>();
  // OFS125 edges between workers, and scopes already reported.
  const edges: { from: string; to: string; path: string[] }[] = [];
  const reported125 = new Set<string>();
  const report125 = (path: string[], message: string): void => {
    const key = path.join("\0");
    if (reported125.has(key)) return;
    reported125.add(key);
    diags.error("OFS125", file, message, { path: pointer(path) });
  };

  for (const { path, scope, depth } of visits) {
    const ptr = pointer(path);
    const stages = stagesOf(scope);
    const names = new Set(stages.map(([n]) => n));

    if (depth > 0) {
      checkWorker(scope, ptr);
      const parent = visits.find((v) => v.depth === depth - 1 && v.path.every((p, i) => p === path[i]))!;
      if (str(scope.worker) && str(parent.scope.worker)) edges.push({ from: parent.scope.worker, to: scope.worker, path });
      if (str(scope.worker) && scope.worker === foreman) report125(path, `The foreman is staffed on nested scope "${path.join("/")}"`);
    }

    // OFS123: edges stay among siblings or go to `end`; start never goes to `end`.
    const badTargets = (to: unknown, allowEnd: boolean): string[] =>
      targets(to).filter((t) => !(names.has(t) || (allowEnd && t === "end")));
    if (isRecord(scope.start)) {
      const bad = badTargets(scope.start.to, false);
      if (bad.length > 0) diags.error("OFS123", file, `start.to targets ${bad.map((b) => `"${b}"`).join(", ")}, which is not a sibling stage`, { path: `${ptr}/start/to` });
    }

    for (const [name, stage] of stages) {
      if (!isRecord(stage)) continue;
      const sptr = `${ptr}/stages/${name}`;

      // OFS122
      if (seen.has(name)) diags.error("OFS122", file, `Stage name "${name}" is used more than once in the blueprint`, { path: sptr });
      seen.add(name);

      // OFS127: a gate named with a whole number loses its declared order (integer-like keys sort first).
      if (isRecord(stage.gates)) {
        for (const gate of Object.keys(stage.gates)) {
          if (WHOLE_NUMBER.test(gate)) diags.error("OFS127", file, `Gate name "${gate}" is a whole number, so its declared order cannot be preserved`, { path: `${sptr}/gates/${gate}` });
        }
      }

      // OFS121 for leaves (nested scopes were checked as scopes above).
      if (!isRecord(stage.stages)) checkWorker(stage, sptr);

      // OFS125: the foreman on a stage inside a nested scope.
      if (depth > 0 && !isRecord(stage.stages) && str(stage.worker) && stage.worker === foreman) {
        report125([...path, name], `The foreman is staffed on stage "${name}" inside nested scope "${path.join("/")}"`);
      }

      const bad = badTargets(stage.to, true);
      if (bad.length > 0) diags.error("OFS123", file, `Stage "${name}" has an edge to ${bad.map((b) => `"${b}"`).join(", ")}, which is not a sibling stage or end`, { path: `${sptr}/to` });

      // OFS126: prompt file.
      if (isRecord(stage.prompt) && str(stage.prompt.file)) {
        const problem = promptProblem(tree.root, stage.prompt.file);
        if (problem !== null) diags.error("OFS126", file, `Prompt file "${stage.prompt.file}" ${problem}`, { path: `${sptr}/prompt/file` });
      }
    }

    // OFS124: `end` is reachable from `start` over the edges as written.
    if (isRecord(scope.start) && isRecord(scope.stages)) {
      const stageMap = scope.stages;
      const queue = targets(scope.start.to);
      const visited = new Set<string>();
      let reachesEnd = false;
      while (queue.length > 0) {
        const t = queue.shift()!;
        if (t === "end") { reachesEnd = true; break; }
        if (visited.has(t) || !has(stageMap, t)) continue;
        visited.add(t);
        const s = stageMap[t];
        if (isRecord(s)) queue.push(...targets(s.to));
      }
      if (!reachesEnd) diags.error("OFS124", file, `"end" is not reachable from start${path.length > 0 ? ` in scope "${path.join("/")}"` : ""}`, { path: ptr });
    }
  }

  // OFS125: any cycle in the containment graph (worker of a scope -> worker of each scope nested directly inside).
  const adj = new Map<string, string[]>();
  for (const e of edges) adj.set(e.from, [...(adj.get(e.from) ?? []), e.to]);
  const reaches = (from: string, goal: string, seenNodes = new Set<string>()): boolean => {
    if (from === goal) return true;
    if (seenNodes.has(from)) return false;
    seenNodes.add(from);
    return (adj.get(from) ?? []).some((n) => reaches(n, goal, seenNodes));
  };
  for (const e of edges) {
    if (reaches(e.to, e.from)) report125(e.path, `Worker containment is cyclic: "${e.from}" contains "${e.to}", which contains "${e.from}"`);
  }
}
