import { afterEach, describe, expect, test } from "vitest";
import type { IncomingMessage } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { AGENT_MESSAGE_MAX_BYTES, AGENT_PATH, EVENT_TEXT_LIMIT, RESULT_TEXT_LIMIT, parseAgentMessage } from "@ofsc/shared";
import type { AgentMessage, HarnessConfig, InitMessage, TurnEvent } from "@ofsc/shared";
import { AgentClient, prepareFromEnv } from "../src/client.js";
import type { Harness, HarnessResult, HarnessTurn } from "../src/harness/harness.js";
import { SetupFailure } from "../src/setup.js";

const harnessConfig: HarnessConfig = {
  type: "claude-code", model: "m", promptAppend: "", tools: null,
  contextTokens: null, autoCompactPercent: null, mcpServers: {},
};
const initMsg: InitMessage = {
  type: "init", protocol: 1, runId: 1, worker: "w", repositories: [], setupCommands: [], secretNames: [], skills: [], harness: harnessConfig,
};
const turnMsg = (turnId: string) => ({ type: "turn", turnId, prompt: "p", sessionId: null, schema: null, maxTurns: 3 });

interface Conn { ws: WebSocket; req: IncomingMessage; messages: AgentMessage[] }

/** A stand-in for the control service's agent port. */
class FakeControl {
  readonly wss: WebSocketServer;
  readonly conns: Conn[] = [];
  attempts = 0;
  constructor(private readonly refuse = 0) { this.wss = new WebSocketServer({ port: 0, verifyClient: () => ++this.attempts > this.refuse }); this.wss.on("connection", (ws, req) => {
    const conn: Conn = { ws, req, messages: [] };
    ws.on("message", (d) => { const m = parseAgentMessage(String(d)); if (m) conn.messages.push(m); });
    this.conns.push(conn);
  }); }
  get url(): string { return `ws://127.0.0.1:${(this.wss.address() as { port: number }).port}`; }
  async conn(n = 0): Promise<Conn> { await until(() => this.conns[n] !== undefined); return this.conns[n]!; }
  async message(conn: Conn, type: string, nth = 0): Promise<AgentMessage> {
    await until(() => conn.messages.filter((m) => m.type === type).length > nth);
    return conn.messages.filter((m) => m.type === type)[nth]!;
  }
  async close(): Promise<void> {
    for (const c of this.wss.clients) c.terminate();
    await new Promise<void>((r) => this.wss.close(() => r()));
  }
}

async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting for a condition");
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** A harness whose turns stay open until the test releases them. */
class FakeHarness implements Harness {
  turns: Array<{ turn: HarnessTurn; emit: (e: TurnEvent) => void; finish: (r: HarnessResult) => void }> = [];
  runTurn(turn: HarnessTurn, onEvent: (e: TurnEvent) => void): Promise<HarnessResult> {
    return new Promise((resolve) => {
      this.turns.push({ turn, emit: onEvent, finish: resolve });
      turn.signal.addEventListener("abort", () => resolve({ ok: false, sessionId: null, kind: "cancelled", message: "aborted" }));
    });
  }
}
const okResult: HarnessResult = { ok: true, sessionId: "s", text: "done", structured: null };

const servers: FakeControl[] = [];
const clients: AgentClient[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.stop()));
  await Promise.all(servers.splice(0).map((s) => s.close()));
});
function setup(prepare: (i: InitMessage) => Promise<Harness>, extra: { onFatal?: (r: string) => void; log?: (l: string) => void } = {}) {
  const control = new FakeControl();
  servers.push(control);
  const client = new AgentClient({ url: control.url, token: "tok-secret", prepare, retryMs: 15, ...extra });
  clients.push(client);
  return { control, client };
}
async function ready(control: FakeControl, harness: Harness, client: AgentClient, n = 0): Promise<Conn> {
  void harness;
  client.start();
  const conn = await control.conn(n);
  await control.message(conn, "hello");
  conn.ws.send(JSON.stringify(initMsg));
  await control.message(conn, "ready");
  return conn;
}

