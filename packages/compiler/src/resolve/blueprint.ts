import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ResolvedEdge, ResolvedGate, ResolvedScope, ResolvedStage } from "@ofsc/shared";
import { normaliseText } from "../load/frontmatter.js";
import type { RawTree } from "../load/tree.js";
import { isRecord, setOwn, str } from "../validate/util.js";

/** `to` is a stage name or a list of { stage, when }; both become a list of edges. */
function edges(v: unknown): ResolvedEdge[] {
  if (str(v)) return [{ stage: v }];
  if (!Array.isArray(v)) return [];
  return v.flatMap((e): ResolvedEdge[] =>
    isRecord(e) && str(e.stage) ? [{ stage: e.stage, ...(str(e.when) ? { when: e.when } : {}) }] : []);
}

function gates(v: unknown): ResolvedGate[] {
  if (!isRecord(v)) return [];
  return Object.entries(v).flatMap(([name, g]): ResolvedGate[] =>
    isRecord(g) ? [{ name, ...(str(g.when) ? { when: g.when } : {}), prompt: str(g.prompt) ? g.prompt : "", outputs: str(g.outputs) ? g.outputs : "" }] : []);
}

function promptText(root: string, v: unknown): string {
  if (typeof v === "string") return v;
  if (isRecord(v) && str(v.file)) {
    try { return normaliseText(readFileSync(resolve(root, v.file), "utf8")); } catch { return ""; }
  }
  return "";
}

function resolveScope(root: string, scope: Record<string, unknown>): ResolvedScope {
  const stages: Record<string, ResolvedStage> = {};
  if (isRecord(scope.stages)) {
    for (const [name, s] of Object.entries(scope.stages)) {
      if (!isRecord(s)) continue;
      const common = {
        name,
        ...(str(s.displayName) ? { displayName: s.displayName } : {}),
        ...(str(s.description) ? { description: s.description } : {}),
        worker: str(s.worker) ? s.worker : "",
        ...(str(s.inputs) ? { inputs: s.inputs } : {}),
        ...(str(s.outputs) ? { outputs: s.outputs } : {}),
        gates: gates(s.gates),
        to: edges(s.to),
      };
      setOwn(stages, name, isRecord(s.stages)
        ? { kind: "scope", ...common, scope: resolveScope(root, s) }
        : { kind: "leaf", ...common, prompt: promptText(root, s.prompt) });
    }
  }
  return {
    worker: str(scope.worker) ? scope.worker : "",
    start: isRecord(scope.start) ? edges(scope.start.to) : [],
    stages,
  };
}

/** The factory's blueprint as a normalised scope tree, or null when there is none. */
export function resolveBlueprint(tree: RawTree): ResolvedScope | null {
  const bp = tree.factory?.data.blueprint;
  return isRecord(bp) ? resolveScope(tree.root, bp) : null;
}
