import type { ResolvedEdge, ResolvedFactory, ResolvedLeafStage, ResolvedScope, ResolvedWorker } from "@ofsc/shared";

const workerOf = (name: string, role: ResolvedWorker["role"]): ResolvedWorker => ({
  name, role, prompt: `You are ${name}.`,
  harness: { type: "claude-code", model: "m", auth: { source: "environment" }, extensions: {} },
  runner: "r", secrets: [], mcpServers: {}, networkPolicy: null, hooks: [], requiredRepos: [], skills: [],
});

/** A resolved factory for tests: the foreman first, then the named workers; model "m", runner "r", no secrets. */
export function factoryOf(blueprint: ResolvedScope | null, workers: string[] = []): ResolvedFactory {
  const all: Record<string, ResolvedWorker> = { foreman: workerOf("foreman", "foreman") };
  for (const w of workers) if (!all[w]) all[w] = workerOf(w, "custom");
  return {
    resolvedModelVersion: 1, specVersion: "0.2.0", name: "test-factory",
    repositories: [], foreman: "foreman", workers: all,
    runners: { r: { name: "r", os: "linux", image: "img", setupCommands: [], computerUse: false } },
    blueprint, automations: {}, secretNames: [], cloudProviders: null,
    declared: { automations: [], webhooks: [], scorers: [], benchmarks: [], integrations: [] },
    warnings: [],
  };
}

/** A leaf stage. A string `to` is one unconditional edge to that stage. */
export function leaf(name: string, worker: string, to: ResolvedEdge[] | string, extra: Partial<ResolvedLeafStage> = {}): ResolvedLeafStage {
  return {
    kind: "leaf", name, worker, gates: [],
    to: typeof to === "string" ? [{ stage: to }] : to,
    inputs: `inputs of ${name}`, outputs: `outputs of ${name}`, prompt: `Do the ${name} work.`,
    ...extra,
  };
}

import type { TurnEvent } from "@ofsc/shared";
import { SetupError } from "../src/agents/channel.js";
import type { AgentChannel, TurnOutcome, TurnPurpose, TurnRequest } from "../src/agents/channel.js";
import type { Run } from "../src/records.js";

export interface ScriptedCall {
  runId: number; worker: string; purpose: TurnPurpose; stage: string; prompt: string;
  sessionId: string | null; schema: Record<string, unknown> | null;
}
type Reply = unknown;

/**
 * A channel that answers from a script. Queued replies for a purpose and stage are consumed in order, then the defaults apply.
 * A reply is a string (text), a plain object (structured answer), { fail: kind, message? } (a failed outcome),
 * or a function (call) => reply | Promise<reply>.
 */
export class ScriptedChannel implements AgentChannel {
  calls: ScriptedCall[] = [];
  private queues = new Map<string, Reply[]>();
  private readyFailures = new Map<string, SetupError[]>();
  private readyHolds = new Map<string, { started: () => void; released: Promise<void> }[]>();
  /** When set, an aborted turn settles as cancelled only after the promise this returns resolves. */
  onCancel: (() => Promise<void>) | null = null;

  on(purpose: TurnPurpose, stage: string, ...replies: Reply[]): this {
    const key = `${purpose}\u0000${stage}`;
    this.queues.set(key, [...(this.queues.get(key) ?? []), ...replies]);
    return this;
  }

  failReady(worker: string, error: SetupError): this {
    this.readyFailures.set(worker, [...(this.readyFailures.get(worker) ?? []), error]);
    return this;
  }

  /** The next waitReady for this worker signals `begun` and stays pending until `release` is called or its signal aborts. */
  holdReady(worker: string): { begun: Promise<void>; release: () => void } {
    let started!: () => void;
    let release!: () => void;
    const begun = new Promise<void>((r) => { started = r; });
    const released = new Promise<void>((r) => { release = r; });
    this.readyHolds.set(worker, [...(this.readyHolds.get(worker) ?? []), { started, released }]);
    return { begun, release };
  }

