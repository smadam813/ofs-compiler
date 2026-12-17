import { describe, expect, test } from "vitest";
import type { ResolvedEdge, ResolvedLeafStage, ResolvedScopeStage } from "@ofsc/shared";
import { childResult, nestedOpening, outline, rootOpening, scopeReport, stageTurn, transitionQuestion, transitionSchema } from "../src/prompts.js";
import type { Cursor } from "../src/records.js";
import { sandboxName } from "../src/sandbox/driver.js";
import { MemoryStore } from "../src/store/memory.js";
import { leaf } from "./fakes.js";
import { nested, scope, setup } from "./walker-env.js";

const stagesOf = (root: ResolvedScope, name: string) => root.stages[name] as ResolvedLeafStage;

describe("walk", () => {
  test("a linear blueprint visits each stage once and finishes done with the last stage's output as the result", async () => {
    const env = setup(scope("foreman", "a", [leaf("a", "foreman", "b"), leaf("b", "foreman", "end")]));
    const id = await env.start();
    const task = await env.go(id);
    expect(task.status).toBe("done");
    expect(task.result).toBe("output of b");
    expect(await env.visits(id)).toEqual([{ scope: "", stage: "a", n: 1 }, { scope: "", stage: "b", n: 1 }]);
    expect((await env.store.listVisits(id)).map((v) => [v.output, v.edge])).toEqual([["output of a", "b"], ["output of b", "end"]]);
    expect(env.channel.calls.map((c) => `${c.purpose}:${c.stage}`)).toEqual(["stage:a", "stage:b"]);
    expect(await env.events(id, "stage.entered")).toEqual([{ scope: "", stage: "a", n: 1 }, { scope: "", stage: "b", n: 1 }]);
    expect(await env.events(id, "stage.finished")).toEqual([{ scope: "", stage: "a", n: 1 }, { scope: "", stage: "b", n: 1 }]);
    expect(await env.events(id, "task.status")).toEqual([{ status: "done" }]);
  });

  test("the driver's first turn carries the task prompt and the outline, and no later turn repeats them", async () => {
    const root = scope("foreman", "a", [leaf("a", "foreman", "b"), leaf("b", "foreman", "end")]);
    const env = setup(root);
    const id = await env.start("UNIQUE TASK PROMPT");
    await env.go(id);
    const [first, second] = env.channel.calls;
    expect(first!.prompt).toBe([rootOpening("UNIQUE TASK PROMPT", root), stageTurn(stagesOf(root, "a"), null)].join("\n\n"));
    expect(first!.prompt).toContain(outline(root));
    expect(second!.prompt).not.toContain("UNIQUE TASK PROMPT");
    expect(second!.prompt).not.toContain(outline(root));
    expect(second!.prompt).toBe(stageTurn(stagesOf(root, "b"), null));
  });

  test("a task with a stage enters there after the same opening, and the start edges are not consulted", async () => {
    const root = scope("foreman", [{ stage: "a", when: "x" }, { stage: "fix", when: "y" }], [leaf("a", "foreman", "end"), leaf("fix", "foreman", "end")]);
    const env = setup(root);
    const t = await env.store.createTask("THE PROMPT", { stage: "fix", status: "running" });
    expect((await env.go(t.id)).status).toBe("done");
    expect(await env.visits(t.id)).toEqual([{ scope: "", stage: "fix", n: 1 }]);
    expect(env.channel.calls.map((c) => `${c.purpose}:${c.stage}`)).toEqual(["stage:fix"]);
    expect(env.channel.calls[0]!.prompt).toBe([rootOpening("THE PROMPT", root), stageTurn(stagesOf(root, "fix"), null)].join("\n\n"));
  });

  test("a stage staffed by another worker asks the driver for a brief, then gives the child the stage prompt and that brief", async () => {
    const root = scope("foreman", "a", [leaf("a", "dev", "end")]);
    const env = setup(root, ["dev"]);
    env.channel.on("brief", "a", "THE BRIEF");
    const id = await env.start();
    await env.go(id);
    const foreman = await env.runs.runFor(id, [], "foreman");
    const dev = await env.runs.runFor(id, [], "dev");
    expect(env.channel.calls.map((c) => [c.purpose, c.stage, c.runId])).toEqual([["brief", "a", foreman.id], ["stage", "a", dev.id]]);
    expect(env.channel.calls[1]!.prompt).toBe(stageTurn(stagesOf(root, "a"), "THE BRIEF"));
    expect((await env.store.listVisits(id))[0]!.brief).toBe("THE BRIEF");
  });

  test("the child's output reaches the driver at the front of the driver's next turn", async () => {
    const root = scope("foreman", "a", [leaf("a", "dev", "b"), leaf("b", "foreman", "end")]);
    const env = setup(root, ["dev"]);
    const id = await env.start();
    await env.go(id);
    const b = env.channel.calls.find((c) => c.purpose === "stage" && c.stage === "b")!;
    expect(b.prompt).toBe([childResult(stagesOf(root, "a"), "output of a"), stageTurn(stagesOf(root, "b"), null)].join("\n\n"));
    const foreman = await env.runs.runFor(id, [], "foreman");
    expect((await env.store.getRun(foreman.id))!.inbox).toEqual([]);
  });

  test("two stages with the same non-driver worker share one run and one session", async () => {
    const env = setup(scope("foreman", "a", [leaf("a", "dev", "b"), leaf("b", "dev", "end")]), ["dev"]);
    const id = await env.start();
    await env.go(id);
    const devCalls = env.channel.calls.filter((c) => c.worker === "dev");
    expect(devCalls).toHaveLength(2);
    expect(devCalls[1]!.runId).toBe(devCalls[0]!.runId);
    expect(devCalls[0]!.sessionId).toBeNull();
    expect(devCalls[1]!.sessionId).toBe(`s-${devCalls[0]!.runId}`);
  });

  test("a revisited stage reuses the same child run", async () => {
    const env = setup(scope("foreman", "a", [
      leaf("a", "dev", "b"),
      leaf("b", "foreman", [{ stage: "a", when: "again" }, { stage: "end", when: "done" }]),
    ]), ["dev"]);
    env.channel.on("transition", "b", { target: "a", reason: "once more" }, { target: "end", reason: "finished" });
    const id = await env.start();
    const task = await env.go(id);
    expect(task.status).toBe("done");
    const devCalls = env.channel.calls.filter((c) => c.purpose === "stage" && c.stage === "a");
    expect(devCalls).toHaveLength(2);
    expect(devCalls[1]!.runId).toBe(devCalls[0]!.runId);
    expect(devCalls[1]!.sessionId).toBe(`s-${devCalls[0]!.runId}`);
    expect((await env.visits(id)).filter((v) => v.stage === "a").map((v) => v.n)).toEqual([1, 2]);
  });

  test("a conditional list is asked in declared order and the chosen edge is followed and recorded on the visit", async () => {
    const edges: ResolvedEdge[] = [{ stage: "x", when: "first condition" }, { stage: "y", when: "second condition" }];
    const env = setup(scope("foreman", "a", [leaf("a", "foreman", edges), leaf("x", "foreman", "end"), leaf("y", "foreman", "end")]));
    env.channel.on("transition", "a", { target: "y", reason: "the second holds" });
    const id = await env.start();
    const task = await env.go(id);
    const t = env.channel.calls.find((c) => c.purpose === "transition")!;
    expect(t.stage).toBe("a");
    expect(t.prompt).toBe(transitionQuestion("a", edges));
    expect(t.prompt.indexOf("x:")).toBeLessThan(t.prompt.indexOf("y:"));
    expect(t.schema).toEqual(transitionSchema(edges));
    const vs = await env.store.listVisits(id);
    expect(vs.map((v) => v.stage)).toEqual(["a", "y"]);
    expect(vs[0]!.edge).toBe("y");
    expect(await env.events(id, "transition")).toEqual([
      { scope: "", from: "start", to: "a" },
      { scope: "", from: "a", to: "y", reason: "the second holds" },
      { scope: "", from: "y", to: "end" },
    ]);
    expect(task.result).toBe("output of y");
  });

  test("a single unconditional edge is followed with no transition question", async () => {
    const env = setup(scope("foreman", "a", [leaf("a", "dev", "b"), leaf("b", "foreman", "end")]), ["dev"]);
    const id = await env.start();
    const task = await env.go(id);
    expect(task.status).toBe("done");
    expect(env.channel.calls.some((c) => c.purpose === "transition")).toBe(false);
    expect((await env.store.listVisits(id)).map((v) => v.edge)).toEqual(["b", "end"]);
  });

  test("the answer none blocks the task with the model's reason and stops its sandboxes", async () => {
    const env = setup(scope("foreman", "a", [leaf("a", "dev", [{ stage: "end", when: "the work is good" }])]), ["dev"]);
    env.channel.on("transition", "a", { target: "none", reason: "the work is not good yet" });
    const id = await env.start();
    const task = await env.go(id);
    expect(task.status).toBe("blocked");
    expect(task.reason).toContain("the work is not good yet");
    expect(task.reason).toContain("stage a");
    expect(task.cursor).toEqual({ scope: [], stage: "a", phase: "transition", gate: 0 });
    const runs = await env.store.listRuns(id);
    expect(runs).toHaveLength(2);
    for (const r of runs) expect(env.driver.state(sandboxName(id, r.id))).toBe("stopped");
    expect(await env.events(id, "task.status")).toEqual([{ status: "blocked", reason: task.reason }]);
    expect((await env.store.listVisits(id))[0]!.edge).toBeNull();
  });

  test("a transition reason is redacted in the event log and in the task's status", async () => {
    const secret = "ghp_0123456789abcdef";
    const env = setup(scope("foreman", "a", [
      leaf("a", "foreman", [{ stage: "b", when: "c1" }, { stage: "end", when: "c2" }]),
      leaf("b", "foreman", [{ stage: "end", when: "done" }]),
    ]), [], new MemoryStore(), { GITHUB_TOKEN: secret });
    env.channel.on("transition", "a", { target: "b", reason: `used ${secret}` });
    env.channel.on("transition", "b", { target: "none", reason: `stuck on ${secret}` });
    const id = await env.start();
    const task = await env.go(id);
    expect((await env.events(id, "transition")).at(-1)).toEqual({ scope: "", from: "a", to: "b", reason: "used ***" });
    expect(task.status).toBe("blocked");
    expect(task.reason).toContain("stuck on ***");
    expect(JSON.stringify(await env.store.listEvents(id, 0))).not.toContain(secret);
  });

  test("a target that is not a declared edge is re-asked once, then the task is failed", async () => {
    const env = setup(scope("foreman", "a", [
      leaf("a", "foreman", [{ stage: "x", when: "c1" }, { stage: "end", when: "c2" }]),
      leaf("x", "foreman", "end"), leaf("y", "foreman", "end"),
    ]));
    env.channel.on("transition", "a", { target: "y", reason: "wrong" }, { target: "y", reason: "wrong again" });
    const id = await env.start();
    const task = await env.go(id);
    expect(env.channel.calls.filter((c) => c.purpose === "transition")).toHaveLength(2);
    expect(task.status).toBe("failed");
    expect(task.reason).toContain("stage a");
    expect((await env.store.listVisits(id)).map((v) => v.stage)).toEqual(["a"]);
    expect(task.cursor).toEqual({ scope: [], stage: "a", phase: "transition", gate: 0 });
  });

  test("a nested scope is driven by its worker's run in the parent scope, and reports the wrapper's outputs to the parent driver", async () => {
    const inner = scope("eng", "i1", [leaf("i1", "eng", "i2"), leaf("i2", "dev", "end")]);
    const root = scope("foreman", "w", [nested("w", inner, "z"), leaf("z", "foreman", "end")]);
    const env = setup(root, ["eng", "dev"]);
    const id = await env.start();
    const task = await env.go(id);
    expect(task.status).toBe("done");
    expect(task.result).toBe("output of z");
    const foreman = await env.runs.runFor(id, [], "foreman");
    const eng = await env.runs.runFor(id, [], "eng");
    const dev = await env.runs.runFor(id, ["w"], "dev");
    expect(env.channel.calls.map((c) => [c.purpose, c.stage, c.runId])).toEqual([
      ["brief", "w", foreman.id],
      ["stage", "i1", eng.id],
      ["brief", "i2", eng.id],
      ["stage", "i2", dev.id],
      ["scope_report", "w", eng.id],
      ["stage", "z", foreman.id],
    ]);
    const w = root.stages["w"] as ResolvedScopeStage;
    const calls = env.channel.calls;
    expect(calls[1]!.prompt).toBe([nestedOpening(w, "brief for w"), stageTurn(stagesOf(inner, "i1"), null)].join("\n\n"));
    expect(calls[4]!.prompt).toBe([childResult(inner.stages["i2"]!, "output of i2"), scopeReport(w)].join("\n\n"));
    expect(calls[5]!.prompt).toBe([childResult(w, "report of w"), stageTurn(stagesOf(root, "z"), null)].join("\n\n"));
    const vs = await env.store.listVisits(id);
    expect(vs.map((v) => [v.scopeKey, v.stage, v.output, v.edge])).toEqual([
      ["", "w", "report of w", "z"],
      ["w", "i1", "output of i1", "i2"],
      ["w", "i2", "output of i2", "end"],
      ["", "z", "output of z", "end"],
    ]);
  });

  test("re-entering a nested scope through a loop reuses its runs", async () => {
    const inner = scope("eng", "i1", [leaf("i1", "eng", "i2"), leaf("i2", "dev", "end")]);
    const root = scope("foreman", "w", [
      nested("w", inner, "c"),
      leaf("c", "foreman", [{ stage: "w", when: "again" }, { stage: "end", when: "done" }]),
    ]);
    const env = setup(root, ["eng", "dev"]);
    env.channel.on("transition", "c", { target: "w", reason: "again" }, { target: "end", reason: "done" });
    const id = await env.start();
    const task = await env.go(id);
    expect(task.status).toBe("done");
    const runs = await env.store.listRuns(id);
    expect(runs.map((r) => [r.scopeKey, r.worker]).sort()).toEqual([["", "eng"], ["", "foreman"], ["w", "dev"]]);
    expect((await env.visits(id)).filter((v) => v.scope === "w").map((v) => `${v.stage}${v.n}`)).toEqual(["i11", "i21", "i12", "i22"]);
    const devCalls = env.channel.calls.filter((c) => c.worker === "dev");
    expect(devCalls[1]!.sessionId).toBe(`s-${devCalls[0]!.runId}`);
  });

  test("a sixth visit to one stage blocks the task, naming the stage and the limit", async () => {
    const env = setup(scope("foreman", "a", [leaf("a", "foreman", [{ stage: "a", when: "again" }, { stage: "end", when: "done" }])]));
    env.channel.on("transition", "a", ...Array.from({ length: 10 }, () => ({ target: "a", reason: "again" })));
    const id = await env.start();
    const task = await env.go(id);
    expect(task.status).toBe("blocked");
    expect(task.reason).toContain("stage a");
    expect(task.reason).toContain("5");
    expect(task.reason).toContain("OFS_MAX_VISITS_PER_STAGE");
    expect(await env.visits(id)).toHaveLength(5);
    expect(env.channel.calls.filter((c) => c.purpose === "stage")).toHaveLength(5);
    for (const r of await env.store.listRuns(id)) expect(env.driver.state(sandboxName(id, r.id))).toBe("stopped");
  });

  test("a thirty-first stage visit blocks the task", async () => {
    const names = ["s0", "s1", "s2", "s3", "s4", "s5", "s6"];
    const stages = names.map((n, i) => i < names.length - 1
      ? leaf(n, "foreman", names[i + 1]!)
      : leaf(n, "foreman", [{ stage: "s0", when: "again" }, { stage: "end", when: "done" }]));
    const env = setup(scope("foreman", "s0", stages));
    env.channel.on("transition", "s6", ...Array.from({ length: 10 }, () => ({ target: "s0", reason: "again" })));
    const id = await env.start();
    const task = await env.go(id);
    expect(task.status).toBe("blocked");
    expect(task.reason).toContain("30");
    expect(task.reason).toContain("OFS_MAX_VISITS_PER_TASK");
    expect(task.reason).toContain("s2");
    expect(await env.visits(id)).toHaveLength(30);
    expect(task.cursor).toEqual({ scope: [], stage: "s2", phase: "enter", gate: 0 });
  });

  test("a failed turn leaves the task failed at that stage with the cursor unchanged", async () => {
    const env = setup(scope("foreman", "a", [leaf("a", "foreman", "b"), leaf("b", "dev", "end")]), ["dev"]);
    env.channel.on("stage", "b", { fail: "error", message: "boom" }, { fail: "error", message: "boom again" });
    const id = await env.start();
    const task = await env.go(id);
    expect(task.status).toBe("failed");
    expect(task.reason).toContain("stage b");
    expect(task.reason).toContain("boom again");
    expect(task.cursor).toEqual({ scope: [], stage: "b", phase: "enter", gate: 0 });
    expect(await env.events(id, "task.status")).toEqual([{ status: "failed", reason: task.reason }]);
    for (const r of await env.store.listRuns(id)) expect(env.driver.state(sandboxName(id, r.id))).toBe("stopped");
  });

  test("walking a failed task again reuses the unfinished visit and does not ask for the brief a second time", async () => {
    const env = setup(scope("foreman", "a", [leaf("a", "foreman", "b"), leaf("b", "dev", "end")]), ["dev"]);
    env.channel.on("stage", "b", { fail: "error" }, { fail: "error" });
    const id = await env.start();
    expect((await env.go(id)).status).toBe("failed");
    await env.store.updateTask(id, { status: "running", reason: null });
    const task = await env.go(id);
    expect(task.status).toBe("done");
    expect(env.channel.calls.filter((c) => c.purpose === "brief")).toHaveLength(1);
    expect(await env.visits(id)).toEqual([{ scope: "", stage: "a", n: 1 }, { scope: "", stage: "b", n: 1 }]);
    expect(await env.events(id, "stage.entered")).toHaveLength(2);
    expect(env.channel.calls.filter((c) => c.purpose === "stage" && c.stage === "b").at(-1)!.prompt).toContain("brief for b");
  });

  test("a factory with no blueprint runs one foreman turn and is done", async () => {
    const env = setup(null);
    const id = await env.start();
    const task = await env.go(id);
    expect(task.status).toBe("done");
    expect(task.result).toBe("output of task");
    expect(env.channel.calls.map((c) => [c.worker, c.purpose, c.stage])).toEqual([["foreman", "stage", "task"]]);
  });

  test("when the task finishes its sandboxes are removed and their volumes kept", async () => {
    const env = setup(scope("foreman", "a", [leaf("a", "dev", "end")]), ["dev"]);
    const id = await env.start();
    expect((await env.go(id)).status).toBe("done");
    const runs = await env.store.listRuns(id);
    expect(runs).toHaveLength(2);
    for (const r of runs) {
      expect(env.driver.state(sandboxName(id, r.id))).toBe("none");
      expect(env.driver.hasVolume(sandboxName(id, r.id))).toBe(true);
    }
  });

  test("the cursor in the store matches the stage being worked on at the moment each turn is sent", async () => {
    const inner = scope("eng", "i1", [leaf("i1", "dev", "end")]);
    const root = scope("foreman", "a", [
      leaf("a", "dev", "w"),
      nested("w", inner, "b"),
      leaf("b", "foreman", [{ stage: "end", when: "done" }]),
    ]);
    const env = setup(root, ["eng", "dev"]);
    env.channel.on("transition", "b", { target: "end", reason: "done" });
    const id = await env.start();
    const seen: Array<{ turn: string; cursor: Cursor | null }> = [];
    const turn = env.channel.turn.bind(env.channel);
    env.channel.turn = async (run, req, onEvent, signal) => {
      seen.push({ turn: `${req.purpose}:${req.stage}`, cursor: (await env.store.getTask(id))!.cursor });
      return turn(run, req, onEvent, signal);
    };
    expect((await env.go(id)).status).toBe("done");
    const at = (scope: string[], stage: string, phase: Cursor["phase"]): Cursor => ({ scope, stage, phase, gate: 0 });
    expect(seen).toEqual([
      { turn: "brief:a", cursor: at([], "a", "enter") },
      { turn: "stage:a", cursor: at([], "a", "enter") },
      { turn: "brief:w", cursor: at([], "w", "enter") },
      { turn: "brief:i1", cursor: at(["w"], "i1", "enter") },
      { turn: "stage:i1", cursor: at(["w"], "i1", "enter") },
      { turn: "scope_report:w", cursor: at(["w"], "i1", "transition") },
      { turn: "stage:b", cursor: at([], "b", "enter") },
      { turn: "transition:b", cursor: at([], "b", "transition") },
    ]);
  });

  describe("a pass interrupted after its stage finished", () => {
    /** A store whose updateTask rejects once, at the first cursor write into phase "gates". */
    class FlakyCursorStore extends MemoryStore {
      armed = true;
      override async updateTask(id: number, patch: Parameters<MemoryStore["updateTask"]>[1]) {
        if (this.armed && patch.cursor?.phase === "gates") { this.armed = false; throw new Error("cursor write lost"); }
        return super.updateTask(id, patch);
      }
    }

    test("a driver-staffed leaf is not visited or asked again", async () => {
      const store = new FlakyCursorStore();
      const env = setup(scope("foreman", "a", [leaf("a", "foreman", "end")]), [], store);
      const id = await env.start();
      await expect(env.go(id)).rejects.toThrow("cursor write lost");
      expect((await store.getTask(id))!.cursor).toEqual({ scope: [], stage: "a", phase: "enter", gate: 0 });
      const task = await env.go(id);
      expect(task.status).toBe("done");
      expect(task.result).toBe("output of a");
      expect(await env.visits(id)).toEqual([{ scope: "", stage: "a", n: 1 }]);
      expect(env.channel.calls.filter((c) => c.purpose === "stage")).toHaveLength(1);
      expect(await env.events(id, "stage.entered")).toHaveLength(1);
    });

    test("a child-run leaf is not visited or asked again, and the driver still has the child's result", async () => {
      const store = new FlakyCursorStore();
      const root = scope("foreman", "a", [leaf("a", "dev", "end")]);
      const env = setup(root, ["dev"], store);
      const id = await env.start();
      await expect(env.go(id)).rejects.toThrow("cursor write lost");
      const task = await env.go(id);
      expect(task.status).toBe("done");
      expect(await env.visits(id)).toEqual([{ scope: "", stage: "a", n: 1 }]);
      expect(env.channel.calls.filter((c) => c.purpose === "stage")).toHaveLength(1);
      expect(env.channel.calls.filter((c) => c.purpose === "brief")).toHaveLength(1);
      const foreman = await env.runs.runFor(id, [], "foreman");
      const inbox = (await store.getRun(foreman.id))!.inbox;
      expect(inbox).toContain(childResult(stagesOf(root, "a"), "output of a"));
    });
  });
});
