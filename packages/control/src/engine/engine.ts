import { driverOf, scopeAt } from "../model.js";
import { routedNote } from "../prompts.js";
import { scopeKey } from "../records.js";
import type { Gate, Run, Task, TaskEvent, TaskSource, TaskStatus, Visit } from "../records.js";
import { ObservedStore } from "../store/observed.js";
import { walk } from "./walker.js";
import type { WalkerDeps } from "./walker.js";

export class EngineError extends Error {
  constructor(readonly code: "not_found" | "conflict" | "invalid", message: string) {
    super(message);
    this.name = "EngineError";
  }
}

/** A task as a human sees it. Runs carry no token and no inbox. */
export interface TaskDetail {
  task: Task;
  gate: Gate | null;
  runs: Pick<Run, "id" | "scopeKey" | "worker" | "sessionId">[];
  visits: Visit[];
}

/** The one walk in flight. `settled` resolves once the engine has finished with the walk's end. */
interface Walking { taskId: number; abort: AbortController; returned: Promise<void>; settled: Promise<void> }

const RESTARTED = "the control service restarted";
const STOPPED = "the walk stopped without finishing the task";

const isBlank = (text: string): boolean => text.trim() === "";
const isOver = (task: Task): boolean => task.status === "done" || task.status === "cancelled";
const list = (items: readonly string[]): string => items.join(", ");

function checkPrompt(prompt: string): void {
  if (isBlank(prompt)) throw new EngineError("invalid", "A task needs a prompt with some text in it; this one is empty.");
}

function sourceOf(task: Task): TaskSource {
  if (!task.source) throw new EngineError("conflict", `Task ${task.id} was not created for a pull request.`);
  return task.source;
}

/**
 * Queues tasks, walks one at a time and carries out the human's commands. Commands and decisions to start the next
 * task run one after another on an internal chain; a walk runs outside it, so commands are served while a task runs.
 */
export class Engine {
  private readonly deps: WalkerDeps;
  private readonly store: ObservedStore;
  private chain: Promise<unknown> = Promise.resolve();
  private walking: Walking | null = null;

  constructor(deps: WalkerDeps) {
    this.store = deps.store instanceof ObservedStore ? deps.store : new ObservedStore(deps.store);
    this.deps = { ...deps, store: this.store };
  }

  onEvent(listener: (e: TaskEvent) => void): () => void {
    return this.store.onEvent(listener);
  }

  /** Call once at start-up: tasks left running were interrupted by the restart; queued ones start through the queue. */
  recover(): Promise<void> {
    return this.command(async () => {
      for (const t of await this.store.listTasks()) {
        if (t.status !== "running") continue;
        await this.setStatus(t.id, "interrupted", RESTARTED);
        await this.deps.runs.stopAll(t.id);
      }
    });
  }

  submit(prompt: string): Promise<Task> {
    return this.command(async () => {
      checkPrompt(prompt);
      const task = await this.store.createTask(prompt);
      await this.store.appendEvent(task.id, "task.submitted", { prompt });
      return task;
    });
  }

  /** Creates a task for feedback on a pull request. With a text in `blocked` it starts as blocked for that reason, and only a retry lets it run. */
  submitFor(t: { prompt: string; stage: string; source: TaskSource; blocked: string | null }): Promise<Task> {
    return this.command(async () => {
      checkPrompt(t.prompt);
      const stages = Object.keys(this.deps.model.root.stages);
      if (!stages.includes(t.stage)) {
        throw new EngineError("invalid", `A task cannot start at "${t.stage}": the top-level blueprint has no such stage. Its stages: ${list(stages)}.`);
      }
      const held = t.blocked === null ? {} : { status: "blocked" as const, reason: t.blocked };
      const task = await this.store.createTask(t.prompt, { stage: t.stage, source: t.source, ...held });
      await this.store.appendEvent(task.id, "task.submitted", { prompt: t.prompt });
      if (t.blocked !== null) await this.store.appendEvent(task.id, "task.status", held);
      return task;
    });
  }

  /**
   * Brings a task that has not started up to date, and writes nothing if it is. False, and no change, when the task has
   * started or has ended.
   */
  replacePending(id: number, prompt: string, items: string[]): Promise<boolean> {
    return this.command(async () => {
      checkPrompt(prompt);
      const task = await this.find(id);
      const source = sourceOf(task);
      if (!(await this.isPending(task))) return false;
      if (task.prompt === prompt && source.items.join() === items.join()) return true;
      await this.store.updateTask(id, { prompt, source: { ...source, items } });
      return true;
    });
  }

  /** Cancels and releases a task that has not started. False, and no change, when the task has started or has ended. */
  releasePending(id: number): Promise<boolean> {
    return this.command(async () => {
      const task = await this.find(id);
      const source = { ...sourceOf(task), released: true };
      if (!(await this.isPending(task))) return false;
      await this.stop(id, { source });
      return true;
    });
  }

