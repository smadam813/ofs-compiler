import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_PROTOCOL } from "@ofsc/shared";
import type { InitMessage, RepoRef, SkillBundle, SkillFile } from "@ofsc/shared";
import type { FactoryModel } from "../model.js";
import type { Run } from "../records.js";

/** Every regular file under dir, recursively, as "/"-separated paths sorted by path. Symbolic links are skipped. */
function collectFiles(dir: string, prefix: string, out: SkillFile[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) collectFiles(join(dir, entry.name), rel, out);
    else if (entry.isFile()) out.push({ path: rel, base64: readFileSync(join(dir, entry.name)).toString("base64") });
  }
}

function readSkill(factoryDir: string, worker: string, skill: { name: string; path: string }): SkillBundle {
  const files: SkillFile[] = [];
  try { collectFiles(join(factoryDir, skill.path), "", files); }
  catch (e) {
    throw new Error(`Cannot read skill "${skill.name}" of worker "${worker}" at ${skill.path}: ${(e as Error).message}`);
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { name: skill.name, files };
}

/**
 * Reads the worker's skills from <factoryDir>/<skill.path>, every regular file, recursively; symbolic links are skipped.
 * secretNames: the names of the run's sandbox variables that hold secrets (RunService.secretNames).
 */
export function buildInit(model: FactoryModel, factoryDir: string, run: Run, secretNames: string[]): InitMessage {
  const worker = Object.hasOwn(model.factory.workers, run.worker) ? model.factory.workers[run.worker] : undefined;
  if (!worker) throw new Error(`Run ${run.id} names unknown worker "${run.worker}"`);
  const runner = Object.hasOwn(model.factory.runners, worker.runner) ? model.factory.runners[worker.runner] : undefined;
  if (!runner) throw new Error(`Worker "${worker.name}" names unknown runner "${worker.runner}"`);

  const seen = new Set<string>();
  const repositories: RepoRef[] = [];
  const candidates: RepoRef[] = [...model.factory.repositories.filter((r) => !r.deferred), ...worker.requiredRepos];
  for (const r of candidates) {
    const key = JSON.stringify([r.owner, r.name, r.codeForge]);
    if (seen.has(key)) continue;
    seen.add(key);
    repositories.push({ owner: r.owner, name: r.name, codeForge: r.codeForge });
  }

  const ext = worker.harness.extensions;
  return {
    type: "init", protocol: AGENT_PROTOCOL, runId: run.id, worker: run.worker,
    repositories,
    setupCommands: [...runner.setupCommands],
    secretNames: [...secretNames],
    skills: worker.skills.map((s) => readSkill(factoryDir, worker.name, s)),
    harness: {
      type: worker.harness.type, model: worker.harness.model, promptAppend: worker.prompt,
      tools: ext.tools ?? null, contextTokens: ext.contextTokens ?? null, autoCompactPercent: ext.autoCompactPercent ?? null,
      mcpServers: worker.mcpServers,
    },
  };
}
