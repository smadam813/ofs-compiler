// A rehearsal of this repository's own blueprint (factory/), in one process: the real engine, hub, API and ofs-ctl,
// real AgentClients over real WebSockets. Only the sandbox (an AgentClient in this process), the harness (scripted
// answers) and GitHub (no pull requests, because this factory's automation looks for feedback) are fake.
import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { ComposeTarget, InitMessage, ResolvedFactory, TurnEvent } from "@ofsc/shared";
import { AgentClient } from "../../agent/src/client.js";
import type { Harness, HarnessResult, HarnessTurn } from "../../agent/src/harness/harness.js";
import { SetupFailure } from "../../agent/src/setup.js";
import { check } from "../../compiler/src/compile.js";
import { ctl } from "../src/ctl.js";
import { start } from "../src/main.js";
import type { Started } from "../src/main.js";
import { GATE_ANSWER_SCHEMA, GATE_WHEN_SCHEMA } from "../src/prompts.js";
import type { SandboxDriver, SandboxSpec } from "../src/sandbox/driver.js";
import { MemoryStore } from "../src/store/memory.js";
import type { Store } from "../src/store/store.js";
import { FakePullRequests } from "./fakes.js";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const TIMEOUT = 20_000;

// --- the scripted harness: its script and counters live outside any client, so they survive a sandbox restart ---

interface TurnSeen { worker: string; n: number; prompt: string; sessionId: string | null; schema: Record<string, unknown> | null; text: string }

/** Routing answers the test scripted, per worker, in the order they will be asked. */
const routes = new Map<string, string[]>();
/** Gate-when and gate-answer replies per worker; when none is scripted the gate applies and is satisfied. */
const gateWhens = new Map<string, { applies: boolean; reason: string }[]>();
const gateAnswers = new Map<string, { satisfied: boolean; followUp: string }[]>();
const turnsSeen: TurnSeen[] = [];
/** Questions the script had no answer for. Each fails the test in afterEach, whatever the runtime made of it. */
const unscripted: string[] = [];
/** Per worker, how many of its next turns fail with kind "error". */
const turnFailures = new Map<string, number>();
/** Per worker, set-up failures its next prepares throw, in order. */
const prepareFailures = new Map<string, SetupFailure[]>();
/** Per worker, a hold on its next turn: the turn signals `reached` and waits for `release` or its own abort. */
const turnHolds = new Map<string, { reached: () => void; released: Promise<void> }>();

/** Holds the worker's next turn. The held turn is not counted among turnsSeen until it is released. */
function holdTurn(worker: string): { reached: Promise<void>; release: () => void } {
  let reached!: () => void;
  let release!: () => void;
  const atTurn = new Promise<void>((r) => { reached = r; });
  turnHolds.set(worker, { reached, released: new Promise<void>((r) => { release = r; }) });
  return { reached: atTurn, release };
}

const sameShape = (a: Record<string, unknown>, b: Record<string, unknown>): boolean => JSON.stringify(a) === JSON.stringify(b);

