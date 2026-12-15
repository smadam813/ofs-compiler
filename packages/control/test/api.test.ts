import { afterEach, describe, expect, test } from "vitest";
import { apiEnv, GATED } from "./api-env.js";

let closers: (() => Promise<void>)[] = [];
afterEach(async () => { for (const c of closers) await c(); closers = []; });

async function env(blueprint?: Parameters<typeof apiEnv>[0]) {
  const e = await apiEnv(blueprint);
  closers.push(e.close);
  return e;
}
const post = (url: string, body?: unknown) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

describe("API", () => {
  test("GET /healthz", async () => {
    const e = await env();
    const r = await fetch(`${e.baseUrl}/healthz`);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true });
  });

  test("POST /tasks creates a task and GET /tasks lists it", async () => {
    const e = await env();
    const r = await post(`${e.baseUrl}/tasks`, { prompt: "do it" });
    expect(r.status).toBe(201);
    const task = await r.json() as { id: number; prompt: string };
    expect(task).toMatchObject({ prompt: "do it" });
    await e.engine.idle();
    const list = await (await fetch(`${e.baseUrl}/tasks`)).json() as { tasks: { id: number; status: string }[] };
    expect(list.tasks.map((t) => [t.id, t.status])).toEqual([[task.id, "done"]]);
  });

  test("GET /tasks/:id returns the detail without any token", async () => {
    const e = await env();
    const { id } = await e.engine.submit("do it");
    await e.engine.idle();
    const r = await fetch(`${e.baseUrl}/tasks/${id}`);
    expect(r.status).toBe(200);
    const text = await r.text();
    const detail = JSON.parse(text) as { task: { id: number }; runs: { worker: string }[]; visits: unknown[]; gate: unknown };
    expect(detail.task.id).toBe(id);
    expect(detail.runs.length).toBeGreaterThan(0);
    expect(detail.visits).toHaveLength(1);
    expect(detail.gate).toBeNull();
    for (const run of await e.store.listRuns(id)) expect(text).not.toContain(run.token);
    expect(text).not.toContain("token");
  });

  test("each engine error code maps to its status with the engine's message", async () => {
    const e = await env();
    const missing = await fetch(`${e.baseUrl}/tasks/99`);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: { code: "not_found", message: "There is no task 99." } });

    const { id } = await e.engine.submit("x");
    await e.engine.idle();
    const conflict = await post(`${e.baseUrl}/tasks/${id}/retry`);
    expect(conflict.status).toBe(409);
    const body = await conflict.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe("conflict");
    expect(body.error.message).toContain(`Task ${id} is done`);

    const invalid = await post(`${e.baseUrl}/tasks`, { prompt: "  " });
    expect(invalid.status).toBe(400);
    expect(((await invalid.json()) as { error: { code: string } }).error.code).toBe("invalid");
  });

  test.each(["not json", "[]", '"x"'])("a body of %s is a 400", async (raw) => {
    const e = await env();
    const r = await fetch(`${e.baseUrl}/tasks`, { method: "POST", headers: { "content-type": "application/json" }, body: raw });
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe("invalid");
    expect(await e.engine.list()).toEqual([]);
  });

  test("a body over 1 MB is a 400", async () => {
    const e = await env();
    const r = await post(`${e.baseUrl}/tasks`, { prompt: "x".repeat(1_100_000) });
    expect(r.status).toBe(400);
  });

  test("fields of the wrong type are a 400", async () => {
    const e = await env();
    expect((await post(`${e.baseUrl}/tasks`, { prompt: 5 })).status).toBe(400);
    expect((await post(`${e.baseUrl}/tasks`, {})).status).toBe(400);
    const { id } = await e.engine.submit("x");
    expect((await post(`${e.baseUrl}/tasks/${id}/answer`, { text: 1 })).status).toBe(400);
    expect((await post(`${e.baseUrl}/tasks/${id}/route`, { stage: null })).status).toBe(400);
  });

  test("a non-numeric id is a 400 and an unknown route is a 404", async () => {
    const e = await env();
    for (const id of ["abc", "0", "-1", "1.5"]) {
      const r = await fetch(`${e.baseUrl}/tasks/${id}`);
      expect(r.status, id).toBe(400);
    }
    const r = await fetch(`${e.baseUrl}/nope`);
    expect(r.status).toBe(404);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe("not_found");
    expect((await fetch(`${e.baseUrl}/tasks/1/nope`)).status).toBe(404);
    expect((await fetch(`${e.baseUrl}/healthz`, { method: "POST" })).status).toBe(404);
  });

  test("answer, route and cancel and delete go through the engine", async () => {
    const e = await env(GATED);
    const { id } = await e.engine.submit("x");
    await e.engine.idle();
    expect((await e.store.getTask(id))!.status).toBe("waiting");
    const answered = await post(`${e.baseUrl}/tasks/${id}/answer`, { text: "ship it" });
    expect(answered.status).toBe(200);
    expect(((await answered.json()) as { status: string }).status).toBe("queued");
    await e.engine.idle();
    const del = await fetch(`${e.baseUrl}/tasks/${id}`, { method: "DELETE" });
    expect(del.status).toBe(204);
    expect(await e.store.getTask(id)).toBeNull();
  });

  test("an unexpected error is a 500 with a generic message", async () => {
    const e = await env();
    e.engine.list = () => Promise.reject(new Error("secret internal detail"));
    const r = await fetch(`${e.baseUrl}/tasks`);
    expect(r.status).toBe(500);
    const text = await r.text();
    expect(text).not.toContain("secret internal detail");
    expect(JSON.parse(text).error.code).toBe("internal");
  });

  test("events returns those after the given seq, one JSON object per line", async () => {
    const e = await env();
    const { id } = await e.engine.submit("x");
    await e.engine.idle();
    const all = await e.store.listEvents(id, 0);
    expect(all.length).toBeGreaterThan(2);
    const r = await fetch(`${e.baseUrl}/tasks/${id}/events?after=1`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("application/x-ndjson");
    const lines = (await r.text()).trim().split("\n").map((l) => JSON.parse(l) as { seq: number });
    expect(lines.map((l) => l.seq)).toEqual(all.slice(1).map((x) => x.seq));
    const whole = await (await fetch(`${e.baseUrl}/tasks/${id}/events`)).text();
    expect(whole.trim().split("\n")).toHaveLength(all.length);
  });

  test.each(["abc", "-1", "1.5", ""])("events after=%j is a 400", async (after) => {
    const e = await env();
    const { id } = await e.engine.submit("x");
    expect((await fetch(`${e.baseUrl}/tasks/${id}/events?after=${after}`)).status).toBe(400);
  });

  test("events of an unknown task is a 404", async () => {
    const e = await env();
    expect((await fetch(`${e.baseUrl}/tasks/9/events?follow=1`)).status).toBe(404);
  });

  test("events with follow sends an event appended after the request began, and stops when the client disconnects", async () => {
    const e = await env();
    const { id } = await e.engine.submit("x");
    await e.engine.idle();
    const backlog = await e.store.listEvents(id, 0);
    const subscribe = e.engine.onEvent.bind(e.engine);
    let markUnsubscribed!: () => void;
    const unsubscribed = new Promise<void>((resolve) => { markUnsubscribed = resolve; });
    e.engine.onEvent = (listener) => {
      const off = subscribe(listener);
      return () => { off(); markUnsubscribed(); };
    };
    const ctrl = new AbortController();
    const r = await fetch(`${e.baseUrl}/tasks/${id}/events?after=0&follow=1`, { signal: ctrl.signal });
    expect(r.status).toBe(200);
    const reader = r.body!.getReader();
    const dec = new TextDecoder();
    let buf = "";
    const next = async (): Promise<{ seq: number; type: string }> => {
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl >= 0) { const line = buf.slice(0, nl); buf = buf.slice(nl + 1); return JSON.parse(line) as { seq: number; type: string }; }
        const { value, done } = await reader.read();
        if (done) throw new Error("stream ended");
        buf += dec.decode(value);
      }
    };
    for (const b of backlog) expect((await next()).seq).toBe(b.seq);
    await e.store.appendEvent(id, "custom", { n: 1 });
    expect(await next()).toMatchObject({ seq: backlog.length + 1, type: "custom" });
    ctrl.abort();
    await expect(reader.read()).rejects.toThrow();
    await unsubscribed; // the test's own timeout is the backstop
  });

  test("an event appended while the backlog is being read is delivered exactly once", async () => {
    const e = await env();
    const { id } = await e.engine.submit("x");
    await e.engine.idle();
    const backlog = await e.store.listEvents(id, 0);
    const original = e.store.listEvents.bind(e.store);
    let reading!: () => void;
    const readingStarted = new Promise<void>((r) => { reading = r; });
    let release!: () => void;
    const released = new Promise<void>((r) => { release = r; });
    e.store.listEvents = async (taskId, after) => { reading(); await released; return original(taskId, after); };

    const ctrl = new AbortController();
    const response = fetch(`${e.baseUrl}/tasks/${id}/events?after=0&follow=1`, { signal: ctrl.signal });
    await readingStarted;
    e.store.listEvents = original;
    await e.store.appendEvent(id, "custom", { n: 1 });
    release();
    const r = await response;
    const reader = r.body!.getReader();
    const dec = new TextDecoder();
    let buf = "";
    const seqs: number[] = [];
    const want = backlog.length + 2;
    const timeout = setTimeout(() => ctrl.abort(), 5000);
    try {
      while (seqs.length < want) {
        if (seqs.length === backlog.length + 1) await e.store.appendEvent(id, "custom", { n: 2 });
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value);
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) { seqs.push((JSON.parse(buf.slice(0, nl)) as { seq: number }).seq); buf = buf.slice(nl + 1); }
      }
    } finally { clearTimeout(timeout); ctrl.abort(); }
    expect(seqs).toEqual(Array.from({ length: want }, (_, i) => i + 1));
  });
});
