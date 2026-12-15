import { parseDocument } from "yaml";
import type { Diagnostics } from "../diagnostics.js";

/**
 * Parses text that must be a single YAML mapping. Reports OFS003 for a duplicate key and
 * OFS002 for anything else wrong; returns null after reporting. `file` is used only for diagnostics.
 */
export function parseYamlMapping(text: string, file: string, diags: Diagnostics): Record<string, unknown> | null {
  const source = text.startsWith("\uFEFF") ? text.slice(1) : text;
  try {
    const doc = parseDocument(source, { uniqueKeys: true });
    if (doc.errors.length > 0) {
      const dup = doc.errors.find((e) => e.code === "DUPLICATE_KEY");
      if (dup) diags.error("OFS003", file, `Duplicate mapping key: ${dup.message.split("\n")[0]}`);
      else diags.error("OFS002", file, `Invalid YAML: ${doc.errors[0].message.split("\n")[0]}`);
      return null;
    }
    const value: unknown = doc.toJS();
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      diags.error("OFS002", file, "File must contain a single YAML mapping");
      return null;
    }
    return value as Record<string, unknown>;
  } catch (err) {
    diags.error("OFS002", file, `Invalid YAML: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}