  async waitReady(run: Run, _timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new Error("aborted");
    const hold = this.readyHolds.get(run.worker)?.shift();
    if (hold) {
      hold.started();
      await new Promise<void>((resolve, reject) => {
        void hold.released.then(resolve);
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    }
    const q = this.readyFailures.get(run.worker);
    const err = q?.shift();
    if (err) throw err;
  }

  async turn(run: Run, req: TurnRequest, onEvent: (e: TurnEvent) => void, signal: AbortSignal): Promise<TurnOutcome> {
    const call: ScriptedCall = {
      runId: run.id, worker: run.worker, purpose: req.purpose, stage: req.stage,
      prompt: req.prompt, sessionId: req.sessionId, schema: req.schema,
    };
    this.calls.push(call);
    const queued = this.queues.get(`${req.purpose}\u0000${req.stage}`)?.shift();
    let reply: Reply = queued !== undefined ? queued : this.defaultFor(req);
    const sessionId = `s-${run.id}`;

    const settle = async (): Promise<TurnOutcome> => {
      if (typeof reply === "function") reply = await (reply as (c: ScriptedCall) => unknown)(call);
      if (signal.aborted) return { ok: false, sessionId: null, kind: "cancelled", message: "cancelled" };
      if (typeof reply === "string") {
        onEvent({ kind: "text", text: reply });
        return { ok: true, sessionId, text: reply, structured: null };
      }
      const obj = reply as Record<string, unknown>;
      if ("fail" in obj && typeof obj.fail === "string") {
        return {
          ok: false, sessionId, kind: obj.fail as Extract<TurnOutcome, { ok: false }>["kind"],
          message: typeof obj.message === "string" ? obj.message : obj.fail,
        };
      }
      return { ok: true, sessionId, text: "", structured: obj };
    };

    if (signal.aborted) return { ok: false, sessionId: null, kind: "cancelled", message: "cancelled" };
    const aborted = new Promise<TurnOutcome>((resolve) => {
      signal.addEventListener("abort", () => {
        const cancelled: TurnOutcome = { ok: false, sessionId: null, kind: "cancelled", message: "cancelled" };
        if (this.onCancel) void this.onCancel().then(() => resolve(cancelled)); else resolve(cancelled);
      }, { once: true });
    });
    return Promise.race([settle(), aborted]);
  }

  private defaultFor(req: TurnRequest): Reply {
    switch (req.purpose) {
      case "stage": return `output of ${req.stage}`;
      case "brief": return `brief for ${req.stage}`;
      case "scope_report": return `report of ${req.stage}`;
      case "gate_when": return { applies: true, reason: "r" };
      case "gate_answer": return { satisfied: true, followUp: "" };
      case "transition": throw new Error(`unscripted transition turn for stage ${req.stage}`);
    }
  }
}

import type { PrComment, PullRequest, PullRequestSource } from "../src/feedback/source.js";

/** When the comment with this id was written: a higher id is later. */
export const at = (id: number): string => new Date(id * 1000).toISOString();
export const by = (author: string | null, id: number, body = `text ${id}`, seen = false): PrComment => ({ id, author, body, url: `https://x/${id}`, createdAt: at(id), seen });
export const pull = (over: Partial<PullRequest> = {}): PullRequest => ({
  repository: "o/n", number: 7, title: "T", url: "https://x/pr", branch: "b", headCommit: "c", base: "main",
  labels: ["factory"], reviews: [], threads: [], comments: [], ...over,
});

/**
 * Pull requests kept in memory, as GitHub shows them to the account "me". What is posted becomes a comment by that
 * account, so a comment of the factory that cannot be told from a person's shows up as new feedback.
 */
export class FakePullRequests implements PullRequestSource {
  posted: { repository: string; pullRequest: number; body: string }[] = [];
  reads: { repository: string; labels: string[] }[] = [];
  /** Repositories whose list rejects, each with its error. */
  failing = new Map<string, Error>();
  failViewer: Error | null = null;
  failComment: Error | null = null;
  /** Runs when a list has been read and before it is returned, so that what happens here is missing from it. */
  afterRead: (() => Promise<void>) | null = null;
  private nextId = 1000;

  constructor(public pulls: PullRequest[] = []) {}

  async viewer(): Promise<string> {
    if (this.failViewer) throw this.failViewer;
    return "me";
  }

  async list(repository: string, labels: string[]): Promise<PullRequest[]> {
    this.reads.push({ repository, labels });
    const failure = this.failing.get(repository);
    if (failure) throw failure;
    const found = structuredClone(this.pulls.filter((p) => p.repository === repository && p.labels.some((l) => labels.includes(l))));
    await this.afterRead?.();
    return found;
  }

  async comment(repository: string, pullRequest: number, body: string): Promise<void> {
    if (this.failComment) throw this.failComment;
    this.posted.push({ repository, pullRequest, body });
    this.pulls.find((p) => p.repository === repository && p.number === pullRequest)?.comments.push(by("me", this.nextId++, body));
  }
}
