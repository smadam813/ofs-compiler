import { expect, test } from "vitest";
import { Diagnostics } from "../src/diagnostics.js";
import { loadFactoryTree } from "../src/load/tree.js";
import { checkCrossFile } from "../src/validate/crossfile.js";
import { validateSchemas } from "../src/validate/schema.js";
import { errorCodes, MINIMAL, writeTree } from "./helpers.js";

const F = MINIMAL["factory.yaml"]!;
const run = (files: Record<string, string | null>): string[] => {
  const d = new Diagnostics();
  const t = loadFactoryTree(writeTree(files), d);
  validateSchemas(t, d);
  checkCrossFile(t, d);
  return errorCodes(d.items);
};

const W = (fm: string) => `---\n${fm}---\nBody\n`;
const BP = "blueprint:\n  worker: foreman\n  start: { to: a }\n  stages:\n    a: { worker: foreman, prompt: p, to: end }\n";
const rows: [string, Record<string, string | null>, string[]][] = [
  ["two forges, repo without codeForge", { "factory.yaml": F.replace("repositories:", "codeForges: [github, gitlab]\nrepositories:") }, ["OFS100"]],
  ["two forges, repo with codeForge", { "factory.yaml": F.replace("repositories:", "codeForges: [github, gitlab]\nrepositories:").replace("name: app", "name: app\n    codeForge: gitlab") }, []],
  ["requiredRepos unknown", { "workers/dev/worker.md": W("requiredRepos:\n  - { owner: acme, name: nope }\n") }, ["OFS101"]],
  ["requiredRepos known", { "workers/dev/worker.md": W("requiredRepos:\n  - { owner: acme, name: app }\n") }, []],
  ["requiredRepos ambiguous across forges", {
      "factory.yaml": 'schemaVersion: "0.2.0"\nname: mini\ncodeForges: [github, gitlab]\nrepositories:\n  - { owner: acme, name: app, codeForge: github }\n  - { owner: acme, name: app, codeForge: gitlab }\nworkerDefaults:\n  model: m\n',
      "workers/dev/worker.md": W("requiredRepos:\n  - { owner: acme, name: app }\n") }, ["OFS101"]],
  ["worker runner missing", { "workers/dev/worker.md": W("runner: ghost\n") }, ["OFS102"]],
  ["workerDefaults runner missing", { "factory.yaml": F + "  runner: ghost\n" }, ["OFS102"]],
  ["scorerDefaults runner missing", { "factory.yaml": F + "scorerDefaults:\n  runner: ghost\n" }, ["OFS102"]],
  ["runner present", { "workers/dev/worker.md": W("runner: lx\n"), "runners/lx.yaml": "platform:\n  linux:\n    dockerImage: node:22\n" }, []],
  ["no foreman", { "workers/foreman/worker.md": W("workerRole: custom\n") }, ["OFS103"]],
  ["two foremen", { "workers/second/worker.md": W("workerRole: foreman\n") }, ["OFS103"]],
  ["no workers at all", { "workers/foreman/worker.md": null }, ["OFS103"]],
  ["spawnableBy unknown worker", { "workers/dev/worker.md": W("spawnableBy: [ghost]\n") }, ["OFS104"]],
  ["spawnableBy known worker, and empty list", { "workers/dev/worker.md": W("spawnableBy: [foreman]\n"), "workers/qa/worker.md": W("spawnableBy: []\n") }, []],
  ["spawnableBy with a blueprint", { "factory.yaml": F + BP, "workers/dev/worker.md": W("spawnableBy: [foreman]\n") }, ["OFS105"]],
];
test.each(rows)("%s", (_n, files, expected) => expect(run(files)).toEqual(expected));
