import { parseDocument } from "yaml";
import type { Diagnostics } from "../diagnostics.js";

/** True when `value` contains itself, which a YAML alias to an enclosing node produces. Shared, non-cyclic nodes are fine. */
function isCyclic(value: unknown): boolean {
  const open = new Set<object>();
  const done = new Set<object>();
  const visit = (v: unknown): boolean => {
    if (v === null || typeof v !== "object") return false;
    if (open.has(v)) return true;
    if (done.has(v)) return false;
    open.add(v);
    const children = Array.isArray(v) ? v : Object.values(v);
    for (const c of children) if (visit(c)) return true;
    open.delete(v);
    done.add(v);
    return false;
  };
  return visit(value);
}

/**
 * Parses text that must be a single YAML mapping. Reports OFS003 for a duplicate key and
 * OFS002 for anything else wrong; returns null after reporting. `file` is used only for diagnostics.
 * With `emptyIsMapping`, a document with no content at all (blank or comments only) is `{}`.
 */
export function parseYamlMapping(text: string, file: string, diags: Diagnostics, emptyIsMapping = false): Record<string, unknown> | null {
  const source = text.startsWith("\uFEFF") ? text.slice(1) : text;
  try {
    const doc = parseDocument(source, { uniqueKeys: true });
    if (doc.errors.length > 0) {
      const dup = doc.errors.find((e) => e.code === "DUPLICATE_KEY");
      if (dup) diags.error("OFS003", file, `Duplicate mapping key: ${dup.message.split("\n")[0]}`);
      else diags.error("OFS002", file, `Invalid YAML: ${doc.errors[0].message.split("\n")[0]}`);
      return null;
    }
    if (emptyIsMapping && doc.contents === null) return {};
    const value: unknown = doc.toJS();
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      diags.error("OFS002", file, "File must contain a single YAML mapping");
      return null;
    }
    if (isCyclic(value)) {
      diags.error("OFS002", file, "Invalid YAML: an alias refers to a node that contains it");
      return null;
    }
    return value as Record<string, unknown>;
  } catch (err) {
    diags.error("OFS002", file, `Invalid YAML: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}
