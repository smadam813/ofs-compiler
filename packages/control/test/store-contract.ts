import { afterEach, describe, expect, test } from "vitest";
import type { Store } from "../src/store/store.js";

/** The behaviour every Store implementation must have. Written against the interface only. */
export function storeContract(name: string, make: () => Promise<Store>): void {
  describe(`${name} contract`, () => {
    const opened: Store[] = [];
    const fresh = async (): Promise<Store> => {
      const s = await make();
      opened.push(s);
      return s;
    };
    afterEach(async () => {
      while (opened.length > 0) await opened.pop()!.close();
    });

    const cursor = { scope: ["a"], stage: "pick", phase: "enter" as const, gate: 0 };

    test("tasks get rising ids and start queued with no cursor", async () => {
      const s = await fresh();
      const a = await s.createTask("first");
      const b = await s.createTask("second");
      expect(b.id).toBeGreaterThan(a.id);
      expect(a).toMatchObject({ prompt: "first", status: "queued", cursor: null, reason: null, result: null });
      expect(a.createdAt).toBe(a.queuedAt);
      expect((await s.listTasks()).map((t) => t.id)).toEqual([a.id, b.id]);
      expect(await s.getTask(a.id)).toEqual(a);
    });

    test("updateTask changes only the given fields and returns the stored task", async () => {
      const s = await fresh();
      const t = await s.createTask("p");
      const u = await s.updateTask(t.id, { status: "running", cursor });
      expect(u).toMatchObject({ status: "running", cursor, prompt: "p", reason: null, queuedAt: t.queuedAt });
      expect(await s.getTask(t.id)).toEqual(u);
      const v = await s.updateTask(t.id, { reason: "why", result: "r" });
      expect(v).toMatchObject({ status: "running", cursor, reason: "why", result: "r" });
      const w = await s.updateTask(t.id, { cursor: null });
      expect(w.cursor).toBeNull();
    });

    const source = { automation: "fb", repository: "o/n", pullRequest: 7, items: ["thread-1"], released: false, reported: null };

    test("a task keeps its stage and source, and both are null by default", async () => {
      const s = await fresh();
      expect(await s.createTask("p")).toMatchObject({ stage: null, source: null, status: "queued" });
      const t = await s.createTask("p", { stage: "fix", source, status: "blocked", reason: "why" });
      expect(await s.getTask(t.id)).toMatchObject({ stage: "fix", source, status: "blocked", reason: "why" });
      await s.updateTask(t.id, { prompt: "q", source: { ...source, released: true } });
      expect(await s.getTask(t.id)).toMatchObject({ prompt: "q", source: { ...source, released: true }, stage: "fix" });
    });

    test("a returned task is a copy: changing it does not change the store", async () => {
      const s = await fresh();
      const t = await s.createTask("p");
      await s.updateTask(t.id, { cursor });
      const got = (await s.getTask(t.id))!;
      got.cursor!.scope.push("x");
      got.status = "done";
      const again = (await s.getTask(t.id))!;
      expect(again.cursor!.scope).toEqual(["a"]);
      expect(again.status).toBe("queued");
    });

    test("nextQueued returns the task with the oldest queuedAt, and null when none is queued", async () => {
      const s = await fresh();
      expect(await s.nextQueued()).toBeNull();
      const a = await s.createTask("a");
      const b = await s.createTask("b");
      const c = await s.createTask("c");
      await s.updateTask(a.id, { queuedAt: "2026-01-03T00:00:00.000Z" });
      await s.updateTask(b.id, { queuedAt: "2026-01-01T00:00:00.000Z" });
      await s.updateTask(c.id, { queuedAt: "2026-01-01T00:00:00.000Z" });
      expect((await s.nextQueued())!.id).toBe(b.id);
      await s.updateTask(b.id, { status: "running" });
      expect((await s.nextQueued())!.id).toBe(c.id);
      await s.updateTask(c.id, { status: "done" });
      expect((await s.nextQueued())!.id).toBe(a.id);
      await s.updateTask(a.id, { status: "waiting" });
      expect(await s.nextQueued()).toBeNull();
    });

    test("getOrCreateRun returns the same run, with the same token, for the same task, scope and worker", async () => {
      const s = await fresh();
      const t = await s.createTask("p");
      let calls = 0;
      const newToken = () => `tok-${++calls}`;
      const r1 = await s.getOrCreateRun(t.id, "a", "dev", newToken);
      const r2 = await s.getOrCreateRun(t.id, "a", "dev", newToken);
      expect(r2).toEqual(r1);
      expect(calls).toBe(1);
      expect(r1).toMatchObject({ taskId: t.id, scopeKey: "a", worker: "dev", token: "tok-1", sessionId: null, inbox: [] });
      const other = await s.getOrCreateRun(t.id, "a", "qa", newToken);
      const otherScope = await s.getOrCreateRun(t.id, "", "dev", newToken);
      expect(new Set([r1.id, other.id, otherScope.id]).size).toBe(3);
      expect(await s.getRun(r1.id)).toEqual(r1);
      expect((await s.listRuns(t.id)).map((r) => r.id)).toEqual([r1.id, other.id, otherScope.id]);
    });

    test("runByToken finds a run and returns null for an unknown token", async () => {
      const s = await fresh();
      const t = await s.createTask("p");
      const r = await s.getOrCreateRun(t.id, "", "dev", () => "secret-token");
      expect(await s.runByToken("secret-token")).toEqual(r);
      expect(await s.runByToken("nope")).toBeNull();
    });

    test("a run's inbox keeps order and updateRun can clear it", async () => {
      const s = await fresh();
      const t = await s.createTask("p");
      const r = await s.getOrCreateRun(t.id, "", "dev", () => "t");
      await s.updateRun(r.id, { inbox: ["one", "two"] });
      const added = await s.updateRun(r.id, { inbox: [...(await s.getRun(r.id))!.inbox, "three"] });
      expect(added.inbox).toEqual(["one", "two", "three"]);
      const withSession = await s.updateRun(r.id, { sessionId: "sess" });
      expect(withSession).toMatchObject({ sessionId: "sess", inbox: ["one", "two", "three"] });
      const cleared = await s.updateRun(r.id, { inbox: [] });
      expect(cleared).toMatchObject({ inbox: [], sessionId: "sess" });
    });

    test("createVisit numbers visits per stage: pick 1, implement 1, pick 2", async () => {
      const s = await fresh();
      const t = await s.createTask("p");
      const v1 = await s.createVisit(t.id, "", "pick");
      const v2 = await s.createVisit(t.id, "", "implement");
      const v3 = await s.createVisit(t.id, "", "pick");
      expect([v1.n, v2.n, v3.n]).toEqual([1, 1, 2]);
      expect(v1).toMatchObject({ taskId: t.id, scopeKey: "", stage: "pick", brief: null, output: null, edge: null });
      expect(v2.id).toBeGreaterThan(v1.id);
      expect(v3.id).toBeGreaterThan(v2.id);
      expect((await s.listVisits(t.id)).map((v) => v.id)).toEqual([v1.id, v2.id, v3.id]);
      const other = await s.createTask("q");
      expect((await s.createVisit(other.id, "", "pick")).n).toBe(1);
    });

    test("createVisit counts the same stage name separately in different scopes", async () => {
      const s = await fresh();
      const t = await s.createTask("p");
      const a1 = await s.createVisit(t.id, "a", "review");
      const b1 = await s.createVisit(t.id, "b", "review");
      const a2 = await s.createVisit(t.id, "a", "review");
      expect([a1.n, b1.n, a2.n]).toEqual([1, 1, 2]);
    });

    test("updateVisit changes only the given fields", async () => {
      const s = await fresh();
      const t = await s.createTask("p");
      const v = await s.createVisit(t.id, "", "pick");
      const u = await s.updateVisit(v.id, { brief: "b" });
      expect(u).toMatchObject({ brief: "b", output: null, edge: null });
      const w = await s.updateVisit(v.id, { output: "o", edge: "end" });
      expect(w).toMatchObject({ brief: "b", output: "o", edge: "end", n: 1, stage: "pick" });
    });

    test("a gate starts unannounced and the flag can be set", async () => {
      const s = await fresh();
      const t = await s.createTask("p");
      const v = await s.createVisit(t.id, "", "pick");
      const g = await s.createGate({ taskId: t.id, visitId: v.id, stage: "pick", name: "approve", question: "ok?", context: "ctx" });
      expect(g.announced).toBe(false);
      expect((await s.updateGate(g.id, { announced: true })).announced).toBe(true);
      expect((await s.openGate(t.id))!.announced).toBe(true);
    });

    test("openGate returns the task's open gate, and null after it is closed", async () => {
      const s = await fresh();
      const t = await s.createTask("p");
      const other = await s.createTask("q");
      const v = await s.createVisit(t.id, "", "pick");
      expect(await s.openGate(t.id)).toBeNull();
      const g = await s.createGate({ taskId: t.id, visitId: v.id, stage: "pick", name: "approve", question: "ok?", context: "ctx" });
      expect(g).toMatchObject({ status: "open", answers: [], judged: 0, question: "ok?", context: "ctx", name: "approve" });
      expect(await s.openGate(t.id)).toEqual(g);
      expect(await s.openGate(other.id)).toBeNull();
      const edited = await s.updateGate(g.id, { question: "really?", answers: ["yes", "no"] });
      expect(edited).toMatchObject({ question: "really?", answers: ["yes", "no"], status: "open" });
      expect(await s.updateGate(g.id, { judged: 2 })).toMatchObject({ judged: 2, answers: ["yes", "no"] });
      await s.updateGate(g.id, { status: "closed" });
      expect(await s.openGate(t.id)).toBeNull();
    });

    test("events get rising seq per task, and listEvents(afterSeq) returns only later ones", async () => {
      const s = await fresh();
      const t = await s.createTask("p");
      const other = await s.createTask("q");
      const e1 = await s.appendEvent(t.id, "task.submitted", { a: 1 });
      const o1 = await s.appendEvent(other.id, "note", {});
      const e2 = await s.appendEvent(t.id, "note", { b: [2] });
      const e3 = await s.appendEvent(t.id, "transition", {});
      expect([e1.seq, e2.seq, e3.seq]).toEqual([1, 2, 3]);
      expect(o1.seq).toBe(1);
      expect(e1).toMatchObject({ taskId: t.id, type: "task.submitted", data: { a: 1 } });
      expect(typeof e1.at).toBe("string");
      expect((await s.listEvents(t.id, 0)).map((e) => e.seq)).toEqual([1, 2, 3]);
      expect((await s.listEvents(t.id, 1)).map((e) => e.seq)).toEqual([2, 3]);
      expect(await s.listEvents(t.id, 3)).toEqual([]);
      expect(await s.listEvents(t.id, 1)).toEqual([e2, e3]);
    });

    test("deleteTask removes the task's runs, visits, gates and events and leaves other tasks alone", async () => {
      const s = await fresh();
      const t = await s.createTask("p");
      const keep = await s.createTask("q");
      for (const x of [t, keep]) {
        await s.getOrCreateRun(x.id, "", "dev", () => `tok-${x.id}`);
        const v = await s.createVisit(x.id, "", "pick");
        await s.createGate({ taskId: x.id, visitId: v.id, stage: "pick", name: "g", question: "?", context: "" });
        await s.appendEvent(x.id, "note", {});
      }
      await s.deleteTask(t.id);
      expect(await s.getTask(t.id)).toBeNull();
      expect(await s.listRuns(t.id)).toEqual([]);
      expect(await s.runByToken(`tok-${t.id}`)).toBeNull();
      expect(await s.listVisits(t.id)).toEqual([]);
      expect(await s.openGate(t.id)).toBeNull();
      expect(await s.listEvents(t.id, 0)).toEqual([]);
      expect((await s.listTasks()).map((x) => x.id)).toEqual([keep.id]);
      expect(await s.listRuns(keep.id)).toHaveLength(1);
      expect(await s.listVisits(keep.id)).toHaveLength(1);
      expect(await s.openGate(keep.id)).not.toBeNull();
      expect(await s.listEvents(keep.id, 0)).toHaveLength(1);
    });

    test("updating or reading something that does not exist rejects or returns null, and never creates it", async () => {
      const s = await fresh();
      expect(await s.getTask(999)).toBeNull();
      expect(await s.getRun(999)).toBeNull();
      expect(await s.runByToken("x")).toBeNull();
      expect(await s.openGate(999)).toBeNull();
      expect(await s.listRuns(999)).toEqual([]);
      expect(await s.listVisits(999)).toEqual([]);
      expect(await s.listEvents(999, 0)).toEqual([]);
      await expect(s.updateTask(999, { status: "done" })).rejects.toThrow(Error);
      await expect(s.updateRun(999, { inbox: [] })).rejects.toThrow(Error);
      await expect(s.updateVisit(999, { brief: "b" })).rejects.toThrow(Error);
      await expect(s.updateGate(999, { status: "closed" })).rejects.toThrow(Error);
      await expect(s.deleteTask(999)).resolves.toBeUndefined();
      await expect(s.getOrCreateRun(999, "", "dev", () => "t")).rejects.toThrow(Error);
      await expect(s.createVisit(999, "", "pick")).rejects.toThrow(Error);
      await expect(s.createGate({ taskId: 999, visitId: 1, stage: "pick", name: "g", question: "?", context: "" })).rejects.toThrow(Error);
      await expect(s.appendEvent(999, "note", {})).rejects.toThrow(Error);
      expect(await s.listTasks()).toEqual([]);
      expect(await s.getTask(999)).toBeNull();
    });

    test("a returned run's inbox and a returned gate's answers are copies", async () => {
      const s = await fresh();
      const t = await s.createTask("p");
      const r = await s.getOrCreateRun(t.id, "", "dev", () => "t");
      await s.updateRun(r.id, { inbox: ["one"] });
      const got = (await s.getRun(r.id))!;
      got.inbox.push("x");
      expect((await s.getRun(r.id))!.inbox).toEqual(["one"]);
      const v = await s.createVisit(t.id, "", "pick");
      const g = await s.createGate({ taskId: t.id, visitId: v.id, stage: "pick", name: "g", question: "?", context: "" });
      await s.updateGate(g.id, { answers: ["yes"] });
      const gate = (await s.openGate(t.id))!;
      gate.answers.push("x");
      expect((await s.openGate(t.id))!.answers).toEqual(["yes"]);
    });
  });
}
