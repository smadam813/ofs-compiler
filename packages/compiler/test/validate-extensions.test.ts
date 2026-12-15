import { expect, test } from "vitest";
import { Diagnostics } from "../src/diagnostics.js";
import { loadFactoryTree } from "../src/load/tree.js";
import { checkExtensions } from "../src/validate/extensions.js";
import { MINIMAL, writeTree } from "./helpers.js";

const F = MINIMAL["factory.yaml"]!;
const run = (files: Record<string, string | null>) => {
  const d = new Diagnostics();
  checkExtensions(loadFactoryTree(writeTree(files), d), d);
  return d.items;
};
const worker = (xofsc: string) => ({ "workers/dev/worker.md": `---\nharness:\n  type: claude-code\n  x-ofsc: ${xofsc}\n---\nDev\n` });

test("valid x-ofsc in workerDefaults and on a worker passes", () => {
  expect(run({
    "factory.yaml": F.replace("  model: test-model\n", "  harness:\n    type: claude-code\n    model: m\n    x-ofsc: { contextTokens: 1000000, autoCompactPercent: 40, tools: [Bash, Read] }\n"),
    ...worker("{ autoCompactPercent: 100, tools: [] }"),
  })).toEqual([]);
});
test("no x-ofsc at all passes", () => expect(run({})).toEqual([]));

test.each([
  ["contextTokens: lots", "{ contextTokens: lots }", "/harness/x-ofsc/contextTokens"],
  ["contextTokens: 0", "{ contextTokens: 0 }", "/harness/x-ofsc/contextTokens"],
  ["contextTokens: 1.5", "{ contextTokens: 1.5 }", "/harness/x-ofsc/contextTokens"],
  ["autoCompactPercent: 400", "{ autoCompactPercent: 400 }", "/harness/x-ofsc/autoCompactPercent"],
  ["autoCompactPercent: 0", "{ autoCompactPercent: 0 }", "/harness/x-ofsc/autoCompactPercent"],
  ["tools: Bash", "{ tools: Bash }", "/harness/x-ofsc/tools"],
  ["tools with an empty string", '{ tools: [Bash, ""] }', "/harness/x-ofsc/tools/1"],
  ["typo key contextTokns", "{ contextTokns: 5 }", "/harness/x-ofsc/contextTokns"],
  ["x-ofsc not a mapping", "[1, 2]", "/harness/x-ofsc"],
])("worker: %s is OFS030", (_n, xofsc, path) => {
  const items = run(worker(xofsc));
  expect(items.map((i) => [i.code, i.severity, i.file, i.path])).toEqual([["OFS030", "error", "workers/dev/worker.md", path]]);
});

test("workerDefaults: one OFS030 per problem, in factory.yaml", () => {
  const items = run({ "factory.yaml": F.replace("  model: test-model\n", "  harness:\n    type: claude-code\n    model: m\n    x-ofsc: { contextTokens: lots, autoCompactPercent: 400, tools: Bash, contextTokns: 1 }\n") });
  expect(items.map((i) => [i.code, i.file, i.path]).sort()).toEqual([
    ["OFS030", "factory.yaml", "/workerDefaults/harness/x-ofsc/autoCompactPercent"],
    ["OFS030", "factory.yaml", "/workerDefaults/harness/x-ofsc/contextTokens"],
    ["OFS030", "factory.yaml", "/workerDefaults/harness/x-ofsc/contextTokns"],
    ["OFS030", "factory.yaml", "/workerDefaults/harness/x-ofsc/tools"],
  ]);
});
