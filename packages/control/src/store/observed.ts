import type { Gate, Run, Task, TaskEvent, Visit } from "../records.js";
import type { Store } from "./store.js";

/**
 * A Store that tells listeners about every event appended through it. Build one and give it to both RunService and
 * Engine, so events appended by either reach the listeners.
 */
export class ObservedStore implements Store {
  private readonly listeners = new Set<(e: TaskEvent) => void>();

  constructor(private readonly inner: Store) {}

  /** Returns a function that removes the listener. */
  onEvent(listener: (e: TaskEvent) => void): () => void {
    const own = (e: TaskEvent): void => listener(e);
    this.listeners.add(own);
    return () => { this.listeners.delete(own); };
  }

  /** Listeners hear the event after the append succeeds, in the order they were added; one that throws is ignored. */
  async appendEvent(taskId: number, type: string, data: Record<string, unknown>): Promise<TaskEvent> {
    const event = await this.inner.appendEvent(taskId, type, data);
    for (const listener of [...this.listeners]) {
      try { listener(structuredClone(event)); } catch { /* a listener's failure is its own */ }
    }
    return event;
  }

  createTask(prompt: string, extra?: Parameters<Store["createTask"]>[1]): Promise<Task> { return this.inner.createTask(prompt, extra); }
  getTask(id: number): Promise<Task | null> { return this.inner.getTask(id); }
  listTasks(): Promise<Task[]> { return this.inner.listTasks(); }
  updateTask(id: number, patch: Parameters<Store["updateTask"]>[1]): Promise<Task> { return this.inner.updateTask(id, patch); }
  nextQueued(): Promise<Task | null> { return this.inner.nextQueued(); }
  deleteTask(id: number): Promise<void> { return this.inner.deleteTask(id); }
  getOrCreateRun(taskId: number, scopeKey: string, worker: string, newToken: () => string): Promise<Run> {
    return this.inner.getOrCreateRun(taskId, scopeKey, worker, newToken);
  }
  getRun(id: number): Promise<Run | null> { return this.inner.getRun(id); }
  runByToken(token: string): Promise<Run | null> { return this.inner.runByToken(token); }
  listRuns(taskId: number): Promise<Run[]> { return this.inner.listRuns(taskId); }
  updateRun(id: number, patch: Parameters<Store["updateRun"]>[1]): Promise<Run> { return this.inner.updateRun(id, patch); }
  createVisit(taskId: number, scopeKey: string, stage: string): Promise<Visit> { return this.inner.createVisit(taskId, scopeKey, stage); }
  updateVisit(id: number, patch: Parameters<Store["updateVisit"]>[1]): Promise<Visit> { return this.inner.updateVisit(id, patch); }
  listVisits(taskId: number): Promise<Visit[]> { return this.inner.listVisits(taskId); }
  createGate(g: Parameters<Store["createGate"]>[0]): Promise<Gate> { return this.inner.createGate(g); }
  updateGate(id: number, patch: Parameters<Store["updateGate"]>[1]): Promise<Gate> { return this.inner.updateGate(id, patch); }
  openGate(taskId: number): Promise<Gate | null> { return this.inner.openGate(taskId); }
  listEvents(taskId: number, afterSeq: number): Promise<TaskEvent[]> { return this.inner.listEvents(taskId, afterSeq); }
  close(): Promise<void> { return this.inner.close(); }
}
