import { createConnection } from "node:net";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import WebSocket from "ws";
import { AGENT_PATH } from "@ofsc/shared";
import type { InitMessage, TurnEvent } from "@ofsc/shared";
import { SetupError } from "../src/agents/channel.js";
import type { TurnRequest } from "../src/agents/channel.js";
import { AGENT_MESSAGE_MAX_BYTES } from "../src/agents/channel.js";
import { AgentHub } from "../src/agents/hub.js";
import type { Run } from "../src/records.js";
import { MemoryStore } from "../src/store/memory.js";

const req: TurnRequest = { purpose: "stage", stage: "a", prompt: "go", sessionId: null, schema: null, maxTurns: 3 };
const fakeInit = (run: Run): InitMessage => ({
  type: "init", protocol: 1, runId: run.id, worker: run.worker, repositories: [], setupCommands: [], secretNames: [], skills: [],
  harness: { type: "claude-code", model: "m", promptAppend: "", tools: null, contextTokens: null, autoCompactPercent: null, mcpServers: {} },
});

let store: MemoryStore;
let hub: AgentHub;
let port: number;
let run: Run;
let clients: WebSocket[] = [];

async function start(cancelGraceMs?: number) {
  store = new MemoryStore();
  const task = await store.createTask("p");
  run = await store.getOrCreateRun(task.id, "", "dev", () => "secret-token-1");
  hub = new AgentHub({ store, init: fakeInit, cancelGraceMs });
  port = await hub.listen(0, "127.0.0.1");
}
beforeEach(() => start(50));
afterEach(async () => {
  for (const c of clients) c.terminate();
  clients = [];
  await hub.close();
});

