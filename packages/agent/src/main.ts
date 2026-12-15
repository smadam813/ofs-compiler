#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { AgentClient, prepareFromEnv } from "./client.js";

const log = (line: string): void => void process.stderr.write(`ofs-agent: ${line}\n`);

/** Runs the agent until it is stopped. Resolves to the process exit code. */
export async function main(env: Record<string, string | undefined>): Promise<number> {
  const missing = ["OFS_CONTROL_URL", "OFS_RUN_TOKEN"].filter((n) => !env[n]);
  if (missing.length > 0) {
    log(`missing environment: ${missing.join(", ")}`);
    return 1;
  }
  return new Promise<number>((resolve) => {
    const client = new AgentClient({
      url: env.OFS_CONTROL_URL!,
      token: env.OFS_RUN_TOKEN!,
      prepare: prepareFromEnv(env),
      log,
      onFatal: () => resolve(1),
    });
    process.once("SIGTERM", () => { void client.stop().then(() => resolve(0)); });
    client.start();
  });
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  process.exitCode = await main(process.env);
  process.exit();
}
