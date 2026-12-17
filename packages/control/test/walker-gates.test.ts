import { describe, expect, test, vi } from "vitest";
import type { ResolvedGate } from "@ofsc/shared";
import { gateAnswerQuestion, gateWhenQuestion, GATE_ANSWER_SCHEMA, GATE_WHEN_SCHEMA } from "../src/prompts.js";
import { sandboxName } from "../src/sandbox/driver.js";
import { MemoryStore } from "../src/store/memory.js";
import { leaf } from "./fakes.js";
import { nested, scope, setup } from "./walker-env.js";

const gate = (name: string, extra: Partial<ResolvedGate> = {}): ResolvedGate => ({ name, prompt: `Question of ${name}?`, outputs: `outputs of ${name}`, ...extra });

/** A factory with one foreman stage "a" carrying the given gates, then "b". */
function gated(...gates: ResolvedGate[]) {
  const root = scope("foreman", "a", [leaf("a", "foreman", "b", { gates }), leaf("b", "foreman", "end")]);
  return { root, env: setup(root) };
}

type Env = ReturnType<typeof setup>;
/** Plays the human: appends the answers to the open gate, sets the task running again and walks it. */
async function reply(env: Env, id: number, ...answers: string[]) {
  const g = (await env.store.openGate(id))!;
  await env.store.updateGate(g.id, { answers: [...g.answers, ...answers] });
  await env.store.updateTask(id, { status: "running" });
  return env.go(id);
}