describe("AgentClient", () => {
  test("the client sends its token and hello, and reports ready after prepare", async () => {
    const harness = new FakeHarness();
    const { control, client } = setup(async () => harness);
    const conn = await ready(control, harness, client);
    expect(conn.req.url).toBe(AGENT_PATH);
    expect(conn.req.headers.authorization).toBe("Bearer tok-secret");
    expect(conn.messages[0]).toEqual({ type: "hello", protocol: 1 });
  });

  test("a failing prepare is reported as setup_failed with its step, and the client stays connected", async () => {
    let calls = 0;
    const { control, client } = setup(async () => { calls++; throw new SetupFailure("clone", "no such repo"); });
    client.start();
    const conn = await control.conn();
    conn.ws.send(JSON.stringify(initMsg));
    expect(await control.message(conn, "setup_failed")).toEqual({ type: "setup_failed", step: "clone", message: "no such repo" });
    conn.ws.send(JSON.stringify(initMsg));
    await control.message(conn, "setup_failed", 1);
    expect(calls).toBe(1);
    expect(conn.ws.readyState).toBe(WebSocket.OPEN);
  });

  test("any other error is reported with step setup", async () => {
    const { control, client } = setup(async () => { throw new Error("boom"); });
    client.start();
    const conn = await control.conn();
    conn.ws.send(JSON.stringify(initMsg));
    expect(await control.message(conn, "setup_failed")).toEqual({ type: "setup_failed", step: "setup", message: "boom" });
  });

  test("a turn's events and result are sent back with the turn id", async () => {
    const harness = new FakeHarness();
    const { control, client } = setup(async () => harness);
    const conn = await ready(control, harness, client);
    conn.ws.send(JSON.stringify(turnMsg("t1")));
    await until(() => harness.turns.length === 1);
    expect(harness.turns[0]!.turn).toMatchObject({ prompt: "p", sessionId: null, schema: null, maxTurns: 3 });
    harness.turns[0]!.emit({ kind: "text", text: "hi" });
    harness.turns[0]!.finish(okResult);
    expect(await control.message(conn, "event")).toEqual({ type: "event", turnId: "t1", event: { kind: "text", text: "hi" } });
    expect(await control.message(conn, "result")).toEqual({ type: "result", turnId: "t1", ok: true, sessionId: "s", text: "done", structured: null });
  });

  test("an event's text and a result's text are cut to the shared limits before they are sent", async () => {
    const harness = new FakeHarness();
    const { control, client } = setup(async () => harness);
    const conn = await ready(control, harness, client);
    conn.ws.send(JSON.stringify(turnMsg("t1")));
    await until(() => harness.turns.length === 1);
    harness.turns[0]!.emit({ kind: "text", text: "e".repeat(EVENT_TEXT_LIMIT + 10) });
    harness.turns[0]!.finish({ ...okResult, text: "a".repeat(RESULT_TEXT_LIMIT + 50_000) });
    const event = await control.message(conn, "event") as { event: TurnEvent };
    expect(event.event.text).toBe("e".repeat(EVENT_TEXT_LIMIT));
    const result = await control.message(conn, "result") as { ok: true; text: string };
    expect(result.ok).toBe(true);
    expect(result.text.length).toBe(RESULT_TEXT_LIMIT);
    expect(result.text).toMatch(/cut here: it was 250000 characters long and the limit is 200000\.\]$/);
  });

  test("a result that would pass the message size limit is cut until it fits", async () => {
    const harness = new FakeHarness();
    const { control, client } = setup(async () => harness);
    const conn = await ready(control, harness, client);
    conn.ws.send(JSON.stringify(turnMsg("t1")));
    await until(() => harness.turns.length === 1);
    // Each of these characters takes six bytes in JSON, so 200,000 of them are more than 1 MiB.
    harness.turns[0]!.finish({ ...okResult, text: "\u0001".repeat(RESULT_TEXT_LIMIT) });
    const result = await control.message(conn, "result") as { ok: true; text: string };
    expect(result.ok).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(AGENT_MESSAGE_MAX_BYTES);
    expect(result.text).toMatch(/cut here/);
  });

  test("a structured answer too large to send becomes a failed result, and a long failure message is cut", async () => {
    const harness = new FakeHarness();
    const { control, client } = setup(async () => harness);
    const conn = await ready(control, harness, client);
    conn.ws.send(JSON.stringify(turnMsg("t1")));
    await until(() => harness.turns.length === 1);
    harness.turns[0]!.finish({ ...okResult, structured: { big: "x".repeat(AGENT_MESSAGE_MAX_BYTES) } });
    expect(await control.message(conn, "result")).toMatchObject({ ok: false, sessionId: "s", kind: "error", message: expect.stringMatching(/too large/) });
    conn.ws.send(JSON.stringify(turnMsg("t2")));
    await until(() => harness.turns.length === 2);
    harness.turns[1]!.finish({ ok: false, sessionId: null, kind: "error", message: "m".repeat(RESULT_TEXT_LIMIT + 5) });
    const failed = await control.message(conn, "result", 1) as { message: string };
    expect(failed.message.length).toBe(RESULT_TEXT_LIMIT);
  });

  test("cancel aborts the running turn's signal", async () => {
    const harness = new FakeHarness();
    const { control, client } = setup(async () => harness);
    const conn = await ready(control, harness, client);
    conn.ws.send(JSON.stringify(turnMsg("t1")));
    await until(() => harness.turns.length === 1);
    conn.ws.send(JSON.stringify({ type: "cancel", turnId: "other" }));
    conn.ws.send(JSON.stringify({ type: "cancel", turnId: "t1" }));
    const r = await control.message(conn, "result");
    expect(harness.turns[0]!.turn.signal.aborted).toBe(true);
    expect(r).toMatchObject({ turnId: "t1", ok: false, kind: "cancelled" });
  });

  test("a turn sent while another is running gets a failed result", async () => {
    const harness = new FakeHarness();
    const { control, client } = setup(async () => harness);
    const conn = await ready(control, harness, client);
    conn.ws.send(JSON.stringify(turnMsg("t1")));
    await until(() => harness.turns.length === 1);
    conn.ws.send(JSON.stringify(turnMsg("t2")));
    const r = await control.message(conn, "result");
    expect(r).toMatchObject({ turnId: "t2", ok: false, kind: "error" });
    expect((r as { message: string }).message).toMatch(/already running/);
    expect(harness.turns).toHaveLength(1);
  });

  test("a turn sent before the agent is ready gets a failed result", async () => {
    const { control, client } = setup(async () => new FakeHarness());
    client.start();
    const conn = await control.conn();
    conn.ws.send(JSON.stringify(turnMsg("t1")));
    const r = await control.message(conn, "result");
    expect(r).toMatchObject({ turnId: "t1", ok: false, kind: "error" });
    expect((r as { message: string }).message).toMatch(/not ready/);
  });

  test("after the connection drops the client reconnects, and prepare is not called a second time", async () => {
    const harness = new FakeHarness();
    let calls = 0;
    const { control, client } = setup(async () => { calls++; return harness; });
    const first = await ready(control, harness, client);
    first.ws.close(1001);
    const second = await control.conn(1);
    await control.message(second, "hello");
    second.ws.send(JSON.stringify(initMsg));
    await control.message(second, "ready");
    expect(calls).toBe(1);
  });

  test("a refused upgrade is retried", async () => {
    const control = new FakeControl(2);
    servers.push(control);
    const client = new AgentClient({ url: control.url, token: "t", prepare: async () => new FakeHarness(), retryMs: 10 });
    clients.push(client);
    client.start();
    const conn = await control.conn();
    await control.message(conn, "hello");
    expect(control.attempts).toBe(3);
  });

  test("prepare in flight across a reconnect is not started twice and its outcome reaches the new connection", async () => {
    const harness = new FakeHarness();
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const { control, client } = setup(async () => { calls++; await gate; return harness; });
    client.start();
    const first = await control.conn();
    first.ws.send(JSON.stringify(initMsg));
    await until(() => calls === 1);
    first.ws.close(1001);
    const second = await control.conn(1);
    second.ws.send(JSON.stringify(initMsg));
    await new Promise((r) => setTimeout(r, 30));
    expect(calls).toBe(1);
    release();
    await control.message(second, "ready");
    expect(first.messages.some((m) => m.type === "ready")).toBe(false);
  });

  test("a dropped connection aborts the running turn, and its result is dropped", async () => {
    const harness = new FakeHarness();
    const { control, client } = setup(async () => harness);
    const conn = await ready(control, harness, client);
    conn.ws.send(JSON.stringify(turnMsg("t1")));
    await until(() => harness.turns.length === 1);
    conn.ws.close(1001);
    await until(() => harness.turns[0]!.turn.signal.aborted);
    const second = await control.conn(1);
    await control.message(second, "hello");
    harness.turns[0]!.finish(okResult);
    await new Promise((r) => setTimeout(r, 30));
    expect(second.messages.some((m) => m.type === "result")).toBe(false);
    expect(conn.messages.some((m) => m.type === "result")).toBe(false);
  });

  test.each([[4000], [4001]])("close code %i ends the loop without reconnecting and reports fatal", async (code) => {
    const reasons: string[] = [];
    const { control, client } = setup(async () => new FakeHarness(), { onFatal: (r) => reasons.push(r) });
    client.start();
    const conn = await control.conn();
    conn.ws.close(code, "no");
    await until(() => reasons.length === 1);
    expect(reasons[0]).toContain(String(code));
    await new Promise((r) => setTimeout(r, 60));
    expect(control.conns).toHaveLength(1);
  });

  test("stop closes the connection and ends reconnecting; it is safe to repeat and before start", async () => {
    const { control, client } = setup(async () => new FakeHarness());
    await new AgentClient({ url: control.url, token: "t", prepare: async () => new FakeHarness() }).stop();   // before start
    client.start();
    const conn = await control.conn();
    await control.message(conn, "hello");
    await client.stop();
    await client.stop();
    await until(() => conn.ws.readyState === WebSocket.CLOSED);
    await new Promise((r) => setTimeout(r, 60));
    expect(control.conns).toHaveLength(1);
  });

  test("stop aborts a running turn", async () => {
    const harness = new FakeHarness();
    const { control, client } = setup(async () => harness);
    const conn = await ready(control, harness, client);
    conn.ws.send(JSON.stringify(turnMsg("t1")));
    await until(() => harness.turns.length === 1);
    await client.stop();
    expect(harness.turns[0]!.turn.signal.aborted).toBe(true);
  });

  test("unparseable text from the control service is ignored", async () => {
    const harness = new FakeHarness();
    const { control, client } = setup(async () => harness);
    const conn = await ready(control, harness, client);
    conn.ws.send("not json");
    conn.ws.send(JSON.stringify({ type: "turn" }));
    conn.ws.send(JSON.stringify(turnMsg("t1")));
    await until(() => harness.turns.length === 1);
    expect(harness.turns).toHaveLength(1);
    expect(conn.ws.readyState).toBe(WebSocket.OPEN);
  });

  test("the token is never logged or put in the URL", async () => {
    const lines: string[] = [];
    const harness = new FakeHarness();
    const { control, client } = setup(async () => harness, { log: (l) => lines.push(l) });
    const conn = await ready(control, harness, client);
    expect(conn.req.url).not.toContain("tok-secret");
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join("\n")).not.toContain("tok-secret");
  });
});

