import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Diagnostics } from "../diagnostics.js";

/** The files `npm run build` writes into the bundle folder, relative to it. */
export const RUNTIME_FILES = ["control/main.js", "control/ctl.js", "control/package.json", "agent/agent.js", "agent/reply.js", "agent/package.json"] as const;

/** `packages/compiler/dist-runtime`, whether this file runs from `src/emit` or `dist/emit`. */
export function defaultRuntimeDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../../dist-runtime");
}

/** Reports OFS301 for the first missing bundle file and returns false; reports nothing and returns true when all are there. */
export function checkRuntimeDir(dir: string, diags: Diagnostics): boolean {
  const missing = RUNTIME_FILES.find((f) => !existsSync(join(dir, f)));
  if (missing === undefined) return true;
  diags.error("OFS301", dir, `The runtime bundles are missing (${missing} not found in ${dir}); run \`npm run build\` first.`);
  return false;
}
