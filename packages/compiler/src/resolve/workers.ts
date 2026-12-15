import {
  DEFAULT_RUNNER, DEFAULT_RUNNER_NAME, type HookSource, type McpServer, type NetworkPolicy, type RepoRef,
  type ResolvedRunner, type ResolvedSkill, type ResolvedWorker, type WorkerRole,
} from "@ofsc/shared";
import type { RawTree } from "../load/tree.js";
import { declaredRepos, matchRepo } from "../validate/crossfile.js";
import { isRecord, setOwn, str } from "../validate/util.js";
import { resolveHarness } from "./harness.js";

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter(str) : []);

/** The declared repository a reference names; an unmatched reference keeps its own fields. */
function repoRef(v: unknown, repos: RepoRef[]): RepoRef | null {
  if (!isRecord(v) || !str(v.owner) || !str(v.name)) return null;
  const ref = { owner: v.owner, name: v.name, ...(str(v.codeForge) ? { codeForge: v.codeForge } : {}) };
  const hit = matchRepo(ref, repos);
  return typeof hit === "object" ? hit : { owner: ref.owner, name: ref.name, codeForge: ref.codeForge ?? "github" };
}

function hookSource(v: unknown, repos: RepoRef[]): HookSource | null {
  if (!isRecord(v) || !str(v.format) || !str(v.path)) return null;
  const repository = v.repository === undefined ? null : repoRef(v.repository, repos);
  return {
    format: v.format, path: v.path, ...(repository ? { repository } : {}),
    strict: v.strict === true, onAsk: v.onAsk === "fail_run" ? "fail_run" : "deny", allowDeferred: v.allowDeferred === true,
  };
}

const hookList = (v: unknown, repos: RepoRef[]): HookSource[] =>
  Array.isArray(v) ? v.flatMap((h) => hookSource(h, repos) ?? []) : [];

const ROLES = ["foreman", "triage", "spec", "implement", "review", "verify", "custom"];

export function resolveWorkers(tree: RawTree): Record<string, ResolvedWorker> {
  const factory = tree.factory?.data ?? {};
  const defaults = isRecord(factory.workerDefaults) ? factory.workerDefaults : {};
  const repos = declaredRepos(tree);
  const out: Record<string, ResolvedWorker> = {};

  for (const [name, raw] of Object.entries(tree.workers)) {
    const d = raw.data;
    const role = (typeof d.workerRole === "string" && ROLES.includes(d.workerRole) ? d.workerRole : "custom") as WorkerRole;
    const secrets = Array.isArray(d.secrets) ? strings(d.secrets) : strings(defaults.secrets);
    const mcp = isRecord(d.mcpServers) ? d.mcpServers
      : isRecord(defaults.mcpServers) ? defaults.mcpServers
      : isRecord(factory.mcpServers) ? factory.mcpServers : {};
    const policy = isRecord(d.networkPolicy) ? d.networkPolicy : isRecord(factory.networkPolicy) ? factory.networkPolicy : null;
    const ownHooks = Array.isArray(d.hooks) ? d.hooks : defaults.hooks;
    const skills = new Map<string, ResolvedSkill>();
    for (const s of [...tree.skills, ...raw.skills]) skills.set(s.name, { name: s.name, path: `workers/${name}/skills/${s.name}` });

    setOwn(out, name, {
      name, role,
      ...(str(d.description) ? { description: d.description } : {}),
      prompt: raw.body ?? "",
      harness: resolveHarness(defaults, d),
      runner: str(d.runner) ? d.runner : str(defaults.runner) ? defaults.runner : DEFAULT_RUNNER_NAME,
      secrets,
      mcpServers: mcp as Record<string, McpServer>,
      networkPolicy: policy as NetworkPolicy | null,
      hooks: [...hookList(ownHooks, repos), ...hookList(factory.hooks, repos)],
      requiredRepos: Array.isArray(d.requiredRepos) ? d.requiredRepos.flatMap((r) => repoRef(r, repos) ?? []) : [],
      skills: [...skills.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    });
  }
  return out;
}

export function resolveRunners(tree: RawTree, workers: Record<string, ResolvedWorker>): Record<string, ResolvedRunner> {
  const out: Record<string, ResolvedRunner> = {};
  for (const [name, doc] of Object.entries(tree.runners)) {
    const d = doc.data;
    const platform = isRecord(d.platform) ? d.platform : {};
    const linux = isRecord(platform.linux) ? platform.linux : {};
    const mac = isRecord(platform.mac) ? platform.mac : {};
    const shape = isRecord(d.instanceShape) ? d.instanceShape : {};
    const caps = isRecord(d.capabilities) ? d.capabilities : {};
    const os = platform.os === "macos" || platform.os === "windows" ? platform.os : "linux";
    setOwn(out, name, {
      name, os,
      ...(platform.arch === "x86_64" || platform.arch === "aarch64" ? { arch: platform.arch } : {}),
      ...(str(linux.dockerImage) ? { image: linux.dockerImage } : {}),
      ...(str(mac.version) ? { macVersion: mac.version } : {}),
      ...(typeof shape.vcpus === "number" ? { vcpus: shape.vcpus } : {}),
      ...(typeof shape.memoryGb === "number" ? { memoryGb: shape.memoryGb } : {}),
      setupCommands: strings(d.setupCommands),
      computerUse: caps.computerUse === true,
      ...(str(linux.registryCredentialSecretName) ? { registryCredentialSecretName: linux.registryCredentialSecretName } : {}),
    });
  }
  if (!Object.prototype.hasOwnProperty.call(out, DEFAULT_RUNNER_NAME) && Object.values(workers).some((w) => w.runner === DEFAULT_RUNNER_NAME)) {
    out[DEFAULT_RUNNER_NAME] = { ...DEFAULT_RUNNER, setupCommands: [] };
  }
  return out;
}
