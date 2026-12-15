import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import type { ResolvedScope, ResolvedScopeStage } from "@ofsc/shared";
import { driverOf, loadEmitted, scopeAt, stageAt, toModel } from "../src/model.js";
import { factoryOf, leaf } from "./fakes.js";

const inner: ResolvedScope = { worker: "reviewer", start: [{ stage: "look" }], stages: { look: leaf("look", "reviewer", "end") } };
const scopeStage = (name: string, worker: string, scope: ResolvedScope): ResolvedScopeStage =>
  ({ kind: "scope", name, worker, gates: [], to: [{ stage: "end" }], scope });
const middle: ResolvedScope = { worker: "engineer", start: [{ stage: "check" }], stages: { check: scopeStage("check", "reviewer", inner) } };
const blueprint: ResolvedScope = {
  worker: "foreman", start: [{ stage: "build" }],
  stages: { build: scopeStage("build", "engineer", middle), plain: leaf("plain", "engineer", "end") },
};
const model = () => toModel(factoryOf(blueprint, ["engineer", "reviewer"]));

describe("model", () => {
  test("driverOf the root is the foreman at the empty path", () => {
    expect(driverOf(model(), [])).toEqual({ scope: [], worker: "foreman" });
  });
  test("driverOf a nested scope is the scope's worker at the parent path", () => {
    expect(driverOf(model(), ["build"])).toEqual({ scope: [], worker: "engineer" });
  });
  test("driverOf a scope two levels down uses the first level's path", () => {
    expect(driverOf(model(), ["build", "check"])).toEqual({ scope: ["build"], worker: "reviewer" });
  });
  test("scopeAt throws for a path through a leaf stage or an unknown name", () => {
    expect(() => scopeAt(model(), ["plain"])).toThrow();
    expect(() => scopeAt(model(), ["nope"])).toThrow();
    expect(scopeAt(model(), ["build", "check"])).toBe(inner);
    expect(stageAt(model(), ["build"], "check").name).toBe("check");
    expect(() => stageAt(model(), [], "nope")).toThrow();
  });
  test("a factory with no blueprint gets one stage named task, staffed by the foreman, leading to end", () => {
    const m = toModel(factoryOf(null));
    expect(m.root.worker).toBe("foreman");
    expect(m.root.start).toEqual([{ stage: "task" }]);
    const t = m.root.stages["task"]!;
    expect(t.worker).toBe("foreman");
    expect(t.to).toEqual([{ stage: "end" }]);
    expect(t.kind).toBe("leaf");
  });
  test("loadEmitted reads both files", () => {
    const dir = mkdtempSync(join(tmpdir(), "ofs-"));
    writeFileSync(join(dir, "factory.resolved.json"), JSON.stringify(factoryOf(blueprint, ["engineer", "reviewer"])));
    const target = { target: "compose", project: "p", network: "p", controlUrl: "ws://control:7879", runnerImages: { r: "img" } };
    writeFileSync(join(dir, "compose.target.json"), JSON.stringify(target));
    const out = loadEmitted(dir);
    expect(out.target).toEqual(target);
    expect(out.model.root).toEqual(blueprint);
  });
  test("loadEmitted names the file when it is missing, is not JSON, or has another resolvedModelVersion", () => {
    const dir = mkdtempSync(join(tmpdir(), "ofs-"));
    expect(() => loadEmitted(dir)).toThrow(/factory\.resolved\.json/);
    writeFileSync(join(dir, "factory.resolved.json"), "not json");
    expect(() => loadEmitted(dir)).toThrow(/factory\.resolved\.json/);
    writeFileSync(join(dir, "factory.resolved.json"), JSON.stringify({ ...factoryOf(null), resolvedModelVersion: 2 }));
    expect(() => loadEmitted(dir)).toThrow(/factory\.resolved\.json.*version/i);
    writeFileSync(join(dir, "factory.resolved.json"), JSON.stringify(factoryOf(null)));
    expect(() => loadEmitted(dir)).toThrow(/compose\.target\.json/);
    writeFileSync(join(dir, "compose.target.json"), "{");
    expect(() => loadEmitted(dir)).toThrow(/compose\.target\.json/);
  });

  const GOOD_TARGET = { target: "compose", project: "p", network: "p", controlUrl: "ws://control:7879", runnerImages: { r: "img" } };
  function dirWithTarget(target: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), "ofs-"));
    writeFileSync(join(dir, "factory.resolved.json"), JSON.stringify(factoryOf(null)));
    writeFileSync(join(dir, "compose.target.json"), JSON.stringify(target));
    return dir;
  }
  test("loadEmitted accepts a good compose target", () => {
    expect(loadEmitted(dirWithTarget(GOOD_TARGET)).target).toEqual(GOOD_TARGET);
  });
  test.each([
    [{ target: "azure" }, "target"],
    [{ project: "" }, "project"],
    [{ network: 5 }, "network"],
    [{ controlUrl: "http://control:7879" }, "controlUrl"],
    [{ runnerImages: { r: "" } }, "runnerImages"],
    [{ runnerImages: {} }, "runner \"r\""],
  ])("loadEmitted refuses a compose target with a bad %o", (patch, named) => {
    expect(() => loadEmitted(dirWithTarget({ ...GOOD_TARGET, ...patch }))).toThrow(new RegExp(`compose\\.target\\.json.*${named}`));
  });
});
