import { expect, test } from "vitest";
import { Diagnostics } from "../src/diagnostics.js";
import { loadFactoryTree } from "../src/load/tree.js";
import { resolveHarness } from "../src/resolve/harness.js";
import { resolveRunners, resolveWorkers } from "../src/resolve/workers.js";
import { MINIMAL, writeTree } from "./helpers.js";

const H = { type: "claude-code", model: "m1", auth: { source: "environment" }, "x-ofsc": { contextTokens: 1048576, autoCompactPercent: 40 } };
const base = { type: "claude-code", model: "m1", auth: { source: "environment" }, extensions: { contextTokens: 1048576, autoCompactPercent: 40 } };

test("model shorthand in defaults", () => expect(resolveHarness({ model: "m" }, {})).toEqual({ type: "claude-code", model: "m", auth: { source: "environment" }, extensions: {} }));
test("worker inherits the default harness", () => expect(resolveHarness({ harness: H }, {})).toEqual(base));
test("worker model keeps the inherited harness", () => expect(resolveHarness({ harness: H }, { model: "m2" })).toEqual({ ...base, model: "m2" }));
test("worker harness merges by field, x-ofsc by key", () =>
  expect(resolveHarness({ harness: H }, { harness: { type: "claude-code", "x-ofsc": { tools: ["Bash", "Read"] } } }))
    .toEqual({ ...base, extensions: { contextTokens: 1048576, autoCompactPercent: 40, tools: ["Bash", "Read"] } }));
test("a different type discards inherited settings", () =>
  expect(resolveHarness({ harness: { ...H, reasoningLevel: "high" } }, { harness: { type: "pi", model: "q" } }))
    .toEqual({ type: "pi", model: "q", auth: { source: "environment" }, extensions: {} }));
test("null clears reasoningLevel and auth; null type and model inherit", () =>
  expect(resolveHarness({ harness: { ...H, reasoningLevel: "high", auth: { source: "secret", secretName: "K" } } }, { harness: { type: null, model: null, reasoningLevel: null, auth: null } }))
    .toEqual(base));
test("secret auth is kept", () => expect(resolveHarness({ harness: { ...H, auth: { source: "secret", secretName: "K" } } }, {}).auth).toEqual({ source: "secret", secretName: "K" }));

const fm = (o: string) => `---\n${o}---\nPrompt of worker.\n`;
const tree = (files: Record<string, string | null>) => loadFactoryTree(writeTree(files), new Diagnostics());
test("effective settings cascade", () => {
  const w = resolveWorkers(tree({
    "factory.yaml": MINIMAL["factory.yaml"] + "  runner: lx\n  secrets: [A]\n  mcpServers: { d: { url: 'https://d' } }\n  hooks:\n    - { format: cursor, path: /h1 }\nsecrets: [A, B, C]\nmcpServers: { top: { url: 'https://t' } }\nnetworkPolicy: { allowedHosts: [x.test] }\nhooks:\n  - { format: cursor, path: /h0 }\n",
    "runners/lx.yaml": "platform:\n  linux:\n    dockerImage: node:22\n",
    "workers/inherits/worker.md": fm(""),
    "workers/overrides/worker.md": fm("workerRole: review\ndescription: D\nrunner: null\nsecrets: []\nmcpServers: {}\nnetworkPolicy: {}\nhooks: []\nrequiredRepos:\n  - { owner: acme, name: app }\n"),
  }));
  expect(w.inherits).toMatchObject({ name: "inherits", role: "custom", prompt: "Prompt of worker.\n", runner: "lx", secrets: ["A"],
    mcpServers: { d: { url: "https://d" } }, networkPolicy: { allowedHosts: ["x.test"] },
    hooks: [{ format: "cursor", path: "/h1", strict: false, onAsk: "deny", allowDeferred: false }, { format: "cursor", path: "/h0", strict: false, onAsk: "deny", allowDeferred: false }],
    requiredRepos: [] });
  expect(w.overrides).toMatchObject({ role: "review", description: "D", runner: "lx", secrets: [], mcpServers: {}, networkPolicy: {},
    hooks: [{ format: "cursor", path: "/h0" }], requiredRepos: [{ owner: "acme", name: "app", codeForge: "github" }] });
  expect(w.foreman.role).toBe("foreman");
});
test("top-level mcpServers apply when workerDefaults declares none; no runner means the default", () => {
  const w = resolveWorkers(tree({ "factory.yaml": MINIMAL["factory.yaml"] + "mcpServers: { top: { url: 'https://t' } }\n" }));
  expect(w.foreman.mcpServers).toEqual({ top: { url: "https://t" } }); expect(w.foreman.runner).toBe("ofsc-default"); expect(w.foreman.networkPolicy).toBeNull();
});
test("skills: worker-scoped wins on a name collision; paths point into the emitted folder", () => {
  const w = resolveWorkers(tree({
    "skills/lint/SKILL.md": "---\nname: lint\ndescription: shared\n---\n", "skills/notes/SKILL.md": "---\nname: notes\ndescription: n\n---\n",
    "workers/dev/worker.md": fm(""), "workers/dev/skills/lint/SKILL.md": "---\nname: lint\ndescription: own\n---\n",
  }));
  expect(w.dev.skills).toEqual([{ name: "lint", path: "workers/dev/skills/lint" }, { name: "notes", path: "workers/dev/skills/notes" }]);
  expect(w.foreman.skills).toEqual([{ name: "lint", path: "workers/foreman/skills/lint" }, { name: "notes", path: "workers/foreman/skills/notes" }]);
});
test("runners: declared ones are resolved, the default is added only when used", () => {
  const t = tree({ "runners/lx.yaml": "description: d\ninstanceShape: { vcpus: 4, memoryGb: 8 }\nplatform:\n  os: linux\n  arch: aarch64\n  linux:\n    dockerImage: node:22\nsetupCommands: [a, b]\n",
                   "runners/mac.yaml": "platform:\n  os: macos\n  mac:\n    version: '15'\ncapabilities: { computerUse: true }\n" });
  const r = resolveRunners(t, resolveWorkers(t));
  expect(r.lx).toEqual({ name: "lx", os: "linux", arch: "aarch64", image: "node:22", vcpus: 4, memoryGb: 8, setupCommands: ["a", "b"], computerUse: false });
  expect(r.mac).toEqual({ name: "mac", os: "macos", macVersion: "15", setupCommands: [], computerUse: true });
  expect(r["ofsc-default"]).toEqual({ name: "ofsc-default", os: "linux", image: "debian:bookworm", vcpus: 2, memoryGb: 4, setupCommands: [], computerUse: false });
});
