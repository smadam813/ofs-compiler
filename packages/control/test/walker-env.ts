import type { ResolvedEdge, ResolvedScope, ResolvedScopeStage, ResolvedStage } from "@ofsc/shared";
import type { Limits } from "../src/config.js";
import { Engine } from "../src/engine/engine.js";
import { walk } from "../src/engine/walker.js";
import type { WalkerDeps } from "../src/engine/walker.js";
import { toModel } from "../src/model.js";
import { RunService } from "../src/runs.js";
import { MemorySandboxDriver } from "../src/sandbox/driver.js";
import { EnvSecretProvider } from "../src/secrets.js";
import { MemoryStore } from "../src/store/memory.js";
import { ObservedStore } from "../src/store/observed.js";
import type { Store } from "../src/store/store.js";
import { factoryOf, ScriptedChannel } from "./fakes.js";

export const LIMITS: Limits = { visitsPerStage: 5, visitsPerTask: 30, harnessTurns: 100, turnTimeoutMs: 60_000, readyTimeoutMs: 60_000 };

export const scope = (worker: string, start: ResolvedEdge[] | string, stages: ResolvedStage[]): ResolvedScope => ({
  worker,
  start: typeof start === "string" ? [{ stage: start }] : start,
  stages: Object.fromEntries(stages.map((s) => [s.name, s])),
});

export const nested = (name: string, inner: ResolvedScope, to: ResolvedEdge[] | string): ResolvedScopeStage => ({
  kind: "scope", name, worker: inner.worker, gates: [],
  to: typeof to === "string" ? [{ stage: to }] : to,
  inputs: `inputs of ${name}`, outputs: `outputs of ${name}`, scope: inner,
});

/** Store, driver, channel, RunService and WalkerDeps for one factory, plus helpers to start and walk a task. */
export function setup(blueprint: ResolvedScope | null, workers: string[] = [], store: Store = new MemoryStore(), secrets: Record<string, string> = {}) {
  const model = toModel(factoryOf(blueprint, workers));
  const driver = new MemorySandboxDriver();
  const channel = new ScriptedChannel();
  const runs = new RunService({
    store, driver, channel, secrets: new EnvSecretProvider(secrets), model,
    target: { controlUrl: "ws://control:7879" }, limits: LIMITS,
  });
  const deps: WalkerDeps = { store, runs, model, limits: LIMITS };
  const start = async (prompt = "the task prompt"): Promise<number> => {
    const t = await store.createTask(prompt);
    await store.updateTask(t.id, { status: "running" });
    return t.id;
  };
  const go = async (id: number) => {
    await walk(deps, id, new AbortController().signal);
    return (await store.getTask(id))!;
  };
  const visits = async (id: number) => (await store.listVisits(id)).map((v) => ({ scope: v.scopeKey, stage: v.stage, n: v.n }));
  const events = async (id: number, type: string) => (await store.listEvents(id, 0)).filter((e) => e.type === type).map((e) => e.data);
  return { model, store, driver, channel, runs, deps, start, go, visits, events };
}

/** One store shared by the RunService and the engine, as main.ts builds it. */
export function engineEnv(blueprint: ResolvedScope | null, workers: string[] = []) {
  const store = new ObservedStore(new MemoryStore());
  const e = setup(blueprint, workers, store);
  const engine = new Engine(e.deps);
  return { ...e, store, engine };
}

/** A channel reply that signals when its turn starts and holds the turn open until released. */
export function hold(text = "held output") {
  let started!: () => void;
  let release!: () => void;
  const begun = new Promise<void>((r) => { started = r; });
  const released = new Promise<void>((r) => { release = r; });
  const reply = async (): Promise<string> => { started(); await released; return text; };
  return { reply, begun, release };
}
