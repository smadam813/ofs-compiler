export type TaskStatus =
  | "queued"
  | "running"
  | "waiting"
  | "blocked"
  | "failed"
  | "interrupted"
  | "done"
  | "cancelled";

export type Phase = "enter" | "gates" | "awaiting" | "transition";

/** scope: wrapper stage names from the root. stage is "start" only with phase "transition". gate: index into the stage's gates. */
export interface Cursor {
  scope: string[];
  stage: string;
  phase: Phase;
  gate: number;
}

/** The pull request feedback a task was created for. */
export interface TaskSource {
  automation: string;
  /** "owner/name" */
  repository: string;
  pullRequest: number;
  /** Ids of the items the task includes. */
  items: string[];
  /** The pull request was taken back or closed: the task no longer counts. */
  released: boolean;
  /** queuedAt of the last stop or finish that was dealt with. */
  reported: string | null;
}

export interface Task {
  id: number;
  prompt: string;
  status: TaskStatus;
  cursor: Cursor | null;
  reason: string | null;
  result: string | null;
  /** Where the task enters the root scope; null means the blueprint's start. */
  stage: string | null;
  source: TaskSource | null;
  createdAt: string;
  /** Rises every time the task is queued again, so it also tells one stop of the task from the next. */
  queuedAt: string;
}

export interface Run {
  id: number;
  taskId: number;
  scopeKey: string;
  worker: string;
  token: string;
  sessionId: string | null;
  inbox: string[];
}

export interface Visit {
  id: number;
  taskId: number;
  scopeKey: string;
  stage: string;
  n: number;
  brief: string | null;
  output: string | null;
  edge: string | null;
}

export interface Gate {
  id: number;
  taskId: number;
  visitId: number;
  stage: string;
  name: string;
  question: string;
  context: string;
  answers: string[];
  /** How many of `answers` the driver has judged. */
  judged: number;
  /** Whether `gate.opened` was recorded for this gate. */
  announced: boolean;
  status: "open" | "closed";
}

export interface TaskEvent {
  taskId: number;
  seq: number;
  at: string;
  type: string;
  data: Record<string, unknown>;
}

export const scopeKey = (scope: string[]): string => scope.join("/");
