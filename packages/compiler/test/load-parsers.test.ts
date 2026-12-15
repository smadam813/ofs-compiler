import { expect, test } from "vitest";
import { Diagnostics } from "../src/diagnostics.js";
import { parseYamlMapping } from "../src/load/yaml.js";
import { splitFrontmatter } from "../src/load/frontmatter.js";

const d = () => new Diagnostics();
const codes = (x: Diagnostics) => x.items.map((i) => i.code);

test("specRef is filled from the code table", () => { const x = d(); x.error("OFS103", "f", "m"); x.warn("OFS006", "f", "m"); x.error("OFS010", "f", "m");
  expect(x.items.map((i) => i.specRef)).toEqual(["§5.2", "§2", undefined]); expect(x.hasErrors()).toBe(true); });
test("yaml: mapping parses", () => { const x = d(); expect(parseYamlMapping("a: 1\n", "f.yaml", x)).toEqual({ a: 1 }); expect(x.items).toEqual([]); });
test("yaml: duplicate key is OFS003", () => { const x = d(); expect(parseYamlMapping("a: 1\na: 2\n", "f.yaml", x)).toBeNull(); expect(codes(x)).toEqual(["OFS003"]); });
test.each(["", "   \n", "- a\n- b\n", "just text\n", "a: [1\n"])("yaml: %j is OFS002", (src) => {
  const x = d(); expect(parseYamlMapping(src, "f.yaml", x)).toBeNull(); expect(codes(x)).toEqual(["OFS002"]); expect(x.items[0].file).toBe("f.yaml");
});
test("yaml: byte-order mark and CRLF are tolerated", () => { const x = d(); expect(parseYamlMapping("\uFEFFa: 1\r\nb: 2\r\n", "f.yaml", x)).toEqual({ a: 1, b: 2 }); });

test("frontmatter: data and body", () => { const x = d(); expect(splitFrontmatter("---\nrole: x\n---\nHello\nworld\n", "w.md", x)).toEqual({ data: { role: "x" }, body: "Hello\nworld\n" }); });
test("frontmatter: empty block is {}", () => { const x = d(); expect(splitFrontmatter("---\n---\nBody", "w.md", x)).toEqual({ data: {}, body: "Body" }); });
test("frontmatter: CRLF and byte-order mark normalised", () => { const x = d(); expect(splitFrontmatter("\uFEFF---\r\na: 1\r\n---\r\nB\r\n", "w.md", x)).toEqual({ data: { a: 1 }, body: "B\n" }); });
test.each(["no fence\n", "---\na: 1\nno closing fence\n", "text\n---\na: 1\n---\n"])("frontmatter: %j is OFS004", (src) => {
  const x = d(); expect(splitFrontmatter(src, "w.md", x)).toBeNull(); expect(codes(x)).toEqual(["OFS004"]);
});
test("frontmatter: body is not parsed, later --- lines stay", () => { const x = d(); expect(splitFrontmatter("---\n---\na\n---\nb\n", "w.md", x)!.body).toBe("a\n---\nb\n"); });
test("frontmatter: bad YAML inside is OFS002, duplicate key OFS003", () => {
  const x = d(); splitFrontmatter("---\na: [1\n---\n", "w.md", x); splitFrontmatter("---\na: 1\na: 2\n---\n", "w.md", x); expect(codes(x)).toEqual(["OFS002", "OFS003"]);
});
test("yaml: a self-referencing alias is OFS002, not a cyclic object", () => {
  const x = d(); expect(parseYamlMapping("a: &x\n  b: *x\n", "f.yaml", x)).toBeNull(); expect(codes(x)).toEqual(["OFS002"]);
});
test("yaml: a cycle through a list is OFS002", () => { const x = d(); expect(parseYamlMapping("a: &x\n  - *x\n", "f.yaml", x)).toBeNull(); expect(codes(x)).toEqual(["OFS002"]); });
test("yaml: a shared (non-cyclic) alias is fine", () => {
  const x = d(); expect(parseYamlMapping("a: &x { k: 1 }\nb: *x\nc: [*x, *x]\n", "f.yaml", x)).toEqual({ a: { k: 1 }, b: { k: 1 }, c: [{ k: 1 }, { k: 1 }] }); expect(x.items).toEqual([]);
});
test("frontmatter: a block holding only a comment is {}", () => {
  const x = d(); expect(splitFrontmatter("---\n# just a note\n---\nBody\n", "w.md", x)).toEqual({ data: {}, body: "Body\n" }); expect(x.items).toEqual([]);
});
test.each(["- a\n", "text\n", "~\n"])("frontmatter: a block holding %j is still OFS002", (block) => {
  const x = d(); expect(splitFrontmatter(`---\n${block}---\nB\n`, "w.md", x)).toBeNull(); expect(codes(x)).toEqual(["OFS002"]);
});