function scriptedHarness(worker: string): Harness {
  return {
    async runTurn(turn: HarnessTurn, onEvent: (e: TurnEvent) => void): Promise<HarnessResult> {
      const sessionId = `session-${worker}`;
      const hold = turnHolds.get(worker);
      if (hold) {
        turnHolds.delete(worker);
        hold.reached();
        const aborted = new Promise<"aborted">((r) => turn.signal.addEventListener("abort", () => r("aborted"), { once: true }));
        if ((await Promise.race([hold.released, aborted])) === "aborted") {
          return { ok: false, sessionId, kind: "cancelled", message: "the scripted turn was cancelled" };
        }
      }
      const failures = turnFailures.get(worker) ?? 0;
      if (failures > 0) {
        turnFailures.set(worker, failures - 1);
        return { ok: false, sessionId, kind: "error", message: `scripted failure of ${worker}` };
      }
      const n = turnsSeen.filter((t) => t.worker === worker).length + 1;
      let text = `${worker} turn ${n}`;
      let structured: unknown = null;
      const schema = turn.schema;
      if (schema) {
        const target = (schema["properties"] as { target?: { enum?: string[] } } | undefined)?.target;
        if (target?.enum) {
          const next = routes.get(worker)?.shift();
          if (next === undefined) {
            const problem = `${worker} was asked to route with no target scripted (choices: ${target.enum.join(", ")})`;
            unscripted.push(problem);
            throw new Error(problem);
          }
          structured = { target: next, reason: `scripted for ${worker}` };
        } else if (sameShape(schema, GATE_WHEN_SCHEMA)) {
          structured = gateWhens.get(worker)?.shift() ?? { applies: true, reason: "scripted: the gate applies" };
        } else if (sameShape(schema, GATE_ANSWER_SCHEMA)) {
          structured = gateAnswers.get(worker)?.shift() ?? { satisfied: true, followUp: "" };
        } else {
          const problem = `${worker} was given a schema the script does not know: ${JSON.stringify(schema)}`;
          unscripted.push(problem);
          throw new Error(problem);
        }
        text = JSON.stringify(structured);
      }
      turnsSeen.push({ worker, n, prompt: turn.prompt, sessionId: turn.sessionId, schema, text });
      onEvent({ kind: "text", text });
      return { ok: true, sessionId, text, structured };
    },
  };
}

// --- the in-process sandbox driver ---

/** Each sandbox is an AgentClient in this process, connected to the hub's real port. */
class InProcessDriver implements SandboxDriver {
  readonly calls: { op: "ensure" | "stop" | "destroy" | "deleteVolume"; name: string }[] = [];
  /** Every client start, by sandbox name. */
  readonly starts: string[] = [];
  /** Every prepare the clients made: which sandbox, for which worker. */
  readonly prepares: { name: string; worker: string }[] = [];
  private readonly clients = new Map<string, AgentClient>();

  constructor(private readonly agentUrl: () => string) {}

  get running(): string[] { return [...this.clients.keys()]; }

  async ensure(spec: SandboxSpec): Promise<void> {
    this.calls.push({ op: "ensure", name: spec.name });
    if (this.clients.has(spec.name)) return;
    const token = spec.env["OFS_RUN_TOKEN"];
    if (!token) throw new Error(`sandbox ${spec.name} has no OFS_RUN_TOKEN`);
    const client = new AgentClient({
      url: this.agentUrl(),
      token,
      retryMs: 20,
      prepare: async (init: InitMessage) => {
        this.prepares.push({ name: spec.name, worker: init.worker });
        const failure = prepareFailures.get(init.worker)?.shift();
        if (failure) throw failure;
        return scriptedHarness(init.worker);
      },
    });
    this.clients.set(spec.name, client);
    this.starts.push(spec.name);
    client.start();
  }
  async stop(name: string): Promise<void> {
    this.calls.push({ op: "stop", name });
    await this.forget(name);
  }
  async destroy(name: string): Promise<void> {
    this.calls.push({ op: "destroy", name });
    await this.forget(name);
  }
  async deleteVolume(name: string): Promise<void> {
    this.calls.push({ op: "deleteVolume", name });
  }
  async stopAll(): Promise<void> {
    for (const name of this.running) await this.forget(name);
  }
  private async forget(name: string): Promise<void> {
    const client = this.clients.get(name);
    if (!client) return;
    this.clients.delete(name);
    await client.stop();
  }
}

// --- the emitted folder and the service ---

