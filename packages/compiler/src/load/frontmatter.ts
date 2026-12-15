import type { Diagnostics } from "../diagnostics.js";
import { parseYamlMapping } from "./yaml.js";

/** Strips one leading byte-order mark and turns CRLF into LF. */
export const normaliseText = (text: string): string => (text.startsWith("\uFEFF") ? text.slice(1) : text).replace(/\r\n/g, "\n");

/**
 * Splits a Markdown file into its YAML frontmatter mapping and body. The body is returned
 * verbatim apart from line-ending normalisation. Reports OFS004 for a missing fence and
 * returns null after reporting.
 */
export function splitFrontmatter(
  text: string,
  file: string,
  diags: Diagnostics,
): { data: Record<string, unknown>; body: string } | null {
  const normalised = normaliseText(text);
  const lines = normalised.split("\n");
  if (lines[0] !== "---") {
    diags.error("OFS004", file, "Frontmatter opening `---` fence is missing");
    return null;
  }
  const close = lines.indexOf("---", 1);
  if (close === -1) {
    diags.error("OFS004", file, "Frontmatter closing `---` fence is missing");
    return null;
  }
  const block = lines.slice(1, close).join("\n");
  const body = lines.slice(close + 1).join("\n");
  if (block.trim() === "") return { data: {}, body };
  const data = parseYamlMapping(block, file, diags);
  return data === null ? null : { data, body };
}
