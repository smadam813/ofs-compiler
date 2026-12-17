import { createHash, randomBytes } from "node:crypto";
import { FACTORY_NAME_VARIABLE, redactor } from "@ofsc/shared";
import type { ComposeTarget, TurnEvent } from "@ofsc/shared";
import type { AgentChannel, TurnOutcome, TurnPurpose } from "./agents/channel.js";
import { EVENT_TEXT_LIMIT, RESULT_TEXT_LIMIT, SetupError, TURN_EVENT_LIMIT } from "./agents/channel.js";
import type { Limits } from "./config.js";
import type { FactoryModel } from "./model.js";
import { scopeKey } from "./records.js";
import type { Run } from "./records.js";
import { SandboxError, sandboxName } from "./sandbox/driver.js";
import type { SandboxDriver } from "./sandbox/driver.js";
import type { SecretProvider } from "./secrets.js";
import type { Store } from "./store/store.js";

/** The task becomes failed. */
export class TurnFailed extends Error { constructor(message: string) { super(message); this.name = "TurnFailed"; } }
/** The task becomes blocked. */
export class TurnBlocked extends Error { constructor(message: string) { super(message); this.name = "TurnBlocked"; } }
export class TurnCancelled extends Error { constructor(message = "turn cancelled") { super(message); this.name = "TurnCancelled"; } }

export interface Question<T> {
  purpose: TurnPurpose;
  stage: string;
  prompt: string;
  schema?: Record<string, unknown>;
  /** Returns the value taken from a structured answer, or null when the answer is not acceptable. */
  check?: (structured: unknown) => T | null;
}

export interface RunServiceDeps {
  store: Store;
  driver: SandboxDriver;
  channel: AgentChannel;
  secrets: SecretProvider;
  model: FactoryModel;
  target: Pick<ComposeTarget, "controlUrl">;
  limits: Limits;
}

const ATTEMPTS = 2;

const capResult = (text: string): string => text.length <= RESULT_TEXT_LIMIT ? text
  : `${text.slice(0, RESULT_TEXT_LIMIT)}\n\n[The answer was cut here: it was ${text.length} characters long and the limit is ${RESULT_TEXT_LIMIT}.]`;

/** What a run's sandbox and volume are labelled with: a hash of its token, which no other run has, in this database or another. */
const ownerOf = (run: Run): string => createHash("sha256").update(run.token).digest("hex");

interface Failure { kind: string; message: string; sessionId: string | null }

/** One variable the control service places in a run's sandbox; `secret` marks a value that must not be reported. */
interface SandboxVariable { name: string; value: string | undefined; secret: boolean }

export class RunService {
  constructor(private readonly deps: RunServiceDeps) {}

  runFor(taskId: number, scope: string[], worker: string): Promise<Run> {
    return this.deps.store.getOrCreateRun(taskId, scopeKey(scope), worker, () => randomBytes(32).toString("hex"));
  }

  /**
   * Adds a note to the run's inbox. A note equal to the last one waiting is not added again: a pass that was interrupted
   * after its note and before the cursor moved is repeated, and must not say the same thing twice.
   */
  async note(run: Run, text: string): Promise<void> {
    const current = (await this.deps.store.getRun(run.id)) ?? run;
    if (current.inbox.at(-1) === text) return;
    await this.deps.store.updateRun(run.id, { inbox: [...current.inbox, text] });
  }