function emitFactory(): { dir: string; resolved: ResolvedFactory } {
  const root = join(REPO, "factory");
  const { diagnostics, resolved } = check(root);
  if (!resolved) throw new Error(`the factory does not resolve: ${JSON.stringify(diagnostics)}`);
  const dir = mkdtempSync(join(tmpdir(), "ofs-rehearsal-"));
  writeFileSync(join(dir, "factory.resolved.json"), JSON.stringify(resolved));
  const target: ComposeTarget = {
    target: "compose", project: "ofs-rehearsal", network: "ofs-rehearsal", controlUrl: "ws://control:7879",
    runnerImages: Object.fromEntries(Object.keys(resolved.runners).map((r) => [r, `ofs-rehearsal-${r}`])),
  };
  writeFileSync(join(dir, "compose.target.json"), JSON.stringify(target));
  // The skills, where the emitter would put them: each worker's own first, then the factory's shared ones.
  for (const w of Object.values(resolved.workers)) {
    for (const s of w.skills) {
      const own = join(root, "workers", w.name, "skills", s.name);
      const shared = join(root, "skills", s.name);
      cpSync(existsSync(own) ? own : shared, join(dir, s.path), { recursive: true });
    }
  }
  return { dir, resolved };
}

function envFor(dir: string, resolved: ResolvedFactory): Record<string, string> {
  const env: Record<string, string> = {
    OFS_FACTORY_DIR: dir, OFS_DATABASE_URL: "postgres://unused", OFS_MODEL_BASE_URL: "http://model.invalid",
    OFS_MODEL_API_KEY: "dummy-key", GITHUB_TOKEN: "dummy-token", OFS_API_PORT: "0", OFS_AGENT_PORT: "0",
  };
  for (const w of Object.values(resolved.workers)) {
    for (const s of w.secrets) env[s] = `dummy-${s}`;
    if (w.harness.auth.source === "secret") env[w.harness.auth.secretName] = "dummy-secret";
  }
  return env;
}

/**
 * The store as one control-service process sees it. Once severed, every call but close stays pending for ever, as calls
 * from a process that died would: the in-process engine of a "dead" service can then write nothing more.
 */
function severable(inner: Store): { store: Store; sever(): void } {
  let severed = false;
  const store = new Proxy(inner, {
    get(target, prop, receiver) {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (typeof value !== "function" || prop === "close") return typeof value === "function" ? value.bind(target) : value;
      return (...args: unknown[]) => (severed ? new Promise(() => {}) : (value as (...a: unknown[]) => unknown).apply(target, args));
    },
  });
  return { store, sever: () => { severed = true; } };
}

let dir = "";
let env: Record<string, string> = {};
let memory: MemoryStore;
let process1: ReturnType<typeof severable>;
let started: Started;
let driver: InProcessDriver;

beforeEach(async () => {
  routes.clear();
  gateWhens.clear();
  gateAnswers.clear();
  turnsSeen.length = 0;
  unscripted.length = 0;
  turnFailures.clear();
  prepareFailures.clear();
  turnHolds.clear();
  const emitted = emitFactory();
  dir = emitted.dir;
  env = envFor(dir, emitted.resolved);
  driver = new InProcessDriver(() => `ws://127.0.0.1:${started.agentPort}`);
  memory = new MemoryStore();
  process1 = severable(memory);
  started = await start(env, { store: process1.store, driver, pullRequests: new FakePullRequests() });
}, TIMEOUT);

afterEach(async () => {
  await driver.stopAll();
  await started.stop();
  rmSync(dir, { recursive: true, force: true });
  expect(unscripted).toEqual([]);
}, TIMEOUT);

// --- driving it through ofs-ctl ---

async function run(...argv: string[]): Promise<string> {
  let out = "";
  let err = "";
  const code = await ctl(argv, { out: (s) => { out += s; }, err: (s) => { err += s; } }, `http://127.0.0.1:${started.apiPort}`);
  if (code !== 0) throw new Error(`ofs-ctl ${argv.join(" ")} exited ${code}: ${err}`);
  return out;
}

/** Waits until the engine has no walk in flight and nothing queued, then checks where the task came to rest. */
async function settled(id: number, status: string): Promise<void> {
  await started.engine.idle();
  const { task } = await started.engine.detail(id);
  expect(`${task.status}${task.reason ? ` (${task.reason})` : ""}`).toBe(status);
}

const script = (worker: string, ...targets: string[]): void => { routes.set(worker, [...(routes.get(worker) ?? []), ...targets]); };

