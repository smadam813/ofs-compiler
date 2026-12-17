import { checkoutDir } from "@ofsc/shared";
import type { ResolvedFactory, ResolvedRunner } from "@ofsc/shared";
import type { Diagnostics } from "../diagnostics.js";
import { checkAutomations } from "./automation-check.js";
import { slug } from "./names.js";

/** Sorted, distinct runner names of all workers. */
export function runnersInUse(f: ResolvedFactory): string[] {
  return [...new Set(Object.values(f.workers).map((w) => w.runner))].sort();
}

const workerFile = (name: string): string => `workers/${name}/worker.md`;
const runnerFile = (name: string): string => `runners/${name}.yaml`;
const list = (names: string[]): string => names.join(", ");
/** An emitted identifier (image name component, service and directory name). */
const IDENTIFIER = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;
/** The OFS_ names a factory may use: they configure the model, not the runtime. */
const MODEL_SECRETS = ["OFS_MODEL_BASE_URL", "OFS_MODEL_API_KEY"];
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** The characters a Docker image reference can hold; anything else would change the meaning of the Dockerfile's FROM line. */
const IMAGE_REF = /^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/;
const fileFor = (names: string[], of: (n: string) => string): string => (names.length === 1 ? of(names[0]!) : "factory.yaml");

/** Decides, for the Docker Compose target, which declared features are errors, warnings, or run. */
export function checkComposeTarget(f: ResolvedFactory, diags: Diagnostics): void {
  const workers = Object.values(f.workers);
  const inUse = runnersInUse(f);
  const usedRunners = inUse.map((n) => f.runners[n]).filter((r): r is ResolvedRunner => r !== undefined);

  const withHooks = workers.filter((w) => w.hooks.length > 0).map((w) => w.name).sort();
  if (withHooks.length > 0) {
    diags.error("OFS200", fileFor(withHooks, workerFile), `Hooks are not enforced by the Compose target; effective for worker(s): ${list(withHooks)}.`);
  }
  const withPolicy = workers.filter((w) => w.networkPolicy !== null).map((w) => w.name).sort();
  if (withPolicy.length > 0) {
    diags.error("OFS201", fileFor(withPolicy, workerFile), `Network policies are not enforced by the Compose target; effective for worker(s): ${list(withPolicy)}.`);
  }
  if (f.cloudProviders !== null && f.cloudProviders !== undefined) {
    diags.error("OFS202", "factory.yaml", "cloudProviders is declared, but the Compose target cannot provide cloud credentials.");
  }

  const nonLinux = usedRunners.filter((r) => r.os !== "linux").map((r) => r.name);
  if (nonLinux.length > 0) {
    diags.error("OFS204", fileFor(nonLinux, runnerFile), `The Compose target runs Linux containers only; runner(s) in use that are macOS or Windows: ${list(nonLinux)}.`);
  }
  const computerUse = usedRunners.filter((r) => r.computerUse).map((r) => r.name);
  if (computerUse.length > 0) {
    diags.error("OFS205", fileFor(computerUse, runnerFile), `The Compose target cannot provide computer use; runner(s) in use that set capabilities.computerUse: ${list(computerUse)}.`);
  }

  const forges = [...new Set(f.repositories.filter((r) => r.codeForge !== "github").map((r) => r.codeForge))].sort();
  if (forges.length > 0) {
    diags.error("OFS206", "factory.yaml", `The Compose target supports the github code forge only; found: ${list(forges)}.`);
  }
  const badHarness = workers.filter((w) => w.harness.type !== "claude-code").map((w) => w.name).sort();
  if (badHarness.length > 0) {
    diags.error("OFS207", fileFor(badHarness, workerFile), `The Compose target runs the claude-code harness only; worker(s) with another harness type: ${list(badHarness)}.`);
  }

  checkCollisions(Object.keys(f.workers), "worker", workerFile, diags);
  checkCollisions(Object.keys(f.runners), "runner", runnerFile, diags);

  const noModel = workers.filter((w) => w.harness.model.trim() === "").map((w) => w.name).sort();
  if (noModel.length > 0) {
    diags.error("OFS209", fileFor(noModel, workerFile), `Every worker needs a harness model; worker(s) whose effective model is empty: ${list(noModel)}.`);
  }
  const badIdentifier = (kind: string, name: string, file: string, path?: string): void => {
    if (IDENTIFIER.test(slug(name))) return;
    diags.error("OFS210", file, `The ${kind} name ${JSON.stringify(name)} produces the identifier ${JSON.stringify(slug(name))}, which is not a valid image or service name.`, path === undefined ? undefined : { path });
  };
  badIdentifier("factory", f.name, "factory.yaml", "/name");
  for (const w of workers.map((x) => x.name).sort()) badIdentifier("worker", w, workerFile(w));
  for (const r of inUse) badIdentifier("runner", r, f.runners[r] === undefined ? "factory.yaml" : runnerFile(r));
  const badSecrets = f.secretNames.filter((s) => !ENV_NAME.test(s));
  if (badSecrets.length > 0) {
    diags.error("OFS211", "factory.yaml", `Secret names must be valid environment variable names ([A-Za-z_][A-Za-z0-9_]*); found: ${badSecrets.map((s) => JSON.stringify(s)).join(", ")}.`);
  }
  const runtimeOwned = [...new Set([...f.secretNames, ...workers.flatMap((w) => (w.harness.auth.source === "secret" ? [w.harness.auth.secretName] : []))])]
    .filter((s) => s.startsWith("OFS_") && !MODEL_SECRETS.includes(s)).sort();
  if (runtimeOwned.length > 0) {
    diags.error("OFS213", "factory.yaml", `Secret names starting with OFS_ belong to the runtime (only ${MODEL_SECRETS.join(" and ")} may be used); found: ${list(runtimeOwned)}.`);
  }
  const byDir = new Map<string, string[]>();
  for (const r of f.repositories) {
    const dir = checkoutDir(r, f.repositories);
    byDir.set(dir, [...(byDir.get(dir) ?? []), `${r.owner}/${r.name}`]);
  }
  for (const [dir, repos] of byDir) {
    if (repos.length > 1) diags.error("OFS214", "factory.yaml", `Repositories ${list(repos)} would all be checked out into the folder "${dir}".`);
  }
  for (const r of usedRunners) {
    if (r.image !== undefined && !IMAGE_REF.test(r.image)) {
      diags.error("OFS212", runnerFile(r.name), `Runner "${r.name}" has a dockerImage ${JSON.stringify(r.image)} that is not a plain image reference (letters, digits and . _ / : @ - only).`, { path: "/platform/linux/dockerImage" });
    }
  }

  const d = f.declared;
  const automationsNotRun = checkAutomations(f, diags);
  const notRun: [string, string[], string, string][] = [
    ["OFS250", automationsNotRun, "Automations", "automations"],
    ["OFS251", d.webhooks, "Webhooks", "webhooks"],
    ["OFS252", d.scorers, "Scorers", "scorers"],
    ["OFS253", d.benchmarks, "Benchmarks", "benchmarks"],
  ];
  for (const [code, names, label, dir] of notRun) {
    if (names.length > 0) diags.warn(code, "factory.yaml", `${label} are not executed by the Compose target: ${list(names)} (${dir}/).`);
  }
  if (d.integrations.length > 0) {
    diags.warn("OFS254", "factory.yaml", `Integrations are not connected by the Compose target: ${list(d.integrations)}.`);
  }

  const reasoning = workers.filter((w) => w.harness.reasoningLevel !== undefined).map((w) => w.name).sort();
  if (reasoning.length > 0) {
    diags.warn("OFS255", fileFor(reasoning, workerFile), `harness.reasoningLevel is ignored by the Compose target; set for worker(s): ${list(reasoning)}.`);
  }
  const registry = usedRunners.filter((r) => r.registryCredentialSecretName !== undefined).map((r) => r.name);
  if (registry.length > 0) {
    diags.warn("OFS256", fileFor(registry, runnerFile), `registryCredentialSecretName is ignored by the Compose target; set on runner(s): ${list(registry)}.`);
  }
  const used = new Set(inUse);
  const unused = Object.values(f.runners).filter((r) => r.os !== "linux" && !used.has(r.name)).map((r) => r.name).sort();
  if (unused.length > 0) {
    diags.warn("OFS257", fileFor(unused, runnerFile), `macOS or Windows runner(s) declared but unused: ${list(unused)}.`);
  }
  if (f.blueprint === null) {
    const others = workers.filter((w) => w.name !== f.foreman).map((w) => w.name).sort();
    if (others.length > 0) {
      diags.warn("OFS258", "factory.yaml", `There is no blueprint, so workers other than the foreman never run: ${list(others)}.`);
    }
  }
}

function checkCollisions(names: string[], kind: string, file: (n: string) => string, diags: Diagnostics): void {
  const sorted = [...names].sort();
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length; j++) {
      const a = sorted[i]!, b = sorted[j]!;
      if (slug(a) === slug(b)) {
        diags.error("OFS208", file(a), `${kind} names "${a}" and "${b}" both produce the identifier "${slug(a)}".`);
      }
    }
  }
}
