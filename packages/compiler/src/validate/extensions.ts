import type { Diagnostics } from "../diagnostics.js";
import type { RawTree } from "../load/tree.js";
import { isRecord } from "./util.js";

const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);

/** OFS030 for each problem in one harness block's `x-ofsc`. `base` is the JSON pointer of the harness block. */
function checkHarness(harness: unknown, file: string, base: string, diags: Diagnostics): void {
  if (!isRecord(harness) || !Object.prototype.hasOwnProperty.call(harness, "x-ofsc")) return;
  const x = harness["x-ofsc"];
  const ptr = `${base}/x-ofsc`;
  const bad = (path: string, message: string): void => diags.error("OFS030", file, message, { path });
  if (!isRecord(x)) {
    bad(ptr, "x-ofsc must be a mapping");
    return;
  }
  for (const [key, v] of Object.entries(x)) {
    const p = `${ptr}/${key}`;
    if (key === "contextTokens") {
      if (!isInt(v) || v < 1) bad(p, "x-ofsc.contextTokens must be a positive integer");
    } else if (key === "autoCompactPercent") {
      if (!isInt(v) || v < 1 || v > 100) bad(p, "x-ofsc.autoCompactPercent must be an integer from 1 to 100");
    } else if (key === "tools") {
      if (!Array.isArray(v)) bad(p, "x-ofsc.tools must be a list of non-empty strings");
      else v.forEach((t, i) => { if (typeof t !== "string" || t === "") bad(`${p}/${i}`, "x-ofsc.tools entries must be non-empty strings"); });
    } else {
      bad(p, `Unknown x-ofsc key "${key}" (allowed: contextTokens, autoCompactPercent, tools)`);
    }
  }
}

/** Validates the `x-ofsc` harness extension in `workerDefaults.harness` and in each worker's `harness`. */
export function checkExtensions(tree: RawTree, diags: Diagnostics): void {
  const factory = tree.factory;
  if (factory && isRecord(factory.data.workerDefaults)) {
    checkHarness(factory.data.workerDefaults.harness, factory.file, "/workerDefaults/harness", diags);
  }
  for (const name of Object.keys(tree.workers).sort()) {
    const w = tree.workers[name]!;
    checkHarness(w.data.harness, w.file, "/harness", diags);
  }
}