  /** Marks the task as released and cancels it if it is unfinished. A task that finishes meanwhile is only marked. */
  release(id: number): Promise<void> {
    return this.command(async () => {
      const task = await this.find(id);
      const source = { ...sourceOf(task), released: true };
      if (!isOver(task) && (await this.stop(id, { source })).status === "cancelled") return;
      await this.store.updateTask(id, { source });
    });
  }

  /** Records that the stop or finish of the task's pass queued at `queuedAt` was dealt with. */
  setReported(id: number, queuedAt: string): Promise<void> {
    return this.command(async () => {
      const source = sourceOf(await this.find(id));
      await this.store.updateTask(id, { source: { ...source, reported: queuedAt } });
    });
  }

  list(): Promise<Task[]> {
    return this.store.listTasks();
  }

  async detail(id: number): Promise<TaskDetail> {
    const task = await this.find(id);
    const runs = (await this.store.listRuns(id)).map((r) => ({ id: r.id, scopeKey: r.scopeKey, worker: r.worker, sessionId: r.sessionId }));
    return { task, gate: await this.store.openGate(id), runs, visits: await this.store.listVisits(id) };
  }

  answer(id: number, text: string): Promise<Task> {
    return this.command(async () => {
      const task = await this.find(id);
      const gate = task.status === "waiting" ? await this.store.openGate(id) : null;
      if (!gate) {
        throw new EngineError("conflict", `Task ${id} is ${task.status} and has no open gate, so there is nothing to answer. An answer is accepted only while a task is waiting at a gate.`);
      }
      if (isBlank(text)) throw new EngineError("invalid", `The answer to task ${id}'s gate "${gate.name}" is empty; give it some text.`);
      await this.store.updateGate(gate.id, { answers: [...gate.answers, text] });
      await this.store.appendEvent(id, "gate.answered", { gateId: gate.id });
      return this.requeue(task);
    });
  }

  route(id: number, stage: string): Promise<Task> {
    return this.command(async () => {
      const task = await this.find(id);
      const routable: TaskStatus[] = ["blocked", "failed", "interrupted", "waiting"];
      if (!routable.includes(task.status)) {
        throw new EngineError("conflict", `Task ${id} is ${task.status}, so it cannot be routed. Route is accepted for a task that is ${list(routable)}.`);
      }
      const cursor = task.cursor;
      if (cursor === null) throw new EngineError("conflict", `Task ${id} is ${task.status} and never reached a stage, so it cannot be routed. Retry it instead.`);
      const { model, runs } = this.deps;
      const stages = Object.keys(scopeAt(model, cursor.scope).stages);
      if (!stages.includes(stage)) {
        const where = cursor.scope.length ? `the scope ${scopeKey(cursor.scope)}` : "the top-level blueprint";
        throw new EngineError("invalid", `Task ${id} is in ${where}, which has no stage "${stage}". The stages of this scope: ${list(stages)}.`);
      }

      const gate = await this.store.openGate(id);
      if (gate) {
        await this.store.updateGate(gate.id, { status: "closed" });
        await this.store.appendEvent(id, "gate.closed", { gateId: gate.id });
      }
      // The visit being left is closed. With an output and no edge it would read to the walker as a pass interrupted before the
      // cursor moved; with neither it would be reused, brief included, on the next entry to the stage.
      const key = scopeKey(cursor.scope);
      const left = (await this.store.listVisits(id)).filter((v) => v.scopeKey === key && v.stage === cursor.stage).at(-1);
      if (left && left.edge === null) await this.store.updateVisit(left.id, { edge: "routed" });

      const d = driverOf(model, cursor.scope);
      await runs.note(await runs.runFor(id, d.scope, d.worker), routedNote(stage));
      await this.store.updateTask(id, { cursor: { scope: cursor.scope, stage, phase: "enter", gate: 0 } });
      return this.requeue(task);
    });
  }

  retry(id: number): Promise<Task> {
    return this.command(async () => {
      const task = await this.find(id);
      const retryable: TaskStatus[] = ["failed", "interrupted", "blocked"];
      if (!retryable.includes(task.status)) {
        throw new EngineError("conflict", `Task ${id} is ${task.status}, so it cannot be retried. Retry is accepted for a task that is ${list(retryable)}.`);
      }
      return this.requeue(task);
    });
  }

  cancel(id: number): Promise<Task> {
    return this.command(async () => {
      const task = await this.find(id);
      if (isOver(task)) {
        throw new EngineError("conflict", `Task ${id} is ${task.status}, so it cannot be cancelled. Cancel is accepted for a task that is not done or cancelled.`);
      }
      const stopped = await this.stop(id);
      if (stopped.status === "done") throw new EngineError("conflict", `Task ${id} finished while it was being cancelled, so it stays done.`);
      return stopped;
    });
  }

  remove(id: number): Promise<void> {
    return this.command(async () => {
      const task = await this.find(id);
      if (!["done", "cancelled", "failed"].includes(task.status)) {
        throw new EngineError("conflict", `Task ${id} is ${task.status}, so it cannot be removed. Remove is accepted for a task that is done, cancelled or failed.`);
      }
      await this.deps.runs.deleteAll(id);
      await this.store.deleteTask(id);
    });
  }

