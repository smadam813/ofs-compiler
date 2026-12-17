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

const RUN = (name: string, image = "node:22") => ({ [`runners/${name}.yaml`]: `platform:\n  linux:\n    dockerImage: ${JSON.stringify(image)}\n`, "factory.yaml": F + `  runner: ${JSON.stringify(name)}\n` });
test("OFS209: an empty effective model, once, naming the workers", () => {
  const d = new Diagnostics();
  checkComposeTarget(resolved({ "factory.yaml": F.replace("  model: test-model\n", "  runner: ofsc-default\n"), "workers/dev/worker.md": W("") }), d);
  const e = d.items.filter((i) => i.code === "OFS209");
  expect(e).toHaveLength(1); expect(e[0]!.severity).toBe("error"); expect(e[0]!.message).toContain("dev"); expect(e[0]!.message).toContain("foreman");
});
test("OFS209: a model set on the worker passes", () => expect(target({ "factory.yaml": F.replace("  model: test-model\n", "  runner: ofsc-default\n"), "workers/foreman/worker.md": "---\nworkerRole: foreman\nmodel: m\n---\nF\n" }).errors).toEqual([]));
test.each([["runner file 日本.yaml in use", RUN("日本")], ["runner _a in use", RUN("_a")], ["worker a___b", { "workers/a___b/worker.md": W("") }],
  ["factory name of symbols only", { "factory.yaml": F.replace("name: mini", 'name: "!!!"') }]])("OFS210: %s", (_n, files) => {
  const d = new Diagnostics(); checkComposeTarget(resolved(files), d);
  expect(d.items.filter((i) => i.severity === "error").map((i) => i.code)).toEqual(["OFS210"]);
});
test("OFS210: one per offending name, with the runner's file", () => {
  const d = new Diagnostics(); checkComposeTarget(resolved({ ...RUN("_a"), "factory.yaml": F.replace("name: mini", 'name: "!!!"') + "  runner: _a\n" }), d);
  expect(d.items.filter((i) => i.code === "OFS210").map((i) => i.file).sort()).toEqual(["factory.yaml", "runners/_a.yaml"]);
});
test("OFS210: normal names pass, and an unused odd runner is not checked", () => {
  expect(target({ ...RUN("Node.22"), "workers/Dev_Team/worker.md": W(""), "runners/_spare.yaml": "platform:\n  linux:\n    dockerImage: node:22\n" }).errors).toEqual([]);
});
test("OFS211: secret names that are not environment variable names, once", () => {
  const d = new Diagnostics(); checkComposeTarget(resolved({ "factory.yaml": F + 'secrets: ["my secret", "A=B", GOOD_1]\n' }), d);
  const e = d.items.filter((i) => i.code === "OFS211");
  expect(e).toHaveLength(1); expect(e[0]!.message).toContain('"my secret"'); expect(e[0]!.message).toContain('"A=B"'); expect(e[0]!.message).not.toContain("GOOD_1");
});
test("OFS211: valid secret names pass", () => expect(target({ "factory.yaml": F + "secrets: [_X, ab_9]\n" }).errors).toEqual([]));
test("OFS212: an in-use runner image with an embedded newline", () => expect(target(RUN("lx", "node:22\nRUN evil")).errors).toEqual(["OFS212"]));
test("OFS212: an image with a space", () => expect(target(RUN("lx", "node 22")).errors).toEqual(["OFS212"]));
test("OFS209: a model of spaces only is empty", () => {
  expect(target({ "factory.yaml": F.replace("  model: test-model\n", '  harness: { type: claude-code, model: "   " }\n') }).errors).toEqual(["OFS209"]);
});
test.each([["a trailing backslash", "node:22\\"], ["a dollar sign", "node:$TAG"], ["a quote", 'node:"22"'], ["a leading dash", "-node"]])("OFS212: an image with %s", (_n, image) => {
  expect(target(RUN("lx", image)).errors).toEqual(["OFS212"]);
});
test.each(["node:22-bookworm", "ghcr.io/acme/base_img:1.2", "localhost:5000/a/b@sha256:0123abcd", "Debian"])("OFS212: %s passes", (image) => {
  expect(target(RUN("lx", image)).errors).toEqual([]);
});

const withSecrets = (names: string[]) => ({ "factory.yaml": F + `secrets: [${names.join(", ")}]\n` });
const withRepos = (repos: string[]) => ({
  "factory.yaml": F.replace("repositories:\n  - owner: acme\n    name: app\n", "repositories:\n" + repos.map((r) => `  - owner: ${r.split("/")[0]}\n    name: ${r.split("/")[1]}\n`).join("")),
});
const diagsOf = (files: Record<string, string | null>) => { const d = new Diagnostics(); checkComposeTarget(resolved(files), d); return d.items.filter((i) => i.severity === "error"); };
const codes = (files: Record<string, string | null>) => diagsOf(files).map((x) => x.code);

