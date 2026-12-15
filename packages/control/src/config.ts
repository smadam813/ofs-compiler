import { AGENT_PORT, CONTROL_PORT, FACTORY_DIR } from "@ofsc/shared";
import type { ResolvedFactory } from "@ofsc/shared";

export interface Limits { visitsPerStage: number; visitsPerTask: number; harnessTurns: number; turnTimeoutMs: number; readyTimeoutMs: number }
export interface Config { databaseUrl: string; factoryDir: string; apiPort: number; agentPort: number; limits: Limits }

/** Names only, never values. `missing` is sorted; `invalid` names variables whose value could not be used. */
export class ConfigError extends Error {
  constructor(public readonly missing: string[], public readonly invalid: string[] = []) {
    const parts: string[] = [];
    if (missing.length) parts.push(`missing: ${missing.join(", ")}`);
    if (invalid.length) parts.push(`invalid (not usable as given): ${invalid.join(", ")}`);
    super(`Configuration error: ${parts.join("; ")}`);
    this.name = "ConfigError";
  }
}

const MINUTE = 60_000;

export function loadConfig(env: Record<string, string | undefined>, factory: ResolvedFactory): Config {
  const missing = new Set<string>();
  const invalid = new Set<string>();
  const need = (name: string): string => {
    const v = env[name];
    if (v === undefined || v === "") { missing.add(name); return ""; }
    return v;
  };
  const number = (name: string, dflt: number, min: number): number => {
    const v = env[name];
    if (v === undefined) return dflt;
    if (!/^\d+$/.test(v) || Number(v) < min) { invalid.add(name); return dflt; }
    return Number(v);
  };

  const databaseUrl = need("OFS_DATABASE_URL");
  need("OFS_MODEL_BASE_URL");
  need("OFS_MODEL_API_KEY");
  if (factory.repositories.length > 0) need("GITHUB_TOKEN");

  const secrets = new Set<string>();
  for (const w of Object.values(factory.workers)) {
    for (const s of w.secrets) secrets.add(s);
    if (w.harness.auth.source === "secret") secrets.add(w.harness.auth.secretName);
  }
  for (const s of secrets) need(s);

  const limits: Limits = {
    visitsPerStage: number("OFS_MAX_VISITS_PER_STAGE", 5, 1),
    visitsPerTask: number("OFS_MAX_VISITS_PER_TASK", 30, 1),
    harnessTurns: number("OFS_MAX_HARNESS_TURNS", 100, 1),
    turnTimeoutMs: number("OFS_TURN_TIMEOUT_MINUTES", 30, 1) * MINUTE,
    readyTimeoutMs: number("OFS_READY_TIMEOUT_MINUTES", 15, 1) * MINUTE,
  };
  const apiPort = number("OFS_API_PORT", CONTROL_PORT, 0);
  const agentPort = number("OFS_AGENT_PORT", AGENT_PORT, 0);

  if (missing.size || invalid.size) throw new ConfigError([...missing].sort(), [...invalid].sort());
  return { databaseUrl, factoryDir: env["OFS_FACTORY_DIR"] || FACTORY_DIR, apiPort, agentPort, limits };
}