describe("walk: gates", () => {
  test("a gate with no when opens: the task waits, the gate holds the prompt and the stage's output, and every sandbox is stopped", async () => {
    const { env } = gated(gate("review"));
    const id = await env.start();
    const task = await env.go(id);
    expect(task.status).toBe("waiting");
    expect(task.cursor).toEqual({ scope: [], stage: "a", phase: "awaiting", gate: 0 });
    const g = (await env.store.openGate(id))!;
    expect(g).toMatchObject({ taskId: id, stage: "a", name: "review", question: "Question of review?", context: "output of a", answers: [], status: "open" });
    expect(g.visitId).toBe((await env.store.listVisits(id))[0]!.id);
    expect(env.channel.calls.some((c) => c.purpose === "gate_when")).toBe(false);
    expect(await env.events(id, "gate.opened")).toEqual([{ gateId: g.id, scope: "", stage: "a", name: "review" }]);
    expect(await env.events(id, "task.status")).toEqual([{ status: "waiting" }]);
    for (const r of await env.store.listRuns(id)) expect(env.driver.state(sandboxName(id, r.id))).toBe("stopped");
  });

  test("a gate whose when does not apply is skipped without waiting", async () => {
    const g = gate("review", { when: "the change is risky" });
    const { root, env } = gated(g);
    env.channel.on("gate_when", "a", { applies: false, reason: "small change" });
    const id = await env.start();
    const task = await env.go(id);
    expect(task.status).toBe("done");
    const call = env.channel.calls.find((c) => c.purpose === "gate_when")!;
    expect(call.prompt).toBe(gateWhenQuestion(root.stages["a"]!, g));
    expect(call.schema).toEqual(GATE_WHEN_SCHEMA);
    expect(await env.store.openGate(id)).toBeNull();
    expect(await env.events(id, "gate.opened")).toEqual([]);
  });

  test("a gate whose when applies opens", async () => {
    const { env } = gated(gate("review", { when: "the change is risky" }));
    env.channel.on("gate_when", "a", { applies: true, reason: "risky" });
    const id = await env.start();
    expect((await env.go(id)).status).toBe("waiting");
    expect((await env.store.openGate(id))!.name).toBe("review");
  });

  test("gates are checked in declared order, and the second opens only after the first is closed", async () => {
    const { env } = gated(gate("one"), gate("two", { when: "second applies" }));
    env.channel.on("gate_when", "a", { applies: true, reason: "yes" });
    const id = await env.start();
    await env.go(id);
    expect(env.channel.calls.some((c) => c.purpose === "gate_when")).toBe(false);
    const first = (await env.store.openGate(id))!;
    expect(first.name).toBe("one");
    const task = await reply(env, id, "fine");
    expect(task.status).toBe("waiting");
    expect(task.cursor).toEqual({ scope: [], stage: "a", phase: "awaiting", gate: 1 });
    const second = (await env.store.openGate(id))!;
    expect(second.name).toBe("two");
    expect(second.id).not.toBe(first.id);
    expect(await env.events(id, "gate.closed")).toEqual([{ gateId: first.id }]);
    expect(await env.events(id, "gate.opened")).toHaveLength(2);
  });

  test("a satisfying answer closes the gate and the task goes on to its transition", async () => {
    const { env } = gated(gate("review"));
    const id = await env.start();
    await env.go(id);
    const g = (await env.store.openGate(id))!;
    const task = await reply(env, id, "looks good");
    expect(task.status).toBe("done");
    expect(task.result).toBe("output of b");
    expect(await env.store.openGate(id)).toBeNull();
    expect(await env.events(id, "gate.closed")).toEqual([{ gateId: g.id }]);
    expect((await env.store.listVisits(id))[0]!.edge).toBe("b");
    expect((await env.events(id, "task.status")).map((e) => e["status"])).toEqual(["waiting", "done"]);
  });

  test("the human's answer text is in the driver's gate_answer turn", async () => {
    const g = gate("review");
    const { env } = gated(g);
    const id = await env.start();
    await env.go(id);
    await reply(env, id, "ship it, but rename the flag");
    const call = env.channel.calls.find((c) => c.purpose === "gate_answer")!;
    expect(call.stage).toBe("a");
    expect(call.prompt).toBe(gateAnswerQuestion(g, "Question of review?", "ship it, but rename the flag"));
    expect(call.schema).toEqual(GATE_ANSWER_SCHEMA);
    const foreman = await env.runs.runFor(id, [], "foreman");
    expect(call.runId).toBe(foreman.id);
  });

  test("an unsatisfying answer keeps the gate open with the follow-up as its question, and both answers are kept", async () => {
    const g = gate("review");
    const { env } = gated(g);
    env.channel.on("gate_answer", "a", { satisfied: false, followUp: "Which flag?" }, { satisfied: true, followUp: "" });
    const id = await env.start();
    await env.go(id);
    let task = await reply(env, id, "rename it");
    expect(task.status).toBe("waiting");
    expect(task.cursor).toEqual({ scope: [], stage: "a", phase: "awaiting", gate: 0 });
    const open = (await env.store.openGate(id))!;
    expect(open.question).toBe("Which flag?");
    expect(open.answers).toEqual(["rename it"]);
    for (const r of await env.store.listRuns(id)) expect(env.driver.state(sandboxName(id, r.id))).toBe("stopped");
    task = await reply(env, id, "the verbose flag");
    expect(task.status).toBe("done");
    const second = env.channel.calls.filter((c) => c.purpose === "gate_answer")[1]!;
    expect(second.prompt).toBe(gateAnswerQuestion(g, "Which flag?", "the verbose flag"));
    expect(await env.events(id, "gate.closed")).toHaveLength(1);
  });

  test("a follow-up question is redacted before it is stored", async () => {
    const secret = "ghp_0123456789abcdef";
    const root = scope("foreman", "a", [leaf("a", "foreman", "b", { gates: [gate("review")] }), leaf("b", "foreman", "end")]);
    const env = setup(root, [], new MemoryStore(), { GITHUB_TOKEN: secret });
    env.channel.on("gate_answer", "a", { satisfied: false, followUp: `Is ${secret} right?` });
    const id = await env.start();
    await env.go(id);
    await reply(env, id, "hm");
    expect((await env.store.openGate(id))!.question).toBe("Is *** right?");
  });

  test("an unsatisfying answer with an empty follow-up keeps the current question", async () => {
    const { env } = gated(gate("review"));
    env.channel.on("gate_answer", "a", { satisfied: false, followUp: "" });
    const id = await env.start();
    await env.go(id);
    await reply(env, id, "hm");
    expect((await env.store.openGate(id))!.question).toBe("Question of review?");
  });

  test("a gate on a nested scope's wrapper stage is asked of the parent driver after the nested scope ends", async () => {
    const inner = scope("eng", "i1", [leaf("i1", "eng", "end")]);
    const w = { ...nested("w", inner, "z"), gates: [gate("signoff")] };
    const root = scope("foreman", "w", [w, leaf("z", "foreman", "end")]);
    const env = setup(root, ["eng"]);
    const id = await env.start();
    const task = await env.go(id);
    expect(task.status).toBe("waiting");
    expect(task.cursor).toEqual({ scope: [], stage: "w", phase: "awaiting", gate: 0 });
    expect((await env.store.openGate(id))!).toMatchObject({ stage: "w", context: "report of w" });
    expect(await env.events(id, "gate.opened")).toMatchObject([{ scope: "", stage: "w", name: "signoff" }]);
    await reply(env, id, "approved");
    const foreman = await env.runs.runFor(id, [], "foreman");
    const call = env.channel.calls.find((c) => c.purpose === "gate_answer")!;
    expect(call.runId).toBe(foreman.id);
    expect(call.stage).toBe("w");
    expect((await env.store.getTask(id))!.status).toBe("done");
  });

  test("walking a waiting gate with no new answer leaves the task waiting and sends no turn", async () => {
    const { env } = gated(gate("review"));
    const id = await env.start();
    await env.go(id);
    const before = env.channel.calls.length;
    const task = await env.go(id);
    expect(task.status).toBe("waiting");
    expect(env.channel.calls).toHaveLength(before);
  });

  test("a running task at awaiting with no answer goes back to waiting without a turn", async () => {
    const { env } = gated(gate("review"));
    const id = await env.start();
    await env.go(id);
    await env.store.updateTask(id, { status: "running" });
    const before = env.channel.calls.length;
    const task = await env.go(id);
    expect(task.status).toBe("waiting");
    expect(env.channel.calls).toHaveLength(before);
  });

  test("a repeated pass in gates does not create a second gate for the same stage", async () => {
    const { env } = gated(gate("review"));
    const id = await env.start();
    await env.go(id);
    const first = (await env.store.openGate(id))!;
    const cursor = (await env.store.getTask(id))!.cursor!;
    await env.store.updateTask(id, { status: "running", cursor: { ...cursor, phase: "gates" } });
    expect((await env.go(id)).status).toBe("waiting");
    expect((await env.store.openGate(id))!.id).toBe(first.id);
    expect(await env.events(id, "gate.opened")).toHaveLength(1);
  });

  test("an answer that was already judged is not judged again when the task is running at awaiting", async () => {
    const { env } = gated(gate("review"));
    env.channel.on("gate_answer", "a", { satisfied: false, followUp: "Which flag?" });
    const id = await env.start();
    await env.go(id);
    await reply(env, id, "rename it");
    const before = env.channel.calls.length;
    await env.store.updateTask(id, { status: "running" });
    const task = await env.go(id);
    expect(task.status).toBe("waiting");
    expect(env.channel.calls).toHaveLength(before);
    const g = (await env.store.openGate(id))!;
    expect(g).toMatchObject({ judged: 1, question: "Which flag?" });
  });

  test("a pass interrupted after the gate closed moves on to the next gate without asking again", async () => {
    class FlakyStore extends MemoryStore {
      armed = false;
      override async updateTask(id: number, patch: Parameters<MemoryStore["updateTask"]>[1]) {
        if (this.armed && patch.cursor?.phase === "gates") { this.armed = false; throw new Error("cursor write lost"); }
        return super.updateTask(id, patch);
      }
    }
    const store = new FlakyStore();
    const root = scope("foreman", "a", [leaf("a", "foreman", "b", { gates: [gate("review")] }), leaf("b", "foreman", "end")]);
    const env = setup(root, [], store);
    const id = await env.start();
    await env.go(id);
    const g = (await store.openGate(id))!;
    await store.updateGate(g.id, { answers: ["ok"] });
    await store.updateTask(id, { status: "running" });
    store.armed = true;
    await expect(env.go(id)).rejects.toThrow("cursor write lost");
    expect(await store.openGate(id)).toBeNull();
    const task = await env.go(id);
    expect(task.status).toBe("done");
    expect(env.channel.calls.filter((c) => c.purpose === "gate_answer")).toHaveLength(1);
    expect(await env.events(id, "gate.closed")).toHaveLength(1);
  });

  test("opening a gate does not read the event log", async () => {
    const { env } = gated(gate("review"));
    const spy = vi.spyOn(env.store, "listEvents");
    const id = await env.start();
    expect((await env.go(id)).status).toBe("waiting");
    expect(spy).not.toHaveBeenCalled();
    expect((await env.store.openGate(id))!.announced).toBe(true);
  });

  test("a pass repeated after an interruption announces the gate once", async () => {
    class FlakyStore extends MemoryStore {
      armed = true;
      override async updateTask(id: number, patch: Parameters<MemoryStore["updateTask"]>[1]) {
        if (this.armed && patch.cursor?.phase === "awaiting") { this.armed = false; throw new Error("cursor write lost"); }
        return super.updateTask(id, patch);
      }
    }
    const store = new FlakyStore();
    const root = scope("foreman", "a", [leaf("a", "foreman", "b", { gates: [gate("review")] }), leaf("b", "foreman", "end")]);
    const env = setup(root, [], store);
    const id = await env.start();
    await expect(env.go(id)).rejects.toThrow("cursor write lost");
    expect((await env.go(id)).status).toBe("waiting");
    expect(await env.events(id, "gate.opened")).toHaveLength(1);
  });
});
