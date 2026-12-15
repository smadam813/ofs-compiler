import { expect, test, vi } from "vitest";
import { Diagnostics } from "../src/diagnostics.js";
import { loadFactoryTree } from "../src/load/tree.js";
import { findExtends } from "../src/validate/extends.js";
import { validateSchemas } from "../src/validate/schema.js";
import { errorCodes, MINIMAL, writeTree } from "./helpers.js";

const run = (files: Record<string, string | null> = {}) => {
  const d = new Diagnostics();
  const t = loadFactoryTree(writeTree(files), d);
  validateSchemas(t, d);
  return { t, d };
};

test("minimal tree has no schema errors", () => expect(run().d.items).toEqual([]));
test.each(['"0.1"', '"0.3.0"', "0.2"])("schemaVersion %s is OFS005 and nothing else", (v) => {
  expect(errorCodes(run({ "factory.yaml": MINIMAL["factory.yaml"]!.replace('"0.2.0"', v) }).d.items)).toEqual(["OFS005"]);
});
test("unknown key is OFS010 with a path; x- keys are allowed", () => {
  const { d } = run({ "factory.yaml": MINIMAL["factory.yaml"] + "bogus: 1\nx-anything: { ok: true }\n" });
  expect(d.items).toHaveLength(1);
  expect(d.items[0]).toMatchObject({ code: "OFS010", file: "factory.yaml" });
  expect(d.items[0]!.message).toContain("bogus");
});
test("each resource kind is validated against its own schema", () => {
  const { d } = run({
    "workers/dev/worker.md": "---\nworkerRole: boss\n---\n",
    "runners/r.yaml": "platform:\n  os: linux\n",
    "webhooks/w.yaml": "authMode: token\n",
    "automations/a/automation.md": "---\ntriggers: []\n---\n",
    "scorers/s/scorer.md": "---\nname: S\n---\nRubric\n",
    "benchmarks/b/suite.yaml": "worker: foreman\n",
    "benchmarks/b/tasks/t.yaml": "title: T\n",
  });
  expect([...new Set(d.items.map((i) => i.file))].sort()).toEqual([
    "automations/a/automation.md", "benchmarks/b/suite.yaml", "benchmarks/b/tasks/t.yaml",
    "runners/r.yaml", "scorers/s/scorer.md", "webhooks/w.yaml", "workers/dev/worker.md"]);
  expect(new Set(d.items.map((i) => i.code))).toEqual(new Set(["OFS010"]));
});
test("references into common.schema.json resolve", () => {
  expect(errorCodes(run({ "workers/dev/worker.md": "---\nharness:\n  type: claude-code\n  auth:\n    source: secret\n---\n" }).d.items)).toEqual(["OFS010"]); // secretName required
});

test.each(["foreman", "start", "end", "a/b"])("stage name %j is rejected by the schema", (name) => {
  const bp = `blueprint:\n  worker: foreman\n  start: { to: x }\n  stages:\n    x: { worker: foreman, prompt: p, to: end }\n    "${name}": { worker: foreman, prompt: p, to: end }\n`;
  const { d } = run({ "factory.yaml": MINIMAL["factory.yaml"] + bp });
  expect(errorCodes(d.items)).toEqual(["OFS010"]);
  for (const i of d.items) expect(i.message).toContain(name);
});

test("extends is found on a worker, the blueprint root, and a stage", () => {
  const d = new Diagnostics();
  const t = loadFactoryTree(writeTree({
    "workers/tw/worker.md": "---\nextends: warp/core/task-worker@^1\n---\n",
    "factory.yaml": MINIMAL["factory.yaml"] + "blueprint:\n  worker: foreman\n  start: { to: eng }\n  stages:\n    eng:\n      extends: warp/core@^1\n      to: end\n",
  }), d);
  expect(findExtends(t, d)).toBe(true);
  expect(d.items.map((i) => [i.code, i.file])).toEqual([["OFS020", "factory.yaml"], ["OFS020", "workers/tw/worker.md"]]);
});
test("no extends returns false", () => {
  const d = new Diagnostics();
  expect(findExtends(loadFactoryTree(writeTree({}), d), d)).toBe(false);
});

test("a schema missing from the package throws, naming it, and the CLI exits 3", async () => {
  vi.resetModules();
  vi.doMock("node:fs", async (orig) => {
    const fs = await orig<typeof import("node:fs")>();
    const readdirSync = ((p: Parameters<typeof fs.readdirSync>[0], o?: unknown) => {
      const names = (fs.readdirSync as (p: unknown, o?: unknown) => unknown[])(p, o);
      return names.filter((n) => n !== "runner.schema.json");
    }) as typeof fs.readdirSync;
    return { ...fs, readdirSync, default: { ...fs, readdirSync } };
  });
  try {
    const schema = await import("../src/validate/schema.js");
    const d = new Diagnostics();
    const t = loadFactoryTree(writeTree({}), d);
    expect(() => schema.validateSchemas(t, d)).toThrow(/runner\.schema\.json/);
    const { main } = await import("../src/cli.js");
    let err = "";
    expect(main(["check", writeTree({})], { out: () => {}, err: (s) => (err += s) })).toBe(3);
    expect(err).toContain("runner.schema.json");
  } finally {
    vi.doUnmock("node:fs");
    vi.resetModules();
  }
});
