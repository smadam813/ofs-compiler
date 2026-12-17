import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ResolvedFactory } from "@ofsc/shared";
import { Diagnostics, type Diagnostic } from "../src/diagnostics.js";
import { loadFactoryTree } from "../src/load/tree.js";
import { resolveFactory } from "../src/resolve/index.js";
import { checkComposeTarget } from "../src/target/compose-check.js";
import { validateSchemas } from "../src/validate/schema.js";

/** Stand-in runtime bundles, so unit tests do not need `npm run build`. */
export const FIXTURE_RUNTIME = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/runtime");

export const MINIMAL: Record<string, string> = {
  "factory.yaml": 'schemaVersion: "0.2.0"\nname: mini\nrepositories:\n  - owner: acme\n    name: app\nworkerDefaults:\n  model: test-model\n',
  "workers/foreman/worker.md": "---\nworkerRole: foreman\n---\nYou are the foreman.\n",
};

/** Writes MINIMAL overlaid with `files` (null removes an entry) to a new temp dir and returns its path. */
export function writeTree(files: Record<string, string | null>): string {
  const root = mkdtempSync(join(tmpdir(), "ofsc-"));
  const merged: Record<string, string | null> = { ...MINIMAL, ...files };
  for (const [rel, content] of Object.entries(merged)) {
    if (content === null) continue;
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return root;
}

const codesOf = (d: Diagnostic[], severity: string): string[] =>
  [...new Set(d.filter((i) => i.severity === severity).map((i) => i.code))].sort();

export const errorCodes = (d: Diagnostic[]): string[] => codesOf(d, "error");
export const warningCodes = (d: Diagnostic[]): string[] => codesOf(d, "warning");

/** Every file under `dir`, relative, "/" separators, default string sort. */
export function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (rel: string): void => {
    for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
      const r = rel === "" ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) walk(r);
      else out.push(r);
    }
  };
  walk("");
  return out.sort();
}

/** Loads, schema-validates and resolves a tree (MINIMAL overlaid with `files`). */
export function resolved(files: Record<string, string | null>): ResolvedFactory {
  const diags = new Diagnostics();
  const tree = loadFactoryTree(writeTree(files), diags);
  validateSchemas(tree, diags);
  return resolveFactory(tree);
}

/** Resolves a tree, runs the Compose target check, and returns the distinct codes by severity. */
export function target(files: Record<string, string | null>): { errors: string[]; warnings: string[] } {
  const diags = new Diagnostics();
  checkComposeTarget(resolved(files), diags);
  return { errors: errorCodes(diags.items), warnings: warningCodes(diags.items) };
}
