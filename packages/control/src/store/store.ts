import type { Gate, Run, Task, TaskEvent, Visit } from "../records.js";

export interface Store {
  /** Queued, at the blueprint's start and with no source, unless `extra` says otherwise. */
  createTask(prompt: string, extra?: Partial<Pick<Task, "stage" | "source" | "status" | "reason">>): Promise<Task>;
  getTask(id: number): Promise<Task | null>;
  /** By id ascending. */
  listTasks(): Promise<Task[]>;
  updateTask(
    id: number,
    patch: Partial<Pick<Task, "prompt" | "status" | "cursor" | "reason" | "result" | "source" | "queuedAt">>,
  ): Promise<Task>;
  /** The queued task with the oldest queuedAt, then the lowest id. */
  nextQueued(): Promise<Task | null>;
  /** Also removes the task's runs, visits, gates and events. An unknown id is not an error. */
  deleteTask(id: number): Promise<void>;
  getOrCreateRun(taskId: number, scopeKey: string, worker: string, newToken: () => string): Promise<Run>;
  getRun(id: number): Promise<Run | null>;
  runByToken(token: string): Promise<Run | null>;
  listRuns(taskId: number): Promise<Run[]>;
  updateRun(id: number, patch: Partial<Pick<Run, "sessionId" | "inbox">>): Promise<Run>;
  /** n counts earlier visits with the same task, scope key and stage, plus one. */
  createVisit(taskId: number, scopeKey: string, stage: string): Promise<Visit>;
  updateVisit(id: number, patch: Partial<Pick<Visit, "brief" | "output" | "edge">>): Promise<Visit>;
  /** By id ascending. */
  listVisits(taskId: number): Promise<Visit[]>;
  /** The gate starts open with no answers. */
  createGate(g: Pick<Gate, "taskId" | "visitId" | "stage" | "name" | "question" | "context">): Promise<Gate>;
  updateGate(id: number, patch: Partial<Pick<Gate, "question" | "answers" | "judged" | "announced" | "status">>): Promise<Gate>;
  openGate(taskId: number): Promise<Gate | null>;
  /** seq rises from 1 per task. */
  appendEvent(taskId: number, type: string, data: Record<string, unknown>): Promise<TaskEvent>;
  listEvents(taskId: number, afterSeq: number): Promise<TaskEvent[]>;
  close(): Promise<void>;
}