  /** Resolves when no walk is in flight and no task is queued. */
  async idle(): Promise<void> {
    for (;;) {
      await this.chain;
      const w = this.walking;
      if (w) { await w.settled; continue; }
      if ((await this.store.nextQueued()) === null) return;
      // Normally the queue has already been pumped; this also surfaces a pump that keeps failing.
      await this.serial(() => this.startNext());
    }
  }

  // --- internals ---

  /** Runs fn on the chain, then starts the next task if the slot is free. A failure to start does not fail the command. */
  private async command<T>(fn: () => Promise<T>): Promise<T> {
    const result = await this.serial(fn);
    this.pump();
    return result;
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.chain.then(fn);
    this.chain = result.catch(() => undefined);
    return result;
  }

  private pump(): void {
    // idle() retries and reports a start that fails.
    this.serial(() => this.startNext()).catch(() => undefined);
  }

  /** On the chain: if no walk is in flight, the oldest queued task becomes running and is walked. */
  private async startNext(): Promise<void> {
    if (this.walking) return;
    // A task left running with no walk in flight (a start that was half written) has no one else to settle it.
    for (const t of await this.store.listTasks()) if (t.status === "running") await this.interruptIfRunning(t.id);
    const next = await this.store.nextQueued();
    if (!next) return;
    await this.setStatus(next.id, "running", null);

    const abort = new AbortController();
    const outcome = walk(this.deps, next.id, abort.signal).then(() => null, (e: unknown) => e);
    const returned = outcome.then(() => undefined);
    const w: Walking = { taskId: next.id, abort, returned, settled: Promise.resolve() };
    w.settled = outcome.then((error) => this.serial(() => this.walkEnded(w, error))).catch(() => undefined);
    this.walking = w;
  }

  /**
   * On the chain: frees the slot, fails the task if its walk threw, interrupts it if the walk returned with the task still
   * running and the engine did not abort it, and starts the next task.
   */
  private async walkEnded(w: Walking, error: unknown): Promise<void> {
    if (this.walking === w) this.walking = null;
    if (error !== null) await this.failInternal(w.taskId, error);
    else if (!w.abort.signal.aborted) await this.interruptIfRunning(w.taskId);
    await this.startNext();
  }

  private async interruptIfRunning(id: number): Promise<void> {
    const task = await this.store.getTask(id);
    if (!task || task.status !== "running") return;
    await this.setStatus(id, "interrupted", STOPPED);
    await this.deps.runs.stopAll(id);
  }

  /** A walk that threw is a store failure or a bug: the task is failed, never left running with no walk. */
  private async failInternal(id: number, error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    try {
      const task = await this.store.getTask(id);
      // A status the walker or a human already wrote stands; only a task left running has no one else to settle it.
      if (task && task.status === "running") await this.setStatus(id, "failed", `internal error: ${message}`);
    } catch { /* the store is failing too; the task stays as it is */ }
    try { await this.deps.runs.stopAll(id); } catch { /* best effort */ }
  }

  private async find(id: number): Promise<Task> {
    const task = await this.store.getTask(id);
    if (!task) throw new EngineError("not_found", `There is no task ${id}.`);
    return task;
  }

  /** On the chain: whether the task is unfinished and no worker was given its prompt. */
  private async isPending(task: Task): Promise<boolean> {
    if (isOver(task) || task.status === "running" || task.cursor !== null) return false;
    // The driver's run is created, and given the prompt, before the first cursor is stored.
    return (await this.store.listRuns(task.id)).length === 0;
  }

  /**
   * On the chain, for an unfinished task: ends its walk if it has one, cancels it and removes its sandboxes. `extra` is
   * written together with the status. The walk may finish the task while it is being stopped; a finished task stays as it is.
   */
  private async stop(id: number, extra: Partial<Pick<Task, "source">> = {}): Promise<Task> {
    // The walk must have returned before the status is written, so no in-flight pass can overwrite it.
    const w = this.walking;
    if (w && w.taskId === id) {
      w.abort.abort();
      await w.returned;
      this.walking = null;
      const after = await this.find(id);
      if (after.status === "done") return after;
    }
    const cancelled = await this.setStatus(id, "cancelled", null, extra);
    await this.deps.runs.destroyAll(id);
    return cancelled;
  }

  /** The new stamp is always later than the task's last one, whatever the clock says. */
  private async requeue(task: Task): Promise<Task> {
    const queuedAt = new Date(Math.max(Date.now(), Date.parse(task.queuedAt) + 1)).toISOString();
    return this.setStatus(task.id, "queued", null, { queuedAt });
  }

  private async setStatus(id: number, status: TaskStatus, reason: string | null, extra: Partial<Pick<Task, "queuedAt" | "source">> = {}): Promise<Task> {
    const task = await this.store.updateTask(id, { ...extra, status, reason });
    await this.store.appendEvent(id, "task.status", { status, ...(reason !== null ? { reason } : {}) });
    return task;
  }
}
