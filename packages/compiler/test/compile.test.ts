import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import { build, check } from "../src/compile.js";
import { FIXTURE_RUNTIME, errorCodes, listFiles, warningCodes, writeTree } from "./helpers.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const RT = { runtimeDir: FIXTURE_RUNTIME };
const FULL = resolve(__dirname, "fixtures/valid-full");

test("the full fixture checks clean, with exactly the expected warnings", () => {
  const r = check(FULL);
  expect(errorCodes(r.diagnostics)).toEqual([]);
  expect(warningCodes(r.diagnostics)).toEqual(["OFS250", "OFS251", "OFS252", "OFS253", "OFS254", "OFS255", "OFS256", "OFS257"]);
  expect(r.resolved!.warnings.map((w) => w.code).sort()).toEqual(["OFS250", "OFS251", "OFS252", "OFS253", "OFS254", "OFS255", "OFS256", "OFS257"]);
  expect(Object.keys(r.resolved!.workers).sort()).toEqual(["engineer", "foreman", "reviewer"]);
  expect(r.resolved!.workers.reviewer.harness.extensions.tools).toBeDefined();
  expect(r.resolved!.blueprint!.stages.build.kind).toBe("scope");
});

test("errors from independent rules are reported together", () => {
  const r = check(writeTree({ "workers/dev/worker.md": "---\nrunner: ghost\nspawnableBy: [nobody]\n---\n", "webhooks/w.yaml": "secretName: S\ndeliveryIdHeader: Cookie\n" }));
  expect(errorCodes(r.diagnostics)).toEqual(["OFS102", "OFS104", "OFS140"]);
  expect(r.resolved).toBeNull();
});

test("a schema error does not hide cross-file errors in other files", () => {
  expect(errorCodes(check(writeTree({ "runners/r.yaml": "bogus: 1\n", "workers/dev/worker.md": "---\nrunner: ghost\n---\n" })).diagnostics)).toEqual(["OFS010", "OFS102"]);
});

test("extends stops before cross-file rules", () => {
  expect(errorCodes(check(writeTree({ "workers/foreman/worker.md": "---\nextends: warp/core/foreman@^1\n---\n" })).diagnostics)).toEqual(["OFS020"]);
});

test("build writes nothing when there are errors", () => {
  const out = join(mkdtempSync(join(tmpdir(), "o-")), "b");
  build(writeTree({ "workers/foreman/worker.md": null }), out, RT);
  expect(existsSync(out)).toBe(false);
});

test("build of the full fixture matches the snapshot", async () => {
  const out = join(mkdtempSync(join(tmpdir(), "o-")), "b");
  expect(errorCodes(build(FULL, out, RT).diagnostics)).toEqual([]);
  for (const f of ["compose.yaml", "compose.target.json", "factory.resolved.json", ".env.example", "runners/linux-standard/Dockerfile", "runtime/Dockerfile", "factory"])
    await expect(readFileSync(join(out, f), "utf8")).toMatchFileSnapshot(`__snapshots__/valid-full/${f}`);
});

test("check reports OFS030 for a bad x-ofsc and resolves nothing", () => {
  const r = check(writeTree({ "workers/dev/worker.md": "---\nharness:\n  type: claude-code\n  x-ofsc: { contextTokns: 5 }\n---\nDev\n" }));
  expect(errorCodes(r.diagnostics)).toEqual(["OFS030"]);
  expect(r.resolved).toBeNull();
});

test("build writes nothing when the only errors are target errors", () => {
  const out = join(mkdtempSync(join(tmpdir(), "o-")), "b");
  const r = build(writeTree({ "workers/dev/worker.md": "---\nharness: { type: pi, model: q }\n---\nD\n" }), out, RT);
  expect(errorCodes(r.diagnostics)).toEqual(["OFS207"]);
  expect(existsSync(out)).toBe(false);
});
test("build writes nothing and reports OFS300 when the output directory is inside the tree", () => {
  const root = writeTree({}); const out = join(root, "build");
  expect(errorCodes(build(root, out, RT).diagnostics)).toEqual(["OFS300"]);
  expect(existsSync(out)).toBe(false);
});

// A rebuild writes a sibling folder and swaps it in.
const SKILL = { "skills/testing/SKILL.md": "---\nname: testing\ndescription: t\n---\nBody\n", "skills/testing/notes.txt": "extra" };
const cleanups: string[] = [];
afterEach(() => { for (const d of cleanups.splice(0)) { try { chmodSync(join(d, "skills/testing/notes.txt"), 0o644); } catch { /* not that tree */ } rmSync(d, { recursive: true, force: true }); } });
const tracked = (files: Record<string, string | null>): string => { const t = writeTree(files); cleanups.push(t); return t; };
const outParent = (): string => { const p = mkdtempSync(join(tmpdir(), "o-")); cleanups.push(p); return p; };
const listing = (dir: string): Record<string, string> => Object.fromEntries(listFiles(dir).map((f) => [f, readFileSync(join(dir, f), "utf8")]));
const temporaries = (out: string): string[] => readdirSync(dirname(out)).filter((n) => n.includes(".ofsc-"));

test.skipIf(process.getuid?.() === 0)("a rebuild that fails leaves the previous build and its .env untouched", () => {
  const out = join(outParent(), "b");
  expect(errorCodes(build(tracked({}), out, RT).diagnostics)).toEqual([]);
  writeFileSync(join(out, ".env"), "GITHUB_TOKEN=kept\n");
  const before = listing(out);
  const tree = tracked(SKILL); chmodSync(join(tree, "skills/testing/notes.txt"), 0o000);   // an extra file the loader never reads
  const r = build(tree, out, RT);
  expect(errorCodes(r.diagnostics)).toEqual(["OFS302"]);
  expect(listing(out)).toEqual(before);
  expect(temporaries(out)).toEqual([]);
});

test.skipIf(process.getuid?.() === 0)("a first build that fails leaves no folder", () => {
  const out = join(outParent(), "b");
  const tree = tracked(SKILL); chmodSync(join(tree, "skills/testing/notes.txt"), 0o000);
  expect(errorCodes(build(tree, out, RT).diagnostics)).toEqual(["OFS302"]);
  expect(existsSync(out)).toBe(false);
  expect(temporaries(out)).toEqual([]);
});

test("a rebuild keeps .env and drops a stale file, leaving no temporary folder", () => {
  const out = join(outParent(), "b");
  build(tracked({}), out, RT);
  writeFileSync(join(out, ".env"), "GITHUB_TOKEN=abc\n"); writeFileSync(join(out, "stale.txt"), "old");
  expect(errorCodes(build(tracked({}), out, RT).diagnostics)).toEqual([]);
  expect(readFileSync(join(out, ".env"), "utf8")).toBe("GITHUB_TOKEN=abc\n");
  expect(existsSync(join(out, "stale.txt"))).toBe(false);
  expect(temporaries(out)).toEqual([]);
});

test("a build into a folder whose parent does not exist yet creates the parent", () => {
  const out = join(outParent(), "a/b/c");
  expect(errorCodes(build(tracked({}), out, RT).diagnostics)).toEqual([]);
  expect(existsSync(join(out, "compose.yaml"))).toBe(true);
});

test("build without runtime bundles reports OFS301 and writes nothing", () => {
  const out = join(outParent(), "b");
  const r = build(FULL, out, { runtimeDir: join(outParent(), "missing") });
  expect(errorCodes(r.diagnostics)).toEqual(["OFS301"]); expect(r.diagnostics.find((d) => d.code === "OFS301")!.message).toContain("npm run build"); expect(existsSync(out)).toBe(false);
});
