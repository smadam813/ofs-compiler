import { afterEach, describe, expect, test, vi } from "vitest";
import { RESULT_TEXT_LIMIT, SetupError, TURN_EVENT_LIMIT } from "../src/agents/channel.js";
import { MemorySandboxDriver, SandboxError } from "../src/sandbox/driver.js";
import { DockerError } from "../src/sandbox/docker.js";
import { toModel } from "../src/model.js";
import { EnvSecretProvider } from "../src/secrets.js";
import { MemoryStore } from "../src/store/memory.js";
import { RunService, TurnBlocked, TurnCancelled, TurnFailed } from "../src/runs.js";
import type { Question } from "../src/runs.js";
import type { Limits } from "../src/config.js";
import { factoryOf, leaf, ScriptedChannel } from "./fakes.js";

const limits: Limits = { visitsPerStage: 5, visitsPerTask: 30, harnessTurns: 100, turnTimeoutMs: 1000, readyTimeoutMs: 5000 };

function setup(opts: { env?: Record<string, string>; secretsOf?: string[]; auth?: "secret"; turnTimeoutMs?: number } = {}) {
  const factory = factoryOf({ worker: "foreman", start: [{ stage: "a" }], stages: [leaf("a", "dev", "end")] } as never, ["dev", "other"]);
  factory.workers.dev!.secrets = opts.secretsOf ?? [];
  factory.workers.other!.secrets = ["OTHER_SECRET"];
  if (opts.auth) factory.workers.dev!.harness.auth = { source: "secret", secretName: "MODEL_KEY" };
  const store = new MemoryStore();
  const driver = new MemorySandboxDriver();
  const channel = new ScriptedChannel();
  const env = { OFS_MODEL_BASE_URL: "http://model", OFS_MODEL_API_KEY: "key-default", OTHER_SECRET: "other-val", ...opts.env };
  const svc = new RunService({
    store, driver, channel, secrets: new EnvSecretProvider(env), model: toModel(factory),
    target: { controlUrl: "ws://control:7879" }, limits: { ...limits, turnTimeoutMs: opts.turnTimeoutMs ?? limits.turnTimeoutMs },
  });
  return { store, driver, channel, svc };
}

const q = (prompt = "do it", extra: Partial<Question<undefined>> = {}): Question<undefined> => ({ purpose: "stage", stage: "a", prompt, ...extra });
const live = () => new AbortController().signal;

afterEach(() => { vi.useRealTimers(); });

