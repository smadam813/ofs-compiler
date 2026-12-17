import type { Gate, Run, Task, TaskEvent, Visit } from "../records.js";
import type { Store } from "./store.js";

const copy = <T>(value: T): T => structuredClone(value);

/** Applies only the keys the patch actually carries, so an explicit null is kept and undefined is ignored. */
function apply<T extends object>(target: T, patch: Partial<T>): void {
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) (target as Record<string, unknown>)[key] = copy(value);
  }
}

function must<T>(found: T | undefined, what: string, id: number): T {
  if (found === undefined) throw new Error(`${what} ${id} does not exist`);
  return found;
}

/** In-memory Store. Every method returns copies, so callers cannot change stored state by mutating a result. */
export class MemoryStore implements Store {
  private nextId = 1;
  private tasks = new Map<number, Task>();
  private runs = new Map<number, Run>();
  private visits = new Map<number, Visit>();
  private gates = new Map<number, Gate>();
  private events = new Map<number, TaskEvent[]>();

  async createTask(prompt: string, extra: Partial<Pick<Task, "stage" | "source" | "status" | "reason">> = {}): Promise<Task> {
    const now = new Date().toISOString();
    const task: Task = {
      id: this.nextId++,
      prompt,
      status: "queued",
      cursor: null,
      reason: null,
      result: null,
      stage: null,
      source: null,
      createdAt: now,
      queuedAt: now,
    };
    apply(task, extra);
    this.tasks.set(task.id, task);
    return copy(task);
  }

  async getTask(id: number): Promise<Task | null> {
    const t = this.tasks.get(id);
    return t ? copy(t) : null;
  }

  async listTasks(): Promise<Task[]> {
    return [...this.tasks.values()].sort((a, b) => a.id - b.id).map(copy);
  }

  async updateTask(
    id: number,
    patch: Partial<Pick<Task, "prompt" | "status" | "cursor" | "reason" | "result" | "source" | "queuedAt">>,
  ): Promise<Task> {
    const t = must(this.tasks.get(id), "task", id);
    apply(t, patch);
    return copy(t);
  }

  async nextQueued(): Promise<Task | null> {
    let best: Task | null = null;
    for (const t of this.tasks.values()) {
      if (t.status !== "queued") continue;
      if (best === null || t.queuedAt < best.queuedAt || (t.queuedAt === best.queuedAt && t.id < best.id)) best = t;
    }
    return best ? copy(best) : null;
  }

  async deleteTask(id: number): Promise<void> {
    this.tasks.delete(id);
    for (const map of [this.runs, this.visits, this.gates] as Map<number, { taskId: number }>[]) {
      for (const [key, row] of map) if (row.taskId === id) map.delete(key);
    }
    this.events.delete(id);
  }

  async getOrCreateRun(taskId: number, scopeKey: string, worker: string, newToken: () => string): Promise<Run> {
    for (const r of this.runs.values()) {
      if (r.taskId === taskId && r.scopeKey === scopeKey && r.worker === worker) return copy(r);
    }
    must(this.tasks.get(taskId), "task", taskId);
    const run: Run = { id: this.nextId++, taskId, scopeKey, worker, token: newToken(), sessionId: null, inbox: [] };
    this.runs.set(run.id, run);
    return copy(run);
  }

  async getRun(id: number): Promise<Run | null> {
    const r = this.runs.get(id);
    return r ? copy(r) : null;
  }

  async runByToken(token: string): Promise<Run | null> {
    for (const r of this.runs.values()) if (r.token === token) return copy(r);
    return null;
  }

  async listRuns(taskId: number): Promise<Run[]> {
    return [...this.runs.values()].filter((r) => r.taskId === taskId).sort((a, b) => a.id - b.id).map(copy);
  }

  async updateRun(id: number, patch: Partial<Pick<Run, "sessionId" | "inbox">>): Promise<Run> {
    const r = must(this.runs.get(id), "run", id);
    apply(r, patch);
    return copy(r);
  }

  async createVisit(taskId: number, scopeKey: string, stage: string): Promise<Visit> {
    must(this.tasks.get(taskId), "task", taskId);
    let earlier = 0;
    for (const v of this.visits.values()) {
      if (v.taskId === taskId && v.scopeKey === scopeKey && v.stage === stage) earlier++;
    }
    const visit: Visit = {
      id: this.nextId++,
      taskId,
      scopeKey,
      stage,
      n: earlier + 1,
      brief: null,
      output: null,
      edge: null,
    };
    this.visits.set(visit.id, visit);
    return copy(visit);
  }

  async updateVisit(id: number, patch: Partial<Pick<Visit, "brief" | "output" | "edge">>): Promise<Visit> {
    const v = must(this.visits.get(id), "visit", id);
    apply(v, patch);
    return copy(v);
  }

  async listVisits(taskId: number): Promise<Visit[]> {
    return [...this.visits.values()].filter((v) => v.taskId === taskId).sort((a, b) => a.id - b.id).map(copy);
  }

  async createGate(g: Pick<Gate, "taskId" | "visitId" | "stage" | "name" | "question" | "context">): Promise<Gate> {
    must(this.tasks.get(g.taskId), "task", g.taskId);
    const gate: Gate = {
      id: this.nextId++,
      taskId: g.taskId,
      visitId: g.visitId,
      stage: g.stage,
      name: g.name,
      question: g.question,
      context: g.context,
      answers: [],
      judged: 0,
      announced: false,
      status: "open",
    };
    this.gates.set(gate.id, gate);
    return copy(gate);
  }

  async updateGate(id: number, patch: Partial<Pick<Gate, "question" | "answers" | "judged" | "announced" | "status">>): Promise<Gate> {
    const g = must(this.gates.get(id), "gate", id);
    apply(g, patch);
    return copy(g);
  }

  async openGate(taskId: number): Promise<Gate | null> {
    let found: Gate | null = null;
    for (const g of this.gates.values()) {
      if (g.taskId === taskId && g.status === "open" && (found === null || g.id > found.id)) found = g;
    }
    return found ? copy(found) : null;
  }

  async appendEvent(taskId: number, type: string, data: Record<string, unknown>): Promise<TaskEvent> {
    must(this.tasks.get(taskId), "task", taskId);
    const list = this.events.get(taskId) ?? [];
    const event: TaskEvent = { taskId, seq: list.length + 1, at: new Date().toISOString(), type, data: copy(data) };
    list.push(event);
    this.events.set(taskId, list);
    return copy(event);
  }

  async listEvents(taskId: number, afterSeq: number): Promise<TaskEvent[]> {
    return (this.events.get(taskId) ?? []).filter((e) => e.seq > afterSeq).map(copy);
  }

  async close(): Promise<void> {}
}
