import { RESOLVED_MODEL_VERSION, SPEC_VERSION, type ResolvedFactory, type ResolvedRepository } from "@ofsc/shared";
import type { RawTree } from "../load/tree.js";
import { declaredRepos, findForeman } from "../validate/crossfile.js";
import { isRecord, str } from "../validate/util.js";
import { resolveAutomations } from "./automations.js";
import { resolveBlueprint } from "./blueprint.js";
import { resolveRunners, resolveWorkers } from "./workers.js";

const names = (docs: Record<string, unknown>): string[] => Object.keys(docs).sort();

/** The whole resolved model. `warnings` is empty; the caller fills it. */
export function resolveFactory(tree: RawTree): ResolvedFactory {
  const data = tree.factory?.data ?? {};
  const workers = resolveWorkers(tree);
  const rawRepos = Array.isArray(data.repositories) ? data.repositories : [];
  const repositories: ResolvedRepository[] = declaredRepos(tree).map((r) => {
    const raw = rawRepos.find((x) => isRecord(x) && x.owner === r.owner && x.name === r.name && (!str(x.codeForge) || x.codeForge === r.codeForge));
    return { ...r, deferred: isRecord(raw) && raw.deferred === true };
  });

  const secrets = new Set<string>(Array.isArray(data.secrets) ? data.secrets.filter(str) : []);
  for (const w of Object.values(workers)) {
    for (const s of w.secrets) secrets.add(s);
    if (w.harness.auth.source === "secret") secrets.add(w.harness.auth.secretName);
  }

  return {
    resolvedModelVersion: RESOLVED_MODEL_VERSION,
    specVersion: SPEC_VERSION,
    name: str(data.name) ? data.name : "",
    ...(str(data.description) ? { description: data.description } : {}),
    repositories,
    foreman: findForeman(tree) ?? "",
    workers,
    runners: resolveRunners(tree, workers),
    blueprint: resolveBlueprint(tree),
    automations: resolveAutomations(tree),
    secretNames: [...secrets].sort(),
    cloudProviders: data.cloudProviders ?? null,
    declared: {
      automations: names(tree.automations),
      webhooks: names(tree.webhooks),
      scorers: names(tree.scorers),
      benchmarks: names(tree.benchmarks),
      integrations: Array.isArray(data.integrations) ? data.integrations.flatMap((i) => (isRecord(i) && str(i.type) ? [i.type] : [])) : [],
    },
    warnings: [],
  };
}
