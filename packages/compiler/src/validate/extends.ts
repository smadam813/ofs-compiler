import type { Diagnostics } from "../diagnostics.js";
import type { RawTree } from "../load/tree.js";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Reports OFS020 for every `extends` (shared blueprint or worker); this compiler cannot resolve them. Returns true when any was found. */
export function findExtends(tree: RawTree, diags: Diagnostics): boolean {
  let found = false;
  const report = (file: string, path: string): void => {
    found = true;
    diags.error("OFS020", file, "extends cannot be resolved by this compiler", { path });
  };

  const scope = (file: string, node: unknown, path: string): void => {
    if (!isRecord(node)) return;
    if ("extends" in node) report(file, `${path}/extends`);
    if (isRecord(node.stages)) {
      for (const [name, stage] of Object.entries(node.stages)) scope(file, stage, `${path}/stages/${name}`);
    }
  };

  if (tree.factory) {
    scope(tree.factory.file, tree.factory.data.blueprint, "/blueprint");
  }
  for (const name of Object.keys(tree.workers).sort()) {
    const w = tree.workers[name]!;
    if (isRecord(w.data) && "extends" in w.data) report(w.file, "/extends");
  }
  return found;
}
