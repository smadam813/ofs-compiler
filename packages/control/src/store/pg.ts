import pg from "pg";
import type { Cursor, Gate, Run, Task, TaskEvent, TaskSource, Visit } from "../records.js";
import type { Store } from "./store.js";

/** Ordered. Never edit an entry that has shipped; append a new one. */
const MIGRATIONS: string[] = [
  `
  create table tasks (
    id integer generated always as identity primary key,
    prompt text not null,
    status text not null,
    cursor jsonb,
    reason text,
    result text,
    created_at timestamptz not null,
    queued_at timestamptz not null
  );
  create index tasks_queue on tasks (status, queued_at, id);

  create table runs (
    id integer generated always as identity primary key,
    task_id integer not null references tasks(id) on delete cascade,
    scope_key text not null,
    worker text not null,
    token text not null unique,
    session_id text,
    inbox jsonb not null default '[]',
    unique (task_id, scope_key, worker)
  );

  create table visits (
    id integer generated always as identity primary key,
    task_id integer not null references tasks(id) on delete cascade,
    scope_key text not null,
    stage text not null,
    n integer not null,
    brief text,
    output text,
    edge text,
    unique (task_id, scope_key, stage, n)
  );

  create table gates (
    id integer generated always as identity primary key,
    task_id integer not null references tasks(id) on delete cascade,
    visit_id integer not null,
    stage text not null,
    name text not null,
    question text not null,
    context text not null,
    answers jsonb not null default '[]',
    status text not null default 'open'
  );
  create index gates_open on gates (task_id, status, id);

  create table events (
    task_id integer not null references tasks(id) on delete cascade,
    seq integer not null,
    at timestamptz not null,
    type text not null,
    data jsonb not null,
    primary key (task_id, seq)
  );
  `,
  `
  alter table gates add column judged integer not null default 0;
  `,
  `
  alter table gates add column announced boolean not null default false;
  `,
  `
  alter table tasks add column stage text;
  alter table tasks add column source jsonb;
  `,
];

/** Arbitrary constant: serialises migrate() across processes. */
const MIGRATION_LOCK = 7_878_001;

export interface PgConnectOptions {
  /** Put every connection of this store's pool in this schema, creating it if needed. */
  schema?: string;
  /** Drop the schema (cascade) when the store is closed. Meant for tests. */
  dropSchemaOnClose?: boolean;
}

type Row = Record<string, unknown>;
type Column = readonly [key: string, column: string, json: boolean];

const iso = (v: unknown): string => (v as Date).toISOString();

const taskOf = (r: Row): Task => ({
  id: r.id as number,
  prompt: r.prompt as string,
  status: r.status as Task["status"],
  cursor: (r.cursor as Cursor | null) ?? null,
  reason: (r.reason as string | null) ?? null,
  result: (r.result as string | null) ?? null,
  stage: (r.stage as string | null) ?? null,
  source: (r.source as TaskSource | null) ?? null,
  createdAt: iso(r.created_at),
  queuedAt: iso(r.queued_at),
});

const runOf = (r: Row): Run => ({
  id: r.id as number,
  taskId: r.task_id as number,
  scopeKey: r.scope_key as string,
  worker: r.worker as string,
  token: r.token as string,
  sessionId: (r.session_id as string | null) ?? null,
  inbox: r.inbox as string[],
});

const visitOf = (r: Row): Visit => ({
  id: r.id as number,
  taskId: r.task_id as number,
  scopeKey: r.scope_key as string,
  stage: r.stage as string,
  n: r.n as number,
  brief: (r.brief as string | null) ?? null,
  output: (r.output as string | null) ?? null,
  edge: (r.edge as string | null) ?? null,
});

const gateOf = (r: Row): Gate => ({
  id: r.id as number,
  taskId: r.task_id as number,
  visitId: r.visit_id as number,
  stage: r.stage as string,
  name: r.name as string,
  question: r.question as string,
  context: r.context as string,
  answers: r.answers as string[],
  judged: r.judged as number,
  announced: r.announced as boolean,
  status: r.status as Gate["status"],
});

const eventOf = (r: Row): TaskEvent => ({
  taskId: r.task_id as number,
  seq: r.seq as number,
  at: iso(r.at),
  type: r.type as string,
  data: r.data as Record<string, unknown>,
});

const TASK_COLUMNS: Column[] = [
  ["prompt", "prompt", false],
  ["status", "status", false],
  ["cursor", "cursor", true],
  ["reason", "reason", false],
  ["result", "result", false],
  ["source", "source", true],
  ["queuedAt", "queued_at", false],
];
const RUN_COLUMNS: Column[] = [
  ["sessionId", "session_id", false],
  ["inbox", "inbox", true],
];
const VISIT_COLUMNS: Column[] = [
  ["brief", "brief", false],
  ["output", "output", false],
  ["edge", "edge", false],
];
const GATE_COLUMNS: Column[] = [
  ["question", "question", false],
  ["answers", "answers", true],
  ["judged", "judged", false],
  ["announced", "announced", false],
  ["status", "status", false],
];

