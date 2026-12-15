import { expect, test } from "vitest";
import { Diagnostics } from "../src/diagnostics.js";
import { checkComposeTarget } from "../src/target/compose-check.js";
import { slug } from "../src/target/names.js";
import { MINIMAL, resolved, target } from "./helpers.js";

test.each([["Node 22 Runner", "node-22-runner"], ["a.b", "a-b"], ["--X--", "x"], ["ok_name-1", "ok_name-1"]])("slug(%j)", (a, b) => expect(slug(a)).toBe(b));
test("minimal tree: no errors, no warnings", () => expect(target({})).toEqual({ errors: [], warnings: [] }));

const F = MINIMAL["factory.yaml"]!; const W = (fm: string) => `---\n${fm}---\nBody\n`;
const errs: [string, Record<string, string | null>, string[]][] = [
  ["factory-level hooks", { "factory.yaml": F + "hooks:\n  - { format: cursor, path: /h }\n" }, ["OFS200"]],
  ["worker hooks", { "workers/dev/worker.md": W("hooks:\n  - { format: cursor, path: /h }\n") }, ["OFS200"]],
  ["network policy, including the empty one", { "workers/dev/worker.md": W("networkPolicy: {}\n") }, ["OFS201"]],
  ["cloud providers", { "factory.yaml": F + "cloudProviders:\n  aws: { roleArn: arn:aws:iam::1:role/x }\n" }, ["OFS202"]],
  ["worker on a macOS runner", { "workers/dev/worker.md": W("runner: mac\n"), "runners/mac.yaml": "platform:\n  os: macos\n" }, ["OFS204"]],
  ["runner in use wants computer use", { "workers/dev/worker.md": W("runner: lx\n"), "runners/lx.yaml": "platform:\n  linux:\n    dockerImage: node:22\ncapabilities: { computerUse: true }\n" }, ["OFS205"]],
  ["repository on gitlab", { "factory.yaml": F.replace("name: app", "name: app\n    codeForge: gitlab") }, ["OFS206"]],
  ["harness type pi", { "workers/dev/worker.md": W("harness: { type: pi, model: q }\n") }, ["OFS207"]],
  ["worker names collide after slugging", { "workers/Dev.A/worker.md": W(""), "workers/dev-a/worker.md": W("") }, ["OFS208"]],
];
test.each(errs)("error: %s", (_n, files, expected) => expect(target(files).errors).toEqual(expected));

const warns: [string, Record<string, string | null>, string[]][] = [
  ["automation", { "automations/a/automation.md": "---\ntriggers:\n  - { provider: github, event: push }\n---\nGo\n" }, ["OFS250"]],
  ["webhook", { "webhooks/w.yaml": "secretName: S\n" }, ["OFS251"]],
  ["scorer", { "scorers/q/scorer.md": "---\nname: Q\nscopeMode: task\nlabels:\n  - { value: a, score: 1 }\n  - { value: b, score: 0 }\npassingScore: 0.5\n---\nR\n" }, ["OFS252"]],
  ["benchmark", { "benchmarks/b/suite.yaml": "name: B\nscopeMode: task\n" }, ["OFS253"]],
  ["integration", { "factory.yaml": F + "integrations:\n  - { type: slack }\n" }, ["OFS254"]],
  ["reasoning level", { "workers/dev/worker.md": W("harness: { type: claude-code, reasoningLevel: high }\n") }, ["OFS255", "OFS258"]],
  ["registry credential", { "runners/lx.yaml": "platform:\n  linux:\n    dockerImage: node:22\n    registryCredentialSecretName: R\n", "workers/dev/worker.md": W("runner: lx\n") }, ["OFS256", "OFS258"]],
  ["unused macOS runner", { "runners/mac.yaml": "platform:\n  os: macos\n" }, ["OFS257"]],
  ["extra worker without a blueprint", { "workers/dev/worker.md": W("") }, ["OFS258"]],
];
test.each(warns)("warning: %s", (_n, files, expected) => { const r = target(files); expect(r.errors).toEqual([]); expect(r.warnings).toEqual(expected); });
test("one warning per kind, naming every resource", () => {
  const d = new Diagnostics(); checkComposeTarget(resolved({ "webhooks/a.yaml": "secretName: S\n", "webhooks/b.yaml": "secretName: S\n" }), d);
  expect(d.items).toHaveLength(1); expect(d.items[0]!.message).toContain("a"); expect(d.items[0]!.message).toContain("b");
});
