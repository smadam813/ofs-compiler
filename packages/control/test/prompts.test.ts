import { describe, expect, test } from "vitest";
import type { ResolvedEdge, ResolvedGate, ResolvedScope, ResolvedScopeStage } from "@ofsc/shared";
import * as p from "../src/prompts.js";
import { leaf } from "./fakes.js";

const gate: ResolvedGate = { name: "g", when: "the change touches the schema", prompt: "Ask the human about the schema.", outputs: "an approved schema decision" };
const impl = leaf("implement", "engineer", [{ stage: "review", when: "code written" }, { stage: "end" }], { inputs: "the spec", outputs: "a branch with commits", prompt: "Write the code carefully." });
const nested: ResolvedScopeStage = { kind: "scope", name: "check", worker: "reviewer", gates: [], to: [{ stage: "end" }], outputs: "a verdict", inputs: "a branch", scope: { worker: "reviewer", start: [], stages: {} } };
const scope: ResolvedScope = {
  worker: "foreman", start: [{ stage: "implement" }, { stage: "check", when: "tiny change" }],
  stages: { implement: impl, check: nested },
};

describe("prompts", () => {
  test("outline", () => {
    const t = p.outline(scope);
    for (const s of ["implement", "engineer", "check", "reviewer", "review", "code written", "tiny change"]) expect(t).toContain(s);
    expect(t.indexOf("review")).toBeLessThan(t.indexOf("end"));
  });
  test("rootOpening", () => {
    const t = p.rootOpening("Fix bug 42 now", scope);
    expect(t).toContain("Fix bug 42 now");
    expect(t).toContain(p.outline(scope));
    expect(t).toMatch(/control service/i);
    expect(t).toMatch(/not you|does not|never/i);
  });
  test("nestedOpening", () => {
    const t = p.nestedOpening(nested, "BRIEF TEXT here");
    expect(t).toContain("check");
    expect(t).toContain("BRIEF TEXT here");
  });
  test("stageTurn with and without a brief", () => {
    const withBrief = p.stageTurn(impl, "the brief body");
    expect(withBrief).toContain("Write the code carefully.");
    expect(withBrief).toContain("the brief body");
    expect(withBrief).toContain("a branch with commits");
    expect(withBrief).toMatch(/end your reply/i);
    const without = p.stageTurn(impl, null);
    expect(without).toContain("the spec");
    expect(without).toContain("Write the code carefully.");
    expect(without).toContain("a branch with commits");
  });
  test("briefRequest", () => {
    const t = p.briefRequest(impl);
    expect(t).toContain("implement");
    expect(t).toContain("engineer");
    expect(t).toContain("the spec");
    expect(t).toMatch(/separate checkout/);
    expect(t).toMatch(/cannot see this conversation/);
  });
  test("briefRequest leaves how to do a stage to the stage, unless the brief is all the reader gets", () => {
    expect(p.briefRequest(impl)).toMatch(/every one of these inputs in full/);
    expect(p.briefRequest(impl)).not.toMatch(/what to do/);
    expect(p.briefRequest(impl)).toMatch(/why it runs again: what was found, asked for or failed/);
    for (const s of [nested, leaf("x", "engineer", [], { inputs: undefined })]) expect(p.briefRequest(s)).toMatch(/what to do/);
  });
  test("scopeReport", () => {
    expect(p.scopeReport(nested)).toContain("a verdict");
  });
  test("childResult", () => {
    const t = p.childResult(impl, "OUTPUT verbatim\nline two");
    expect(t).toContain("implement");
    expect(t).toContain("engineer");
    expect(t).toContain("OUTPUT verbatim\nline two");
  });
  test("gateWhenQuestion", () => {
    expect(p.gateWhenQuestion(impl, gate)).toContain("the change touches the schema");
  });
  test("gateAnswerQuestion", () => {
    const t = p.gateAnswerQuestion(gate, "Which schema?", "The v2 one");
    expect(t).toContain("Which schema?");
    expect(t).toContain("The v2 one");
    expect(t).toContain("an approved schema decision");
  });
  test("transitionQuestion", () => {
    const edges: ResolvedEdge[] = [{ stage: "zeta", when: "first cond" }, { stage: "alpha", when: "second cond" }];
    const t = p.transitionQuestion("implement", edges);
    for (const s of ["zeta", "first cond", "alpha", "second cond", "implement"]) expect(t).toContain(s);
    expect(t.indexOf("zeta")).toBeLessThan(t.indexOf("alpha"));
    expect(t).toMatch(/none/);
  });
  test("routedNote", () => {
    expect(p.routedNote("review")).toContain("review");
  });
  test("transitionSchema lists the edge stages in order, then none, and forbids other keys", () => {
    const s = p.transitionSchema([{ stage: "zeta" }, { stage: "alpha" }]) as any;
    expect(s.type).toBe("object");
    expect(s.properties.target.enum).toEqual(["zeta", "alpha", "none"]);
    expect(s.required.sort()).toEqual(["reason", "target"]);
    expect(s.additionalProperties).toBe(false);
    for (const g of [p.GATE_WHEN_SCHEMA, p.GATE_ANSWER_SCHEMA] as any[]) {
      expect(g.additionalProperties).toBe(false);
      expect(g.required.sort()).toEqual(Object.keys(g.properties).sort());
    }
    expect((p.GATE_WHEN_SCHEMA as any).properties.applies.type).toBe("boolean");
    expect((p.GATE_ANSWER_SCHEMA as any).properties.followUp.type).toBe("string");
  });
  test("asTransition accepts a declared stage and none, and rejects another stage, a number, and a missing reason", () => {
    const edges = [{ stage: "a" }, { stage: "end" }];
    expect(p.asTransition({ target: "a", reason: "r" }, edges)).toEqual({ target: "a", reason: "r" });
    expect(p.asTransition({ target: "none", reason: "r" }, edges)).toEqual({ target: "none", reason: "r" });
    expect(p.asTransition({ target: "b", reason: "r" }, edges)).toBeNull();
    expect(p.asTransition({ target: 3, reason: "r" }, edges)).toBeNull();
    expect(p.asTransition({ target: "a" }, edges)).toBeNull();
    expect(p.asTransition(null, edges)).toBeNull();
    expect(p.asTransition("a", edges)).toBeNull();
  });
  test("asGateWhen and asGateAnswer reject wrong types and missing fields", () => {
    expect(p.asGateWhen({ applies: true, reason: "x" })).toEqual({ applies: true, reason: "x" });
    expect(p.asGateWhen({ applies: "yes", reason: "x" })).toBeNull();
    expect(p.asGateWhen({ applies: true })).toBeNull();
    expect(p.asGateWhen(undefined)).toBeNull();
    expect(p.asGateAnswer({ satisfied: false, followUp: "more?" })).toEqual({ satisfied: false, followUp: "more?" });
    expect(p.asGateAnswer({ satisfied: 1, followUp: "x" })).toBeNull();
    expect(p.asGateAnswer({ satisfied: true })).toBeNull();
    expect(p.asGateAnswer([])).toBeNull();
  });
});
