import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { build, check } from "../src/compile.js";
import { FIXTURE_RUNTIME } from "./helpers.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const TREE = resolve(repoRoot, "factory");
test("this repository's factory compiles with no errors and no warnings", () => {
  const r = check(TREE); expect(r.diagnostics).toEqual([]);
  const f = r.resolved!;
  expect(f.foreman).toBe("foreman"); expect(Object.keys(f.workers).sort()).toEqual(["engineer", "foreman", "reviewer"]);
  for (const w of Object.values(f.workers)) {
    expect(w.harness).toMatchObject({ type: "claude-code", model: "Qwen3.8-Flash-Next-oQ6e-mtp", auth: { source: "environment" } });
    expect(w.harness.extensions).toMatchObject({ contextTokens: 1048576, autoCompactPercent: 40 }); expect(w.runner).toBe("node");
  }
  expect(f.workers.reviewer.harness.extensions.tools).toEqual(["Bash", "Read", "Glob", "Grep"]);
  expect(f.workers.engineer.harness.extensions.tools).toBeUndefined();
  const s = f.blueprint!.stages;
  expect(f.blueprint!.start).toEqual([{ stage: "pick" }]);
  expect(Object.keys(s)).toEqual(["pick", "implement", "review", "handoff"]);
  expect(s.pick.worker).toBe("foreman"); expect(s.pick.gates.map((g) => g.name)).toEqual(["improvement_signoff"]); expect(s.pick.gates[0].when).toBeUndefined();
  expect(s.pick.to.map((e) => e.stage)).toEqual(["implement", "pick", "end"]);
  expect(s.implement.worker).toBe("engineer"); expect(s.implement.to).toEqual([{ stage: "review" }]);
  expect(s.review.worker).toBe("reviewer"); expect(s.review.to.map((e) => e.stage)).toEqual(["implement", "handoff"]);
  expect(s.handoff.worker).toBe("foreman"); expect(s.handoff.to).toEqual([{ stage: "end" }]);
});
test("it builds", () => { const out = join(mkdtempSync(join(tmpdir(), "o-")), "b"); expect(build(TREE, out, { runtimeDir: FIXTURE_RUNTIME }).diagnostics).toEqual([]); expect(existsSync(join(out, "runners/node/Dockerfile"))).toBe(true); });