const visitCounts = async (id: number): Promise<Record<string, number>> => {
  const counts: Record<string, number> = {};
  for (const v of (await started.engine.detail(id)).visits) counts[v.stage] = (counts[v.stage] ?? 0) + 1;
  return counts;
};

const runWorkers = async (id: number): Promise<string[]> => (await started.engine.detail(id)).runs.map((r) => r.worker);

/** Every client start was prepared exactly once, by the worker its run belongs to. */
async function expectOnePreparePerStart(id: number): Promise<void> {
  const workerOf = new Map((await started.engine.detail(id)).runs.map((r) => [`t${id}-r${r.id}`, r.worker]));
  const byName = (list: string[]) => list.reduce<Record<string, number>>((acc, n) => ({ ...acc, [n]: (acc[n] ?? 0) + 1 }), {});
  expect(byName(driver.prepares.map((p) => p.name))).toEqual(byName(driver.starts));
  for (const p of driver.prepares) expect(p.worker).toBe(workerOf.get(p.name));
}

// --- the rehearsals ---

test("a task goes from submit to done through pick, the sign-off gate, implement, review and handoff", async () => {
  expect(await run("submit", "Improve one thing.")).toBe("Task 1 queued.\n");
  await settled(1, "waiting");
  const waiting = await run("status", "1");
  expect(waiting).toContain("Task 1: waiting");
  expect(waiting).toContain('Open gate "improvement_signoff": Review the chosen improvement and say whether to go ahead.');
  expect(waiting).toContain("foreman turn 1");   // the gate's context is pick's output

  script("foreman", "implement", "handoff");
  expect(await run("answer", "1", "approved")).toBe("Task 1 is queued.\n");
  await settled(1, "done");

  const detail = await started.engine.detail(1);
  const handoff = turnsSeen.filter((t) => t.worker === "foreman").at(-1)!;
  expect(handoff.prompt).toContain("Open a pull request from the reviewed branch");
  expect(detail.task.result).toBe(handoff.text);
  expect(await run("status", "1")).toContain(`Result:\n${handoff.text}\n`);
  expect(await visitCounts(1)).toEqual({ pick: 1, implement: 1, review: 1, handoff: 1 });
  expect(await runWorkers(1)).toEqual(["foreman", "engineer", "reviewer"]);
  await expectOnePreparePerStart(1);
  // The foreman's sandbox was started twice: before the gate and after the answer.
  expect(driver.prepares.map((p) => p.worker)).toEqual(["foreman", "foreman", "engineer", "reviewer"]);
  expect(driver.running).toEqual([]);
}, TIMEOUT);

test("a review that requests changes sends the task back to implement with the same engineer session", async () => {
  await run("submit", "Improve one thing.");
  await settled(1, "waiting");
  script("foreman", "implement", "implement", "handoff");
  await run("answer", "1", "approved");
  await settled(1, "done");

  expect(await visitCounts(1)).toEqual({ pick: 1, implement: 2, review: 2, handoff: 1 });
  const engineer = turnsSeen.filter((t) => t.worker === "engineer");
  expect(engineer.map((t) => t.sessionId)).toEqual([null, "session-engineer"]);
  expect(engineer.every((t) => t.prompt.includes("Make the change described in the brief"))).toBe(true);
  const detail = await started.engine.detail(1);
  expect(detail.runs.filter((r) => r.worker === "engineer")).toEqual([expect.objectContaining({ sessionId: "session-engineer" })]);
  expect(detail.visits.filter((v) => v.stage === "review").map((v) => v.edge)).toEqual(["implement", "handoff"]);
  await expectOnePreparePerStart(1);
}, TIMEOUT);

