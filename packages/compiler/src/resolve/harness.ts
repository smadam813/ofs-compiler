import { DEFAULT_HARNESS_TYPE, type HarnessAuth, type HarnessExtensions, type ResolvedHarness } from "@ofsc/shared";
import { isRecord, str } from "../validate/util.js";

const ENVIRONMENT: HarnessAuth = { source: "environment" };

const toAuth = (v: unknown): HarnessAuth => {
  if (isRecord(v) && v.source === "secret" && str(v.secretName)) return { source: "secret", secretName: v.secretName };
  return { source: "environment" };
};

const fresh = (type: string): ResolvedHarness => ({ type, model: "", auth: { ...ENVIRONMENT }, extensions: {} });

/** Applies one harness block (a default or a worker override) onto `h`. A different `type` discards what `h` held. */
function applyHarness(h: ResolvedHarness, block: Record<string, unknown>): ResolvedHarness {
  let out: ResolvedHarness = { ...h, auth: { ...h.auth }, extensions: { ...h.extensions } };
  if (str(block.type) && block.type !== out.type) out = fresh(block.type);
  if (typeof block.model === "string") out.model = block.model;
  if ("reasoningLevel" in block) {
    if (str(block.reasoningLevel)) out.reasoningLevel = block.reasoningLevel;
    else if (block.reasoningLevel === null || block.reasoningLevel === "") delete out.reasoningLevel;
  }
  if ("auth" in block) out.auth = block.auth === null ? { ...ENVIRONMENT } : toAuth(block.auth);
  if (isRecord(block["x-ofsc"])) out.extensions = { ...out.extensions, ...(block["x-ofsc"] as HarnessExtensions) };
  return out;
}

/** The effective harness of one worker, given the `workerDefaults` mapping and the worker's own front matter. */
export function resolveHarness(defaults: Record<string, unknown>, worker: Record<string, unknown>): ResolvedHarness {
  let h = fresh(DEFAULT_HARNESS_TYPE);
  if (isRecord(defaults.harness)) h = applyHarness(h, defaults.harness);
  else if (typeof defaults.model === "string") h.model = defaults.model;
  if (isRecord(worker.harness)) h = applyHarness(h, worker.harness);
  if (typeof worker.model === "string") h = { ...h, model: worker.model };
  return h;
}