  /** The returned text has the run's secret values redacted; a string inside `value` does not, so redact one before storing it. */
  async ask<T = undefined>(run: Run, q: Question<T>, signal: AbortSignal): Promise<{ text: string; value: T }> {
    const { store, driver, channel, limits, model } = this.deps;
    if (q.schema && !q.check) throw new Error(`question ${q.purpose}/${q.stage} has a schema but no check`);
    const redact = this.redactorFor(run);
    const failed = (message: string): TurnFailed => new TurnFailed(redact(message));
    const blocked = (message: string): TurnBlocked => new TurnBlocked(redact(message));
    let last: Failure = { kind: "error", message: "no attempt was made", sessionId: null };

    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      if (signal.aborted) throw new TurnCancelled();
      const current = (await store.getRun(run.id)) ?? run;
      const log = this.eventLog(current, redact);
      await log.append("turn.started", { runId: current.id, worker: current.worker, purpose: q.purpose, stage: q.stage, attempt });

      const finish = async (data: Record<string, unknown>): Promise<void> => {
        const message = typeof data["message"] === "string" ? { message: redact(data["message"]) } : {};
        await log.append("turn.finished", { runId: current.id, ...data, ...message });
        await log.flush();
      };

      // 1. a running, ready sandbox
      try {
        const worker = model.factory.workers[current.worker];
        const runner = worker && model.factory.runners[worker.runner];
        if (!worker || !runner) throw failed(`worker ${current.worker} has no known runner`);
        await driver.ensure({ name: sandboxName(current.taskId, current.id), owner: ownerOf(current), runner, env: this.sandboxEnv(current) });
        await channel.waitReady(current, limits.readyTimeoutMs, signal);
      } catch (e) {
        if (signal.aborted) { await finish({ ok: false, kind: "cancelled", message: "cancelled" }); throw new TurnCancelled(); }
        // Not retried: a connect timeout would only wait as long again, and a set-up failure would be reported again.
        if (e instanceof SetupError) {
          const message = `setup step ${e.step} failed: ${e.message}`;
          await finish({ ok: false, kind: "setup", message });
          throw failed(`${run.worker} failed at stage ${q.stage}: ${message}`);
        }
        if (e instanceof TurnFailed) { await finish({ ok: false, kind: "error", message: e.message }); throw e; }
        const message = e instanceof Error ? e.message : String(e);
        if (e instanceof SandboxError) {
          const full = `could not start the sandbox: ${message}`;
          await finish({ ok: false, kind: "error", message: full });
          throw failed(`${run.worker} failed at stage ${q.stage}: ${full}`);
        }
        await finish({ ok: false, kind: "error", message });
        // Not the original error: its message, and a cause printed with it, could hold a secret.
        throw new Error(redact(message));
      }
      if (signal.aborted) { await finish({ ok: false, kind: "cancelled", message: "cancelled" }); throw new TurnCancelled(); }

      // 2. one turn, with a time limit
      const sent = current.inbox.length;
      const prompt = [...current.inbox, q.prompt].join("\n\n");
      const own = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; own.abort(); }, limits.turnTimeoutMs);
      const onCallerAbort = (): void => own.abort();
      signal.addEventListener("abort", onCallerAbort, { once: true });
      let outcome: TurnOutcome;
      try {
        outcome = await channel.turn(
          current,
          { purpose: q.purpose, stage: q.stage, prompt, sessionId: current.sessionId, schema: q.schema ?? null, maxTurns: limits.harnessTurns },
          (e) => log.event(e),
          own.signal,
        );
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", onCallerAbort);
      }
      if (!outcome.ok && outcome.sessionId) await store.updateRun(current.id, { sessionId: outcome.sessionId });

      if (signal.aborted) { await finish({ ok: false, kind: "cancelled", message: "cancelled" }); throw new TurnCancelled(); }
      if (timedOut) {
        const message = `a turn of ${current.worker} at stage ${q.stage} passed the time limit of ${Math.round(limits.turnTimeoutMs / 60_000)} minutes (OFS_TURN_TIMEOUT_MINUTES)`;
        await finish({ ok: false, kind: "timeout", message });
        throw blocked(message);
      }

      if (outcome.ok) {
        let value: T = undefined as T;
        let acceptable = true;
        if (q.schema && q.check) {
          let checked: T | null;
          try { checked = q.check(outcome.structured); } catch { checked = null; }
          if (checked === null) acceptable = false; else value = checked;
        }
        if (acceptable) {
          await this.settleInbox(current.id, sent, outcome.sessionId);
          await finish({ ok: true });
          return { text: capResult(redact(outcome.text)), value };
        }
        // The session now holds the notes and the question, so the retry asks again without the notes.
        await this.settleInbox(current.id, sent, outcome.sessionId);
        last = { kind: "error", message: "no valid structured answer", sessionId: outcome.sessionId };
        await finish({ ok: false, kind: "error", message: last.message });
        continue;
      }

      await finish({ ok: false, kind: outcome.kind, message: outcome.message });
      // A cancel the caller asked for was handled above; one nobody asked for is an ordinary failed attempt.
      if (outcome.kind === "max_turns") {
        throw blocked(`${current.worker} used all ${limits.harnessTurns} harness turns at stage ${q.stage} (OFS_MAX_HARNESS_TURNS)`);
      }
      if (outcome.kind === "timeout") {
        throw blocked(`a turn of ${current.worker} at stage ${q.stage} timed out: ${outcome.message}`);
      }
      last = { kind: outcome.kind, message: outcome.message, sessionId: outcome.sessionId };
    }
    throw failed(`${run.worker} failed at stage ${q.stage}: ${last.message}`);
  }

  /** Replaces the values of this run's secrets in a text the run's model wrote, before the text is stored or reported. */
  redactorFor(run: Run): (text: string) => string {
    return redactor(this.sandboxEnv(run), this.secretNames(run));
  }

  sandboxEnv(run: Run): Record<string, string> {
    const env: Record<string, string> = {};
    for (const v of this.sandboxVariables(run)) if (v.value !== undefined) env[v.name] = v.value;
    return env;
  }

  /** The names of the variables in this run's sandbox that hold a secret and have a value, each once. */
  secretNames(run: Run): string[] {
    return [...new Set(this.sandboxVariables(run).filter((v) => v.secret && v.value !== undefined).map((v) => v.name))];
  }

  /** In the order they are written: the worker's secrets, then GITHUB_TOKEN, then the fixed keys, which no secret can overwrite. */
  private sandboxVariables(run: Run): SandboxVariable[] {
    const { secrets, model, target } = this.deps;
    const worker = model.factory.workers[run.worker];
    const auth = worker?.harness.auth;
    return [
      ...(worker?.secrets ?? []).map((name) => ({ name, value: secrets.get(name), secret: true })),
      { name: "GITHUB_TOKEN", value: secrets.get("GITHUB_TOKEN"), secret: true },
      { name: "OFS_CONTROL_URL", value: target.controlUrl, secret: false },
      { name: "OFS_RUN_TOKEN", value: run.token, secret: true },
      { name: FACTORY_NAME_VARIABLE, value: model.factory.name, secret: false },
      { name: "OFS_MODEL_BASE_URL", value: secrets.get("OFS_MODEL_BASE_URL"), secret: false },
      { name: "OFS_MODEL_API_KEY", value: auth?.source === "secret" ? secrets.get(auth.secretName) : secrets.get("OFS_MODEL_API_KEY"), secret: true },
    ];
  }

  async stopAll(taskId: number): Promise<void> {
    for (const r of await this.deps.store.listRuns(taskId)) await this.deps.driver.stop(sandboxName(taskId, r.id));
  }

  async destroyAll(taskId: number): Promise<void> {
    for (const r of await this.deps.store.listRuns(taskId)) await this.deps.driver.destroy(sandboxName(taskId, r.id));
  }

  /** Sandboxes first, then volumes. */
  async deleteAll(taskId: number): Promise<void> {
    await this.destroyAll(taskId);
    for (const r of await this.deps.store.listRuns(taskId)) await this.deps.driver.deleteVolume(sandboxName(taskId, r.id));
  }

  /** Stores the session id and drops the notes that were sent, keeping any that arrived during the turn. */
  private async settleInbox(runId: number, sent: number, sessionId: string): Promise<void> {
    const fresh = await this.deps.store.getRun(runId);
    await this.deps.store.updateRun(runId, { sessionId, inbox: fresh ? fresh.inbox.slice(sent) : [] });
  }

  /**
   * Appends events in order; stream events are queued so the log keeps the order they arrived in. One log serves one turn,
   * and logs at most TURN_EVENT_LIMIT stream events of it.
   */
  private eventLog(run: Run, redact: (text: string) => string): { append(type: string, data: Record<string, unknown>): Promise<void>; event(e: TurnEvent): void; flush(): Promise<void> } {
    let chain: Promise<unknown> = Promise.resolve();
    let firstError: unknown;
    let streamed = 0;
    const append = (type: string, data: Record<string, unknown>): Promise<void> => {
      chain = chain.then(async () => {
        try { await this.deps.store.appendEvent(run.taskId, type, data); } catch (e) { firstError ??= e; }
      });
      return chain as Promise<void>;
    };
    return {
      append,
      event: (e) => {
        streamed++;
        if (streamed <= TURN_EVENT_LIMIT) {
          void append("turn.event", { runId: run.id, kind: e.kind, text: redact(e.text).slice(0, EVENT_TEXT_LIMIT) });
        } else if (streamed === TURN_EVENT_LIMIT + 1) {
          void append("turn.event", { runId: run.id, kind: "info", text: `more than ${TURN_EVENT_LIMIT} events in this turn; the rest were dropped` });
        }
      },
      flush: async () => { await chain; if (firstError !== undefined) { const e = firstError; firstError = undefined; throw e; } },
    };
  }
}