test("asking for another improvement at the gate visits pick twice and opens the gate twice", async () => {
  await run("submit", "Improve one thing.");
  await settled(1, "waiting");
  script("foreman", "pick");
  await run("answer", "1", "another");
  await settled(1, "waiting");
  expect(await run("status", "1")).toContain('Open gate "improvement_signoff"');

  script("foreman", "implement", "handoff");
  await run("answer", "1", "approved");
  await settled(1, "done");

  expect(await visitCounts(1)).toEqual({ pick: 2, implement: 1, review: 1, handoff: 1 });
  const events = await (await fetch(`http://127.0.0.1:${started.apiPort}/tasks/1/events?after=0`)).text();
  const types = events.trim().split("\n").map((l) => (JSON.parse(l) as { type: string }).type);
  expect(types.filter((t) => t === "gate.opened")).toHaveLength(2);
  expect(types.filter((t) => t === "gate.closed")).toHaveLength(2);
  expect((await started.engine.detail(1)).visits.filter((v) => v.stage === "pick").map((v) => v.edge)).toEqual(["pick", "implement"]);
  await expectOnePreparePerStart(1);
}, TIMEOUT);

test("rejecting at the gate ends the task with no engineer run", async () => {
  await run("submit", "Improve one thing.");
  await settled(1, "waiting");
  script("foreman", "end");
  await run("answer", "1", "rejected");
  await settled(1, "done");

  expect(await visitCounts(1)).toEqual({ pick: 1 });
  expect(await runWorkers(1)).toEqual(["foreman"]);
  expect(turnsSeen.map((t) => t.worker)).toEqual(["foreman", "foreman", "foreman"]);   // pick, gate answer, routing
  expect((await started.engine.detail(1)).task.result).toBe("foreman turn 1");
  await expectOnePreparePerStart(1);
}, TIMEOUT);

test("while the task waits at the gate no agent is connected, and answering starts the foreman's agent again", async () => {
  await run("submit", "Improve one thing.");
  await settled(1, "waiting");
  const [foreman] = (await started.engine.detail(1)).runs;
  const name = `t1-r${foreman!.id}`;
  expect(driver.running).toEqual([]);
  expect(driver.calls.filter((c) => c.name === name).map((c) => c.op)).toEqual(["ensure", "stop"]);
  expect(driver.starts).toEqual([name]);

  script("foreman", "end");
  await run("answer", "1", "rejected");
  await settled(1, "done");

  expect(driver.starts).toEqual([name, name]);
  expect(driver.prepares).toEqual([{ name, worker: "foreman" }, { name, worker: "foreman" }]);
  // The foreman's conversation carries on in the same session across the restart.
  const answerTurn = turnsSeen.find((t) => t.schema !== null)!;
  expect(answerTurn.sessionId).toBe("session-foreman");
  expect(answerTurn.prompt).toContain("The human answered:\n\nrejected");
}, TIMEOUT);

test("ctl logs prints the stage, gate and transition events in order", async () => {
  await run("submit", "Improve one thing.");
  await settled(1, "waiting");
  script("foreman", "implement", "handoff");
  await run("answer", "1", "approved");
  await settled(1, "done");

  const out = await run("logs", "1");
  const wanted = /^\S+ (stage\.\S+|gate\.\S+|transition)\s+(.*)$/;
  const lines = out.split("\n").flatMap((l) => {
    const m = wanted.exec(l);
    return m ? [`${m[1]} ${m[2]}`] : [];
  });
  const gateId = lines.find((l) => l.startsWith("gate.answered"))?.split(" ")[1];
  expect(gateId).toMatch(/^\d+$/);
  expect(lines).toEqual([
    "transition start -> pick",
    "stage.entered pick 1",
    "stage.finished pick 1",
    "gate.opened improvement_signoff",
    `gate.answered ${gateId}`,
    `gate.closed ${gateId}`,
    "transition pick -> implement",
    "stage.entered implement 1",
    "stage.finished implement 1",
    "transition implement -> review",
    "stage.entered review 1",
    "stage.finished review 1",
    "transition review -> handoff",
    "stage.entered handoff 1",
    "stage.finished handoff 1",
    "transition handoff -> end",
  ]);
  expect(out.trimEnd().split("\n").at(-1)).toMatch(/task\.status\s+done$/);
}, TIMEOUT);

