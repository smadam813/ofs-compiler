import { readFileSync } from "node:fs";
import { join } from "node:path";
import { COMPOSE_TARGET_FILE, RESOLVED_MODEL_VERSION } from "@ofsc/shared";
import type { ComposeTarget, ResolvedFactory, ResolvedScope, ResolvedStage } from "@ofsc/shared";

const RESOLVED_FILE = "factory.resolved.json";

export interface FactoryModel { factory: ResolvedFactory; root: ResolvedScope }

/** A factory with no blueprint is walked as one stage, "task", staffed by the foreman, leading to end. */
export function toModel(factory: ResolvedFactory): FactoryModel {
  if (factory.blueprint) return { factory, root: factory.blueprint };
  const root: ResolvedScope = {
    worker: factory.foreman,
    start: [{ stage: "task" }],
    stages: {
      task: {
        kind: "leaf", name: "task", worker: factory.foreman, gates: [], to: [{ stage: "end" }],
        prompt: "Do the task you were given.",
      },
    },
  };
  return { factory, root };
}

function readJson(dir: string, file: string): unknown {
  let text: string;
  try { text = readFileSync(join(dir, file), "utf8"); }
  catch (e) { throw new Error(`Cannot read ${file} in ${dir}: ${(e as Error).message}`); }
  try { return JSON.parse(text); }
  catch (e) { throw new Error(`${file} is not valid JSON: ${(e as Error).message}`); }
}

export function loadEmitted(dir: string): { model: FactoryModel; target: ComposeTarget } {
  const factory = readJson(dir, RESOLVED_FILE) as ResolvedFactory | null;
  if (!factory || typeof factory !== "object" || factory.resolvedModelVersion !== RESOLVED_MODEL_VERSION) {
    throw new Error(`${RESOLVED_FILE} has an unsupported resolvedModelVersion (expected ${RESOLVED_MODEL_VERSION})`);
  }
  const target = readJson(dir, COMPOSE_TARGET_FILE) as ComposeTarget;
  if (!target || typeof target !== "object") throw new Error(`${COMPOSE_TARGET_FILE} is not an object`);
  return { model: toModel(factory), target };
}

export function scopeAt(m: FactoryModel, scope: string[]): ResolvedScope {
  let cur = m.root;
  for (const name of scope) {
    const s = Object.hasOwn(cur.stages, name) ? cur.stages[name] : undefined;
    if (!s) throw new Error(`No stage "${name}" in scope path [${scope.join(", ")}]`);
    if (s.kind !== "scope") throw new Error(`Stage "${name}" in scope path [${scope.join(", ")}] is not a scope`);
    cur = s.scope;
  }
  return cur;
}

export function stageAt(m: FactoryModel, scope: string[], name: string): ResolvedStage {
  const s = scopeAt(m, scope).stages;
  const stage = Object.hasOwn(s, name) ? s[name] : undefined;
  if (!stage) throw new Error(`No stage "${name}" in scope [${scope.join(", ")}]`);
  return stage;
}

/** The run that drives a scope: root -> ([], foreman); nested -> (parent path, the scope's worker). */
export function driverOf(m: FactoryModel, scope: string[]): { scope: string[]; worker: string } {
  if (scope.length === 0) return { scope: [], worker: m.factory.foreman };
  return { scope: scope.slice(0, -1), worker: scopeAt(m, scope).worker };
}
