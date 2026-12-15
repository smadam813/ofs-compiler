import { chmodSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { Diagnostics } from "../src/diagnostics.js";
import { loadFactoryTree } from "../src/load/tree.js";
import { allStageNames, checkBlueprint, walkScopes } from "../src/validate/blueprint.js";
import { errorCodes, MINIMAL, writeTree } from "./helpers.js";

const F = MINIMAL["factory.yaml"]!;
const indent = (s: string): string => s.split("\n").map((l) => `  ${l}`).join("\n");
const bp = (yaml: string): Record<string, string | null> => ({
  "factory.yaml": `${F}blueprint:\n${indent(yaml)}\n`,
  "workers/dev/worker.md": "---\nworkerRole: custom\n---\nDev.\n",
  "workers/qa/worker.md": "---\nworkerRole: custom\n---\nQA.\n",
});
const run = (files: Record<string, string | null>): string[] => {
  const d = new Diagnostics();
  const t = loadFactoryTree(writeTree(files), d);
  checkBlueprint(t, d);
  return errorCodes(d.items);
};

const leaf = (worker: string, to: string) => `{ worker: ${worker}, prompt: p, to: ${to} }`;
const rows: [string, string, string[]][] = [
  ["linear, valid", `worker: foreman\nstart: { to: a }\nstages:\n  a: ${leaf("dev", "b")}\n  b: ${leaf("foreman", "end")}`, []],
  ["conditional edges and a loop, valid", `worker: foreman\nstart: { to: a }\nstages:\n  a:\n    worker: dev\n    prompt: p\n    to:\n      - { stage: a, when: again }\n      - { stage: end, when: done }`, []],
  ["root worker not foreman", `worker: dev\nstart: { to: a }\nstages:\n  a: ${leaf("dev", "end")}`, ["OFS120"]],
  ["stage worker unknown", `worker: foreman\nstart: { to: a }\nstages:\n  a: ${leaf("ghost", "end")}`, ["OFS121"]],
  ["stage name reused in a nested scope", `worker: foreman\nstart: { to: a }\nstages:\n  a: ${leaf("dev", "inner")}\n  inner:\n    worker: dev\n    start: { to: a2 }\n    stages:\n      a2: ${leaf("dev", "end")}\n      a: ${leaf("dev", "end")}\n    to: end`, ["OFS122"]],
  ["edge to unknown stage", `worker: foreman\nstart: { to: a }\nstages:\n  a:\n    worker: dev\n    prompt: p\n    to:\n      - { stage: nowhere, when: x }\n      - { stage: end, when: y }`, ["OFS123"]],
  ["start targets end", `worker: foreman\nstart: { to: end }\nstages:\n  a: ${leaf("dev", "end")}`, ["OFS123"]],
  ["edge into a nested scope's stage is not a sibling", `worker: foreman\nstart: { to: inner }\nstages:\n  inner:\n    worker: dev\n    start: { to: x }\n    stages:\n      x: ${leaf("dev", "end")}\n    to: end\n  b: ${leaf("foreman", "x")}`, ["OFS123"]],
  ["end unreachable", `worker: foreman\nstart: { to: a }\nstages:\n  a: ${leaf("dev", "b")}\n  b: ${leaf("dev", "a")}`, ["OFS124"]],
  ["disconnected stage is allowed", `worker: foreman\nstart: { to: a }\nstages:\n  a: ${leaf("dev", "end")}\n  island: ${leaf("qa", "end")}`, []],
  ["nested scope staffed by its parent's worker", `worker: foreman\nstart: { to: inner }\nstages:\n  inner:\n    worker: foreman\n    start: { to: x }\n    stages:\n      x: ${leaf("dev", "end")}\n    to: end`, ["OFS125"]],
  ["foreman staffed on a stage inside a nested scope", `worker: foreman\nstart: { to: inner }\nstages:\n  inner:\n    worker: dev\n    start: { to: x }\n    stages:\n      x: ${leaf("foreman", "end")}\n    to: end`, ["OFS125"]],
  ["containment cycle dev > qa > dev", `worker: foreman\nstart: { to: s1 }\nstages:\n  s1:\n    worker: dev\n    start: { to: s2 }\n    stages:\n      s2:\n        worker: qa\n        start: { to: s3 }\n        stages:\n          s3:\n            worker: dev\n            start: { to: z }\n            stages:\n              z: ${leaf("qa", "end")}\n            to: end\n        to: end\n    to: end`, ["OFS125"]],
  ["root worker unknown", `worker: ghost\nstart: { to: a }\nstages:\n  a: ${leaf("dev", "end")}`, ["OFS120", "OFS121"]],
  ["nested scope wrapper worker unknown", `worker: foreman\nstart: { to: inner }\nstages:\n  inner:\n    worker: ghost\n    start: { to: x }\n    stages:\n      x: ${leaf("dev", "end")}\n    to: end`, ["OFS121"]],
  ["wrapper scope's own to targets an unknown stage", `worker: foreman\nstart: { to: inner }\nstages:\n  inner:\n    worker: dev\n    start: { to: x }\n    stages:\n      x: ${leaf("qa", "end")}\n    to:\n      - { stage: nowhere, when: a }\n      - { stage: end, when: b }`, ["OFS123"]],
  ["prompt file missing", `worker: foreman\nstart: { to: a }\nstages:\n  a: { worker: dev, prompt: { file: stages/none.md }, to: end }`, ["OFS126"]],
  ["prompt file escapes the root", `worker: foreman\nstart: { to: a }\nstages:\n  a: { worker: dev, prompt: { file: ../outside.md }, to: end }`, ["OFS126"]],
];
test.each(rows)("%s", (_n, yaml, expected) => expect(run(bp(yaml))).toEqual(expected));
test("prompt file present is accepted", () => expect(run({ ...bp(`worker: foreman\nstart: { to: a }\nstages:\n  a: { worker: dev, prompt: { file: stages/a.md }, to: end }`), "stages/a.md": "Do it.\n" })).toEqual([]));

const withPrompt = (file: string, extra: Record<string, string | null> = {}) =>
  ({ ...bp(`worker: foreman\nstart: { to: a }\nstages:\n  a: { worker: dev, prompt: { file: ${JSON.stringify(file)} }, to: end }`), ...extra });
test("absolute prompt path is outside the root", () => expect(run(withPrompt("/etc/hosts"))).toEqual(["OFS126"]));
test("prompt path that is a directory is not a regular file", () => expect(run(withPrompt("stages", { "stages/x.md": "x" }))).toEqual(["OFS126"]));
test("prompt file that is a symbolic link is not a regular file", () => {
  const root = writeTree({ ...withPrompt("stages/a.md"), "stages/real.md": "x" });
  symlinkSync(join(root, "stages/real.md"), join(root, "stages/a.md"));
  const d = new Diagnostics();
  checkBlueprint(loadFactoryTree(root, d), d);
  expect(errorCodes(d.items)).toEqual(["OFS126"]);
});

test("walkScopes and allStageNames", () => {
  const b = { worker: "f", start: { to: "a" }, stages: { a: { worker: "d", stages: { x: { worker: "d", prompt: "p" } } }, b: { worker: "d", prompt: "p" } } };
  expect(walkScopes(b).map((v) => [v.path, v.depth])).toEqual([[[], 0], [["a"], 1]]);
  expect(allStageNames(b)).toEqual(["a", "b", "x"]);
});

test("a blueprint of wrong-typed values does not throw", () => {
  const bad = [
    "worker: 7\nstart: 3\nstages: [a, b]",
    "worker: foreman\nstart: { to: 5 }\nstages:\n  a: nope\n  b: { worker: 1, to: 2, prompt: 3 }\n  c: { worker: dev, to: [1, { stage: 4 }, null], prompt: { file: 9 }, stages: [] }\n  d: { worker: dev, to: end, start: x, stages: { e: [] } }",
    "[1, 2]",
    "null",
  ];
  for (const y of bad) expect(() => run(bp(y))).not.toThrow();
  expect(() => run({ "factory.yaml": `${F}blueprint: 5\n` })).not.toThrow();
});
test("OFS127: a gate named with a whole number, once per gate, with its path", () => {
  const d = new Diagnostics();
  const gate = "{ prompt: p, outputs: o }";
  checkBlueprint(loadFactoryTree(writeTree(bp(`worker: foreman\nstart: { to: a }\nstages:\n  a:\n    worker: dev\n    prompt: p\n    gates:\n      check: ${gate}\n      "10": ${gate}\n      "0": ${gate}\n      "01": ${gate}\n      "2b": ${gate}\n    to: end`)), d), d);
  expect(d.items.map((i) => [i.code, i.severity, i.path]).sort()).toEqual([
    ["OFS127", "error", "/blueprint/stages/a/gates/0"], ["OFS127", "error", "/blueprint/stages/a/gates/10"]]);
  expect(d.items[0]!.specRef).toBe("§5.3");
});

const withFile = (content: string | null): Record<string, string | null> => ({
  ...bp("worker: foreman\nstart: { to: a }\nstages:\n  a: { worker: dev, prompt: { file: stages/a.md }, to: end }"),
  "stages/a.md": content,
});
test("OFS126: a prompt file with text passes", () => expect(run(withFile("Do it.\n"))).toEqual([]));
test.each([["empty", ""], ["whitespace only", " \n\t\n"], ["a byte-order mark only", "\uFEFF\r\n"]])("OFS126: a prompt file that is %s", (_n, content) => {
  const d = new Diagnostics();
  checkBlueprint(loadFactoryTree(writeTree(withFile(content)), d), d);
  expect(d.items.map((i) => [i.code, i.path])).toEqual([["OFS126", "/blueprint/stages/a/prompt/file"]]);
  expect(d.items[0]!.message).toContain("is empty");
});
test.skipIf(process.getuid?.() === 0)("OFS126: a prompt file that cannot be read", () => {
  const root = writeTree(withFile("Do it.\n"));
  chmodSync(join(root, "stages/a.md"), 0o000);
  const d = new Diagnostics();
  checkBlueprint(loadFactoryTree(root, d), d);
  expect(d.items.map((i) => i.code)).toEqual(["OFS126"]);
  expect(d.items[0]!.message).toContain("cannot be read");
});
