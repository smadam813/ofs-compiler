import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import YAML from "yaml";
import { expect, test } from "vitest";
import { Diagnostics } from "../src/diagnostics.js";
import { checkOutDir, emitCompose, renderComposeYaml, renderEnvExample, renderRunnerDockerfile, renderWrapper } from "../src/emit/index.js";
import { loadFactoryTree } from "../src/load/tree.js";
import { resolveFactory } from "../src/resolve/index.js";
import { validateSchemas } from "../src/validate/schema.js";
import { MINIMAL, listFiles, resolved, writeTree } from "./helpers.js";

function rebuildInto(out: string, files: Record<string, string | null>): string {
  const diags = new Diagnostics();
  const tree = loadFactoryTree(writeTree(files), diags);
  validateSchemas(tree, diags);
  emitCompose(resolveFactory(tree), tree, out);
  return out;
}
const build = (files: Record<string, string | null>): string => rebuildInto(mkdtempSync(join(tmpdir(), "ofsc-out-")), files);

test("the folder layout", () => {
  const out = build({ "workers/dev/worker.md": "---\nrunner: lx\n---\nDev\n", "runners/lx.yaml": "platform:\n  linux:\n    dockerImage: node:22\nsetupCommands: [corepack enable]\n",
                      "skills/notes/SKILL.md": "---\nname: notes\ndescription: n\n---\nBody\n", "skills/notes/assets/data.bin": "\u0000\u0001" });
  expect(listFiles(out)).toEqual([".env.example", "README.md", "compose.yaml", "factory", "factory.resolved.json",
    "runners/lx/Dockerfile", "runners/ofsc-default/Dockerfile",
    "workers/dev/skills/notes/SKILL.md", "workers/dev/skills/notes/assets/data.bin",
    "workers/foreman/skills/notes/SKILL.md", "workers/foreman/skills/notes/assets/data.bin"]);
  expect(readFileSync(join(out, "workers/dev/skills/notes/assets/data.bin"))).toEqual(Buffer.from("\u0000\u0001"));
  expect(statSync(join(out, "factory")).mode & 0o111).not.toBe(0);
  expect(JSON.parse(readFileSync(join(out, "factory.resolved.json"), "utf8")).name).toBe("mini");
});
test("compose.yaml", () => {
  const c = YAML.parse(renderComposeYaml(resolved({ "factory.yaml": MINIMAL["factory.yaml"]!.replace("name: mini", "name: My Factory"), "workers/dev/worker.md": "---\nrunner: Node.22\n---\nD\n", "runners/Node.22.yaml": "platform:\n  linux:\n    dockerImage: node:22\n" })));
  expect(c.name).toBe("ofs-my-factory");
  expect(Object.keys(c.services).sort()).toEqual(["control", "postgres", "runner-node-22", "runner-ofsc-default"]);
  expect(c.services.control.build).toEqual({ context: "./runtime" });
  expect(c.services.control.ports).toEqual(["127.0.0.1:7878:7878"]);
  expect(c.services.control.env_file).toEqual([".env"]);
  expect(c.services.control.volumes).toEqual(["/var/run/docker.sock:/var/run/docker.sock", "./factory.resolved.json:/ofs/factory.resolved.json:ro", "./workers:/ofs/workers:ro"]);
  expect(c.services.control.depends_on).toEqual(["postgres"]);
  expect(c.services.postgres.image).toBe("postgres:17");
  expect(c.services["runner-node-22"]).toMatchObject({ image: "ofs-my-factory-runner-node-22", build: { context: "./runners/node-22" }, profiles: ["runners"] });
  for (const s of Object.values<any>(c.services)) expect(s.networks).toEqual(["ofs"]);
});
test("only runners in use get an image; no default when every worker has a runner", () => {
  const c = YAML.parse(renderComposeYaml(resolved({ "factory.yaml": MINIMAL["factory.yaml"] + "  runner: lx\n", "runners/lx.yaml": "platform:\n  linux:\n    dockerImage: node:22\n", "runners/spare.yaml": "platform:\n  linux:\n    dockerImage: python:3\n" })));
  expect(Object.keys(c.services).filter((k) => k.startsWith("runner-"))).toEqual(["runner-lx"]);
});
test("runner Dockerfile", () => {
  const df = renderRunnerDockerfile({ name: "lx", os: "linux", arch: "aarch64", image: "node:22-bookworm", setupCommands: [], computerUse: false });
  expect(df.split("\n")[0]).toBe("FROM --platform=linux/arm64 node:22-bookworm");
  expect(df).toMatch(/apt-get install[^\n]*\bgit\b/); expect(df).toContain("/usr/local/bin/gh");
  expect(df).toMatch(/useradd[^\n]*\bofs\b/); expect(df.trimEnd().split("\n").at(-1)).toBe("USER ofs");
  expect(renderRunnerDockerfile({ name: "d", os: "linux", image: "debian:bookworm", setupCommands: [], computerUse: false }).split("\n")[0]).toBe("FROM debian:bookworm");
});
test(".env.example", () => expect(renderEnvExample(resolved({ "factory.yaml": MINIMAL["factory.yaml"] + "secrets: [ZED, ALPHA]\n" })).split("\n").filter((l) => l && !l.startsWith("#")))
  .toEqual(["OFS_MODEL_BASE_URL=", "OFS_MODEL_API_KEY=", "GITHUB_TOKEN=", "ALPHA=", "ZED="]));
test("wrapper script", () => {
  const w = renderWrapper(resolved({})); expect(w.startsWith("#!/bin/sh\n")).toBe(true);
  expect(w).toContain("docker compose --profile runners build"); expect(w).toContain("docker compose up -d");
  expect(w).toContain("docker compose exec -T control ofs-ctl");
  for (const cmd of ["up", "down", "submit", "status", "logs", "answer", "route", "retry", "cancel", "delete"]) expect(w).toContain(cmd);
});

test("output directory safety", () => {
  const root = writeTree({}); const ok = (dir: string) => { const d = new Diagnostics(); return [checkOutDir(root, dir, d), d.items.map((i) => i.code)]; };
  expect(ok(root)).toEqual([false, ["OFS300"]]);                      // equal to the tree
  expect(ok(join(root, "build"))).toEqual([false, ["OFS300"]]);       // inside the tree
  expect(ok(dirname(root))).toEqual([false, ["OFS300"]]);             // contains the tree
  const stray = mkdtempSync(join(tmpdir(), "x-")); writeFileSync(join(stray, "notes.txt"), "mine");
  expect(ok(stray)).toEqual([false, ["OFS300"]]);                     // non-empty, not a previous build
  expect(ok(join(tmpdir(), "does-not-exist-yet-" + Date.now()))).toEqual([true, []]);
  const prev = mkdtempSync(join(tmpdir(), "p-")); writeFileSync(join(prev, "factory.resolved.json"), "{}"); writeFileSync(join(prev, "stale.txt"), "old");
  expect(ok(prev)).toEqual([true, []]);
});
test("a rebuild replaces the previous build's files", () => {
  const out = build({}); writeFileSync(join(out, "stale.txt"), "old"); rebuildInto(out, {}); expect(existsSync(join(out, "stale.txt"))).toBe(false);
});