/** A JSON value goes in as text for a jsonb column. An explicit null stays SQL null. */
const param = (value: unknown, json: boolean): unknown =>
  value === null ? null : json ? JSON.stringify(value) : value;

export class PgStore implements Store {
  private constructor(
    private readonly pool: pg.Pool,
    private readonly dropSchema: { url: string; schema: string } | null,
  ) {
    // An idle connection that Postgres drops is reported here; without a listener Node would throw and end the process.
    // The pool replaces the connection on its next use.
    pool.on("error", (e) => { process.stderr.write(`postgres: an idle connection failed: ${e.message}\n`); });
  }

  static async connect(url: string, options: PgConnectOptions = {}): Promise<PgStore> {
    const { schema } = options;
    if (schema === undefined) return new PgStore(new pg.Pool({ connectionString: url }), null);
    if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error(`invalid schema name: ${schema}`);
    const boot = new pg.Client({ connectionString: url });
    await boot.connect();
    try {
      await boot.query(`create schema if not exists "${schema}"`);
    } finally {
      await boot.end();
    }
    const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
    return new PgStore(pool, options.dropSchemaOnClose ? { url, schema } : null);
  }

  /** Safe on every start and when two processes start at once. */
  async migrate(): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("select pg_advisory_lock($1)", [MIGRATION_LOCK]);
      try {
        await client.query("create table if not exists schema_migrations (version int primary key)");
        const done = new Set(
          (await client.query("select version from schema_migrations")).rows.map((r) => r.version as number),
        );
        for (const [i, sql] of MIGRATIONS.entries()) {
          const version = i + 1;
          if (done.has(version)) continue;
          await client.query("begin");
          try {
            await client.query(sql);
            await client.query("insert into schema_migrations (version) values ($1)", [version]);
            await client.query("commit");
          } catch (err) {
            await client.query("rollback");
            throw err;
          }
        }
      } finally {
        await client.query("select pg_advisory_unlock($1)", [MIGRATION_LOCK]);
      }
    } finally {
      client.release();
    }
  }

  private async one(sql: string, values: unknown[], what: string, id: number): Promise<Row> {
    const { rows } = await this.pool.query(sql, values);
    if (rows.length === 0) throw new Error(`${what} ${id} does not exist`);
    return rows[0] as Row;
  }

  private async update(
    table: string,
    columns: Column[],
    id: number,
    patch: Record<string, unknown>,
    what: string,
  ): Promise<Row> {
    const sets: string[] = [];
    const values: unknown[] = [id];
    for (const [key, column, json] of columns) {
      const value = patch[key];
      if (value === undefined) continue;
      values.push(param(value, json));
      sets.push(`${column} = $${values.length}${json ? "::jsonb" : ""}`);
    }
    if (sets.length === 0) return this.one(`select * from ${table} where id = $1`, [id], what, id);
    return this.one(`update ${table} set ${sets.join(", ")} where id = $1 returning *`, values, what, id);
  }

  /** Runs fn in a transaction that holds the task's row lock, so numbering for one task is serial. */
  private async lockingTask<T>(taskId: number, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      try {
        const locked = await client.query("select id from tasks where id = $1 for update", [taskId]);
        if (locked.rows.length === 0) throw new Error(`task ${taskId} does not exist`);
        const result = await fn(client);
        await client.query("commit");
        return result;
      } catch (err) {
        await client.query("rollback");
        throw err;
      }
    } finally {
      client.release();
    }
  }

  async createTask(prompt: string, extra: Partial<Pick<Task, "stage" | "source" | "status" | "reason">> = {}): Promise<Task> {
    const now = new Date();
    const row = await this.one(
      `insert into tasks (prompt, status, reason, stage, source, created_at, queued_at)
       values ($1, $2, $3, $4, $5::jsonb, $6, $6) returning *`,
      [prompt, extra.status ?? "queued", extra.reason ?? null, extra.stage ?? null, param(extra.source ?? null, true), now],
      "task",
      0,
    );
    return taskOf(row);
  }

  async getTask(id: number): Promise<Task | null> {
    const { rows } = await this.pool.query("select * from tasks where id = $1", [id]);
    return rows[0] ? taskOf(rows[0]) : null;
  }

  async listTasks(): Promise<Task[]> {
    return (await this.pool.query("select * from tasks order by id")).rows.map(taskOf);
  }

  async updateTask(
    id: number,
    patch: Partial<Pick<Task, "prompt" | "status" | "cursor" | "reason" | "result" | "source" | "queuedAt">>,
  ): Promise<Task> {
    return taskOf(await this.update("tasks", TASK_COLUMNS, id, patch, "task"));
  }

  async nextQueued(): Promise<Task | null> {
    const { rows } = await this.pool.query(
      "select * from tasks where status = 'queued' order by queued_at, id limit 1",
    );
    return rows[0] ? taskOf(rows[0]) : null;
  }

  async deleteTask(id: number): Promise<void> {
    await this.pool.query("delete from tasks where id = $1", [id]);
  }

  async getOrCreateRun(taskId: number, scopeKey: string, worker: string, newToken: () => string): Promise<Run> {
    const find = "select * from runs where task_id = $1 and scope_key = $2 and worker = $3";
    const existing = await this.pool.query(find, [taskId, scopeKey, worker]);
    if (existing.rows[0]) return runOf(existing.rows[0]);
    await this.pool.query(
      "insert into runs (task_id, scope_key, worker, token) values ($1, $2, $3, $4) on conflict do nothing",
      [taskId, scopeKey, worker, newToken()],
    );
    const { rows } = await this.pool.query(find, [taskId, scopeKey, worker]);
    return runOf(rows[0]);
  }

  async getRun(id: number): Promise<Run | null> {
    const { rows } = await this.pool.query("select * from runs where id = $1", [id]);
    return rows[0] ? runOf(rows[0]) : null;
  }

  async runByToken(token: string): Promise<Run | null> {
    const { rows } = await this.pool.query("select * from runs where token = $1", [token]);
    return rows[0] ? runOf(rows[0]) : null;
  }

  async listRuns(taskId: number): Promise<Run[]> {
    return (await this.pool.query("select * from runs where task_id = $1 order by id", [taskId])).rows.map(runOf);
  }

  async updateRun(id: number, patch: Partial<Pick<Run, "sessionId" | "inbox">>): Promise<Run> {
    return runOf(await this.update("runs", RUN_COLUMNS, id, patch, "run"));
  }

  async createVisit(taskId: number, scopeKey: string, stage: string): Promise<Visit> {
    return this.lockingTask(taskId, async (c) => {
      const { rows } = await c.query(
        `insert into visits (task_id, scope_key, stage, n)
         select $1, $2, $3, count(*) + 1 from visits where task_id = $1 and scope_key = $2 and stage = $3
         returning *`,
        [taskId, scopeKey, stage],
      );
      return visitOf(rows[0]);
    });
  }

  async updateVisit(id: number, patch: Partial<Pick<Visit, "brief" | "output" | "edge">>): Promise<Visit> {
    return visitOf(await this.update("visits", VISIT_COLUMNS, id, patch, "visit"));
  }

  async listVisits(taskId: number): Promise<Visit[]> {
    return (await this.pool.query("select * from visits where task_id = $1 order by id", [taskId])).rows.map(visitOf);
  }

  async createGate(g: Pick<Gate, "taskId" | "visitId" | "stage" | "name" | "question" | "context">): Promise<Gate> {
    const { rows } = await this.pool.query(
      `insert into gates (task_id, visit_id, stage, name, question, context)
       values ($1, $2, $3, $4, $5, $6) returning *`,
      [g.taskId, g.visitId, g.stage, g.name, g.question, g.context],
    );
    return gateOf(rows[0]);
  }

  async updateGate(id: number, patch: Partial<Pick<Gate, "question" | "answers" | "judged" | "announced" | "status">>): Promise<Gate> {
    return gateOf(await this.update("gates", GATE_COLUMNS, id, patch, "gate"));
  }

  async openGate(taskId: number): Promise<Gate | null> {
    const { rows } = await this.pool.query(
      "select * from gates where task_id = $1 and status = 'open' order by id desc limit 1",
      [taskId],
    );
    return rows[0] ? gateOf(rows[0]) : null;
  }

  async appendEvent(taskId: number, type: string, data: Record<string, unknown>): Promise<TaskEvent> {
    return this.lockingTask(taskId, async (c) => {
      const { rows } = await c.query(
        `insert into events (task_id, seq, at, type, data)
         select $1, coalesce(max(seq), 0) + 1, $2, $3, $4::jsonb from events where task_id = $1
         returning *`,
        [taskId, new Date(), type, JSON.stringify(data)],
      );
      return eventOf(rows[0]);
    });
  }

  async listEvents(taskId: number, afterSeq: number): Promise<TaskEvent[]> {
    return (
      await this.pool.query("select * from events where task_id = $1 and seq > $2 order by seq", [taskId, afterSeq])
    ).rows.map(eventOf);
  }

  async close(): Promise<void> {
    await this.pool.end();
    if (this.dropSchema) {
      const c = new pg.Client({ connectionString: this.dropSchema.url });
      await c.connect();
      try {
        await c.query(`drop schema if exists "${this.dropSchema.schema}" cascade`);
      } finally {
        await c.end();
      }
    }
  }
}