/** Connects an agent and collects what the control service sends it. */
async function connect(token = "secret-token-1") {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${AGENT_PATH}`, { headers: { Authorization: `Bearer ${token}` } });
  clients.push(ws);
  const received: Record<string, unknown>[] = [];
  const waiters: Array<() => void> = [];
  ws.on("message", (d) => { received.push(JSON.parse(String(d))); waiters.splice(0).forEach((w) => w()); });
  await new Promise<void>((res, rej) => { ws.once("open", res); ws.once("error", rej); });
  const next = async (type: string) => {
    for (;;) {
      const i = received.findIndex((m) => m["type"] === type);
      if (i >= 0) return received.splice(i, 1)[0]!;
      await new Promise<void>((r) => waiters.push(r));
    }
  };
  const send = (m: unknown) => ws.send(typeof m === "string" ? m : JSON.stringify(m));
  const closed = new Promise<number>((res) => ws.once("close", (code) => res(code)));
  return { ws, next, send, closed };
}
async function ready() {
  const a = await connect();
  a.send({ type: "hello", protocol: 1 });
  await a.next("init");
  a.send({ type: "ready" });
  await hub.waitReady(run, 1000);
  return a;
}
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

describe("AgentHub", () => {
  test.each(["no Authorization header", "an unknown token", "the path /other"])("%s is refused with 401", async (why) => {
    const path = why.startsWith("the path") ? "/other" : AGENT_PATH;
    const auth = why === "an unknown token" ? "Authorization: Bearer nope\r\n" : why === "the path /other" ? "Authorization: Bearer secret-token-1\r\n" : "";
    const reply = await new Promise<string>((res) => {
      const s = createConnection(port, "127.0.0.1", () => {
        s.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n${auth}\r\n`);
      });
      let buf = "";
      s.on("data", (d) => { buf += d; });
      s.on("close", () => res(buf));
    });
    expect(reply).toMatch(/^HTTP\/1\.1 401 Unauthorized/);
    expect(reply).toMatch(/Connection: close/i);
    expect(reply).not.toContain("secret-token-1");
  });

  test("a plain HTTP request gets a 404", async () => {
    const r = await fetch(`http://127.0.0.1:${port}${AGENT_PATH}`);
    expect(r.status).toBe(404);
  });

  test("a message larger than AGENT_MESSAGE_MAX_BYTES (1 MiB) closes the connection with 1009", async () => {
    expect(AGENT_MESSAGE_MAX_BYTES).toBe(1024 * 1024);
    const a = await ready();
    a.send({ type: "event", turnId: "t", event: { kind: "text", text: "x".repeat(AGENT_MESSAGE_MAX_BYTES) } });
    expect(await a.closed).toBe(1009);
  });

  test("hello is answered with the run's init message", async () => {
    const a = await connect();
    a.send({ type: "hello", protocol: 1 });
    expect(await a.next("init")).toEqual(fakeInit(run));
  });

  test("hello with another protocol number closes the connection with 4001", async () => {
    const a = await connect();
    a.send({ type: "hello", protocol: 2 });
    expect(await a.closed).toBe(4001);
  });

  test("a first message other than hello closes with 4001 and no init is sent", async () => {
    const a = await connect();
    a.send({ type: "ready" });
    expect(await a.closed).toBe(4001);
  });

  test("waitReady resolves when the agent reports ready, and at once for an agent that is already ready", async () => {
    const a = await connect();
    const waiting = hub.waitReady(run, 1000);
    a.send({ type: "hello", protocol: 1 });
    await a.next("init");
    a.send({ type: "ready" });
    await waiting;
    await hub.waitReady(run, 1000);
  });

  test("ready before hello is not honoured", async () => {
    const a = await connect();
    a.send({ type: "ready" });
    await a.closed;
    await expect(hub.waitReady(run, 40)).rejects.toMatchObject({ step: "connect" });
  });

  test("waitReady rejects with the step and message on setup_failed, now and later", async () => {
    const a = await connect();
    const waiting = hub.waitReady(run, 1000);
    a.send({ type: "hello", protocol: 1 });
    await a.next("init");
    a.send({ type: "setup_failed", step: "clone", message: "no such repo" });
    const err = await waiting.catch((e) => e);
    expect(err).toBeInstanceOf(SetupError);
    expect(err).toMatchObject({ step: "clone", message: "no such repo" });
    await expect(hub.waitReady(run, 1000)).rejects.toMatchObject({ step: "clone", message: "no such repo" });
  });

  test("waitReady rejects with step connect when no agent arrives in time", async () => {
    const err = await hub.waitReady(run, 30).catch((e) => e);
    expect(err).toBeInstanceOf(SetupError);
    expect(err.step).toBe("connect");
    expect(err.message).not.toContain("secret-token-1");
  });

  test("the connect timeout's message states the limit in minutes and names OFS_READY_TIMEOUT_MINUTES", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const waiting = hub.waitReady(run, 15 * 60_000).catch((e) => e);
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      const err = await waiting;
      expect(err).toMatchObject({ step: "connect" });
      expect(err.message).toContain("15 minutes");
      expect(err.message).toContain("OFS_READY_TIMEOUT_MINUTES");
    } finally {
      vi.useRealTimers();
    }
  });

  test("aborting waitReady rejects promptly and removes the waiter", async () => {
    const ac = new AbortController();
    const waiting = hub.waitReady(run, 5000, ac.signal);
    const settled = waiting.catch((e) => e);
    expect(hub.pendingWaiters).toBe(1);
    ac.abort();
    expect(await settled).toBeInstanceOf(Error);
    expect(hub.pendingWaiters).toBe(0);
    // a signal that is already aborted rejects too
    await expect(hub.waitReady(run, 5000, ac.signal)).rejects.toBeInstanceOf(Error);
    // the removed waiter does not fire when the agent later becomes ready
    const a = await connect();
    a.send({ type: "hello", protocol: 1 });
    await a.next("init");
    a.send({ type: "ready" });
    await hub.waitReady(run, 1000);
  });

  test("a turn's events arrive in order and its result resolves the turn", async () => {
    const a = await ready();
    const events: TurnEvent[] = [];
    const p = hub.turn(run, req, (e) => events.push(e), new AbortController().signal);
    const t = await a.next("turn");
    expect(t).toMatchObject({ prompt: "go", sessionId: null, schema: null, maxTurns: 3 });
    const turnId = t["turnId"];
    a.send({ type: "event", turnId, event: { kind: "text", text: "one" } });
    a.send({ type: "event", turnId, event: { kind: "tool", text: "two" } });
    a.send({ type: "result", turnId, ok: true, sessionId: "s1", text: "done", structured: { x: 1 } });
    expect(await p).toEqual({ ok: true, sessionId: "s1", text: "done", structured: { x: 1 } });
    expect(events.map((e) => e.text)).toEqual(["one", "two"]);
  });

  test("a failed result is passed on", async () => {
    const a = await ready();
    const p = hub.turn(run, req, () => {}, new AbortController().signal);
    const t = await a.next("turn");
    a.send({ type: "result", turnId: t["turnId"], ok: false, sessionId: null, kind: "max_turns", message: "too many" });
    expect(await p).toEqual({ ok: false, sessionId: null, kind: "max_turns", message: "too many" });
  });

  test("a turn with no ready connection resolves disconnected at once", async () => {
    const out = await hub.turn(run, req, () => {}, new AbortController().signal);
    expect(out).toMatchObject({ ok: false, kind: "disconnected" });
  });

  test("closing the connection mid-turn resolves the turn as disconnected", async () => {
    const a = await ready();
    const p = hub.turn(run, req, () => {}, new AbortController().signal);
    await a.next("turn");
    a.ws.close();
    expect(await p).toMatchObject({ ok: false, kind: "disconnected" });
  });

  test("aborting sends cancel and resolves with the agent's result", async () => {
    const a = await ready();
    const ac = new AbortController();
    const p = hub.turn(run, req, () => {}, ac.signal);
    const t = await a.next("turn");
    ac.abort();
    expect(await a.next("cancel")).toEqual({ type: "cancel", turnId: t["turnId"] });
    a.send({ type: "result", turnId: t["turnId"], ok: false, sessionId: "s2", kind: "cancelled", message: "stopped" });
    expect(await p).toEqual({ ok: false, sessionId: "s2", kind: "cancelled", message: "stopped" });
  });

  test("an abort the agent never answers resolves cancelled after the grace period", async () => {
    const a = await ready();
    const ac = new AbortController();
    const p = hub.turn(run, req, () => {}, ac.signal);
    await a.next("turn");
    ac.abort();
    expect(await p).toMatchObject({ ok: false, kind: "cancelled" });
  });

  test("a second connection for the same run replaces the first, and the run is not ready until it says so", async () => {
    const first = await ready();
    const p = hub.turn(run, req, () => {}, new AbortController().signal);
    await first.next("turn");
    const second = await connect();
    second.send({ type: "hello", protocol: 1 });
    await second.next("init");
    await first.closed;
    expect(await p).toMatchObject({ ok: false, kind: "disconnected" });
    await expect(hub.waitReady(run, 30)).rejects.toMatchObject({ step: "connect" });
    expect(await hub.turn(run, req, () => {}, new AbortController().signal)).toMatchObject({ kind: "disconnected" });
    second.send({ type: "ready" });
    await hub.waitReady(run, 1000);
  });

  test("unparseable messages and results for unknown turns are ignored", async () => {
    const a = await ready();
    const p = hub.turn(run, req, () => {}, new AbortController().signal);
    const t = await a.next("turn");
    a.send("not json");
    a.send({ type: "wat" });
    a.send({ type: "result", turnId: "nobody", ok: true, sessionId: "x", text: "", structured: null });
    a.send({ type: "event", turnId: "nobody", event: { kind: "text", text: "x" } });
    await tick();
    a.send({ type: "result", turnId: t["turnId"], ok: true, sessionId: "s", text: "t", structured: null });
    expect(await p).toMatchObject({ ok: true, text: "t" });
  });

  describe("an init that throws", () => {
    const message = 'Cannot read skill "x" of worker "dev"';
    let broken = true;
    beforeEach(async () => {
      broken = true;
      await hub.close();
      hub = new AgentHub({ store, init: (r) => { if (broken) throw new Error(message); return fakeInit(r); }, cancelGraceMs: 50 });
      port = await hub.listen(0, "127.0.0.1");
    });
    async function helloAndFail() {
      const a = await connect();
      a.send({ type: "hello", protocol: 1 });
      expect(await a.closed).toBe(1011);
    }

    test("rejects a waiter registered before the agent connects, with step skills and the message", async () => {
      const before = hub.waitReady(run, 5000).catch((e) => e);
      await helloAndFail();
      const err = await before;
      expect(err).toBeInstanceOf(SetupError);
      expect(err).toMatchObject({ step: "skills", message });
      expect(hub.pendingWaiters).toBe(0);
    });

    test("a waiter registered after the failure waits, and rejects when the next init also throws", async () => {
      await helloAndFail();
      const after = hub.waitReady(run, 5000).catch((e) => e);
      await tick();
      expect(hub.pendingWaiters).toBe(1);
      await helloAndFail();
      expect(await after).toMatchObject({ step: "skills", message });
    });

    test("a waiter registered after the failure resolves once a new agent gets its init and reports ready", async () => {
      await helloAndFail();
      const after = hub.waitReady(run, 5000);
      broken = false;
      const a = await connect();
      a.send({ type: "hello", protocol: 1 });
      await a.next("init");
      a.send({ type: "ready" });
      await after;
    });
  });

  test("close resolves pending turns as disconnected and rejects pending waiters", async () => {
    const a = await ready();
    const p = hub.turn(run, req, () => {}, new AbortController().signal);
    await a.next("turn");
    const other = await store.createTask("q");
    const run2 = await store.getOrCreateRun(other.id, "", "dev", () => "tok2");
    const w = hub.waitReady(run2, 5000).catch((e) => e);
    await hub.close();
    expect(await p).toMatchObject({ ok: false, kind: "disconnected" });
    expect(await w).toBeInstanceOf(SetupError);
  });
});
