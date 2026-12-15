import type { ResolvedEdge, ResolvedFactory, ResolvedLeafStage, ResolvedScope, ResolvedWorker } from "@ofsc/shared";

const workerOf = (name: string, role: ResolvedWorker["role"]): ResolvedWorker => ({
  name, role, prompt: `You are ${name}.`,
  harness: { type: "claude-code", model: "m", auth: { source: "environment" }, extensions: {} },
  runner: "r", secrets: [], mcpServers: {}, networkPolicy: null, hooks: [], requiredRepos: [], skills: [],
});

/** A resolved factory for tests: the foreman first, then the named workers; model "m", runner "r", no secrets. */
export function factoryOf(blueprint: ResolvedScope | null, workers: string[] = []): ResolvedFactory {
  const all: Record<string, ResolvedWorker> = { foreman: workerOf("foreman", "foreman") };
  for (const w of workers) if (!all[w]) all[w] = workerOf(w, "custom");
  return {
    resolvedModelVersion: 1, specVersion: "0.2.0", name: "test-factory",
    repositories: [], foreman: "foreman", workers: all,
    runners: { r: { name: "r", os: "linux", image: "img", setupCommands: [], computerUse: false } },
    blueprint, secretNames: [], cloudProviders: null,
    declared: { automations: [], webhooks: [], scorers: [], benchmarks: [], integrations: [] },
    warnings: [],
  };
}

/** A leaf stage. A string `to` is one unconditional edge to that stage. */
export function leaf(name: string, worker: string, to: ResolvedEdge[] | string, extra: Partial<ResolvedLeafStage> = {}): ResolvedLeafStage {
  return {
    kind: "leaf", name, worker, gates: [],
    to: typeof to === "string" ? [{ stage: to }] : to,
    inputs: `inputs of ${name}`, outputs: `outputs of ${name}`, prompt: `Do the ${name} work.`,
    ...extra,
  };
}
