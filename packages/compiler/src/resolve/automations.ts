import type { ResolvedAutomation, ResolvedTrigger } from "@ofsc/shared";
import type { RawTree } from "../load/tree.js";
import { isRecord, setOwn, str } from "../validate/util.js";

const OVERRIDES = ["harness", "mcpServers", "model", "requiredRepos", "runner", "secrets"];

/** A trigger without a provider and an event is kept with empty names, so that it never counts as one the runtime runs. */
function trigger(v: unknown): ResolvedTrigger[] {
  if (!isRecord(v)) return [];
  return [{ provider: str(v.provider) ? v.provider : "", event: str(v.event) ? v.event : "", filter: isRecord(v.filter) ? v.filter : {} }];
}

export function resolveAutomations(tree: RawTree): Record<string, ResolvedAutomation> {
  const out: Record<string, ResolvedAutomation> = {};
  for (const [name, doc] of Object.entries(tree.automations)) {
    const d = doc.data;
    setOwn(out, name, {
      name, enabled: d.enabled !== false, prompt: (doc.body ?? "").trim(),
      ...(str(d.stage) ? { stage: d.stage } : {}),
      ...(str(d.worker) ? { worker: d.worker } : {}),
      overrides: OVERRIDES.filter((k) => d[k] !== undefined),
      triggers: Array.isArray(d.triggers) ? d.triggers.flatMap(trigger) : [],
    });
  }
  return out;
}
