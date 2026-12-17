import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { feedbackAutomations } from "@ofsc/shared";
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
  expect(f.workers.engineer.skills.map((k) => k.name)).toEqual(["receiving-code-review"]);
  expect(f.workers.foreman.skills).toEqual([]); expect(f.workers.reviewer.skills).toEqual([]);
  const s = f.blueprint!.stages;
  expect(f.blueprint!.start).toEqual([{ stage: "pick" }]);
  expect(Object.keys(s)).toEqual(["pick", "implement", "review", "handoff", "address_feedback", "check_feedback", "answer_feedback"]);
  expect(s.pick.worker).toBe("foreman"); expect(s.pick.gates.map((g) => g.name)).toEqual(["improvement_signoff"]); expect(s.pick.gates[0].when).toBeUndefined();
  expect(s.pick.to.map((e) => e.stage)).toEqual(["implement", "pick", "end"]);
  expect(s.implement.worker).toBe("engineer"); expect(s.implement.to).toEqual([{ stage: "review" }]);
  expect(s.review.worker).toBe("reviewer"); expect(s.review.to.map((e) => e.stage)).toEqual(["implement", "handoff"]);
  expect(s.handoff.worker).toBe("foreman"); expect(s.handoff.to).toEqual([{ stage: "end" }]);
});
test("its feedback stages are entered only by the pr-feedback automation", () => {
  const f = check(TREE).resolved!;
  const s = f.blueprint!.stages;
  const own = ["address_feedback", "check_feedback", "answer_feedback"];
  expect(own.map((n) => s[n]?.worker)).toEqual(["engineer", "reviewer", "engineer"]);
  expect(s.address_feedback.to).toEqual([{ stage: "check_feedback" }]);
  expect(s.check_feedback.to).toEqual([
    { stage: "address_feedback", when: "The reviewer found a problem." },
    { stage: "answer_feedback", when: "The reviewer approved every verdict." },
  ]);
  expect(s.answer_feedback.to).toEqual([
    { stage: "address_feedback", when: "The pull request's branch had moved, so nothing was posted." },
    { stage: "answer_feedback", when: "Something failed before every reply was posted." },
    { stage: "end", when: "The feedback was answered, or the pull request was closed." },
  ]);
  // The foreman picks an edge by comparing the stage's output with these sentences.
  for (const e of s.answer_feedback.to.slice(0, 2)) expect(s.answer_feedback.outputs).toContain(`'${e.when}'`);
  const others = Object.values(s).filter((x) => !own.includes(x.name));
  expect([...f.blueprint!.start, ...others.flatMap((x) => x.to)].filter((e) => own.includes(e.stage))).toEqual([]);
  const followed = { repositories: ["smadam813/ofs-compiler"], labels: ["factory"], authors: ["smadam813"] };
  expect(feedbackAutomations(f)).toEqual([{
    name: "pr-feedback", stage: "address_feedback", prompt: expect.stringContaining("A pull request has feedback to answer."),
    triggers: [{ event: "pull_request_review_submitted", ...followed }, { event: "pull_request_commented", ...followed }],
  }]);
});
test("it builds", () => { const out = join(mkdtempSync(join(tmpdir(), "o-")), "b"); expect(build(TREE, out, { runtimeDir: FIXTURE_RUNTIME }).diagnostics).toEqual([]); expect(existsSync(join(out, "runners/node/Dockerfile"))).toBe(true); });
