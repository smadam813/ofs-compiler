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
  expect(r.err).toContain("0 error(s), 6 warning(s)");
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
