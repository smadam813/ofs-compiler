import { afterEach, describe, expect, test, vi } from "vitest";
import type { ResolvedScope } from "@ofsc/shared";
import { Engine, EngineError } from "../src/engine/engine.js";
import { routedNote } from "../src/prompts.js";
import { TurnCancelled } from "../src/runs.js";
import type { Cursor, TaskEvent, TaskSource, TaskStatus } from "../src/records.js";
import { sandboxName } from "../src/sandbox/driver.js";
import { leaf } from "./fakes.js";
import { engineEnv, hold, nested, scope, setup } from "./walker-env.js";

const review = { name: "review", prompt: "Is it good?", outputs: "a verdict" };

/** a -> end */
const SIMPLE = scope("foreman", "a", [leaf("a", "foreman", "end")]);
/** a (gate "review") -> b -> end */
const GATED = scope("foreman", "a", [leaf("a", "foreman", "b", { gates: [review] }), leaf("b", "foreman", "end")]);
/** a -(when x)-> b -> end: leaving a asks the foreman. */
const CHOICE = scope("foreman", "a", [leaf("a", "foreman", [{ stage: "b", when: "x" }]), leaf("b", "foreman", "end")]);
/** a -> n -> end, where n is a nested scope driven by lead: x -> end. */
const NESTED = scope("foreman", "a", [leaf("a", "foreman", "n"), nested("n", scope("lead", "x", [leaf("x", "lead", "end")]), "end")]);

const env = (blueprint: ResolvedScope = SIMPLE, workers: string[] = []) => engineEnv(blueprint, workers);
type Env = ReturnType<typeof env>;

const statuses = async (e: Env, id: number) => (await e.events(id, "task.status")).map((d) => d["status"]);

afterEach(() => { vi.useRealTimers(); });

