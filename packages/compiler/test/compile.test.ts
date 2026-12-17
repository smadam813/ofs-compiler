import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { build, check } from "../src/compile.js";
import { errorCodes, warningCodes, writeTree } from "./helpers.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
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
  build(writeTree({ "workers/foreman/worker.md": null }), out);
  expect(existsSync(out)).toBe(false);
});

test("build of the full fixture matches the snapshot", async () => {
  const out = join(mkdtempSync(join(tmpdir(), "o-")), "b");
  expect(errorCodes(build(FULL, out).diagnostics)).toEqual([]);
  for (const f of ["compose.yaml", "compose.target.json", "factory.resolved.json", ".env.example", "runners/linux-standard/Dockerfile", "factory"])
    await expect(readFileSync(join(out, f), "utf8")).toMatchFileSnapshot(`__snapshots__/valid-full/${f}`);
});

test("check reports OFS030 for a bad x-ofsc and resolves nothing", () => {
  const r = check(writeTree({ "workers/dev/worker.md": "---\nharness:\n  type: claude-code\n  x-ofsc: { contextTokns: 5 }\n---\nDev\n" }));
  expect(errorCodes(r.diagnostics)).toEqual(["OFS030"]);
  expect(r.resolved).toBeNull();
});

test("build writes nothing when the only errors are target errors", () => {
  const out = join(mkdtempSync(join(tmpdir(), "o-")), "b");
  const r = build(writeTree({ "workers/dev/worker.md": "---\nharness: { type: pi, model: q }\n---\nD\n" }), out);
  expect(errorCodes(r.diagnostics)).toEqual(["OFS207"]);
  expect(existsSync(out)).toBe(false);
});
test("build writes nothing and reports OFS300 when the output directory is inside the tree", () => {
  const root = writeTree({}); const out = join(root, "build");
  expect(errorCodes(build(root, out).diagnostics)).toEqual(["OFS300"]);
  expect(existsSync(out)).toBe(false);
});
