import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { main } from "../src/cli.js";
import { writeTree } from "./helpers.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const FULL = resolve(__dirname, "fixtures/valid-full");

const cli = (...argv: string[]) => {
  let out = "", err = "";
  const code = main(argv, { out: (s) => (out += s), err: (s) => (err += s) });
  return { code, out, err };
};

test("check: clean tree exits 0", () => expect(cli("check", writeTree({})).code).toBe(0));
test("check: warnings alone exit 0", () => {
  const r = cli("check", FULL);
  expect(r.code).toBe(0);
  expect(r.err).toContain("0 error(s), 8 warning(s)");
});
test("check: errors exit 1 with one line each", () => {
  const r = cli("check", writeTree({ "workers/dev/worker.md": "---\nrunner: ghost\n---\n" }));
  expect(r.code).toBe(1);
  expect(r.err).toContain("workers/dev/worker.md#/runner: error OFS102:");
  expect(r.err).toContain("1 error(s), 0 warning(s)");
});
test("check: a missing path is one OFS001, not a stack trace", () => {
  const r = cli("check", "/no/such/dir");
  expect(r.code).toBe(1);
  expect(r.err).toContain("OFS001");
  expect(r.err).not.toContain("    at ");
});
test("check --format json", () => {
  const r = cli("check", writeTree({ "workers/dev/worker.md": "---\nrunner: ghost\n---\n" }), "--format", "json");
  expect(JSON.parse(r.out).diagnostics[0].code).toBe("OFS102");
  expect(r.err).toBe("");
});
test("build writes the folder and exits 0", () => {
  const out = join(mkdtempSync(join(tmpdir(), "o-")), "b");
  expect(cli("build", writeTree({}), "-o", out).code).toBe(0);
  expect(existsSync(join(out, "compose.yaml"))).toBe(true);
});
test.each([[[]], [["build", "x"]], [["frobnicate"]], [["check"]]])("usage error %j exits 2", (argv) => expect(cli(...argv).code).toBe(2));
test("a factory.yaml whose blueprint aliases itself exits 1, not 3", () => {
  const r = cli("check", writeTree({ "factory.yaml": 'schemaVersion: "0.2.0"\nname: mini\nrepositories:\n  - owner: acme\n    name: app\nworkerDefaults:\n  model: m\nblueprint: &b\n  worker: foreman\n  start: { to: s }\n  stages:\n    s: *b\n' }));
  expect(r.code).toBe(1);
  expect(r.err).toContain("OFS002");
});
test.each([[["--help"]], [["-h"]], [["help"]], [["build", "--help"]]])("%j prints the usage to stdout and exits 0", (argv) => {
  const r = cli(...argv);
  expect(r.code).toBe(0); expect(r.out).toContain("Usage:"); expect(r.out).toContain("ofsc build"); expect(r.err).toBe("");
});
test("a successful text build ends with one 'wrote' line after the summary", () => {
  const out = join(mkdtempSync(join(tmpdir(), "o-")), "b");
  const r = cli("build", writeTree({}), "-o", out);
  expect(r.code).toBe(0);
  expect(r.err.trimEnd().split("\n").slice(-2)).toEqual(["0 error(s), 0 warning(s)", `wrote ${out}`]);
});
test("a failed build prints no 'wrote' line", () => {
  const out = join(mkdtempSync(join(tmpdir(), "o-")), "b");
  expect(cli("build", writeTree({ "workers/foreman/worker.md": null }), "-o", out).err).not.toContain("wrote");
});
test("a JSON build prints only the JSON", () => {
  const out = join(mkdtempSync(join(tmpdir(), "o-")), "b");
  const r = cli("build", writeTree({}), "-o", out, "--format", "json");
  expect(r.code).toBe(0); expect(JSON.parse(r.out)).toEqual({ diagnostics: [] }); expect(r.err).toBe("");
});

const HOSTILE: [string, Record<string, string | null>][] = [
  ["wrong types in factory.yaml", { "factory.yaml": 'schemaVersion: "0.2.0"\nname: [1]\nrepositories: x\ncodeForges: 7\nworkerDefaults: 5\nsecrets: { a: 1 }\nmcpServers: []\nnetworkPolicy: 3\nhooks: x\nintegrations: [1, x, { type: 2 }]\ncloudProviders: 0\nblueprint: [1, 2]\n' }],
  ["wrong types inside workerDefaults", { "factory.yaml": 'schemaVersion: "0.2.0"\nname: m\nrepositories: [1, { owner: 2 }]\nworkerDefaults:\n  model: [m]\n  harness: { type: [x], model: 3, auth: 4, x-ofsc: { tools: [1, null], contextTokens: {} } }\n  runner: 9\n  secrets: x\n  mcpServers: 1\n  hooks: { a: 1 }\n' }],
  ["wrong types in a worker's frontmatter", { "workers/foreman/worker.md": "---\nworkerRole: [foreman]\nharness: 7\nmodel: { a: 1 }\nrunner: [x]\nsecrets: 3\nhooks: x\nrequiredRepos: [1, { owner: [] }]\nspawnableBy: 4\nmcpServers: x\nnetworkPolicy: []\n---\nF\n",
    "workers/dev/worker.md": "---\nharness: { type: claude-code, x-ofsc: 5, auth: { source: secret, secretName: [] } }\nhooks: [1, { format: 2, path: [] }]\n---\nD\n" }],
  ["wrong types in the blueprint", { "factory.yaml": 'schemaVersion: "0.2.0"\nname: m\nrepositories:\n  - owner: acme\n    name: app\nworkerDefaults:\n  model: m\nblueprint:\n  worker: [foreman]\n  start: 5\n  stages:\n    a: 1\n    b: { worker: 2, prompt: { file: [x] }, gates: 5, to: 7 }\n    c: { worker: foreman, prompt: 3, gates: { "1": 4, g: { prompt: [], when: 1 } }, to: [1, { stage: [] }], stages: [] }\n    d: { worker: foreman, stages: { e: null }, start: { to: [null] }, to: end }\n' }],
  ["wrong types in other resources", { "automations/a/automation.md": "---\nworker: [x]\nstage: 1\ntriggers: [1, { schedule: 5 }, { schedule: { name: [] } }]\n---\nA\n", "webhooks/w.yaml": "deliveryIdHeader: [1]\n", "scorers/s/scorer.md": "---\nname: [1]\nlabels: x\ntargets: 5\n---\n\n",
    "benchmarks/b/suite.yaml": "name: 1\ntasks: x\nconfigurations: [1, { name: [] }]\n", "benchmarks/b/tasks/t.yaml": "a: 1\n", "runners/r.yaml": "platform: { os: [linux], linux: 5 }\nsetupCommands: x\ncapabilities: 1\n" }],
];
test.each(HOSTILE)("hostile tree (%s) never exits 3", (_n, files) => {
  const root = writeTree(files);
  for (const r of [cli("check", root), cli("check", root, "--format", "json"), cli("build", root, "-o", join(mkdtempSync(join(tmpdir(), "o-")), "b"))]) {
    expect(r.err).not.toContain("internal error");
    expect(r.code).not.toBe(3);
  }
});
