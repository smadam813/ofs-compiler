import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { FIXTURE_RUNTIME, listFiles, errorCodes, writeTree } from "./helpers.js";

// Lets a test make chosen renameSync calls fail; every other call goes to the real function.
const failing = vi.hoisted(() => ({ when: (_from: string, _to: string): boolean => false }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return { ...real, renameSync: (from: string, to: string): void => { if (failing.when(String(from), String(to))) throw new Error("injected rename failure"); real.renameSync(from, to); } };
});
const { build } = await import("../src/compile.js");

const dirs: string[] = [];
afterEach(() => { failing.when = () => false; for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), "o-")); dirs.push(d); return d; };
const listing = (dir: string): Record<string, string> => Object.fromEntries(listFiles(dir).map((f) => [f, readFileSync(join(dir, f), "utf8")]));

function previousBuild(): string {
  const out = join(tmp(), "b");
  expect(errorCodes(build(writeTree({}), out, { runtimeDir: FIXTURE_RUNTIME }).diagnostics)).toEqual([]);
  writeFileSync(join(out, ".env"), "GITHUB_TOKEN=kept\n");
  return out;
}

test("a failure on the second rename puts the previous build back and leaves no sibling", () => {
  const out = previousBuild(); const before = listing(out);
  failing.when = (from, to) => to === out && from.includes(".ofsc-new-");   // moving the new folder into place fails
  const r = build(writeTree({ "workers/foreman/worker.md": "---\nworkerRole: foreman\n---\nChanged.\n" }), out, { runtimeDir: FIXTURE_RUNTIME });
  expect(r.diagnostics.filter((d) => d.severity === "error").map((d) => d.code)).toEqual(["OFS302"]);
  expect(listing(out)).toEqual(before);
  expect(readdirSync(dirname(out)).filter((n) => n.includes(".ofsc-"))).toEqual([]);
});

test("when the restore also fails, the message names where the previous build is", () => {
  const out = previousBuild();
  failing.when = (_from, to) => to === out;   // the swap and the restore both fail
  const r = build(writeTree({}), out, { runtimeDir: FIXTURE_RUNTIME });
  const err = r.diagnostics.find((d) => d.code === "OFS302")!;
  expect(err.message).toMatch(/left at .*\.ofsc-old-\d+/);
  const old = readdirSync(dirname(out)).find((n) => n.includes(".ofsc-old-"))!;
  expect(err.message).toContain(join(dirname(out), old));
  expect(readFileSync(join(dirname(out), old, ".env"), "utf8")).toBe("GITHUB_TOKEN=kept\n");
  expect(existsSync(join(dirname(out), old, "compose.yaml"))).toBe(true);
  expect(readdirSync(dirname(out)).filter((n) => n.includes(".ofsc-new-"))).toEqual([]);
});