test.each(["OFS_RUN_TOKEN", "OFS_CONTROL_URL", "OFS_DATABASE_URL", "OFS_MAX_VISITS_PER_TASK"])("OFS213: secret %s is refused", (name) => {
  expect(codes(withSecrets([name]))).toEqual(["OFS213"]);
});
test.each(["OFS_MODEL_API_KEY", "OFS_MODEL_BASE_URL", "GITHUB_TOKEN", "OFSX", "MY_OFS_KEY"])("OFS213: secret %s is allowed", (name) => {
  expect(codes(withSecrets([name]))).toEqual([]);
});
test("OFS213: a worker's harness auth secret is checked too", () => {
  const files = { "workers/foreman/worker.md": "---\nworkerRole: foreman\nharness: { type: claude-code, model: q, auth: { source: secret, secretName: OFS_RUN_TOKEN } }\n---\nF\n" };
  expect(codes(files)).toEqual(["OFS213"]);
});
test("OFS214: repositories that share a checkout folder are refused, once, naming both", () => {
  const d = diagsOf(withRepos(["x/app", "y/app", "z/x-app"]));
  expect(d.map((x) => x.code)).toEqual(["OFS214"]); expect(d[0]!.message).toContain("x/app"); expect(d[0]!.message).toContain("z/x-app");
});
test("OFS214: repositories with the same name and different owners are fine", () => { expect(codes(withRepos(["x/app", "y/app"]))).toEqual([]); });

const BP = "blueprint:\n  worker: foreman\n  start: { to: a }\n  stages:\n    a: { worker: foreman, prompt: p, to: end }\n    fix: { worker: foreman, prompt: p, to: end }\n    n:\n      worker: dev\n      start: { to: inner }\n      stages:\n        inner: { worker: dev, prompt: p, to: end }\n      to: end\n";
const auto = (fm: string) => ({ "factory.yaml": F + BP, "workers/dev/worker.md": W(""), "automations/fb/automation.md": `---\n${fm}---\nGo\n` });
const on = (filter: string, event = "pull_request_review_submitted") => `triggers:\n  - { provider: github, event: ${event}, filter: ${filter} }\n`;
const OK = "{ labels: [factory], authors: [me] }";
test.each<[string, string, { errors: string[]; warnings: string[] }]>([
  ["runs: review trigger", "stage: fix\n" + on(OK), { errors: [], warnings: [] }],
  ["runs: comment trigger, long form", "stage: fix\n" + on("{ labels: { in: [factory] }, authors: { in: [me] }, repos: [acme/app] }", "pull_request_commented"), { errors: [], warnings: [] }],
  ["disabled: no diagnostics at all", "enabled: false\nstage: fix\n" + on("{ nonsense: 1 }"), { errors: [], warnings: [] }],
  ["worker target", "worker: dev\n" + on(OK), { errors: [], warnings: ["OFS250"] }],
  ["no target", on(OK), { errors: [], warnings: ["OFS250"] }],
  ["nested stage", "stage: inner\n" + on(OK), { errors: [], warnings: ["OFS250"] }],
  ["override", "worker: dev\nmodel: m\n" + on(OK), { errors: [], warnings: ["OFS250"] }],
  ["one trigger of two unsupported", "stage: fix\n" + on(OK) + "  - { provider: github, event: push }\n", { errors: [], warnings: ["OFS250"] }],
  ["unknown filter key", "stage: fix\n" + on("{ labels: [factory], authors: [me], skip_bots: all }"), { errors: ["OFS215"], warnings: [] }],
  ["not_in", "stage: fix\n" + on("{ labels: { in: [factory], not_in: [x] }, authors: [me] }"), { errors: ["OFS215"], warnings: [] }],
  ["wrong form", "stage: fix\n" + on("{ labels: factory, authors: [me] }"), { errors: ["OFS215"], warnings: [] }],
  ["no authors", "stage: fix\n" + on("{ labels: [factory] }"), { errors: ["OFS216"], warnings: [] }],
  ["empty labels", "stage: fix\n" + on("{ labels: [], authors: [me] }"), { errors: ["OFS216"], warnings: [] }],
  ["no filter", "stage: fix\ntriggers:\n  - { provider: github, event: pull_request_commented }\n", { errors: ["OFS216"], warnings: [] }],
  ["undeclared repository", "stage: fix\n" + on("{ repos: [acme/other], labels: [factory], authors: [me] }"), { errors: ["OFS217"], warnings: [] }],
])("automation: %s", (_n, fm, expected) => expect(target(auto(fm))).toEqual(expected));

test("automation: a partly supported one is named in OFS250 and filter errors are not reported for it", () => {
  const d = new Diagnostics(); checkComposeTarget(resolved(auto("stage: fix\n" + on("{ nonsense: 1 }") + "  - { provider: github, event: push }\n")), d);
  expect(d.items.map((i) => i.code)).toEqual(["OFS250"]); expect(d.items[0]!.message).toContain("fb");
});
test("automation: OFS250 names only the ones that do not run", () => {
  const d = new Diagnostics();
  checkComposeTarget(resolved({ ...auto("stage: fix\n" + on(OK)), "automations/other/automation.md": "---\ntriggers:\n  - { provider: github, event: push }\n---\nGo\n" }), d);
  expect(d.items).toHaveLength(1); expect(d.items[0]!.message).toContain("other"); expect(d.items[0]!.message).not.toContain("fb");
});
test("automation: the diagnostics name the file and the path", () => {
  const d = new Diagnostics(); checkComposeTarget(resolved(auto("stage: fix\n" + on("{ labels: [factory], skip: 1 }"))), d);
  expect(d.items.map((i) => [i.code, i.file, i.path])).toEqual([["OFS215", "automations/fb/automation.md", "/triggers/0/filter/skip"], ["OFS216", "automations/fb/automation.md", "/triggers/0/filter"]]);
});