describe("Engine", () => {
  test("a submitted task runs to done and idle resolves", async () => {
    const e = env();
    const task = await e.engine.submit("do it");
    expect(task).toMatchObject({ prompt: "do it" });
    await e.engine.idle();
    const done = (await e.store.getTask(task.id))!;
    expect(done.status).toBe("done");
    expect(done.result).toBe("output of a");
    expect(await e.events(task.id, "task.submitted")).toHaveLength(1);
    expect(await statuses(e, task.id)).toEqual(["running", "done"]);
  });

  test("a second task stays queued until the first stops running", async () => {
    const e = env();
    const h = hold();
    e.channel.on("stage", "a", h.reply);
    const first = await e.engine.submit("first");
    await h.begun;
    const second = await e.engine.submit("second");
    expect((await e.store.getTask(first.id))!.status).toBe("running");
    expect((await e.store.getTask(second.id))!.status).toBe("queued");
    expect(e.channel.calls.filter((c) => c.purpose === "stage")).toHaveLength(1);
    h.release();
    await e.engine.idle();
    expect((await e.store.getTask(first.id))!.status).toBe("done");
    expect((await e.store.getTask(second.id))!.status).toBe("done");
    const firstDone = (await e.store.listEvents(first.id, 0)).find((x) => x.data["status"] === "done")!;
    const secondRunning = (await e.store.listEvents(second.id, 0)).find((x) => x.data["status"] === "running")!;
    expect(secondRunning.at >= firstDone.at).toBe(true);
  });

  test("a task waiting at a gate frees the slot, and its answer queues it behind tasks already queued", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let now = Date.parse("2026-12-14T10:00:00Z");
    const tick = () => vi.setSystemTime((now += 1000));
    tick();
    const e = env(GATED);
    const started: number[] = [];
    e.engine.onEvent((x) => { if (x.type === "task.status" && x.data["status"] === "running") started.push(x.taskId); });

    const t1 = await e.engine.submit("one");
    await e.engine.idle();
    expect((await e.store.getTask(t1.id))!.status).toBe("waiting");

    const h = hold();
    e.channel.on("stage", "a", h.reply);
    tick();
    const t2 = await e.engine.submit("two");
    await h.begun;
    tick();
    const t3 = await e.engine.submit("three");
    tick();
    const answered = await e.engine.answer(t1.id, "yes");
    expect(answered.status).toBe("queued");
    expect(answered.queuedAt > t3.queuedAt).toBe(true);
    h.release();
    await e.engine.idle();

    expect(started).toEqual([t1.id, t2.id, t3.id, t1.id]);
    expect((await e.store.getTask(t1.id))!.status).toBe("done");
    expect((await e.store.getTask(t2.id))!.status).toBe("waiting");
    expect((await e.store.getTask(t3.id))!.status).toBe("waiting");
  });

  test("answer moves a waiting task on, and the answered gate is closed", async () => {
    const e = env(GATED);
    const t = await e.engine.submit("p");
    await e.engine.idle();
    const gate = (await e.store.openGate(t.id))!;
    const before = (await e.store.getTask(t.id))!;
    const answered = await e.engine.answer(t.id, "looks good");
    expect(answered.status).toBe("queued");
    expect(answered.queuedAt >= before.queuedAt).toBe(true);
    expect(await e.events(t.id, "gate.answered")).toEqual([{ gateId: gate.id }]);
    await e.engine.idle();
    expect((await e.store.getTask(t.id))!.status).toBe("done");
    expect(await e.store.openGate(t.id)).toBeNull();
    const call = e.channel.calls.find((c) => c.purpose === "gate_answer")!;
    expect(call.prompt).toContain("looks good");
    expect(await e.events(t.id, "gate.closed")).toEqual([{ gateId: gate.id }]);
    expect(await statuses(e, t.id)).toEqual(["running", "waiting", "queued", "running", "done"]);
  });

  test("route sends a blocked task to the named stage and tells the driver a human routed it", async () => {
    const e = env(CHOICE);
    e.channel.on("transition", "a", { target: "none", reason: "nothing fits" });
    const t = await e.engine.submit("p");
    await e.engine.idle();
    expect((await e.store.getTask(t.id))!.status).toBe("blocked");

    const routed = await e.engine.route(t.id, "b");
    expect(routed).toMatchObject({ status: "queued", reason: null, cursor: { scope: [], stage: "b", phase: "enter", gate: 0 } });
    await e.engine.idle();
    expect((await e.store.getTask(t.id))!.status).toBe("done");
    const call = e.channel.calls.find((c) => c.purpose === "stage" && c.stage === "b")!;
    expect(call.runId).toBe((await e.runs.runFor(t.id, [], "foreman")).id);
    expect(call.prompt).toContain(routedNote("b"));
    expect(await e.visits(t.id)).toEqual([{ scope: "", stage: "a", n: 1 }, { scope: "", stage: "b", n: 1 }]);
  });

  test("a task blocked by the answer none at a, routed back to a, runs a again as visit 2", async () => {
    const e = env(CHOICE);
    e.channel.on("transition", "a", { target: "none", reason: "nothing fits" }, { target: "b", reason: "now it fits" });
    const t = await e.engine.submit("p");
    await e.engine.idle();
    await e.engine.route(t.id, "a");
    expect((await e.store.listVisits(t.id))[0]!.edge).toBe("routed");
    await e.engine.idle();
    expect((await e.store.getTask(t.id))!.status).toBe("done");
    expect(await e.visits(t.id)).toEqual([{ scope: "", stage: "a", n: 1 }, { scope: "", stage: "a", n: 2 }, { scope: "", stage: "b", n: 1 }]);
    expect(e.channel.calls.filter((c) => c.purpose === "stage" && c.stage === "a")).toHaveLength(2);
  });

  test("route closes an open gate", async () => {
    const e = env(GATED);
    const t = await e.engine.submit("p");
    await e.engine.idle();
    const gate = (await e.store.openGate(t.id))!;
    await e.engine.route(t.id, "b");
    expect(await e.store.openGate(t.id)).toBeNull();
    expect(await e.events(t.id, "gate.closed")).toEqual([{ gateId: gate.id }]);
    await e.engine.idle();
    expect((await e.store.getTask(t.id))!.status).toBe("done");
    expect(e.channel.calls.some((c) => c.purpose === "gate_answer")).toBe(false);
  });

  test("route away from a stage that failed before its output: the next entry to it is a new visit with a fresh brief", async () => {
    // pick -> implement -> end; implement is the engineer's, briefed by the foreman.
    const e = env(scope("foreman", "pick", [leaf("pick", "foreman", "implement"), leaf("implement", "engineer", "end")]), ["engineer"]);
    e.channel.on("brief", "implement", "BRIEF-1", "BRIEF-2");
    e.channel.on("stage", "implement", { fail: "error", message: "boom" }, { fail: "error", message: "boom" });
    const t = await e.engine.submit("p");
    await e.engine.idle();
    expect((await e.store.getTask(t.id))!.status).toBe("failed");

    await e.engine.route(t.id, "pick");
    const first = (await e.store.listVisits(t.id)).find((v) => v.stage === "implement")!;
    expect(first).toMatchObject({ output: null, edge: "routed" });
    await e.engine.idle();
    expect((await e.store.getTask(t.id))!.status).toBe("done");
    expect(await e.visits(t.id)).toEqual([
      { scope: "", stage: "pick", n: 1 }, { scope: "", stage: "implement", n: 1 },
      { scope: "", stage: "pick", n: 2 }, { scope: "", stage: "implement", n: 2 },
    ]);
    expect(e.channel.calls.filter((c) => c.purpose === "brief" && c.stage === "implement")).toHaveLength(2);
    const last = e.channel.calls.filter((c) => c.purpose === "stage" && c.stage === "implement").at(-1)!;
    expect(last.prompt).toContain("BRIEF-2");
    expect(last.prompt).not.toContain("BRIEF-1");
  });

  test("retry continues a failed task at the same stage", async () => {
    const e = env();
    e.channel.on("stage", "a", { fail: "error", message: "boom" }, { fail: "error", message: "boom" });
    const t = await e.engine.submit("p");
    await e.engine.idle();
    const failed = (await e.store.getTask(t.id))!;
    expect(failed.status).toBe("failed");
    const retried = await e.engine.retry(t.id);
    expect(retried).toMatchObject({ status: "queued", reason: null, cursor: failed.cursor });
    await e.engine.idle();
    expect((await e.store.getTask(t.id))!.status).toBe("done");
    expect(await e.visits(t.id)).toEqual([{ scope: "", stage: "a", n: 1 }]);
  });

  test("cancel during a turn aborts it, leaves the task cancelled, and removes its sandboxes", async () => {
    const e = env();
    const h = hold();
    e.channel.on("stage", "a", h.reply);
    const t = await e.engine.submit("p");
    await h.begun;
    const runs = await e.store.listRuns(t.id);
    expect(e.driver.state(sandboxName(t.id, runs[0]!.id))).toBe("running");
    const cancelled = await e.engine.cancel(t.id);
    expect(cancelled.status).toBe("cancelled");
    await e.engine.idle();
    expect((await e.store.getTask(t.id))!.status).toBe("cancelled");
    for (const r of runs) expect(e.driver.state(sandboxName(t.id, r.id))).toBe("none");
    expect((await e.events(t.id, "turn.finished")).at(-1)).toMatchObject({ ok: false, kind: "cancelled" });
    expect(await statuses(e, t.id)).toEqual(["running", "cancelled"]);
    h.release();
  });

  test("cancel while the sandbox is getting ready returns promptly, and a command made meanwhile is served", async () => {
    const e = env();
    const held = e.channel.holdReady("foreman");
    const first = await e.engine.submit("first");
    await held.begun;
    const cancelling = e.engine.cancel(first.id);
    const submitting = e.engine.submit("second");
    expect((await cancelling).status).toBe("cancelled");
    const second = await submitting;
    await e.engine.idle();
    expect((await e.store.getTask(first.id))!.status).toBe("cancelled");
    expect((await e.store.getTask(second.id))!.status).toBe("done");
    const firstRuns = (await e.store.listRuns(first.id)).map((r) => r.id);
    expect(e.channel.calls.filter((c) => firstRuns.includes(c.runId))).toEqual([]);
    held.release();
  });

  test("cancel writes cancelled only after the aborted walk has returned", async () => {
    const e = env();
    const h = hold();
    e.channel.on("stage", "a", h.reply);
    let aborted!: () => void;
    let settle!: () => void;
    const sawAbort = new Promise<void>((r) => { aborted = r; });
    const settled = new Promise<void>((r) => { settle = r; });
    e.channel.onCancel = () => { aborted(); return settled; };
    const t = await e.engine.submit("p");
    await h.begun;
    let done = false;
    const cancelling = e.engine.cancel(t.id).then((x) => { done = true; return x; });
    await sawAbort;
    expect(done).toBe(false);
    expect((await e.store.getTask(t.id))!.status).toBe("running");
    settle();
    expect((await cancelling).status).toBe("cancelled");
    expect(await statuses(e, t.id)).toEqual(["running", "cancelled"]);
    h.release();
  });

  test("cancel of a task whose walk reaches done while the cancel waits leaves it done and is refused as a conflict", async () => {
    const e = env();
    // Hold the walk just before it writes done: SIMPLE's only stage records its edge to end, then the task is done.
    let reached!: () => void;
    let release!: () => void;
    const atEnd = new Promise<void>((r) => { reached = r; });
    const released = new Promise<void>((r) => { release = r; });
    const updateVisit = e.store.updateVisit.bind(e.store);
    e.store.updateVisit = async (id, patch) => {
      if (patch.edge === "end") { reached(); await released; }
      return updateVisit(id, patch);
    };
    const t = await e.engine.submit("p");
    await atEnd;
    const cancelling = e.engine.cancel(t.id).catch((x: unknown) => x);
    await new Promise((r) => setTimeout(r, 10));
    release();
    const err = await cancelling;
    expect(err).toBeInstanceOf(EngineError);
    expect(err).toMatchObject({ code: "conflict" });
    expect((err as Error).message).toMatch(/done/);
    await e.engine.idle();
    expect((await e.store.getTask(t.id))!.status).toBe("done");
    expect(await statuses(e, t.id)).toEqual(["running", "done"]);
  });

  test("after cancel the next queued task starts", async () => {
    const e = env();
    const h = hold();
    e.channel.on("stage", "a", h.reply);
    const first = await e.engine.submit("first");
    await h.begun;
    const second = await e.engine.submit("second");
    await e.engine.cancel(first.id);
    await e.engine.idle();
    expect((await e.store.getTask(second.id))!.status).toBe("done");
    h.release();
  });

  test("cancel of a queued task leaves it cancelled and it never runs", async () => {
    const e = env();
    const h = hold();
    e.channel.on("stage", "a", h.reply);
    const first = await e.engine.submit("first");
    await h.begun;
    const second = await e.engine.submit("second");
    await e.engine.cancel(second.id);
    h.release();
    await e.engine.idle();
    expect((await e.store.getTask(first.id))!.status).toBe("done");
    expect((await e.store.getTask(second.id))!.status).toBe("cancelled");
    expect(await statuses(e, second.id)).toEqual(["cancelled"]);
  });

  test("remove deletes a done task's records and volumes", async () => {
    const e = env();
    const t = await e.engine.submit("p");
    await e.engine.idle();
    const runs = await e.store.listRuns(t.id);
    expect(runs.length).toBeGreaterThan(0);
    for (const r of runs) expect(e.driver.hasVolume(sandboxName(t.id, r.id))).toBe(true);
    await e.engine.remove(t.id);
    expect(await e.store.getTask(t.id)).toBeNull();
    expect(await e.store.listRuns(t.id)).toEqual([]);
    expect(await e.store.listVisits(t.id)).toEqual([]);
    expect(await e.store.listEvents(t.id, 0)).toEqual([]);
    for (const r of runs) expect(e.driver.hasVolume(sandboxName(t.id, r.id))).toBe(false);
    expect(await e.engine.list()).toEqual([]);
  });

  test("recover marks a running task interrupted, stops its sandboxes, and retry then finishes it", async () => {
    const e = env();
    // The state a crash mid-turn leaves: running, a visit with no output, a sandbox up.
    const t = await e.store.createTask("p");
    await e.store.updateTask(t.id, { status: "running", cursor: { scope: [], stage: "a", phase: "enter", gate: 0 } });
    await e.store.createVisit(t.id, "", "a");
    const run = await e.runs.runFor(t.id, [], "foreman");
    await e.driver.ensure({ name: sandboxName(t.id, run.id), owner: "o", runner: e.model.factory.runners["r"]!, env: {} });

    await e.engine.recover();
    await e.engine.idle();
    const task = (await e.store.getTask(t.id))!;
    expect(task).toMatchObject({ status: "interrupted", reason: "the control service restarted" });
    expect(e.driver.state(sandboxName(t.id, run.id))).toBe("stopped");
    expect(await e.events(t.id, "task.status")).toEqual([{ status: "interrupted", reason: "the control service restarted" }]);

    await e.engine.retry(t.id);
    await e.engine.idle();
    expect((await e.store.getTask(t.id))!).toMatchObject({ status: "done", reason: null });
    expect(await e.visits(t.id)).toEqual([{ scope: "", stage: "a", n: 1 }]);
  });

  test("recover starts tasks left queued", async () => {
    const e = env();
    const t = await e.store.createTask("p");
    await e.engine.recover();
    await e.engine.idle();
    expect((await e.store.getTask(t.id))!.status).toBe("done");
  });

  test("a walk that throws leaves the task failed with an internal error, and the queue goes on", async () => {
    const e = env();
    const first = await e.store.createTask("first");
    // A cursor at a stage the model does not have makes the walker throw.
    await e.store.updateTask(first.id, { cursor: { scope: [], stage: "ghost", phase: "enter", gate: 0 } });
    const second = await e.engine.submit("second");
    await e.engine.idle();
    const failed = (await e.store.getTask(first.id))!;
    expect(failed.status).toBe("failed");
    expect(failed.reason).toMatch(/^internal error: .*ghost/);
    expect((await e.store.getTask(second.id))!.status).toBe("done");
  });

  test("a walk that rejects after the walker wrote done leaves the task done, and the queue goes on", async () => {
    const e = env();
    const destroy = e.driver.destroy.bind(e.driver);
    let broken = true;
    e.driver.destroy = async (name: string) => {
      if (broken) { broken = false; throw new Error("docker went away"); }
      return destroy(name);
    };
    const first = await e.engine.submit("first");
    const second = await e.engine.submit("second");
    await e.engine.idle();
    expect(broken).toBe(false);
    expect((await e.store.getTask(first.id))!).toMatchObject({ status: "done", reason: null });
    expect(await statuses(e, first.id)).toEqual(["running", "done"]);
    expect((await e.store.getTask(second.id))!.status).toBe("done");
  });

  test("a walk that returns while its task is still running leaves the task interrupted, and the queue goes on", async () => {
    const e = env();
    // A cancel that the engine did not ask for ends the walk without settling the task.
    const ask = e.runs.ask.bind(e.runs);
    let unasked = true;
    e.runs.ask = (async (...args: Parameters<typeof ask>) => {
      if (unasked) { unasked = false; throw new TurnCancelled(); }
      return ask(...args);
    }) as typeof ask;
    const first = await e.engine.submit("first");
    const second = await e.engine.submit("second");
    await e.engine.idle();
    const stopped = (await e.store.getTask(first.id))!;
    expect(stopped.status).toBe("interrupted");
    expect(stopped.reason).toMatch(/stopped without finishing/);
    expect((await e.store.getTask(second.id))!.status).toBe("done");
    await e.engine.retry(first.id);
    await e.engine.idle();
    expect((await e.store.getTask(first.id))!.status).toBe("done");
  });

  test("a task left running with no walk, as a half-done start leaves it, is settled before the next task starts", async () => {
    const e = env();
    const first = await e.store.createTask("first");
    const append = e.store.appendEvent.bind(e.store);
    let broken = true;
    e.store.appendEvent = async (id, type, data) => {
      if (broken && id === first.id && type === "task.status") { broken = false; throw new Error("database went away"); }
      return append(id, type, data);
    };
    await e.engine.recover();
    await e.engine.idle().catch(() => undefined);
    expect(broken).toBe(false);
    const second = await e.engine.submit("second");
    await e.engine.idle();
    expect((await e.store.getTask(first.id))!).toMatchObject({ status: "interrupted" });
    expect((await e.store.getTask(first.id))!.reason).toMatch(/stopped without finishing/);
    expect((await e.store.getTask(second.id))!.status).toBe("done");
  });

  test("a requeued task gets a later queuedAt, even within the same millisecond or after the clock went back", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-12-14T10:00:00.000Z"));
    const e = env();
    const boom = { fail: "error" as const, message: "boom" };
    e.channel.on("stage", "a", boom, boom, boom, boom, boom, boom);
    const t = await e.engine.submit("p");
    await e.engine.idle();
    const retried = await e.engine.retry(t.id);
    expect(retried.queuedAt).toBe("2026-12-14T10:00:00.001Z");
    await e.engine.idle();
    vi.setSystemTime(Date.parse("2026-12-14T09:00:00.000Z"));
    const routed = await e.engine.route(t.id, "a");
    expect(routed.queuedAt).toBe("2026-12-14T10:00:00.002Z");
    await e.engine.idle();
    expect((await e.store.getTask(t.id))!).toMatchObject({ status: "failed", queuedAt: routed.queuedAt });
  });

  describe("tasks for a pull request", () => {
    const BP = scope("foreman", "a", [leaf("a", "foreman", "end"), leaf("fix", "foreman", "end")]);
    const source: TaskSource = { automation: "fb", repository: "o/n", pullRequest: 7, items: ["thread-1"], released: false, reported: null };
    const pending = (blocked: string | null = null) => ({ prompt: "p", stage: "fix", source, blocked });

    /** A feedback task whose only turn is held open. */
    async function held(e: Env) {
      const h = hold();
      e.channel.on("stage", "fix", h.reply);
      const t = await e.engine.submitFor(pending());
      await h.begun;
      return { t, h };
    }

    test("a task with a stage enters there, not at the start", async () => {
      const e = env(BP);
      const t = await e.engine.submitFor(pending());
      await e.engine.idle();
      expect(await e.visits(t.id)).toEqual([{ scope: "", stage: "fix", n: 1 }]);
      expect((await e.store.getTask(t.id))!).toMatchObject({ status: "done", source });
      expect(e.channel.calls[0]!.prompt).toContain("p");
      expect(await e.events(t.id, "task.submitted")).toEqual([{ prompt: "p" }]);
    });

    test("a task created blocked runs only after retry", async () => {
      const e = env(BP);
      const t = await e.engine.submitFor(pending("needs a go-ahead"));
      await e.engine.idle();
      expect(await e.store.getTask(t.id)).toMatchObject({ status: "blocked", reason: "needs a go-ahead" });
      expect(await e.events(t.id, "task.status")).toEqual([{ status: "blocked", reason: "needs a go-ahead" }]);
      expect(e.channel.calls).toEqual([]);
      await e.engine.retry(t.id);
      await e.engine.idle();
      expect((await e.store.getTask(t.id))!.status).toBe("done");
      expect(await e.visits(t.id)).toEqual([{ scope: "", stage: "fix", n: 1 }]);
    });

    test.each(["nope", "start", "end", "toString"])("submitFor with the unknown stage %s is refused as invalid and creates nothing", async (stage) => {
      const e = env(BP);
      const err = await e.engine.submitFor({ ...pending(), stage }).catch((x: unknown) => x);
      expect(err).toBeInstanceOf(EngineError);
      expect(err).toMatchObject({ code: "invalid" });
      expect((err as Error).message).toContain("a, fix");
      expect(await e.engine.list()).toEqual([]);
    });

    test("replacePending changes the prompt and items of a blocked task, which stays blocked and later runs with them", async () => {
      const e = env(BP);
      const t = await e.engine.submitFor(pending("wait"));
      expect(await e.engine.replacePending(t.id, "NEW PROMPT", ["thread-1", "review-2"])).toBe(true);
      expect(await e.store.getTask(t.id)).toEqual({ ...t, prompt: "NEW PROMPT", source: { ...source, items: ["thread-1", "review-2"] } });
      await e.engine.retry(t.id);
      await e.engine.idle();
      expect(e.channel.calls[0]!.prompt).toContain("NEW PROMPT");
    });

    test("replacePending changes a queued task, and refuses a running one and a done one", async () => {
      const e = env(BP);
      const { t: first, h } = await held(e);
      const second = await e.engine.submitFor(pending());
      expect(await e.engine.replacePending(second.id, "q", ["x"])).toBe(true);
      expect(await e.store.getTask(second.id)).toMatchObject({ status: "queued", prompt: "q", source: { items: ["x"] } });
      expect(await e.engine.replacePending(first.id, "q", ["x"])).toBe(false);
      expect(await e.store.getTask(first.id)).toMatchObject({ status: "running", prompt: "p", source });
      h.release();
      await e.engine.idle();
      expect(await e.engine.replacePending(first.id, "q", ["x"])).toBe(false);
      expect(await e.store.getTask(first.id)).toMatchObject({ status: "done", prompt: "p", source });
    });

    test("replacePending with what the task has already is true, and writes nothing", async () => {
      const e = env(BP);
      const t = await e.engine.submitFor(pending("wait"));
      const write = vi.spyOn(e.store, "updateTask");
      expect(await e.engine.replacePending(t.id, "p", ["thread-1"])).toBe(true);
      expect(write).not.toHaveBeenCalled();
      expect(await e.engine.replacePending(t.id, "p", ["thread-2"])).toBe(true);
      expect(await e.engine.replacePending(t.id, "q", ["thread-2"])).toBe(true);
      expect(write).toHaveBeenCalledTimes(2);
    });

    test("releasePending cancels and releases a queued and a blocked task, which then never run", async () => {
      const e = env(BP);
      const { h } = await held(e);
      const queued = await e.engine.submitFor(pending());
      const blocked = await e.engine.submitFor(pending("wait"));
      for (const t of [queued, blocked]) {
        expect(await e.engine.releasePending(t.id)).toBe(true);
        expect(await e.store.getTask(t.id)).toMatchObject({ status: "cancelled", source: { ...source, released: true } });
      }
      h.release();
      await e.engine.idle();
      expect(e.channel.calls).toHaveLength(1);
    });

    test("a task that a restart interrupted before any worker got its prompt has not started", async () => {
      const e = env(BP);
      const t = await e.store.createTask("p", { source, status: "running" });
      await e.engine.recover();
      expect(await e.engine.replacePending(t.id, "q", ["x"])).toBe(true);
      expect(await e.store.getTask(t.id)).toMatchObject({ status: "interrupted", prompt: "q", source: { items: ["x"] } });
      expect(await e.engine.releasePending(t.id)).toBe(true);
      expect(await e.store.getTask(t.id)).toMatchObject({ status: "cancelled", source: { released: true } });
    });

    test("releasePending leaves a running task and a done one alone", async () => {
      const e = env(BP);
      const { t, h } = await held(e);
      const running = await e.store.getTask(t.id);
      expect(await e.engine.releasePending(t.id)).toBe(false);
      expect(await e.store.getTask(t.id)).toEqual(running);
      h.release();
      await e.engine.idle();
      const done = await e.store.getTask(t.id);
      expect(done!.status).toBe("done");
      expect(await e.engine.releasePending(t.id)).toBe(false);
      expect(await e.store.getTask(t.id)).toEqual(done);
    });

    test("a task that had started and waits to run again is neither replaced nor released", async () => {
      const e = env(BP);
      const { t: first, h } = await held(e);
      // Built by hand, as a retry behind the held task leaves them: one had stopped at a stage, the other after its driver got the prompt but before its cursor was stored.
      const atStage = await e.store.createTask("p", { source });
      await e.store.updateTask(atStage.id, { cursor: { scope: [], stage: "fix", phase: "enter", gate: 0 } });
      const opened = await e.store.createTask("p", { source });
      await e.runs.runFor(opened.id, [], "foreman");
      for (const t of [atStage, opened]) {
        expect(await e.engine.replacePending(t.id, "q", ["x"])).toBe(false);
        expect(await e.engine.releasePending(t.id)).toBe(false);
        expect(await e.store.getTask(t.id)).toMatchObject({ status: "queued", prompt: "p", source });
      }
      h.release();
      await e.engine.idle();
      expect((await e.store.getTask(first.id))!.status).toBe("done");
    });

    test("release of a running task stops it and leaves it cancelled and released", async () => {
      const e = env(BP);
      const { t, h } = await held(e);
      const runs = await e.store.listRuns(t.id);
      await e.engine.release(t.id);
      await e.engine.idle();
      expect(await e.store.getTask(t.id)).toMatchObject({ status: "cancelled", source: { ...source, released: true } });
      expect(await statuses(e, t.id)).toEqual(["running", "cancelled"]);
      for (const r of runs) expect(e.driver.state(sandboxName(t.id, r.id))).toBe("none");
      h.release();
    });

    test("release of a task that has ended only marks it", async () => {
      const e = env(BP);
      const done = await e.engine.submitFor(pending());
      await e.engine.idle();
      const cancelled = await e.engine.submitFor(pending("wait"));
      await e.engine.cancel(cancelled.id);
      for (const [t, status] of [[done, "done"], [cancelled, "cancelled"]] as const) {
        const before = await statuses(e, t.id);
        await e.engine.release(t.id);
        expect(await e.store.getTask(t.id)).toMatchObject({ status, source: { ...source, released: true } });
        expect(await statuses(e, t.id)).toEqual(before);
      }
    });

    test("release of a task that finishes while the release waits leaves it done and marks it", async () => {
      const e = env(BP);
      let reached!: () => void;
      let release!: () => void;
      const atEnd = new Promise<void>((r) => { reached = r; });
      const released = new Promise<void>((r) => { release = r; });
      const updateVisit = e.store.updateVisit.bind(e.store);
      e.store.updateVisit = async (id, patch) => {
        if (patch.edge === "end") { reached(); await released; }
        return updateVisit(id, patch);
      };
      const t = await e.engine.submitFor(pending());
      await atEnd;
      const releasing = e.engine.release(t.id);
      await new Promise((r) => setTimeout(r, 10));
      release();
      await releasing;
      await e.engine.idle();
      expect(await e.store.getTask(t.id)).toMatchObject({ status: "done", result: "output of fix", source: { ...source, released: true } });
      expect(await statuses(e, t.id)).toEqual(["running", "done"]);
    });

    test("setReported records the stop that was dealt with, and a later stop differs from it", async () => {
      const e = env(BP);
      const boom = { fail: "error" as const, message: "boom" };
      e.channel.on("stage", "fix", boom, boom, boom, boom);
      const t = await e.engine.submitFor(pending());
      await e.engine.idle();
      const stopped = (await e.store.getTask(t.id))!;
      expect(stopped.status).toBe("failed");
      await e.engine.setReported(t.id, stopped.queuedAt);
      expect(await e.store.getTask(t.id)).toEqual({ ...stopped, source: { ...source, reported: stopped.queuedAt } });
      await e.engine.retry(t.id);
      await e.engine.idle();
      const again = (await e.store.getTask(t.id))!;
      expect(again.status).toBe("failed");
      expect(again.queuedAt).not.toBe(again.source!.reported);
    });

    test("a task that no pull request started is refused as a conflict and stays as it is", async () => {
      const e = env(BP);
      const t = await e.store.createTask("p", { status: "blocked" });
      for (const call of [() => e.engine.replacePending(t.id, "q", []), () => e.engine.release(t.id), () => e.engine.releasePending(t.id), () => e.engine.setReported(t.id, t.queuedAt)]) {
        await expect(call()).rejects.toMatchObject({ name: "EngineError", code: "conflict" });
      }
      expect(await e.store.getTask(t.id)).toEqual(t);
    });
  });

  describe("refused commands", () => {
    const at = (stage: string): Cursor => ({ scope: [], stage, phase: "enter", gate: 0 });
    async function fixture(e: Env, status: TaskStatus, cursor: Cursor | null = at("a")) {
      const t = await e.store.createTask("p");
      return e.store.updateTask(t.id, { status, cursor });
    }
    /** Each case sets up its task and returns the refused calls, plus text the error message must mention. */
    type Case = (e: Env) => Promise<{ calls: (() => Promise<unknown>)[]; mentions: string[] }>;
    const CASES: Record<string, Case> = {
      "answer with no open gate": async (e) => {
        const t = await fixture(e, "waiting");
        return { calls: [() => e.engine.answer(t.id, "yes")], mentions: [`task ${t.id}`, "waiting"] };
      },
      "answer with only spaces": async (e) => {
        const t = await fixture(e, "waiting", { ...at("a"), phase: "awaiting" });
        const v = await e.store.createVisit(t.id, "", "a");
        await e.store.createGate({ taskId: t.id, visitId: v.id, stage: "a", name: "review", question: "q", context: "c" });
        return { calls: [() => e.engine.answer(t.id, "  \n ")], mentions: [`task ${t.id}`] };
      },
      "route to a stage of another scope": async (e) => {
        const t = await fixture(e, "blocked");
        return { calls: [() => e.engine.route(t.id, "x")], mentions: [`task ${t.id}`, "x", "a, n"] };
      },
      "route to an unknown stage": async (e) => {
        const t = await fixture(e, "blocked");
        return { calls: [() => e.engine.route(t.id, "nope"), () => e.engine.route(t.id, "end"), () => e.engine.route(t.id, "start")], mentions: [`task ${t.id}`] };
      },
      "route a done task": async (e) => {
        const t = await fixture(e, "done");
        return { calls: [() => e.engine.route(t.id, "a")], mentions: [`task ${t.id}`, "done"] };
      },
      "retry a running task": async (e) => {
        const t = await fixture(e, "running");
        return { calls: [() => e.engine.retry(t.id)], mentions: [`task ${t.id}`, "running"] };
      },
      "cancel a done task": async (e) => {
        const t = await fixture(e, "done");
        return { calls: [() => e.engine.cancel(t.id)], mentions: [`task ${t.id}`, "done"] };
      },
      "remove a running task": async (e) => {
        const t = await fixture(e, "running");
        return { calls: [() => e.engine.remove(t.id)], mentions: [`task ${t.id}`, "running"] };
      },
      "any command on an unknown id": async (e) => {
        await fixture(e, "blocked");
        const calls = [
          () => e.engine.detail(99), () => e.engine.answer(99, "yes"), () => e.engine.route(99, "a"),
          () => e.engine.retry(99), () => e.engine.cancel(99), () => e.engine.remove(99),
        ];
        return { calls, mentions: ["task 99"] };
      },
      "submit with only spaces": async (e) => ({ calls: [() => e.engine.submit(" \t ")], mentions: [] }),
    };

    async function snapshot(e: Env): Promise<string> {
      const tasks = await e.store.listTasks();
      const rows = await Promise.all(tasks.map(async (t) => [
        t, await e.store.listEvents(t.id, 0), await e.store.openGate(t.id), await e.store.listVisits(t.id), await e.store.listRuns(t.id),
      ]));
      return JSON.stringify(rows);
    }

    test.each([
      ["answer with no open gate", "conflict"], ["answer with only spaces", "invalid"], ["route to a stage of another scope", "invalid"],
      ["route to an unknown stage", "invalid"], ["route a done task", "conflict"], ["retry a running task", "conflict"],
      ["cancel a done task", "conflict"], ["remove a running task", "conflict"], ["any command on an unknown id", "not_found"],
      ["submit with only spaces", "invalid"],
    ])("%s is refused with %s and changes nothing", async (name, code) => {
      const e = env(NESTED, ["lead"]);
      const { calls, mentions } = await CASES[name]!(e);
      const before = await snapshot(e);
      for (const call of calls) {
        const err = await call().then(() => null, (x: unknown) => x);
        expect(err).toBeInstanceOf(EngineError);
        expect((err as EngineError).code).toBe(code);
        for (const m of mentions) expect((err as EngineError).message.toLowerCase()).toContain(m.toLowerCase());
      }
      await e.engine.idle();
      expect(await snapshot(e)).toBe(before);
      expect(e.channel.calls).toEqual([]);
    });
  });

  test("detail never includes a run token", async () => {
    const e = env(NESTED, ["lead"]);
    const t = await e.engine.submit("p");
    await e.engine.idle();
    const runs = await e.store.listRuns(t.id);
    expect(runs.length).toBe(2);
    const d = await e.engine.detail(t.id);
    expect(d.task.status).toBe("done");
    expect(d.gate).toBeNull();
    expect(d.visits).toEqual(await e.store.listVisits(t.id));
    expect(d.runs).toEqual(runs.map((r) => ({ id: r.id, scopeKey: r.scopeKey, worker: r.worker, sessionId: r.sessionId })));
    const text = JSON.stringify(d);
    for (const r of runs) expect(text).not.toContain(r.token);
  });

  test("onEvent receives events in seq order, including those RunService appends", async () => {
    const e = env(GATED);
    const seen: TaskEvent[] = [];
    const off = e.engine.onEvent((x) => seen.push(x));
    const t = await e.engine.submit("p");
    await e.engine.idle();
    await e.engine.answer(t.id, "fine");
    await e.engine.idle();
    off();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.map((x) => x.seq)).toEqual(seen.map((_, i) => i + 1));
    expect(seen).toEqual(await e.store.listEvents(t.id, 0));
    expect(seen.some((x) => x.type === "turn.started")).toBe(true);
    expect(seen[0]!.type).toBe("task.submitted");
  });

  test("an engine built on a plain store wraps it and still reports events", async () => {
    const plain = setup(SIMPLE);
    const engine = new Engine(plain.deps);
    const types: string[] = [];
    engine.onEvent((x) => types.push(x.type));
    await engine.submit("p");
    await engine.idle();
    expect(types).toContain("task.submitted");
    expect(types).toContain("task.status");
  });
});
