import { chmodSync, mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { Diagnostics } from "../src/diagnostics.js";
import { loadFactoryTree } from "../src/load/tree.js";
import { writeTree } from "./helpers.js";

const load = (files: Record<string, string | null> = {}) => { const d = new Diagnostics(); return { tree: loadFactoryTree(writeTree(files), d), d }; };

test("minimal tree loads", () => { const { tree, d } = load(); expect(d.items).toEqual([]); expect(tree.factory!.data.name).toBe("mini"); expect(Object.keys(tree.workers)).toEqual(["foreman"]); expect(tree.workers.foreman.body).toBe("You are the foreman.\n"); });
test("missing root, a file as root, and no factory.yaml are each one OFS001", () => {
  for (const root of ["/no/such/dir", writeTree({}) + "/factory.yaml", writeTree({ "factory.yaml": null })]) {
    const d = new Diagnostics(); const t = loadFactoryTree(root, d); expect(d.items.map((i) => i.code)).toEqual(["OFS001"]); expect(t.factory).toBeNull();
  }
});
test("every resource kind is discovered by path", () => {
  const { tree, d } = load({
    "workers/dev/worker.md": "---\n---\nDev.\n",
    "workers/dev/skills/lint/SKILL.md": "---\nname: lint\ndescription: x\n---\n",
    "skills/lint/SKILL.md": "---\nname: lint\ndescription: y\n---\n",
    "skills/notes/SKILL.md": "---\nname: notes\ndescription: z\n---\n",
    "skills/not-a-skill/readme.txt": "x",
    "automations/nightly/automation.md": "---\ntriggers: []\n---\nGo.\n",
    "runners/linux.yaml": "platform:\n  linux:\n    dockerImage: node:22\n",
    "webhooks/sentry.yaml": "secretName: S\n",
    "scorers/quality/scorer.md": "---\nname: Quality\n---\nRubric.\n",
    "benchmarks/core/suite.yaml": "name: Core\n",
    "benchmarks/core/tasks/t1.yaml": "title: T\n",
    "README.md": "ignored",
  });
  expect(d.items).toEqual([]);
  expect(Object.keys(tree.workers).sort()).toEqual(["dev", "foreman"]);
  expect(tree.workers.dev.skills).toEqual([{ name: "lint", dir: "workers/dev/skills/lint" }]);
  expect(tree.skills.map((s) => s.name).sort()).toEqual(["lint", "notes"]);
  expect(Object.keys(tree.automations)).toEqual(["nightly"]);
  expect(Object.keys(tree.runners)).toEqual(["linux"]);
  expect(Object.keys(tree.webhooks)).toEqual(["sentry"]);
  expect(tree.scorers.quality.body).toBe("Rubric.\n");
  expect(Object.keys(tree.benchmarks.core.tasks)).toEqual(["t1"]);
});
test("a worker directory without worker.md is not a worker", () => { const { tree } = load({ "workers/ghost/notes.txt": "x" }); expect(tree.workers.ghost).toBeUndefined(); });
test("benchmark directory without suite.yaml is OFS160", () => { const { d } = load({ "benchmarks/core/tasks/t1.yaml": "title: T\n" }); expect(d.items.map((i) => i.code)).toEqual(["OFS160"]); });
test("a bad file is reported and the rest still loads", () => { const { tree, d } = load({ "runners/bad.yaml": "- list\n", "runners/ok.yaml": "description: fine\n" }); expect(d.items.map((i) => i.code)).toEqual(["OFS002"]); expect(tree.runners.ok).toBeDefined(); expect(tree.runners.bad).toBeUndefined(); });
test("symbolic links are not followed and are warned about", () => {
  const root = writeTree({}); const outside = writeTree({ "skills/leak/SKILL.md": "---\nname: leak\ndescription: x\n---\n" });
  symlinkSync(join(outside, "skills"), join(root, "skills"));
  const d = new Diagnostics(); const tree = loadFactoryTree(root, d);
  expect(tree.skills).toEqual([]); expect(d.items.map((i) => [i.severity, i.code])).toEqual([["warning", "OFS006"]]);
});
test("a linked factory.yaml or worker.md is not followed", () => {
  const outside = writeTree({}); const root = writeTree({ "factory.yaml": null, "workers/foreman/worker.md": null });
  symlinkSync(join(outside, "factory.yaml"), join(root, "factory.yaml"));
  mkdirSync(join(root, "workers/foreman"), { recursive: true });
  symlinkSync(join(outside, "workers/foreman/worker.md"), join(root, "workers/foreman/worker.md"));
  const d = new Diagnostics(); const t = loadFactoryTree(root, d);
  expect(t.factory).toBeNull(); expect(t.workers.foreman).toBeUndefined();
  expect(d.items.map((i) => i.code).sort()).toEqual(["OFS001", "OFS006", "OFS006"]);
});
test("a root reached through a symbolic link is accepted silently", () => {
  const real = writeTree({}); const holder = writeTree({}); const link = join(holder, "tree-link");
  symlinkSync(real, link);
  const d = new Diagnostics(); const t = loadFactoryTree(link, d);
  expect(d.items).toEqual([]); expect(t.factory).not.toBeNull();
});
test.skipIf(process.getuid?.() === 0)("a directory that cannot be read is OFS002, not an empty directory", () => {
  const root = writeTree({ "skills/notes/SKILL.md": "---\nname: notes\ndescription: z\n---\n" });
  chmodSync(join(root, "skills"), 0o000);
  const d = new Diagnostics(); const tree = loadFactoryTree(root, d);
  chmodSync(join(root, "skills"), 0o755);
  expect(tree.skills).toEqual([]);
  expect(d.items.map((i) => [i.severity, i.code, i.file])).toEqual([["error", "OFS002", "skills"]]);
});
test.skipIf(process.getuid?.() === 0)("an entry that cannot be inspected is OFS002, not a missing entry", () => {
  const root = writeTree({ "skills/notes/SKILL.md": "---\nname: notes\ndescription: z\n---\n" });
  chmodSync(join(root, "skills/notes"), 0o000);
  const d = new Diagnostics(); const tree = loadFactoryTree(root, d);
  chmodSync(join(root, "skills/notes"), 0o755);
  expect(tree.skills).toEqual([]);
  expect(d.items.map((i) => [i.severity, i.code, i.file])).toEqual([["error", "OFS002", "skills/notes/SKILL.md"]]);
});