// --- failure paths ---

test("a prepare that fails fails the task naming the step, and retry once it is fixed finishes the task", async () => {
  prepareFailures.set("foreman", [new SetupFailure("clone", "cloning smadam813/ofs-compiler failed: scripted")]);
  await run("submit", "Improve one thing.");
  await settled(1, "failed (foreman failed at stage pick: setup step clone failed: cloning smadam813/ofs-compiler failed: scripted)");
  expect(driver.running).toEqual([]);
  expect(turnsSeen).toEqual([]);

  expect(await run("retry", "1")).toBe("Task 1 is queued.\n");
  await settled(1, "waiting");
  script("foreman", "implement", "handoff");
  await run("answer", "1", "approved");
  await settled(1, "done");
  expect(await visitCounts(1)).toEqual({ pick: 1, implement: 1, review: 1, handoff: 1 });
  await expectOnePreparePerStart(1);
}, TIMEOUT);

test("a control service that stops mid-turn and starts again on the same store leaves the task interrupted, and retry continues the same visit", async () => {
  const held = holdTurn("foreman");
  await run("submit", "Improve one thing.");
  await held.reached;
  // The first service dies: it writes nothing more, and its ports close.
  process1.sever();
  await started.stop();
  started = await start(env, { store: memory, driver, pullRequests: new FakePullRequests() });
  await settled(1, "interrupted (the control service restarted)");
  expect(driver.running).toEqual([]);

  await run("retry", "1");
  await settled(1, "waiting");
  expect(await visitCounts(1)).toEqual({ pick: 1 });
  const events = (await memory.listEvents(1, 0)).filter((e) => e.type === "stage.entered");
  expect(events).toHaveLength(1);
  expect(turnsSeen.map((t) => t.worker)).toEqual(["foreman"]);
  held.release();
}, TIMEOUT);

test("cancel during a turn leaves the task cancelled and no sandbox running", async () => {
  await run("submit", "Improve one thing.");
  await settled(1, "waiting");
  const held = holdTurn("engineer");
  script("foreman", "implement");
  await run("answer", "1", "approved");
  await held.reached;
  expect(driver.running.length).toBeGreaterThan(0);

  expect(await run("cancel", "1")).toBe("Task 1 is cancelled.\n");
  await settled(1, "cancelled");
  expect(driver.running).toEqual([]);
  expect(turnsSeen.filter((t) => t.worker === "engineer")).toEqual([]);
  held.release();
}, TIMEOUT);

test("routing back to pick after implement failed briefs the engineer afresh on the next entry to implement", async () => {
  await run("submit", "Improve one thing.");
  await settled(1, "waiting");
  turnFailures.set("engineer", 2);
  script("foreman", "implement");
  await run("answer", "1", "approved");
  await settled(1, "failed (engineer failed at stage implement: scripted failure of engineer)");

  expect(await run("route", "1", "pick")).toBe("Task 1 is queued.\n");
  await settled(1, "waiting");
  script("foreman", "implement", "handoff");
  await run("answer", "1", "approved");
  await settled(1, "done");

  const implement = (await started.engine.detail(1)).visits.filter((v) => v.stage === "implement");
  expect(implement.map((v) => v.n)).toEqual([1, 2]);
  expect(implement[0]).toMatchObject({ output: null, edge: "routed" });
  expect(implement[1]!.brief).not.toBeNull();
  expect(implement[1]!.brief).not.toBe(implement[0]!.brief);
  const engineer = turnsSeen.filter((t) => t.worker === "engineer");
  expect(engineer).toHaveLength(1);
  expect(engineer[0]!.prompt).toContain(`Your brief:\n\n${implement[1]!.brief!}\n`);
  expect(engineer[0]!.prompt).not.toContain(`Your brief:\n\n${implement[0]!.brief!}\n`);
  expect(await visitCounts(1)).toEqual({ pick: 2, implement: 2, review: 1, handoff: 1 });
}, TIMEOUT);