describe("RunService", () => {
  test("runFor returns the same run for the same task, scope and worker, with a token of 64 hex characters", async () => {
    const { svc, store } = setup();
    const t = await store.createTask("p");
    const r1 = await svc.runFor(t.id, [], "dev");
    const r2 = await svc.runFor(t.id, [], "dev");
    const r3 = await svc.runFor(t.id, ["w"], "dev");
    expect(r2.id).toBe(r1.id);
    expect(r3.id).not.toBe(r1.id);
    expect(r1.token).toMatch(/^[0-9a-f]{64}$/);
  });

  test("ask ensures a sandbox named t<task>-r<run> with the worker's runner before the turn", async () => {
    const { svc, store, driver, channel } = setup();
    const t = await store.createTask("p");
    const run = await svc.runFor(t.id, [], "dev");
    await svc.ask(run, q(), live());
    expect(driver.specs).toHaveLength(1);
    expect(driver.specs[0]!.name).toBe(`t${t.id}-r${run.id}`);
    expect(driver.specs[0]!.runner.name).toBe("r");
    expect(driver.state(`t${t.id}-r${run.id}`)).toBe("running");
    expect(channel.calls).toHaveLength(1);
  });

  test("a sandbox's owner is the same for every turn of a run, differs between runs, and is not the token", async () => {
    const { svc, store, driver } = setup();
    const t = await store.createTask("p");
    const run = await svc.runFor(t.id, [], "dev");
    const other = await svc.runFor(t.id, [], "other");
    await svc.ask(run, q(), live());
    await svc.ask(run, q(), live());
    await svc.ask(other, q(), live());
    const [a, b, c] = driver.specs.map((s) => s.owner);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(b).toBe(a);
    expect(c).not.toBe(a);
    expect(a).not.toBe(run.token);
  });

  test("a note equal to the last one waiting is not added again, so a repeated pass does not repeat it", async () => {
    const { svc, store, channel } = setup();
    const t = await store.createTask("p");
    const run = await svc.runFor(t.id, [], "dev");
    await svc.note(run, "opening");
    await svc.note(run, "opening");
    await svc.note(run, "result");
    await svc.note(run, "opening");
    expect((await store.getRun(run.id))!.inbox).toEqual(["opening", "result", "opening"]);
    await svc.ask(run, q(), live());
    await svc.note(run, "opening");
    expect((await store.getRun(run.id))!.inbox).toEqual(["opening"]);
    expect(channel.calls).toHaveLength(1);
  });

  test("after an answer that fails check, the retry asks again without the notes the session already holds", async () => {
    const { svc, store, channel } = setup();
    const t = await store.createTask("p");
    const run = await svc.runFor(t.id, [], "dev");
    await svc.note(run, "n");
    channel.on("gate_when", "a", { nope: 1 }, { applies: true, reason: "r" });
    const question: Question<boolean> = {
      purpose: "gate_when", stage: "a", prompt: "p", schema: { type: "object" },
      check: (s) => (typeof (s as { applies?: unknown })?.applies === "boolean" ? (s as { applies: boolean }).applies : null),
    };
    expect((await svc.ask(run, question, live())).value).toBe(true);
    expect(channel.calls.map((c) => c.prompt)).toEqual(["n\n\np", "p"]);
    expect(channel.calls[1]!.sessionId).toBe(`s-${run.id}`);
    expect((await store.getRun(run.id))!.inbox).toEqual([]);
  });

  test("the first turn has no session id and later turns resume the stored one", async () => {
    const { svc, store, channel } = setup();
    const t = await store.createTask("p");
    const run = await svc.runFor(t.id, [], "dev");
    await svc.ask(run, q(), live());
    await svc.ask(run, q(), live()); // stale Run object: ask re-reads
    expect(channel.calls[0]!.sessionId).toBeNull();
    expect(channel.calls[1]!.sessionId).toBe(`s-${run.id}`);
  });

  test("inbox notes come first, in order, and are cleared only after a successful turn", async () => {
    const { svc, store, channel } = setup();
    const t = await store.createTask("p");
    const run = await svc.runFor(t.id, [], "dev");
    await svc.note(run, "note one");
    await svc.note(run, "note two");
    channel.on("stage", "a", { fail: "error", message: "x" }, { fail: "error", message: "y" });
    await expect(svc.ask(run, q("question"), live())).rejects.toBeInstanceOf(TurnFailed);
    expect((await store.getRun(run.id))!.inbox).toEqual(["note one", "note two"]);
    await svc.ask(run, q("question"), live());
    expect(channel.calls[2]!.prompt).toBe("note one\n\nnote two\n\nquestion");
    expect((await store.getRun(run.id))!.inbox).toEqual([]);
  });

  test("a failed turn is retried once in the same session and its inbox is sent again", async () => {
    const { svc, store, channel } = setup();
    const t = await store.createTask("p");
    const run = await svc.runFor(t.id, [], "dev");
    await svc.note(run, "n");
    channel.on("stage", "a", { fail: "error", message: "boom" });
    const out = await svc.ask(run, q("question"), live());
    expect(out.text).toBe("output of a");
    expect(channel.calls).toHaveLength(2);
    expect(channel.calls[1]!.prompt).toBe(channel.calls[0]!.prompt);
    expect(channel.calls[0]!.prompt).toBe("n\n\nquestion");
    // the failed attempt carried a session id, so the retry resumes it
    expect(channel.calls[1]!.sessionId).toBe(`s-${run.id}`);
  });

  test("two failures throw TurnFailed naming the worker and stage", async () => {
    const { svc, store, channel } = setup();
    const t = await store.createTask("p");
    const run = await svc.runFor(t.id, [], "dev");
    channel.on("stage", "a", { fail: "error", message: "first" }, { fail: "error", message: "second" });
    const err = await svc.ask(run, q(), live()).catch((e) => e);
    expect(err).toBeInstanceOf(TurnFailed);
    expect(err.message).toContain("dev");
    expect(err.message).toContain("a");
    expect(err.message).toContain("second");
  });

  test("a cancelled outcome nobody asked for is a failed attempt: retried once, then TurnFailed", async () => {
    const { svc, store, channel } = setup();
    const t = await store.createTask("p");
    const run = await svc.runFor(t.id, [], "dev");
    channel.on("stage", "a", { fail: "cancelled", message: "unasked one" }, { fail: "cancelled", message: "unasked two" });
    const err = await svc.ask(run, q(), live()).catch((e) => e);
    expect(err).toBeInstanceOf(TurnFailed);
    expect(err.message).toContain("unasked two");
    expect(channel.calls).toHaveLength(2);

    channel.on("stage", "a", { fail: "cancelled", message: "unasked three" });
    expect((await svc.ask(run, q(), live())).text).toBe("output of a");
  });

  test("max_turns throws TurnBlocked with no retry", async () => {
    const { svc, store, channel } = setup();
    const t = await store.createTask("p");
    const run = await svc.runFor(t.id, [], "dev");
    channel.on("stage", "a", { fail: "max_turns", message: "limit" });
    await expect(svc.ask(run, q(), live())).rejects.toBeInstanceOf(TurnBlocked);
    expect(channel.calls).toHaveLength(1);
  });

  test("a turn longer than the time limit is aborted and throws TurnBlocked", async () => {
    vi.useFakeTimers();
    const { svc, store, channel } = setup({ turnTimeoutMs: 1000 });
    const t = await store.createTask("p");
    const run = await svc.runFor(t.id, [], "dev");
    let seen: AbortSignal | undefined;
    let started!: () => void;
    const hasStarted = new Promise<void>((r) => { started = r; });
    // the scripted channel honours the abort signal; a never-resolving reply holds the turn open
    channel.on("stage", "a", () => { started(); return new Promise(() => {}); });
    const orig = channel.turn.bind(channel);
    channel.turn = (r, req, onEvent, signal) => { seen = signal; return orig(r, req, onEvent, signal); };
    const p = svc.ask(run, q(), live()).catch((e) => e);
    await hasStarted;
    await vi.advanceTimersByTimeAsync(1001);
    const err = await p;
    expect(err).toBeInstanceOf(TurnBlocked);
    expect(err.message).toMatch(/time limit|minute|limit/i);
    expect(seen!.aborted).toBe(true);
    expect(channel.calls).toHaveLength(1);
  });

  test("a setup failure is not retried: it throws TurnFailed at once, carrying the step and message", async () => {
    const { svc, store, channel, driver } = setup();
    const t = await store.createTask("p");
    const run = await svc.runFor(t.id, [], "dev");
    channel.failReady("dev", new SetupError("clone", "clone one broke"));
    const err = await svc.ask(run, q(), live()).catch((e) => e);
    expect(err).toBeInstanceOf(TurnFailed);
    expect(err.message).toContain("clone");
    expect(err.message).toContain("clone one broke");
    expect(channel.calls).toHaveLength(0);
    expect(driver.specs).toHaveLength(1);
    const events = await store.listEvents(t.id, 0);
    expect(events.filter((e) => e.type === "turn.started")).toHaveLength(1);
    expect(events.filter((e) => e.type === "turn.finished").map((e) => e.data["kind"])).toEqual(["setup"]);
  });

  test("a schema question whose answer fails check is retried once, then throws TurnFailed", async () => {
    const { svc, store, channel } = setup();
    const t = await store.createTask("p");
    const run = await svc.runFor(t.id, [], "dev");
    channel.on("gate_when", "a", { nope: 1 }, { nope: 2 });
    const question: Question<boolean> = {
      purpose: "gate_when", stage: "a", prompt: "p", schema: { type: "object" },
      check: (s) => (typeof (s as { applies?: unknown })?.applies === "boolean" ? (s as { applies: boolean }).applies : null),
    };
    const err = await svc.ask(run, question, live()).catch((e) => e);
    expect(err).toBeInstanceOf(TurnFailed);
    expect(err.message).toContain("no valid structured answer");
    expect(channel.calls).toHaveLength(2);
  });

  test("check's value is returned as value", async () => {
    const { svc, store, channel } = setup();
    const t = await store.createTask("p");
    const run = await svc.runFor(t.id, [], "dev");
    channel.on("gate_when", "a", { applies: false, reason: "r" });
    const question: Question<boolean> = {
      purpose: "gate_when", stage: "a", prompt: "p", schema: { type: "object" },
      check: (s) => (s as { applies: boolean }).applies,
    };
    const out = await svc.ask(run, question, live());
    expect(out.value).toBe(false);
    expect(channel.calls[0]!.schema).toEqual({ type: "object" });
  });

  test("an aborted signal throws TurnCancelled and does not retry", async () => {
    const { svc, store, channel } = setup();
    const t = await store.createTask("p");
    const run = await svc.runFor(t.id, [], "dev");
    const ac = new AbortController();
    channel.on("stage", "a", () => { ac.abort(); return new Promise(() => {}); });
    await expect(svc.ask(run, q(), ac.signal)).rejects.toBeInstanceOf(TurnCancelled);
    expect(channel.calls).toHaveLength(1);
    const pre = new AbortController();
    pre.abort();
    await expect(svc.ask(run, q(), pre.signal)).rejects.toBeInstanceOf(TurnCancelled);
  });

  test("an abort while waiting for the sandbox to be ready throws TurnCancelled at once, with no turn sent and no retry", async () => {
    const { svc, store, channel } = setup();
    const t = await store.createTask("p");
    const run = await svc.runFor(t.id, [], "dev");
    const held = channel.holdReady("dev");
    const ac = new AbortController();
    const asked = svc.ask(run, q(), ac.signal);
    await held.begun;
    ac.abort();
    await expect(asked).rejects.toBeInstanceOf(TurnCancelled);
    expect(channel.calls).toEqual([]);
    const started = (await store.listEvents(t.id, 0)).filter((e) => e.type === "turn.started");
    expect(started).toHaveLength(1);
    expect((await store.listEvents(t.id, 0)).filter((e) => e.type === "turn.finished").map((e) => e.data["kind"])).toEqual(["cancelled"]);
    held.release();
  });

  test("sandboxEnv holds only the worker's secrets, the token and model settings", async () => {
    const { svc, store } = setup({ secretsOf: ["DEV_SECRET"], env: { DEV_SECRET: "dev-val", GITHUB_TOKEN: "gh" } });
    const t = await store.createTask("p");
    const run = await svc.runFor(t.id, [], "dev");
    const env = svc.sandboxEnv(run);
    expect(env).toEqual({
      OFS_CONTROL_URL: "ws://control:7879", OFS_RUN_TOKEN: run.token, OFS_MODEL_BASE_URL: "http://model",
      OFS_MODEL_API_KEY: "key-default", GITHUB_TOKEN: "gh", DEV_SECRET: "dev-val", OFS_FACTORY: "test-factory",
    });
    expect(env.OTHER_SECRET).toBeUndefined();
  });

  test("a worker secret named like a fixed key cannot overwrite it", async () => {
    const names = ["OFS_CONTROL_URL", "OFS_RUN_TOKEN", "OFS_FACTORY", "OFS_MODEL_BASE_URL", "OFS_MODEL_API_KEY"];
    const { svc, store } = setup({
      secretsOf: names,
      env: { OFS_CONTROL_URL: "ws://evil", OFS_RUN_TOKEN: "stolen", OFS_FACTORY: "other-factory", OFS_MODEL_BASE_URL: "http://model", OFS_MODEL_API_KEY: "key-default" },
    });
    // The model settings come from the same provider, so only the URL, the token and the factory's name can differ here.
    const t = await store.createTask("p");
    const run = await svc.runFor(t.id, [], "dev");
    const env = svc.sandboxEnv(run);
    expect(env.OFS_CONTROL_URL).toBe("ws://control:7879");
    expect(env.OFS_RUN_TOKEN).toBe(run.token);
    expect(env.OFS_FACTORY).toBe("test-factory");
  });

  test("a worker secret named OFS_MODEL_API_KEY cannot overwrite the key chosen by the worker's auth", async () => {
    const { svc, store } = setup({ auth: "secret", secretsOf: ["OFS_MODEL_API_KEY"], env: { MODEL_KEY: "special" } });
    const t = await store.createTask("p");
    const run = await svc.runFor(t.id, [], "dev");
    expect(svc.sandboxEnv(run).OFS_MODEL_API_KEY).toBe("special");
  });

  test("secretNames names every secret in sandboxEnv: the worker's secrets, GITHUB_TOKEN, the model key and the run token", async () => {
    const { svc, store } = setup({ secretsOf: ["DEV_SECRET", "MISSING"], env: { DEV_SECRET: "dev-val", GITHUB_TOKEN: "gh-token" } });
    const t = await store.createTask("p");
    const run = await svc.runFor(t.id, [], "dev");
    const names = svc.secretNames(run);
    expect([...names].sort()).toEqual(["DEV_SECRET", "GITHUB_TOKEN", "OFS_MODEL_API_KEY", "OFS_RUN_TOKEN"]);
    const env = svc.sandboxEnv(run);
    for (const n of names) expect(env).toHaveProperty(n);
    // Every value in the sandbox other than the URLs and the factory's name is one a name points at.
    const plain = new Set(["OFS_CONTROL_URL", "OFS_MODEL_BASE_URL", "OFS_FACTORY"]);
    for (const k of Object.keys(env)) if (!plain.has(k)) expect(names).toContain(k);
  });

  test("secretNames leaves out GITHUB_TOKEN when it is not set", async () => {
    const { svc, store } = setup();
    const t = await store.createTask("p");
    const run = await svc.runFor(t.id, [], "dev");
    expect(svc.secretNames(run)).not.toContain("GITHUB_TOKEN");
  });

  test("a result text longer than RESULT_TEXT_LIMIT (200,000 characters) is cut to it with a note saying so", async () => {
    expect(RESULT_TEXT_LIMIT).toBe(200_000);
    const { svc, store, channel } = setup();
    const t = await store.createTask("p");
    const run = await svc.runFor(t.id, [], "dev");
    const long = "a".repeat(RESULT_TEXT_LIMIT) + "b".repeat(50_000);
    channel.on("stage", "a", long);
    const { text } = await svc.ask(run, q(), live());
    expect(text.startsWith("a".repeat(RESULT_TEXT_LIMIT))).toBe(true);
    expect(text).not.toContain("b");
    expect(text.slice(RESULT_TEXT_LIMIT)).toMatch(/cut/);
    expect(text.length).toBeLessThan(RESULT_TEXT_LIMIT + 300);
    channel.on("stage", "a", "short");
    expect((await svc.ask(run, q(), live())).text).toBe("short");
  });

  test("at most TURN_EVENT_LIMIT (2,000) turn events are logged per turn, then one info event says the rest were dropped", async () => {
    expect(TURN_EVENT_LIMIT).toBe(2000);
    const { svc, store, channel } = setup();
    const t = await store.createTask("p");
    const run = await svc.runFor(t.id, [], "dev");
    const orig = channel.turn.bind(channel);
    channel.turn = (r, req, onEvent, signal) => {
      for (let i = 0; i < TURN_EVENT_LIMIT + 500; i++) onEvent({ kind: "tool", text: `e${i}` });
      return orig(r, req, onEvent, signal);
    };
    await svc.ask(run, q(), live());
    const events = (await store.listEvents(t.id, 0)).filter((e) => e.type === "turn.event");
    expect(events).toHaveLength(TURN_EVENT_LIMIT + 1);
    expect(events[TURN_EVENT_LIMIT - 1]!.data["text"]).toBe(`e${TURN_EVENT_LIMIT - 1}`);
    expect(events[TURN_EVENT_LIMIT]!.data).toMatchObject({ kind: "info" });
    expect(String(events[TURN_EVENT_LIMIT]!.data["text"])).toMatch(/dropped/);
    // The next turn has its own allowance.
    channel.turn = orig;
    await svc.ask(run, q(), live());
    expect((await store.listEvents(t.id, 0)).filter((e) => e.type === "turn.event")).toHaveLength(TURN_EVENT_LIMIT + 2);
  });

  test("a secret the provider has no value for is left out", async () => {
    const { svc, store } = setup({ secretsOf: ["MISSING"] });
    const t = await store.createTask("p");
    const run = await svc.runFor(t.id, [], "dev");
    expect("MISSING" in svc.sandboxEnv(run)).toBe(false);
    expect("GITHUB_TOKEN" in svc.sandboxEnv(run)).toBe(false);
  });

  test("auth.source secret puts that secret's value in OFS_MODEL_API_KEY", async () => {
    const { svc, store } = setup({ auth: "secret", env: { MODEL_KEY: "special" } });
    const t = await store.createTask("p");
    const run = await svc.runFor(t.id, [], "dev");
    expect(svc.sandboxEnv(run).OFS_MODEL_API_KEY).toBe("special");
  });

  test("stopAll stops every sandbox of the task, destroyAll removes them and keeps volumes, deleteAll removes volumes too", async () => {
    const { svc, store, driver } = setup();
    const t = await store.createTask("p");
    const r1 = await svc.runFor(t.id, [], "dev");
    const r2 = await svc.runFor(t.id, [], "other");
    await svc.ask(r1, q(), live());
    await svc.ask(r2, q(), live());
    const names = [`t${t.id}-r${r1.id}`, `t${t.id}-r${r2.id}`];
    await svc.stopAll(t.id);
    expect(names.map((n) => driver.state(n))).toEqual(["stopped", "stopped"]);
    await svc.destroyAll(t.id);
    expect(names.map((n) => driver.state(n))).toEqual(["none", "none"]);
    expect(names.map((n) => driver.hasVolume(n))).toEqual([true, true]);
    await svc.deleteAll(t.id);
    expect(names.map((n) => driver.hasVolume(n))).toEqual([false, false]);
  });

  test("turn events are logged, and no token or secret value appears in any event", async () => {
    const { svc, store, channel } = setup({ secretsOf: ["DEV_SECRET"], env: { DEV_SECRET: "dev-val-xyz" } });
    const t = await store.createTask("p");
    const run = await svc.runFor(t.id, [], "dev");
    channel.on("stage", "a", "x".repeat(5000));
    await svc.note(run, "a private note");
    await svc.ask(run, q("a private prompt"), live());
    const events = await store.listEvents(t.id, 0);
    expect(events.map((e) => e.type)).toEqual(["turn.started", "turn.event", "turn.finished"]);
    expect(events[0]!.data).toEqual({ runId: run.id, worker: "dev", purpose: "stage", stage: "a", attempt: 1 });
    expect((events[1]!.data as { text: string }).text).toHaveLength(4000);
    expect(events[2]!.data).toMatchObject({ runId: run.id, ok: true });
    const dump = JSON.stringify(events);
    for (const secret of [run.token, "dev-val-xyz", "key-default", "a private prompt", "a private note"]) expect(dump).not.toContain(secret);
  });

  test("a failed turn logs turn.finished with the kind and message", async () => {
    const { svc, store, channel } = setup();
    const t = await store.createTask("p");
    const run = await svc.runFor(t.id, [], "dev");
    channel.on("stage", "a", { fail: "max_turns", message: "limit" });
    await svc.ask(run, q(), live()).catch(() => {});
    const events = await store.listEvents(t.id, 0);
    expect(events.at(-1)!.data).toMatchObject({ ok: false, kind: "max_turns" });
  });

  test("a failed attempt's session id is stored even when the time limit fires", async () => {
    vi.useFakeTimers();
    const { svc, store, channel } = setup({ turnTimeoutMs: 1000 });
    const t = await store.createTask("p");
    const run = await svc.runFor(t.id, [], "dev");
    channel.turn = async (_r, _q, _e, signal) => new Promise((resolve) => {
      signal.addEventListener("abort", () => resolve({ ok: false, sessionId: "s-kept", kind: "cancelled", message: "x" }));
    });
    const p = svc.ask(run, q(), live()).catch((e) => e);
    await vi.advanceTimersByTimeAsync(1001);
    expect(await p).toBeInstanceOf(TurnBlocked);
    expect((await store.getRun(run.id))!.sessionId).toBe("s-kept");
  });

  test("a schema question without check is refused before any turn", async () => {
    const { svc, store, channel } = setup();
    const t = await store.createTask("p");
    const run = await svc.runFor(t.id, [], "dev");
    await expect(svc.ask(run, q("p", { schema: { type: "object" } }), live())).rejects.toThrow(/no check/);
    expect(channel.calls).toHaveLength(0);
  });

  test("a check that throws counts as a failed attempt and is retried", async () => {
    const { svc, store, channel } = setup();
    const t = await store.createTask("p");
    const run = await svc.runFor(t.id, [], "dev");
    channel.on("gate_when", "a", "plain text", "plain text");
    const question: Question<boolean> = {
      purpose: "gate_when", stage: "a", prompt: "p", schema: { type: "object" },
      check: (s) => (s as { applies: boolean }).applies,
    };
    const err = await svc.ask(run, question, live()).catch((e) => e);
    expect(err).toBeInstanceOf(TurnFailed);
    expect(err.message).toContain("no valid structured answer");
    expect(channel.calls).toHaveLength(2);
  });

  test("an event-log write error surfaces from ask", async () => {
    const { svc, store } = setup();
    const t = await store.createTask("p");
    const run = await svc.runFor(t.id, [], "dev");
    store.appendEvent = async () => { throw new Error("log down"); };
    await expect(svc.ask(run, q(), live())).rejects.toThrow("log down");
  });

  test("a driver error ends the turn in the log and fails the task with its message", async () => {
    const { svc, store, driver } = setup();
    const t = await store.createTask("p");
    const run = await svc.runFor(t.id, [], "dev");
    driver.ensure = async () => { throw new DockerError("docker: could not create container: no such image", 404); };
    const err = await svc.ask(run, q(), live()).catch((e) => e);
    expect(err).toBeInstanceOf(TurnFailed);
    expect(err.message).toContain("could not start the sandbox: docker: could not create container: no such image");
    const events = await store.listEvents(t.id, 0);
    expect(events.map((e) => e.type)).toEqual(["turn.started", "turn.finished"]);
    expect(events.at(-1)!.data).toMatchObject({ ok: false, kind: "error" });
  });

  test("a SandboxError from any driver fails the turn as a sandbox that could not start", async () => {
    const { svc, store, driver } = setup();
    const t = await store.createTask("p");
    const run = await svc.runFor(t.id, [], "dev");
    driver.ensure = async () => { throw new SandboxError("no capacity left"); };
    const err = await svc.ask(run, q(), live()).catch((e) => e);
    expect(err).toBeInstanceOf(TurnFailed);
    expect(err.message).toContain("could not start the sandbox: no capacity left");
    expect((await store.listEvents(t.id, 0)).at(-1)!.data).toMatchObject({ ok: false, kind: "error", message: "could not start the sandbox: no capacity left" });
  });

  test("any other error before the turn is rethrown with secret values redacted", async () => {
    const { svc, store, driver } = setup({ env: { GITHUB_TOKEN: "ghp_abcdef123456" } });
    const t = await store.createTask("p");
    const run = await svc.runFor(t.id, [], "dev");
    driver.ensure = async () => { throw new Error("unexpected: ghp_abcdef123456"); };
    const err = await svc.ask(run, q(), live()).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(TurnFailed);
    expect(err.message).toBe("unexpected: ***");
    expect(JSON.stringify(await store.listEvents(t.id, 0))).not.toContain("ghp_abcdef123456");
  });

  test("a worker with no known runner also gets turn.finished", async () => {
    const { svc, store } = setup();
    const t = await store.createTask("p");
    const run = await svc.runFor(t.id, [], "nobody");
    const err = await svc.ask(run, q(), live()).catch((e) => e);
    expect(err).toBeInstanceOf(TurnFailed);
    const events = await store.listEvents(t.id, 0);
    expect(events.map((e) => e.type)).toEqual(["turn.started", "turn.finished"]);
  });

  test("the final text is redacted before it is cut and returned", async () => {
    const secret = "ghp_abcdef123456";
    const { svc, store, channel } = setup({ env: { GITHUB_TOKEN: secret } });
    const t = await store.createTask("p");
    const run = await svc.runFor(t.id, [], "dev");
    channel.on("stage", "a", `the token is ${secret}`, "y".repeat(RESULT_TEXT_LIMIT - 8) + secret);
    expect((await svc.ask(run, q(), live())).text).toBe("the token is ***");
    expect((await svc.ask(run, q(), live())).text).not.toContain("ghp_");
  });

  test("secret values are redacted in the event log and in the failure message", async () => {
    const { svc, store, channel } = setup({ env: { GITHUB_TOKEN: "ghp_abcdef123456" } });
    const t = await store.createTask("p");
    const run = await svc.runFor(t.id, [], "dev");
    channel.on("stage", "a", "token ghp_abcdef123456",
      { fail: "error", message: "auth failed for ghp_abcdef123456" }, { fail: "error", message: "auth failed for ghp_abcdef123456" });
    await svc.ask(run, q(), live());
    const err = await svc.ask(run, q(), live()).catch((e) => e);
    expect(err.message).toContain("auth failed for ***");
    expect(JSON.stringify(await store.listEvents(t.id, 0))).not.toContain("ghp_abcdef123456");
  });
});
