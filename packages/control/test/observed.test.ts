import { describe, expect, test } from "vitest";
import type { TaskEvent } from "../src/records.js";
import { MemoryStore } from "../src/store/memory.js";
import { ObservedStore } from "../src/store/observed.js";

describe("ObservedStore", () => {
  test("delegates to the inner store", async () => {
    const inner = new MemoryStore();
    const store = new ObservedStore(inner);
    const t = await store.createTask("p");
    expect(await inner.getTask(t.id)).toEqual(t);
    await store.updateTask(t.id, { status: "running" });
    expect((await inner.getTask(t.id))!.status).toBe("running");
    expect(await store.listTasks()).toEqual(await inner.listTasks());
  });

  test("every appended event reaches each listener after the append, in order, until the listener is removed", async () => {
    const store = new ObservedStore(new MemoryStore());
    const t = await store.createTask("p");
    const first: TaskEvent[] = [];
    const second: string[] = [];
    const off = store.onEvent((e) => first.push(e));
    store.onEvent((e) => second.push(e.type));
    const a = await store.appendEvent(t.id, "one", { n: 1 });
    await store.appendEvent(t.id, "two", {});
    off();
    await store.appendEvent(t.id, "three", {});
    expect(first).toEqual([a, (await store.listEvents(t.id, 1))[0]]);
    expect(first.map((e) => e.seq)).toEqual([1, 2]);
    expect(second).toEqual(["one", "two", "three"]);
  });

  test("a listener that throws does not break the append or the other listeners", async () => {
    const store = new ObservedStore(new MemoryStore());
    const t = await store.createTask("p");
    const seen: string[] = [];
    store.onEvent(() => { throw new Error("listener broke"); });
    store.onEvent((e) => seen.push(e.type));
    const e = await store.appendEvent(t.id, "one", {});
    expect(e.seq).toBe(1);
    expect(seen).toEqual(["one"]);
    expect(await store.listEvents(t.id, 0)).toHaveLength(1);
  });

  test("a failed append notifies no one", async () => {
    class Failing extends MemoryStore {
      override async appendEvent(): Promise<TaskEvent> { throw new Error("disk full"); }
    }
    const store = new ObservedStore(new Failing());
    const seen: string[] = [];
    store.onEvent((e) => seen.push(e.type));
    await expect(store.appendEvent(1, "one", {})).rejects.toThrow("disk full");
    expect(seen).toEqual([]);
  });
});