describe("prepareFromEnv", () => {
  test.each(["OFS_MODEL_BASE_URL", "OFS_MODEL_API_KEY"])("a missing %s is a harness set-up failure naming it", async (name) => {
    const env: Record<string, string | undefined> = { OFS_MODEL_BASE_URL: "http://m", OFS_MODEL_API_KEY: "k" };
    delete env[name];
    const err = await prepareFromEnv(env)(initMsg).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SetupFailure);
    expect((err as SetupFailure).step).toBe("harness");
    expect((err as SetupFailure).message).toContain(name);
  });

  test("the secret names from init reach cloning and the set-up commands", async () => {
    const seen: string[][] = [];
    const prepare = prepareFromEnv(
      { OFS_MODEL_BASE_URL: "http://m", OFS_MODEL_API_KEY: "k" },
      {
        cloneRepositories: async (_r, _p, _e, names) => { seen.push(names); },
        runSetupCommands: async (_c, _p, env, names) => { seen.push(names); return env; },
        installSkills: () => null,
        createHarness: () => new FakeHarness(),
      },
    );
    await prepare({ ...initMsg, secretNames: ["A_SECRET", "OFS_RUN_TOKEN"] });
    expect(seen).toEqual([["A_SECRET", "OFS_RUN_TOKEN"], ["A_SECRET", "OFS_RUN_TOKEN"]]);
  });

  test("the harness gets a redactor for the secret names from init", async () => {
    let redact: ((text: string) => string) | undefined;
    const prepare = prepareFromEnv(
      { OFS_MODEL_BASE_URL: "http://m", OFS_MODEL_API_KEY: "k", A_SECRET: "secret-value-1", PLAIN: "plain-value-1" },
      {
        cloneRepositories: async () => {},
        runSetupCommands: async (_c, _p, env) => env,
        installSkills: () => null,
        createHarness: (ctx) => { redact = ctx.redact; return new FakeHarness(); },
      },
    );
    await prepare({ ...initMsg, secretNames: ["A_SECRET"] });
    expect(redact!("a secret-value-1 and plain-value-1")).toBe("a *** and plain-value-1");
  });

  test("the run token and control URL are not in the harness's base environment", async () => {
    let seen: Record<string, string> | undefined;
    let setupEnv: Record<string, string> | undefined;
    const prepare = prepareFromEnv(
      { OFS_MODEL_BASE_URL: "http://m", OFS_MODEL_API_KEY: "k", OFS_RUN_TOKEN: "tok", OFS_CONTROL_URL: "ws://c", GITHUB_TOKEN: "gh", KEEP: "yes" },
      {
        cloneRepositories: async () => {},
        runSetupCommands: async (_c, _p, env) => { setupEnv = env; return env; },
        installSkills: () => null,
        createHarness: (ctx) => { seen = ctx.baseEnv; return new FakeHarness(); },
      },
    );
    await prepare(initMsg);
    expect(seen).toBeDefined();
    expect(seen).not.toHaveProperty("OFS_RUN_TOKEN");
    expect(seen).not.toHaveProperty("OFS_CONTROL_URL");
    expect(setupEnv).not.toHaveProperty("OFS_RUN_TOKEN");
    expect(seen).toMatchObject({ KEEP: "yes", GITHUB_TOKEN: "gh" });
  });
});
