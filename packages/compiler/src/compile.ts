import type { ResolvedFactory } from "@ofsc/shared";
import { Diagnostics, type Diagnostic } from "./diagnostics.js";
import { checkOutDir, emitCompose } from "./emit/index.js";
import { checkRuntimeDir, defaultRuntimeDir } from "./emit/runtime.js";
import { loadFactoryTree, type RawTree } from "./load/tree.js";
import { resolveFactory } from "./resolve/index.js";
import { checkComposeTarget } from "./target/compose-check.js";
import { checkBlueprint } from "./validate/blueprint.js";
import { checkCrossFile } from "./validate/crossfile.js";
import { checkExtensions } from "./validate/extensions.js";
import { findExtends } from "./validate/extends.js";
import { checkResources } from "./validate/resources.js";
import { validateSchemas } from "./validate/schema.js";

export interface CompileResult { diagnostics: Diagnostic[]; resolved: ResolvedFactory | null }

interface Checked extends CompileResult { tree: RawTree; diags: Diagnostics }

function runChecks(root: string): Checked {
  const diags = new Diagnostics();
  const tree = loadFactoryTree(root, diags);
  const done = (resolved: ResolvedFactory | null): Checked => ({ diagnostics: diags.items, resolved, tree, diags });

  if (tree.factory === null) return done(null);
  validateSchemas(tree, diags);
  if (diags.items.some((d) => d.code === "OFS005")) return done(null);
  if (findExtends(tree, diags)) return done(null);
  checkCrossFile(tree, diags);
  checkBlueprint(tree, diags);
  checkResources(tree, diags);
  checkExtensions(tree, diags);
  if (diags.hasErrors()) return done(null);

  const resolved = resolveFactory(tree);
  checkComposeTarget(resolved, diags);
  resolved.warnings = diags.items
    .filter((d) => d.severity === "warning")
    .map((d) => ({ code: d.code, message: d.message, file: d.file }));
  return done(resolved);
}

/** Runs every stage up to and including the Compose target check. */
export function check(root: string): CompileResult {
  const { diagnostics, resolved } = runChecks(root);
  return { diagnostics, resolved };
}

export interface BuildOptions { runtimeDir?: string }

/** Runs `check`, then writes the Compose folder to `outDir` only when there are no errors. `runtimeDir` is where the bundles are; the default is the compiler package's own. */
export function build(root: string, outDir: string, options: BuildOptions = {}): CompileResult {
  const runtimeDir = options.runtimeDir ?? defaultRuntimeDir();
  const c = runChecks(root);
  if (c.resolved !== null && !c.diags.hasErrors() && checkOutDir(root, outDir, c.diags) && !c.diags.hasErrors() && checkRuntimeDir(runtimeDir, c.diags)) {
    try {
      const left = emitCompose(c.resolved, c.tree, outDir, runtimeDir);
      if (left !== null) c.diags.warn("OFS303", outDir, `The build succeeded, but the previous build could not be deleted and is still at ${left}; it may hold a copy of .env with its secrets, so delete it by hand.`);
    } catch (e) {
      c.diags.error("OFS302", outDir, `The output folder could not be written; a previous build is left as it was unless this says otherwise: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { diagnostics: c.diagnostics, resolved: c.resolved };
}
