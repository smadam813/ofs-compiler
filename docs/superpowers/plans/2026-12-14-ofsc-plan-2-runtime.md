# ofsc Plan 2: The Runtime — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the control service and the runner agent, so that a resolved factory's blueprint can be walked end to end: stages, routing, gates, nested scopes, child runs, limits, failure and restart.

**Architecture:** The control service holds every task's position in a store and walks the blueprint one persisted step at a time; it never holds progress only in memory. It reaches the outside world through three interfaces (sandbox driver, secret provider, agent channel), each with a real implementation and an in-memory one for tests. The runner agent runs inside a sandbox, connects outwards over a WebSocket, prepares the workspace, and runs harness turns on request.

**Tech Stack:** Node 22, TypeScript strict ESM (`NodeNext`), npm workspaces, vitest. New dependencies, exact versions: `pg` 8.23.1, `ws` 8.23.2, `@types/pg`, `@types/ws`, `@anthropic-ai/claude-agent-sdk` 0.3.347 (pinned without a range). HTTP uses `node:http`. The Docker engine is reached with `node:http` over its Unix socket; no Docker client library.

**Spec:** `docs/superpowers/specs/2026-12-14-ofsc-compose-compiler-design.md`, sections 9, 10, 13 and 14.

**Plan series.** Plan 1 (the compiler) is merged. This is Plan 2. Plan 3 puts the built runtime into the emitted `runtime/` folder, bakes the runner agent into the runner images, and runs the factory to the finish line. After this plan nothing runs under `docker compose up` yet; that is expected. What does work: the whole runtime in tests, and an in-process rehearsal of this repository's own blueprint.

## Global Constraints

- Work on a branch named `plan-2-runtime`. Commit at the end of every task. Do not push unless the owner asks.
- Node 22, TypeScript strict, ESM only. No default exports.
- `@anthropic-ai/claude-agent-sdk` is pinned at exactly `0.3.347`.
- The control service never reaches into a sandbox. Agents connect outwards.
- A task's position is written to the store before and after every step. Nothing about a task's progress lives only in memory.
- Every step of agent start-up is safe to repeat, because a sandbox can be recreated mid-run.
- Everything a run needs to continue lives on its volume, mounted at `/ofs/run`. Nothing that matters lives in the container's own filesystem.
- Only the secrets in a worker's effective `secrets` list, plus `GITHUB_TOKEN` and the model settings, are placed in that worker's sandbox.
- Routing and gate decisions always use constrained answers, and the control service checks each answer against the declared choices.
- One task runs at a time.
- Unit tests call no model, no Docker engine and no database. Tests that need one are opt-in: `OFS_TEST_DATABASE_URL` (a Postgres URL), `OFS_TEST_DOCKER=1`, `OFS_TEST_MODEL_URL` (for example `http://127.0.0.1:8000`). Without the variable the test is skipped with `test.skipIf`.
- Never print or log a secret value, a run token or `GITHUB_TOKEN`.
- `factory.resolved.json` stays free of anything specific to Docker, Compose or a harness.

### Limits and their defaults

| Setting | Default | Variable |
| --- | --- | --- |
| Visits per stage per task | 5 | `OFS_MAX_VISITS_PER_STAGE` |
| Stage visits per task | 30 | `OFS_MAX_VISITS_PER_TASK` |
| Harness turns per turn sent | 100 | `OFS_MAX_HARNESS_TURNS` |
| Minutes per turn | 30 | `OFS_TURN_TIMEOUT_MINUTES` |
| Minutes for a sandbox to become ready | 15 | `OFS_READY_TIMEOUT_MINUTES` |

### Rulings this plan makes

Each is the plan author's call. The first four change something the design or Plan 1 fixed, so Task 1 also edits the design document to match.

1. **The control API is not published to the host, and listens on loopback inside its container.** Agents use a second port. Otherwise a worker inside a sandbox could reach the unauthenticated API and answer its own gate. `./factory` already goes through `docker compose exec`, so nothing else needs the published port. Ports: API `7878` on `127.0.0.1`, agents `7879` on all interfaces.
2. **Postgres sits on its own internal network that sandboxes are not attached to**, with fixed credentials `ofs` / `ofs` / database `ofs`. It is reachable only from the control service.
3. **Compose-specific facts the runtime needs go in a second emitted file, `compose.target.json`**: the project name, the sandbox network name, the address sandboxes use to reach the control service, and each runner's image name. The runtime never derives a name by slugging, so `slug` stays in the compiler.
4. **The agent connects first, then prepares the workspace.** The design lists "connect" as the last start-up step, but skills, repositories and set-up commands arrive over the connection. Order: connect, receive `init`, clone, run set-up commands, install skills, report ready.
5. **Skills travel over the agent connection as file contents.** The control service cannot bind-mount the emitted folder into a sandbox it creates through the Docker socket, because it does not know the folder's path on the host. This also works unchanged in Azure.
6. **The harness's working directory is the checkout when exactly one repository is cloned, otherwise the workspace.** Set-up commands always run in the workspace.
7. **Text for another run waits in that run's inbox** and is put at the front of its next turn. The task prompt, a scope outline, a child's result and a human's routing note are all delivered this way, so none costs a model request of its own.
8. **A task that is waiting, blocked, failed or interrupted does not hold the single running slot.** `answer`, `route` and `retry` put it back in the queue with its position kept.
9. **`route` accepts a stage of the scope the task is currently in.** `retry` is accepted for a failed, interrupted or blocked task. `delete` is accepted for a done, cancelled or failed task and removes its sandboxes, its volumes and its records.
10. **A constrained answer that is missing or not one of the declared choices counts as a failed turn**: retried once, then the task is failed and can be retried by hand.
11. **A factory with no blueprint is walked as a blueprint with one stage** named `task`, staffed by the foreman, that leads to `end`.
12. **The harness's bundled skills are switched off** with `CLAUDE_CODE_DISABLE_BUNDLED_SKILLS=1`. If the opt-in model test shows they still appear, accept them, as the design allows.

## Review Focus

Conditions the design implies but no happy-path test would exercise. Each has a test in the task named.

1. **A sandbox never becomes ready:** the clone fails, a set-up command exits non-zero, or the agent never connects. Expect the turn to fail with the step and its message within the ready timeout, never a task that hangs. (Tasks 6, 14, 16)
2. **The model gives a bad routing or gate answer:** no structured answer, a target that is not a declared edge, a wrong type. Expect one re-ask, then a failed task whose reason names the stage; never a move along an undeclared edge. (Tasks 6, 7)
3. **A command arrives at the wrong time:** an answer with no open gate, a route to an unknown stage or for a done task, a retry of a running task, an unknown task, an empty task prompt. Expect an error that says why and no change to the task. (Tasks 9, 12)
4. **The control service or an agent connection dies mid-turn.** Expect the task to be interrupted, and a retry to continue the same stage visit without counting a new one or repeating a finished sub-step. (Tasks 7, 9, 10)
5. **Names that escape their folder:** a skill file path with `..` or a leading `/`, two repositories with the same name, a clone interrupted half-way. Expect a refused skill, two distinct checkouts, and a clean re-clone. (Task 14)

## File Structure

```text
packages/shared/src/
  compose-target.ts        # ComposeTarget, read by the control service
  agent-protocol.ts        # messages between control service and runner agent
packages/control/
  package.json             # bin: ofs-control -> dist/main.js, ofs-ctl -> dist/ctl.js
  src/records.ts           # Task, Run, Visit, Gate, TaskEvent, Cursor
  src/store/store.ts       # Store interface
  src/store/memory.ts      # MemoryStore
  src/store/pg.ts          # PgStore and its migrations
  src/model.ts             # loading the emitted files, walking the scope tree
  src/prompts.ts           # every text sent to a worker, and the answer schemas
  src/config.ts            # environment -> Config; refuses to start when a value is missing
  src/secrets.ts           # SecretProvider, EnvSecretProvider
  src/sandbox/driver.ts    # SandboxDriver, MemorySandboxDriver
  src/sandbox/docker.ts    # DockerSandboxDriver
  src/agents/channel.ts    # AgentChannel, TurnRequest, TurnOutcome
  src/agents/init.ts       # builds the init message for a run
  src/agents/hub.ts        # AgentHub: the WebSocket side of AgentChannel
  src/runs.ts              # RunService: sandboxes, inboxes, retries, time limits
  src/engine/walker.ts     # one task, one persisted step at a time
  src/engine/engine.ts     # queue, commands, recovery
  src/api.ts               # HTTP API
  src/ctl.ts               # the ofs-ctl command
  src/main.ts              # wiring
  test/fakes.ts            # ScriptedChannel, fixture factories
packages/agent/
  package.json             # bin: ofs-agent -> dist/main.js
  src/setup.ts             # clone, set-up commands, skills plugin
  src/harness/harness.ts   # Harness interface, createHarness
  src/harness/claude-code.ts
  src/client.ts            # AgentClient: the connection loop
  src/main.ts
```

---

### Task 1: The Compose seam

Settles what Plan 1's review left open: the database address and password, name hand-off to the runtime, and the volume mount point.

**Files:**
- Create: `packages/shared/src/compose-target.ts`
- Modify: `packages/shared/src/constants.ts`, `packages/shared/src/index.ts`, `packages/compiler/src/emit/compose-yaml.ts`, `packages/compiler/src/emit/index.ts`, `packages/compiler/src/emit/runner-dockerfile.ts`, `docs/superpowers/specs/2026-12-14-ofsc-compose-compiler-design.md`
- Test: `packages/compiler/test/emit.test.ts`, the `valid-full` snapshot folder

**Interfaces:**
- Produces, in `@ofsc/shared`:

```ts
export const AGENT_PORT = 7879;
export const RUN_MOUNT = "/ofs/run";
export const FACTORY_DIR = "/ofs";
export const COMPOSE_TARGET_FILE = "compose.target.json";
export interface ComposeTarget {
  target: "compose";
  project: string;                       // "ofs-<factory slug>"
  network: string;                       // the network sandboxes join; same value as project
  controlUrl: string;                    // "ws://control:7879"
  runnerImages: Record<string, string>;  // runner name (not slug) -> image name
}
```

- Produces, in the compiler: `export function renderComposeTarget(f: ResolvedFactory): ComposeTarget`

- [ ] **Step 1: Write the failing tests** in `emit.test.ts`, parsing the rendered YAML:

```ts
test("postgres is on the db network only, with credentials and a health check", ...)
// services.postgres.networks equals ["db"]; environment has POSTGRES_USER, POSTGRES_PASSWORD, POSTGRES_DB all "ofs";
// healthcheck.test equals ["CMD-SHELL", "pg_isready -U ofs -d ofs"]
test("control gets the database address, both networks, and no published port", ...)
// services.control.ports is undefined; networks equals ["ofs", "db"];
// environment.OFS_DATABASE_URL === "postgres://ofs:ofs@postgres:5432/ofs"; environment.OFS_FACTORY_DIR === "/ofs";
// depends_on equals { postgres: { condition: "service_healthy" } }; restart === "unless-stopped";
// volumes include "./compose.target.json:/ofs/compose.target.json:ro"
test("the sandbox network has a fixed name and the db network is internal", ...)
// networks.ofs equals { name: "ofs-acme-engineering" }; networks.db equals { internal: true }
test("compose.target.json maps every runner in use to its image", ...)
// for valid-full: { target: "compose", project: "ofs-acme-engineering", network: "ofs-acme-engineering",
//   controlUrl: "ws://control:7879", runnerImages: { "linux-standard": "ofs-acme-engineering-runner-linux-standard" } }
test("the runner image owns /ofs/run", ...)
// the Dockerfile contains "RUN mkdir -p /ofs/run && chown -R ofs /ofs" and no longer "RUN mkdir -p /ofs && chown ofs /ofs"
```

- [ ] **Step 2: Run** `npx vitest run packages/compiler/test/emit.test.ts`. Expected: the five new tests fail.
- [ ] **Step 3: Implement.** Runner services keep `networks: ["ofs"]`. `emitCompose` writes `compose.target.json` (two-space JSON, trailing newline). The README's last sentence under "Commands" becomes: "All commands except `up` and `down` run `ofs-ctl` inside the control service."
- [ ] **Step 4: Update the snapshot folder** for `valid-full` (`compose.yaml`, the Dockerfile, the new `compose.target.json`) and the test that lists emitted files.
- [ ] **Step 5: Edit the design document** so it matches rulings 1 to 4: section 8's emitted-folder listing gains `compose.target.json`; the `compose.yaml` bullets describe the two networks, the unpublished API and the agent port; section 9's start-up order is the one in ruling 4; section 13's last bullet says the API listens on loopback inside the control container. Mark each edit **(my call)**.
- [ ] **Step 6: Run** `npm run build && npm test`. Expected: all pass.
- [ ] **Step 7: Commit** with message `Settle the Compose seam for the runtime`.

### Task 2: The agent protocol and two new workspaces

**Files:**
- Create: `packages/shared/src/agent-protocol.ts`, `packages/control/package.json`, `packages/control/tsconfig.json`, `packages/control/src/records.ts` (empty export for now), `packages/agent/package.json`, `packages/agent/tsconfig.json`, `packages/agent/src/main.ts` (empty export for now)
- Modify: `packages/shared/src/index.ts`, root `package.json` (build script covers all four packages), `vitest.config.ts` if a new alias is needed
- Test: `packages/shared/test/agent-protocol.test.ts`

**Interfaces:**
- Produces, in `@ofsc/shared`:

```ts
export const AGENT_PROTOCOL = 1;
export const AGENT_PATH = "/agent";
export interface SkillFile { path: string; base64: string }   // path inside the skill folder, "/" separators
export interface SkillBundle { name: string; files: SkillFile[] }
export interface HarnessConfig {
  type: string; model: string; promptAppend: string;
  tools: string[] | null;                 // null means the default list
  contextTokens: number | null; autoCompactPercent: number | null;
  mcpServers: Record<string, McpServer>;
}
export interface InitMessage { type: "init"; protocol: 1; runId: number; worker: string; repositories: RepoRef[]; setupCommands: string[]; skills: SkillBundle[]; harness: HarnessConfig }
export interface TurnMessage { type: "turn"; turnId: string; prompt: string; sessionId: string | null; schema: Record<string, unknown> | null; maxTurns: number }
export interface CancelMessage { type: "cancel"; turnId: string }
export type ControlMessage = InitMessage | TurnMessage | CancelMessage;

export type SetupStep = "clone" | "setup" | "skills" | "harness";
export interface TurnEvent { kind: "text" | "tool" | "compaction" | "info"; text: string }
export type TurnFailureKind = "error" | "max_turns" | "cancelled";
export interface HelloMessage { type: "hello"; protocol: 1 }
export interface ReadyMessage { type: "ready" }
export interface SetupFailedMessage { type: "setup_failed"; step: SetupStep; message: string }
export interface EventMessage { type: "event"; turnId: string; event: TurnEvent }
export type ResultMessage =
  | { type: "result"; turnId: string; ok: true; sessionId: string; text: string; structured: unknown }   // structured is null when no schema was sent
  | { type: "result"; turnId: string; ok: false; sessionId: string | null; kind: TurnFailureKind; message: string };
export type AgentMessage = HelloMessage | ReadyMessage | SetupFailedMessage | EventMessage | ResultMessage;

export function parseControlMessage(raw: string): ControlMessage | null;
export function parseAgentMessage(raw: string): AgentMessage | null;
```

The run token is sent as `Authorization: Bearer <token>` on the WebSocket request to `AGENT_PATH`.

- [ ] **Step 1: Write the failing tests:**

```ts
test("each message of both directions survives JSON round-trip through its parser", ...)  // one sample per message type, toEqual
test.each(["", "not json", "[]", "null", '{"type":"nope"}', '{"type":"turn"}', '{"type":"turn","turnId":1,"prompt":"p","sessionId":null,"schema":null,"maxTurns":5}',
  '{"type":"result","turnId":"t","ok":true}', '{"type":"hello","protocol":2}'])("parsers return null for %s", ...)
test("a control message is not accepted by the agent-message parser, and the reverse", ...)
```

- [ ] **Step 2: Run** `npx vitest run packages/shared`. Expected: fail, parsers not defined.
- [ ] **Step 3: Implement** the types and the two parsers with hand-written checks of every field's type (no schema library in `shared`).
- [ ] **Step 4: Create the workspaces.** `@ofsc/control` depends on `@ofsc/shared`, `pg`, `ws`; `@ofsc/agent` depends on `@ofsc/shared`, `ws`, `@anthropic-ai/claude-agent-sdk` at `0.3.347` exactly. Both `tsconfig.json` files follow `packages/compiler/tsconfig.json`. Run `npm install`.
- [ ] **Step 5: Run** `npm run build && npm test`. Expected: all pass, four packages build.
- [ ] **Step 6: Commit** with message `Add the agent protocol and the control and agent workspaces`.

### Task 3: Records, the store interface and the in-memory store

**Files:**
- Create: `packages/control/src/store/store.ts`, `packages/control/src/store/memory.ts`
- Modify: `packages/control/src/records.ts` (the placeholder from Task 2)
- Test: `packages/control/test/store-contract.ts` (exports the suite), `packages/control/test/store-memory.test.ts`

**Interfaces:**
- Produces:

```ts
// records.ts
export type TaskStatus = "queued" | "running" | "waiting" | "blocked" | "failed" | "interrupted" | "done" | "cancelled";
export type Phase = "enter" | "gates" | "awaiting" | "transition";
/** scope: wrapper stage names from the root. stage is "start" only with phase "transition". gate: index into the stage's gates. */
export interface Cursor { scope: string[]; stage: string; phase: Phase; gate: number }
export interface Task { id: number; prompt: string; status: TaskStatus; cursor: Cursor | null; reason: string | null; result: string | null; createdAt: string; queuedAt: string }
export interface Run { id: number; taskId: number; scopeKey: string; worker: string; token: string; sessionId: string | null; inbox: string[] }
export interface Visit { id: number; taskId: number; scopeKey: string; stage: string; n: number; brief: string | null; output: string | null; edge: string | null }
export interface Gate { id: number; taskId: number; visitId: number; stage: string; name: string; question: string; context: string; answers: string[]; status: "open" | "closed" }
export interface TaskEvent { taskId: number; seq: number; at: string; type: string; data: Record<string, unknown> }
export const scopeKey = (scope: string[]): string => scope.join("/");

// store/store.ts — every method returns a Promise
export interface Store {
  createTask(prompt: string): Promise<Task>;                       // status "queued", cursor null
  getTask(id: number): Promise<Task | null>;
  listTasks(): Promise<Task[]>;                                    // by id ascending
  updateTask(id: number, patch: Partial<Pick<Task, "status" | "cursor" | "reason" | "result" | "queuedAt">>): Promise<Task>;
  nextQueued(): Promise<Task | null>;                              // oldest queuedAt, then lowest id
  deleteTask(id: number): Promise<void>;                           // and its runs, visits, gates and events
  getOrCreateRun(taskId: number, scopeKey: string, worker: string, newToken: () => string): Promise<Run>;
  getRun(id: number): Promise<Run | null>;
  runByToken(token: string): Promise<Run | null>;
  listRuns(taskId: number): Promise<Run[]>;
  updateRun(id: number, patch: Partial<Pick<Run, "sessionId" | "inbox">>): Promise<Run>;
  createVisit(taskId: number, scopeKey: string, stage: string): Promise<Visit>;   // n is that stage's count in the task, from 1
  updateVisit(id: number, patch: Partial<Pick<Visit, "brief" | "output" | "edge">>): Promise<Visit>;
  listVisits(taskId: number): Promise<Visit[]>;                    // by id ascending
  createGate(g: Pick<Gate, "taskId" | "visitId" | "stage" | "name" | "question" | "context">): Promise<Gate>;   // open, no answers
  updateGate(id: number, patch: Partial<Pick<Gate, "question" | "answers" | "status">>): Promise<Gate>;
  openGate(taskId: number): Promise<Gate | null>;
  appendEvent(taskId: number, type: string, data: Record<string, unknown>): Promise<TaskEvent>;   // seq from 1 per task
  listEvents(taskId: number, afterSeq: number): Promise<TaskEvent[]>;
  close(): Promise<void>;
}
```

Event types used by later tasks, and nothing else: `task.submitted`, `task.status`, `stage.entered`, `stage.finished`, `turn.started`, `turn.event`, `turn.finished`, `gate.opened`, `gate.answered`, `gate.closed`, `transition`, `note`.

- [ ] **Step 1: Write the contract suite** as `export function storeContract(name: string, make: () => Promise<Store>): void`, with these tests:

```ts
"tasks get rising ids and start queued with no cursor"
"updateTask changes only the given fields and returns the stored task"
"nextQueued returns the task with the oldest queuedAt, and null when none is queued"
"getOrCreateRun returns the same run, with the same token, for the same task, scope and worker"   // newToken called once
"runByToken finds a run and returns null for an unknown token"
"a run's inbox keeps order and updateRun can clear it"
"createVisit numbers visits per stage: pick 1, implement 1, pick 2"
"openGate returns the task's open gate, and null after it is closed"
"events get rising seq per task, and listEvents(afterSeq) returns only later ones"
"deleteTask removes the task's runs, visits, gates and events and leaves other tasks alone"
"updating or reading something that does not exist rejects or returns null, and never creates it"
```

- [ ] **Step 2: Run** `npx vitest run packages/control/test/store-memory.test.ts`. Expected: fail, `MemoryStore` not defined.
- [ ] **Step 3: Implement `MemoryStore`.** It returns copies, never its own objects, so a caller cannot change stored state by mutating a result.
- [ ] **Step 4: Run** the same command. Expected: pass.
- [ ] **Step 5: Commit** with message `Add task records and the in-memory store`.

### Task 4: The Postgres store

**Files:**
- Create: `packages/control/src/store/pg.ts`
- Test: `packages/control/test/store-pg.test.ts`

**Interfaces:**
- Consumes: `Store`, `storeContract`.
- Produces: `export class PgStore implements Store { static connect(url: string): Promise<PgStore>; migrate(): Promise<void> }`

Tables, created by `migrate()`, which is safe to run on every start: `schema_migrations(version int primary key)`, `tasks`, `runs` (unique on task, scope key and worker; unique on token), `visits`, `gates`, `events` (primary key task and seq). Child tables reference `tasks(id) on delete cascade`. `cursor`, `inbox`, `answers` and event `data` are `jsonb`; times are `timestamptz` and returned as ISO strings. Migrations are an ordered list of SQL strings in `pg.ts`; each runs in a transaction with its version row.

- [ ] **Step 1: Write the test:** `storeContract("PgStore", ...)` inside `describe.skipIf(!process.env.OFS_TEST_DATABASE_URL)`. Each store gets a fresh schema: `create schema` with a random name, `set search_path`, dropped in `close()` for tests. Add:

```ts
test("migrate twice leaves one row per migration", ...)
test("getOrCreateRun called twice at once creates one run", ...)   // Promise.all of two calls, same id
```

- [ ] **Step 2: Start a database and run it.** `docker run --rm -d --name ofs-test-pg -e POSTGRES_PASSWORD=ofs -p 127.0.0.1:55432:5432 postgres:17`, then `OFS_TEST_DATABASE_URL=postgres://postgres:ofs@127.0.0.1:55432/postgres npx vitest run packages/control/test/store-pg.test.ts`. Expected: fail, `PgStore` not defined.
- [ ] **Step 3: Implement `PgStore`** with a `pg.Pool`. Use `insert ... on conflict do nothing` followed by a select for `getOrCreateRun`. Number visits and events inside the insert statement, not in application code.
- [ ] **Step 4: Run** the same command. Expected: pass. Then `docker stop ofs-test-pg`.
- [ ] **Step 5: Run** `npm test` without the variable. Expected: pass, the Postgres suite reported as skipped.
- [ ] **Step 6: Commit** with message `Add the Postgres store`.

### Task 5: The factory model, prompts and configuration

**Files:**
- Create: `packages/control/src/model.ts`, `packages/control/src/prompts.ts`, `packages/control/src/config.ts`, `packages/control/src/secrets.ts`, `packages/control/test/fakes.ts`
- Test: `packages/control/test/model.test.ts`, `packages/control/test/prompts.test.ts`, `packages/control/test/config.test.ts`

**Interfaces:**
- Produces:

```ts
// model.ts
export interface FactoryModel { factory: ResolvedFactory; root: ResolvedScope }       // root is synthetic when the factory has no blueprint (ruling 11)
export function toModel(factory: ResolvedFactory): FactoryModel;
export function loadEmitted(dir: string): { model: FactoryModel; target: ComposeTarget };   // throws Error naming the file on a missing or unparseable file, or resolvedModelVersion !== 1
export function scopeAt(m: FactoryModel, scope: string[]): ResolvedScope;                // throws on a path that is not a chain of scope stages
export function stageAt(m: FactoryModel, scope: string[], name: string): ResolvedStage;
/** The run that drives a scope: root -> ([], foreman); nested -> (parent path, the scope's worker). */
export function driverOf(m: FactoryModel, scope: string[]): { scope: string[]; worker: string };

// prompts.ts
export const GATE_WHEN_SCHEMA: Record<string, unknown>;      // { applies: boolean, reason: string }, both required, no other keys
export const GATE_ANSWER_SCHEMA: Record<string, unknown>;    // { satisfied: boolean, followUp: string }
export function transitionSchema(edges: ResolvedEdge[]): Record<string, unknown>;   // { target: enum of the edge stages in order plus "none", reason: string }
export function asGateWhen(v: unknown): { applies: boolean; reason: string } | null;
export function asGateAnswer(v: unknown): { satisfied: boolean; followUp: string } | null;
export function asTransition(v: unknown, edges: ResolvedEdge[]): { target: string; reason: string } | null;   // null when target is not an edge stage or "none"
export function outline(scope: ResolvedScope): string;
export function rootOpening(taskPrompt: string, scope: ResolvedScope): string;
export function nestedOpening(stage: ResolvedScopeStage, brief: string): string;
export function stageTurn(stage: ResolvedLeafStage, brief: string | null): string;
export function briefRequest(stage: ResolvedStage): string;
export function scopeReport(stage: ResolvedScopeStage): string;
export function childResult(stage: ResolvedStage, output: string): string;
export function gateWhenQuestion(stage: ResolvedStage, gate: ResolvedGate): string;
export function gateAnswerQuestion(gate: ResolvedGate, question: string, answer: string): string;
export function transitionQuestion(from: string, edges: ResolvedEdge[]): string;
export function routedNote(stage: string): string;

// secrets.ts
export interface SecretProvider { get(name: string): string | undefined }
export class EnvSecretProvider implements SecretProvider { constructor(env: Record<string, string | undefined>) }   // "" counts as absent

// config.ts
export interface Limits { visitsPerStage: number; visitsPerTask: number; harnessTurns: number; turnTimeoutMs: number; readyTimeoutMs: number }
export interface Config { databaseUrl: string; factoryDir: string; apiPort: number; agentPort: number; limits: Limits }
export class ConfigError extends Error { missing: string[] }
export function loadConfig(env: Record<string, string | undefined>, factory: ResolvedFactory): Config;

// test/fakes.ts
export function factoryOf(blueprint: ResolvedScope | null, workers?: string[]): ResolvedFactory;   // foreman first; model "m"; runner "r"; no secrets
export function leaf(name: string, worker: string, to: ResolvedEdge[] | string, extra?: Partial<ResolvedLeafStage>): ResolvedLeafStage;
```

Wording is the implementer's, with these required contents, each asserted by a test:

| Text | Must contain |
| --- | --- |
| `outline` | every stage name of the scope with its worker, each stage's targets in declared order, and the `start` targets; nested stages named but not expanded |
| `rootOpening` | the task prompt verbatim, the outline, and that the control service, not the worker, picks the next stage |
| `nestedOpening` | the wrapper stage's name, the brief verbatim, the nested outline |
| `stageTurn` | the stage prompt verbatim; the brief verbatim when given; the stage's `inputs` when no brief is given; the `outputs` text with an instruction to end the reply with exactly those outputs |
| `briefRequest` | the stage name, its worker, its `inputs`, that the reader works in a separate checkout and cannot see this conversation |
| `scopeReport` | the wrapper stage's `outputs` |
| `childResult` | the stage name, its worker, the output verbatim |
| `gateWhenQuestion` | the gate's `when` verbatim |
| `gateAnswerQuestion` | the question, the human's answer verbatim, the gate's `outputs` |
| `transitionQuestion` | every edge's stage and `when`, in declared order, and that `none` is allowed when no condition holds |

- [ ] **Step 1: Write the failing tests.** Model:

```ts
test("driverOf the root is the foreman at the empty path", ...)
test("driverOf a nested scope is the scope's worker at the parent path", ...)        // scope ["build"] staffed by engineer -> { scope: [], worker: "engineer" }
test("driverOf a scope two levels down uses the first level's path", ...)             // ["build","check"] staffed by reviewer -> { scope: ["build"], worker: "reviewer" }
test("scopeAt throws for a path through a leaf stage or an unknown name", ...)
test("a factory with no blueprint gets one stage named task, staffed by the foreman, leading to end", ...)
test("loadEmitted names the file when it is missing, is not JSON, or has another resolvedModelVersion", ...)
```

Prompts: one test per row of the table above, plus:

```ts
test("transitionSchema lists the edge stages in order, then none, and forbids other keys", ...)
test("asTransition accepts a declared stage and none, and rejects another stage, a number, and a missing reason", ...)
test("asGateWhen and asGateAnswer reject wrong types and missing fields", ...)
```

Config:

```ts
test("defaults match the limits table", ...)
test("each limit variable overrides its default, and a value that is not a positive whole number is a ConfigError", ...)
test("a missing OFS_DATABASE_URL, OFS_MODEL_BASE_URL, OFS_MODEL_API_KEY or GITHUB_TOKEN is listed in ConfigError.missing", ...)
test("every factory secret with no value, or an empty one, is listed, sorted, in one error", ...)
test("GITHUB_TOKEN is not required when the factory has no repositories", ...)
test("the error message lists names and never a value", ...)
```

- [ ] **Step 2: Run** `npx vitest run packages/control`. Expected: the new tests fail.
- [ ] **Step 3: Implement** the four source files and `fakes.ts`.
- [ ] **Step 4: Run** the same command. Expected: pass.
- [ ] **Step 5: Commit** with message `Add the factory model, worker prompts and configuration`.

### Task 6: Sandboxes, the agent channel and the run service

**Files:**
- Create: `packages/control/src/sandbox/driver.ts`, `packages/control/src/agents/channel.ts`, `packages/control/src/runs.ts`
- Modify: `packages/control/test/fakes.ts`
- Test: `packages/control/test/runs.test.ts`

**Interfaces:**
- Consumes: `Store`, `FactoryModel`, `SecretProvider`, `Limits`, protocol types.
- Produces:

```ts
// sandbox/driver.ts
export interface SandboxSpec { name: string; runner: ResolvedRunner; env: Record<string, string> }   // name: "t<taskId>-r<runId>"
export interface SandboxDriver {
  ensure(spec: SandboxSpec): Promise<void>;    // a running sandbox on this run's volume; creates, recreates or starts as needed
  stop(name: string): Promise<void>;           // each of the next three is a no-op when there is nothing to act on
  destroy(name: string): Promise<void>;        // removes the sandbox, keeps the volume
  deleteVolume(name: string): Promise<void>;
}
export class MemorySandboxDriver implements SandboxDriver { state(name: string): "running" | "stopped" | "none"; hasVolume(name: string): boolean; specs: SandboxSpec[] }

// agents/channel.ts
export type TurnPurpose = "stage" | "brief" | "gate_when" | "gate_answer" | "transition" | "scope_report";
export interface TurnRequest { purpose: TurnPurpose; stage: string; prompt: string; sessionId: string | null; schema: Record<string, unknown> | null; maxTurns: number }
export type TurnOutcome =
  | { ok: true; sessionId: string; text: string; structured: unknown }
  | { ok: false; sessionId: string | null; kind: TurnFailureKind | "timeout" | "setup" | "disconnected"; message: string };
export interface AgentChannel {
  /** Resolves when the run's agent has reported ready. Rejects with SetupError on setup_failed or after timeoutMs. */
  waitReady(run: Run, timeoutMs: number): Promise<void>;
  /** Never rejects: every failure is an outcome. Aborting the signal cancels the turn and gives kind "cancelled". */
  turn(run: Run, req: TurnRequest, onEvent: (e: TurnEvent) => void, signal: AbortSignal): Promise<TurnOutcome>;
}
export class SetupError extends Error { step: SetupStep | "connect" }

// runs.ts
export class TurnFailed extends Error {}      // the task becomes failed
export class TurnBlocked extends Error {}     // the task becomes blocked
export class TurnCancelled extends Error {}
export interface Question<T> { purpose: TurnPurpose; stage: string; prompt: string; schema?: Record<string, unknown>; check?: (structured: unknown) => T | null }
export interface RunServiceDeps { store: Store; driver: SandboxDriver; channel: AgentChannel; secrets: SecretProvider; model: FactoryModel; target: Pick<ComposeTarget, "controlUrl">; limits: Limits }
export class RunService {
  constructor(deps: RunServiceDeps);
  runFor(taskId: number, scope: string[], worker: string): Promise<Run>;
  note(run: Run, text: string): Promise<void>;                                   // appends to the run's inbox
  ask<T = undefined>(run: Run, q: Question<T>, signal: AbortSignal): Promise<{ text: string; value: T }>;
  sandboxEnv(run: Run): Record<string, string>;
  stopAll(taskId: number): Promise<void>;
  destroyAll(taskId: number): Promise<void>;
  deleteAll(taskId: number): Promise<void>;                                      // sandboxes, then volumes
}

// test/fakes.ts
export class ScriptedChannel implements AgentChannel {
  calls: { runId: number; worker: string; purpose: TurnPurpose; stage: string; prompt: string; sessionId: string | null; schema: Record<string, unknown> | null }[];
  /** Queues replies for a purpose and stage. A string is reply text; a plain object is a structured answer; { fail: kind, message? } is a failed outcome. */
  on(purpose: TurnPurpose, stage: string, ...replies: unknown[]): this;
  failReady(worker: string, error: SetupError): this;
}
```

`ScriptedChannel` defaults when nothing is queued: `stage` replies `"output of <stage>"`, `brief` replies `"brief for <stage>"`, `scope_report` replies `"report of <stage>"`, `gate_when` replies `{ applies: true, reason: "r" }`, `gate_answer` replies `{ satisfied: true, followUp: "" }`. An unscripted `transition` throws, so a test cannot pass by accident. Session ids are `"s-<runId>"`.

Behaviour of `ask`, in order:

1. `driver.ensure` with the worker's runner and `sandboxEnv(run)`, then `channel.waitReady` with the ready limit. A `SetupError` is treated as a failed attempt with its step and message.
2. The prompt sent is the run's inbox entries, in order, then the question's prompt, separated by blank lines. `sessionId` is the run's stored one. `maxTurns` is the harness-turn limit.
3. A timer aborts the turn after the turn limit; that is a `TurnBlocked` naming the limit. Outcome kind `max_turns` is also a `TurnBlocked`. Neither is retried.
4. On success with a `schema`: `check` must return a value, else the attempt failed with message "no valid structured answer".
5. On success: store the session id, clear the inbox, return. On a failed attempt that carries a session id, store the session id and keep the inbox.
6. A failed attempt (`error`, `setup`, `disconnected`, or step 4) is retried once. A second failure throws `TurnFailed` with the worker, the stage and the last message.
7. Outcome kind `cancelled`, or an aborted signal, throws `TurnCancelled`.
8. Appends `turn.started`, one `turn.event` per stream event (text cut to 4,000 characters) and `turn.finished` to the task's event log. No prompt text beyond the purpose and stage goes in `turn.started`.

`sandboxEnv`: `OFS_CONTROL_URL` (the target's `controlUrl`), `OFS_RUN_TOKEN`, `OFS_MODEL_BASE_URL`, `OFS_MODEL_API_KEY` (the named secret when the worker's `harness.auth.source` is `secret`, else the provider's `OFS_MODEL_API_KEY`), `GITHUB_TOKEN` when set, and each name in the worker's `secrets`.

- [ ] **Step 1: Write the failing tests:**

```ts
test("runFor returns the same run for the same task, scope and worker, with a token of 64 hex characters", ...)
test("ask ensures a sandbox named t<task>-r<run> with the worker's runner before the turn", ...)
test("the first turn has no session id and later turns resume the stored one", ...)
test("inbox notes come first, in order, and are cleared only after a successful turn", ...)
test("a failed turn is retried once in the same session and its inbox is sent again", ...)
test("two failures throw TurnFailed naming the worker and stage", ...)
test("max_turns throws TurnBlocked with no retry", ...)                               // channel.calls has length 1
test("a turn longer than the time limit is aborted and throws TurnBlocked", ...)      // fake timers; the signal given to the channel is aborted
test("a setup failure is retried once, then throws TurnFailed carrying the step and message", ...)
test("a schema question whose answer fails check is retried once, then throws TurnFailed", ...)
test("check's value is returned as value", ...)
test("an aborted signal throws TurnCancelled and does not retry", ...)
test("sandboxEnv holds only the worker's secrets, the token and model settings", ...)   // a secret of another worker is absent
test("auth.source secret puts that secret's value in OFS_MODEL_API_KEY", ...)
test("stopAll stops every sandbox of the task, destroyAll removes them and keeps volumes, deleteAll removes volumes too", ...)
test("turn events are logged, and no token or secret value appears in any event", ...)
```

- [ ] **Step 2: Run** `npx vitest run packages/control/test/runs.test.ts`. Expected: fail.
- [ ] **Step 3: Implement** the three source files and the fakes.
- [ ] **Step 4: Run** the same command. Expected: pass.
- [ ] **Step 5: Commit** with message `Add sandbox and agent interfaces and the run service`.

### Task 7: The walker: stages, routing and nested scopes

**Files:**
- Create: `packages/control/src/engine/walker.ts`
- Test: `packages/control/test/walker-flow.test.ts`

**Interfaces:**
- Consumes: `Store`, `RunService`, `FactoryModel`, `Limits`, the prompt functions.
- Produces:

```ts
export interface WalkerDeps { store: Store; runs: RunService; model: FactoryModel; limits: Limits }
/** Walks a running task until its status is no longer "running". Never throws for a task-level problem. */
export async function walk(deps: WalkerDeps, taskId: number, signal: AbortSignal): Promise<void>;
```

`walk` is a loop. Each pass reads the task from the store, stops if its status is not `running`, performs the cursor's phase, and writes the new cursor. A task with a null cursor starts at `{ scope: [], stage: "start", phase: "transition", gate: 0 }` after the root driver's inbox receives `rootOpening`.

| Phase | What one pass does |
| --- | --- |
| `enter`, leaf staffed by the scope's worker | Find or create the visit. Ask the driver `stage` with `stageTurn(stage, null)`. Save the reply as the visit's output. Go to `gates`. |
| `enter`, leaf staffed by another worker | Find or create the visit. If the visit has no brief, ask the driver `brief` and save it. Ask the child run (this scope's path, that worker) `stage` with `stageTurn(stage, brief)`. Save the output. Put `childResult` in the driver's inbox. Go to `gates`. |
| `enter`, nested scope | Find or create the visit. If the visit has no brief, ask the driver `brief` and save it. Put `nestedOpening` in the nested driver's inbox. Move to `{ scope: [...scope, stage], stage: "start", phase: "transition" }`. |
| `gates` | Task 8. In this task: go straight to `transition`. |
| `transition` | Edges are the stage's `to`, or the scope's `start`. One edge with no `when` is followed without a question. Otherwise ask the driver `transition` with `transitionSchema` and `asTransition`. `none` blocks the task with the reason given. Record the target on the visit's `edge` and append a `transition` event. |
| following an edge to a stage | Move to `{ stage: target, phase: "enter" }` in the same scope. |
| following an edge to `end`, nested scope | Ask the nested driver `scope_report`. Save the reply as the wrapper visit's output. Put `childResult` in the parent driver's inbox. Move to the parent scope at `{ stage: wrapper, phase: "gates", gate: 0 }`. |
| following an edge to `end`, root scope | Status `done`. The task's result is the output of its last visit. `runs.destroyAll`. |

"Find or create the visit": if the stage's latest visit in this task has no output, reuse it; otherwise check both visit limits, and either block the task with a reason naming the limit and the stage, or create the visit and append `stage.entered`. This is what makes a retried pass continue rather than start again.

Errors from `ask`: `TurnBlocked` sets status `blocked`, `TurnFailed` sets `failed`, each with the message as the reason, then `runs.stopAll`. `TurnCancelled` changes nothing. Every status change appends a `task.status` event.

- [ ] **Step 1: Write the failing tests,** each building a small factory with `factoryOf`, a `MemoryStore`, a `MemorySandboxDriver` and a `ScriptedChannel`, creating a task, setting it `running`, and calling `walk`:

```ts
test("a linear blueprint visits each stage once and finishes done with the last stage's output as the result", ...)
test("the driver's first turn carries the task prompt and the outline, and no later turn repeats them", ...)
test("a stage staffed by another worker asks the driver for a brief, then gives the child the stage prompt and that brief", ...)
test("the child's output reaches the driver at the front of the driver's next turn", ...)
test("two stages with the same non-driver worker share one run and one session", ...)
test("a revisited stage reuses the same child run", ...)                                // loop a -> b -> a; same runId, resumed session
test("a conditional list is asked in declared order and the chosen edge is followed and recorded on the visit", ...)
test("a single unconditional edge is followed with no transition question", ...)
test("the answer none blocks the task with the model's reason and stops its sandboxes", ...)
test("a target that is not a declared edge is re-asked once, then the task is failed", ...)   // never enters that stage
test("a nested scope is driven by its worker's run in the parent scope, and reports the wrapper's outputs to the parent driver", ...)
test("re-entering a nested scope through a loop reuses its runs", ...)
test("a sixth visit to one stage blocks the task, naming the stage and the limit", ...)
test("a thirty-first stage visit blocks the task", ...)
test("a failed turn leaves the task failed at that stage with the cursor unchanged", ...)
test("walking a failed task again reuses the unfinished visit and does not ask for the brief a second time", ...)
test("a factory with no blueprint runs one foreman turn and is done", ...)
test("when the task finishes its sandboxes are removed and their volumes kept", ...)
test("the cursor in the store matches the stage being worked on at the moment each turn is sent", ...)   // read the store from inside the channel
```

- [ ] **Step 2: Run** `npx vitest run packages/control/test/walker-flow.test.ts`. Expected: fail.
- [ ] **Step 3: Implement `walk`.**
- [ ] **Step 4: Run** the same command. Expected: pass.
- [ ] **Step 5: Commit** with message `Walk stages, routing and nested scopes`.

### Task 8: The walker: gates

**Files:**
- Modify: `packages/control/src/engine/walker.ts`
- Test: `packages/control/test/walker-gates.test.ts`

**Interfaces:**
- Consumes: everything from Task 7, `GATE_WHEN_SCHEMA`, `GATE_ANSWER_SCHEMA`.
- Produces: no new exports. `walk` now handles phases `gates` and `awaiting`.

| Phase | What one pass does |
| --- | --- |
| `gates`, no gate at index `gate` | Go to `transition`. |
| `gates`, gate has `when` | Ask the driver `gate_when`. If it does not apply, move to the next index. |
| `gates`, gate applies or has no `when` | Create the gate record: `question` is the gate's `prompt`, `context` is the visit's output. Append `gate.opened`. Cursor phase `awaiting`. Status `waiting`. `runs.stopAll`. |
| `awaiting` | Read the open gate and its latest answer. Ask the driver `gate_answer`. If satisfied: close the gate, append `gate.closed`, move to `gates` at the next index. If not: set the gate's `question` to the follow-up, status `waiting`, `runs.stopAll`. |

A pass in `awaiting` with no open gate, or with an open gate that has no answer, sets status `waiting` and returns; it is not an error.

- [ ] **Step 1: Write the failing tests:**

```ts
test("a gate with no when opens: the task waits, the gate holds the prompt and the stage's output, and every sandbox is stopped", ...)
test("a gate whose when does not apply is skipped without waiting", ...)
test("a gate whose when applies opens", ...)
test("gates are checked in declared order, and the second opens only after the first is closed", ...)
test("a satisfying answer closes the gate and the task goes on to its transition", ...)
test("the human's answer text is in the driver's gate_answer turn", ...)
test("an unsatisfying answer keeps the gate open with the follow-up as its question, and both answers are kept", ...)
test("a gate on a nested scope's wrapper stage is asked of the parent driver after the nested scope ends", ...)
test("walking a waiting gate with no new answer leaves the task waiting and sends no turn", ...)
```

- [ ] **Step 2: Run** `npx vitest run packages/control/test/walker-gates.test.ts`. Expected: fail.
- [ ] **Step 3: Implement** the two phases.
- [ ] **Step 4: Run** `npx vitest run packages/control`. Expected: pass, Task 7's tests included.
- [ ] **Step 5: Commit** with message `Walk gates`.

### Task 9: The engine: queue, commands and recovery

**Files:**
- Create: `packages/control/src/engine/engine.ts`
- Test: `packages/control/test/engine.test.ts`

**Interfaces:**
- Consumes: `walk`, `WalkerDeps`, `routedNote`.
- Produces:

```ts
export class EngineError extends Error { code: "not_found" | "conflict" | "invalid" }
export interface TaskDetail { task: Task; gate: Gate | null; runs: Pick<Run, "id" | "scopeKey" | "worker" | "sessionId">[]; visits: Visit[] }   // no tokens
export class Engine {
  constructor(deps: WalkerDeps);
  recover(): Promise<void>;                          // call once at start-up
  submit(prompt: string): Promise<Task>;
  list(): Promise<Task[]>;
  detail(id: number): Promise<TaskDetail>;
  answer(id: number, text: string): Promise<Task>;
  route(id: number, stage: string): Promise<Task>;
  retry(id: number): Promise<Task>;
  cancel(id: number): Promise<Task>;
  remove(id: number): Promise<void>;
  idle(): Promise<void>;                             // resolves when no task is running and none is queued
  onEvent(listener: (e: TaskEvent) => void): () => void;   // every event appended through the engine's store, for log following
}
```

| Command | Accepted when | Effect |
| --- | --- | --- |
| `submit` | the prompt has a non-space character | create the task, append `task.submitted`, start the queue |
| `answer` | status `waiting` and a gate is open; text has a non-space character | add the answer to the gate, append `gate.answered`, status `queued` |
| `route` | status `blocked`, `failed`, `interrupted` or `waiting`; `stage` is a stage of the cursor's scope | close any open gate, put `routedNote` in that scope's driver inbox, cursor `{ stage, phase: "enter", gate: 0 }`, status `queued` |
| `retry` | status `failed`, `interrupted` or `blocked` | clear the reason, status `queued` |
| `cancel` | any status except `done` and `cancelled` | status `cancelled`, abort the task's signal if it is the running one, `runs.destroyAll` |
| `remove` | status `done`, `cancelled` or `failed` | `runs.deleteAll`, `store.deleteTask` |

Anything else is an `EngineError`: `not_found` for an unknown task, `invalid` for bad input (an empty prompt or answer, an unknown stage), `conflict` for a wrong status, with a message that names the task's current status. Each of `answer`, `route` and `retry` sets `queuedAt` to now.

The queue: whenever a command finishes or a walk ends, if no task is `running`, take `store.nextQueued()`, set it `running` and walk it. Only one walk is in flight. `recover` sets every `running` task to `interrupted` with the reason "the control service restarted", stops its sandboxes, then starts the queue.

- [ ] **Step 1: Write the failing tests:**

```ts
test("a submitted task runs to done and idle resolves", ...)
test("a second task stays queued until the first stops running", ...)                  // the first's channel reply is held open by a promise
test("a task waiting at a gate frees the slot, and its answer queues it behind tasks already queued", ...)
test("answer moves a waiting task on, and the answered gate is closed", ...)
test("route sends a blocked task to the named stage and tells the driver a human routed it", ...)
test("route closes an open gate", ...)
test("retry continues a failed task at the same stage", ...)
test("cancel during a turn aborts it, leaves the task cancelled, and removes its sandboxes", ...)
test("after cancel the next queued task starts", ...)
test("remove deletes a done task's records and volumes", ...)
test("recover marks a running task interrupted, stops its sandboxes, and retry then finishes it", ...)
test.each([
  ["answer with no open gate", "conflict"], ["answer with only spaces", "invalid"], ["route to a stage of another scope", "invalid"],
  ["route to an unknown stage", "invalid"], ["route a done task", "conflict"], ["retry a running task", "conflict"],
  ["cancel a done task", "conflict"], ["remove a running task", "conflict"], ["any command on an unknown id", "not_found"],
  ["submit with only spaces", "invalid"],
])("%s is refused with %s and changes nothing", ...)
test("detail never includes a run token", ...)
test("onEvent receives events in seq order", ...)
```

- [ ] **Step 2: Run** `npx vitest run packages/control/test/engine.test.ts`. Expected: fail.
- [ ] **Step 3: Implement `Engine`.** Wrap the store so every `appendEvent` also notifies listeners.
- [ ] **Step 4: Run** `npx vitest run packages/control`. Expected: pass.
- [ ] **Step 5: Commit** with message `Add the task queue, commands and restart recovery`.

### Task 10: The agent hub

**Files:**
- Create: `packages/control/src/agents/init.ts`, `packages/control/src/agents/hub.ts`
- Test: `packages/control/test/hub.test.ts`, `packages/control/test/init.test.ts`

**Interfaces:**
- Consumes: `AgentChannel`, `Store`, protocol types and parsers, `FactoryModel`.
- Produces:

```ts
// init.ts
/** Reads the worker's skills from <factoryDir>/<skill.path>, every regular file, recursively; symbolic links are skipped. */
export function buildInit(model: FactoryModel, factoryDir: string, run: Run): InitMessage;

// hub.ts
export interface HubDeps { store: Store; init: (run: Run) => InitMessage }
export class AgentHub implements AgentChannel {
  constructor(deps: HubDeps);
  /** Listens for WebSocket upgrades on AGENT_PATH. Resolves with the port in use (0 picks a free one). */
  listen(port: number, host?: string): Promise<number>;
  close(): Promise<void>;
}
```

Hub behaviour:

- An upgrade request on another path, with no bearer token, or with a token that matches no run, is answered `401` and closed. Compare tokens with `crypto.timingSafeEqual`.
- After the agent's `hello` with the right protocol number, send `init`. A `hello` with another protocol number closes the connection with code `4001`.
- One connection per run. A new connection for a run replaces the old one, which is closed; the run is then "not ready" until the new agent reports `ready`.
- `waitReady` resolves at once if the run's agent has already reported ready on the current connection. `setup_failed` rejects every waiter with a `SetupError` carrying the step and message. The timeout rejects with step `connect`.
- `turn` sends a `turn` message with a fresh `turnId`, forwards `event` messages, and resolves on the matching `result`. If the connection closes first, it resolves `{ ok: false, kind: "disconnected" }`. On abort it sends `cancel` and resolves with the agent's result, or `kind: "cancelled"` if none arrives within 10 seconds. With no ready connection it resolves `disconnected` at once.
- A message that fails `parseAgentMessage`, or names an unknown `turnId`, is ignored.

`buildInit`: `harness` comes from the worker (`promptAppend` is the worker's prompt; `tools`, `contextTokens` and `autoCompactPercent` from `harness.extensions`, absent becoming `null`). `repositories` is the factory's non-deferred repositories followed by the worker's `requiredRepos`, without duplicates by owner, name and forge. `setupCommands` is the worker's runner's.

- [ ] **Step 1: Write the failing tests,** using a real `ws` client against a hub on port 0:

```ts
test.each(["no Authorization header", "an unknown token", "the path /other"])("%s is refused with 401", ...)
test("hello is answered with the run's init message", ...)
test("hello with another protocol number closes the connection with 4001", ...)
test("waitReady resolves when the agent reports ready, and at once for an agent that is already ready", ...)
test("waitReady rejects with the step and message on setup_failed", ...)
test("waitReady rejects with step connect when no agent arrives in time", ...)
test("a turn's events arrive in order and its result resolves the turn", ...)
test("closing the connection mid-turn resolves the turn as disconnected", ...)
test("aborting sends cancel and resolves with the agent's result", ...)
test("a second connection for the same run replaces the first, and the run is not ready until it says so", ...)
test("unparseable messages and results for unknown turns are ignored", ...)
```

`init.test.ts`, with a temp folder holding two skills, one with a nested file and one with a symbolic link:

```ts
test("skills are bundled with every regular file, base64-encoded, paths with / separators", ...)
test("a symbolic link inside a skill is left out", ...)
test("repositories are the non-deferred ones plus requiredRepos, each once", ...)
test("absent harness extensions become null and the worker's prompt is promptAppend", ...)
```

- [ ] **Step 2: Run** `npx vitest run packages/control/test/hub.test.ts packages/control/test/init.test.ts`. Expected: fail.
- [ ] **Step 3: Implement** with `WebSocketServer({ noServer: true })` on a `node:http` server's `upgrade` event.
- [ ] **Step 4: Run** the same command. Expected: pass.
- [ ] **Step 5: Commit** with message `Add the agent hub`.

### Task 11: The Docker sandbox driver

**Files:**
- Create: `packages/control/src/sandbox/docker.ts`
- Test: `packages/control/test/docker.test.ts`

**Interfaces:**
- Consumes: `SandboxDriver`, `SandboxSpec`, `ComposeTarget`, `RUN_MOUNT`.
- Produces: `export class DockerSandboxDriver implements SandboxDriver { constructor(target: ComposeTarget, socketPath?: string) }` (default `/var/run/docker.sock`), and `export class DockerError extends Error { status: number }`.

Container and volume are both named `<target.project>-<spec.name>`. Requests use unversioned Docker Engine API paths, JSON bodies, over the socket:

| Method | Calls |
| --- | --- |
| `ensure` | `GET /containers/<name>/json`. On 404: `POST /volumes/create` `{ Name }`, `POST /containers/create?name=<name>`, `POST /containers/<name>/start`. If it exists and `State.Running` is false: start it. If running: nothing. |
| `stop` | `POST /containers/<name>/stop?t=10`; 304 and 404 are fine |
| `destroy` | `DELETE /containers/<name>?force=true`; 404 is fine |
| `deleteVolume` | `DELETE /volumes/<name>`; 404 is fine |

The create body: `Image` is `target.runnerImages[spec.runner.name]` (a runner with no entry is a `DockerError` naming the runner, before any request); `Env` as `K=V` strings; `Labels` `{ "ofs.project": project }`; `HostConfig` with `Binds: ["<name>:/ofs/run"]`, `NetworkMode: target.network`, `ExtraHosts: ["host.docker.internal:host-gateway"]`, `Init: true`, and, when the runner sets them, `NanoCpus` (vcpus × 1e9) and `Memory` (memoryGb × 2^30). Any other status is a `DockerError` whose message holds the engine's `message` field and never the request body, because the body holds secrets.

- [ ] **Step 1: Write the failing tests** against a fake engine: a `node:http` server listening on a socket file in a temp folder, recording each request and answering from a small in-memory map of containers and volumes:

```ts
test("ensure with nothing present creates the volume, creates the container, and starts it, in that order", ...)
test("the create body has the image for the runner, the env, the volume at /ofs/run, the network, the host gateway, and the cpu and memory limits", ...)
test("ensure starts a stopped container and creates nothing", ...)
test("ensure does nothing for a running container", ...)
test("ensure after destroy creates a new container on the same volume", ...)
test("stop, destroy and deleteVolume succeed when the thing is already gone", ...)
test("a runner with no image is refused before any request", ...)
test("an engine error carries the engine's message and none of the env values", ...)
```

The constructor takes a third, optional argument `{ command?: string[] }`, sent as the create body's `Cmd` when given; only tests use it.

Add one opt-in test, `describe.skipIf(!process.env.OFS_TEST_DOCKER)`: with a real engine, a network the test creates, a target whose image is `busybox`, and `command: ["sleep", "600"]`, check `ensure`, `stop`, `ensure`, `destroy`, `ensure`, `deleteVolume` leave the engine in the expected state, and clean up in `afterAll`.

- [ ] **Step 2: Run** `npx vitest run packages/control/test/docker.test.ts`. Expected: fail.
- [ ] **Step 3: Implement** with `http.request({ socketPath, ... })`.
- [ ] **Step 4: Run** the same command, then again with `OFS_TEST_DOCKER=1`. Expected: pass both times.
- [ ] **Step 5: Commit** with message `Add the Docker sandbox driver`.

### Task 12: The HTTP API and `ofs-ctl`

**Files:**
- Create: `packages/control/src/api.ts`, `packages/control/src/ctl.ts`
- Test: `packages/control/test/api.test.ts`, `packages/control/test/ctl.test.ts`

**Interfaces:**
- Consumes: `Engine`, `EngineError`, `TaskDetail`, `Store.listEvents`.
- Produces:

```ts
// api.ts
export function createApi(engine: Engine, store: Store): http.Server;     // the caller listens on 127.0.0.1
// ctl.ts
export interface CtlIO { out(s: string): void; err(s: string): void }
/** Returns the exit code: 0 ok, 1 the service refused or could not be reached, 2 wrong usage. */
export async function ctl(argv: string[], io: CtlIO, baseUrl?: string): Promise<number>;   // default http://127.0.0.1:<CONTROL_PORT>
```

| Route | Body | Reply |
| --- | --- | --- |
| `GET /healthz` | | `200 { ok: true }` |
| `POST /tasks` | `{ prompt }` | `201` task |
| `GET /tasks` | | `200 { tasks }` |
| `GET /tasks/:id` | | `200` `TaskDetail` |
| `POST /tasks/:id/answer` | `{ text }` | `200` task |
| `POST /tasks/:id/route` | `{ stage }` | `200` task |
| `POST /tasks/:id/retry`, `/cancel` | | `200` task |
| `DELETE /tasks/:id` | | `204` |
| `GET /tasks/:id/events?after=<seq>&follow=1` | | `200`, one JSON event per line; with `follow`, stays open and sends new events until the client disconnects |

Errors are `{ error: { code, message } }` with status 404 for `not_found`, 409 for `conflict`, 400 for `invalid`, for a body that is not a JSON object, for a body over 1 MB, and for an `:id` that is not a positive whole number; 404 for an unknown route; 500 with a generic message for anything unexpected.

`ofs-ctl` commands and their output:

| Command | Output on success |
| --- | --- |
| `submit "<prompt>"` | `Task <id> queued.` |
| `status` | one line per task: id, status, position (`<stage> (<phase>)` or `-`), the prompt's first 60 characters |
| `status <id>` | status and reason; position; the open gate's question and context if any; one line per visit (stage, visit number, chosen edge); the result when done |
| `logs <id> [-f]` | one line per event: time, type, a short text taken from the event's data |
| `answer <id> "<text>"`, `route <id> <stage>`, `retry <id>`, `cancel <id>` | `Task <id> is <status>.` |
| `delete <id>` | `Task <id> deleted.` |

A refused command prints the service's message to `err` and returns 1. Wrong usage prints a usage text and returns 2. An unreachable service prints "The control service is not reachable." and returns 1.

- [ ] **Step 1: Write the failing tests.** API, against a real server on port 0 with a `MemoryStore` engine:

```ts
test("POST /tasks creates a task and GET /tasks lists it", ...)
test("GET /tasks/:id returns the detail without any token", ...)
test("each engine error code maps to its status with the engine's message", ...)
test.each(["not json", "[]", '"x"'])("a body of %s is a 400", ...)
test("a non-numeric id is a 400 and an unknown route is a 404", ...)
test("events returns those after the given seq, one JSON object per line", ...)
test("events with follow sends an event appended after the request began, and stops when the client disconnects", ...)
```

`ofs-ctl`, against the same server: one test per row of the output table, plus:

```ts
test("status <id> shows an open gate's question", ...)
test("a refused command prints the service's message and returns 1", ...)
test.each([[], ["submit"], ["answer", "1"], ["route", "1"], ["nope"], ["status", "abc"]])("%j is wrong usage and returns 2", ...)
test("an unreachable service returns 1 with a plain message", ...)
```

- [ ] **Step 2: Run** `npx vitest run packages/control/test/api.test.ts packages/control/test/ctl.test.ts`. Expected: fail.
- [ ] **Step 3: Implement** both. `ctl.ts` ends with the same "run when invoked directly" guard `packages/compiler/src/cli.ts` uses, and uses global `fetch`.
- [ ] **Step 4: Run** the same command. Expected: pass.
- [ ] **Step 5: Commit** with message `Add the control API and ofs-ctl`.

### Task 13: Control service start-up

**Files:**
- Create: `packages/control/src/main.ts`
- Test: `packages/control/test/main.test.ts`

**Interfaces:**
- Consumes: everything in `packages/control`.
- Produces:

```ts
export interface Started { apiPort: number; agentPort: number; engine: Engine; stop(): Promise<void> }
export interface StartOverrides { store?: Store; driver?: SandboxDriver }
/** Loads the emitted files and configuration, migrates the store, recovers tasks, and listens. Throws ConfigError before listening. */
export async function start(env: Record<string, string | undefined>, overrides?: StartOverrides): Promise<Started>;
```

`start` reads `OFS_FACTORY_DIR` (default `FACTORY_DIR`), `OFS_API_PORT` (default `CONTROL_PORT`) and `OFS_AGENT_PORT` (default `AGENT_PORT`); `0` picks a free port, which the tests use. The API listens on `127.0.0.1`; the hub on all interfaces. When run directly, `main.ts` calls `start(process.env)`; on `ConfigError` it prints "Missing values in .env:" and the names, one per line, and exits 1; on `SIGTERM` and `SIGINT` it calls `stop()` and exits 0.

- [ ] **Step 1: Write the failing tests,** each writing a `factory.resolved.json` and `compose.target.json` to a temp folder and passing a `MemoryStore` and `MemorySandboxDriver`:

```ts
test("start listens on both ports and /healthz answers", ...)
test("a declared secret with no value stops start-up with a ConfigError naming it, and nothing listens", ...)
test("a task left running in the store is interrupted after start", ...)
test("stop closes both servers", ...)
test("a missing factory.resolved.json is an error naming the file", ...)
```

- [ ] **Step 2: Run** `npx vitest run packages/control/test/main.test.ts`. Expected: fail.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm run build && npm test`. Expected: pass.
- [ ] **Step 5: Commit** with message `Wire up the control service`.

### Task 14: Agent workspace preparation

**Files:**
- Create: `packages/agent/src/setup.ts`
- Test: `packages/agent/test/setup.test.ts`

**Interfaces:**
- Consumes: `RepoRef`, `SkillBundle`, `SetupStep`, `RUN_MOUNT`.
- Produces:

```ts
export class SetupFailure extends Error { step: SetupStep }
export interface Paths { root: string; workspace: string; configDir: string; pluginDir: string }
export function pathsFor(root?: string): Paths;       // <root>/workspace, <root>/claude, <root>/plugin; root defaults to RUN_MOUNT
/** Environment that lets git and gh use the token and gives commits an identity. Holds no file paths. */
export function gitEnv(worker: string, token: string | undefined): Record<string, string>;
export function checkoutDir(repo: RepoRef, all: RepoRef[]): string;       // "<name>", or "<owner>-<name>" when two repositories share a name
export async function cloneRepositories(repos: RepoRef[], paths: Paths, env: Record<string, string>, urlFor?: (r: RepoRef) => string): Promise<void>;
/** Runs the commands in one bash shell in the workspace and returns the shell's final environment. */
export async function runSetupCommands(commands: string[], paths: Paths, env: Record<string, string>): Promise<Record<string, string>>;
/** Writes the skills as a plugin named "factory". Returns the plugin folder, or null when there are no skills. */
export function installSkills(skills: SkillBundle[], paths: Paths): string | null;
export function harnessCwd(repos: RepoRef[], paths: Paths): string;       // ruling 6
```

Details:

- `gitEnv` sets `GIT_TERMINAL_PROMPT=0`, `GIT_AUTHOR_NAME` and `GIT_COMMITTER_NAME` to `ofs <worker>`, both email variables to `<worker>@ofs.invalid`, and, when a token is given, `GITHUB_TOKEN` plus a credential helper through `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_0=credential.helper` and a `GIT_CONFIG_VALUE_0` that reads the token from the `GITHUB_TOKEN` variable at use. The token's value appears in no other variable.
- `cloneRepositories` skips a checkout whose folder has a `.git`. Otherwise it removes any `<dir>.partial`, clones into `<dir>.partial`, then renames. The default `urlFor` is `https://github.com/<owner>/<name>.git`. A failed clone is a `SetupFailure` with step `clone` and git's stderr with the token's value replaced by `***`.
- `runSetupCommands` with no commands returns `env` unchanged. Otherwise it runs `bash` on a script of `set -e`, the commands one per line, then a line that writes the environment, NUL-separated, to a temp file outside the workspace. A non-zero exit is a `SetupFailure` with step `setup` and the last 2,000 characters of output.
- `installSkills` deletes and rewrites `pluginDir` every time: `.claude-plugin/plugin.json` holding `{ "name": "factory" }`, and `skills/<name>/<file path>`. A skill name or file path that is empty, absolute, or has a `..` or empty segment is a `SetupFailure` with step `skills`, and nothing is written outside `pluginDir`.

- [ ] **Step 1: Write the failing tests.** Clone tests use local bare repositories made in a temp folder and a `urlFor` that returns their paths:

```ts
test("cloneRepositories clones each repository into the workspace", ...)
test("an existing checkout is left as it is, local changes included", ...)
test("a leftover .partial folder is replaced by a clean clone", ...)
test("two repositories with the same name get owner-name folders", ...)
test("a clone that fails is a SetupFailure with step clone, and the token's value is not in the message", ...)
test("runSetupCommands returns variables the commands exported", ...)                  // ["export FOO=bar", "export PATH=/x:$PATH"]
test("commands run in the workspace, in one shell, in order", ...)                     // ["cd sub", "pwd > out.txt"] with workspace/sub present
test("a failing command stops the rest and is a SetupFailure with step setup and its output", ...)
test("an exported value containing a newline survives", ...)
test("installSkills writes the manifest and each skill's files, nested ones included, and returns the plugin folder", ...)
test("installSkills replaces what a previous start wrote", ...)
test("no skills returns null", ...)
test.each(["../x", "/etc/x", "a//b", "a/../../b", ""])("a skill file path of %j is refused and nothing is written outside the plugin folder", ...)
test("gitEnv with a token configures a credential helper that names the variable and not the value", ...)
test("harnessCwd is the checkout for one repository and the workspace for none or several", ...)
```

- [ ] **Step 2: Run** `npx vitest run packages/agent/test/setup.test.ts`. Expected: fail.
- [ ] **Step 3: Implement** with `node:child_process` `execFile` and `spawn`; no shell for git.
- [ ] **Step 4: Run** the same command. Expected: pass.
- [ ] **Step 5: Commit** with message `Prepare the agent's workspace`.

### Task 15: The Claude Code harness adapter

**Files:**
- Create: `packages/agent/src/harness/harness.ts`, `packages/agent/src/harness/claude-code.ts`
- Test: `packages/agent/test/claude-code.test.ts`, `packages/agent/test/claude-code.model.test.ts` (opt-in)

**Interfaces:**
- Consumes: `HarnessConfig`, `TurnEvent`, `TurnFailureKind`, `McpServer`; from the SDK: `query`, `Options`, `SDKMessage`.
- Produces:

```ts
// harness.ts
export interface HarnessTurn { prompt: string; sessionId: string | null; schema: Record<string, unknown> | null; maxTurns: number; signal: AbortSignal }
export type HarnessResult =
  | { ok: true; sessionId: string; text: string; structured: unknown }
  | { ok: false; sessionId: string | null; kind: TurnFailureKind; message: string };
export interface Harness { runTurn(turn: HarnessTurn, onEvent: (e: TurnEvent) => void): Promise<HarnessResult> }   // never rejects
export interface HarnessContext { config: HarnessConfig; cwd: string; configDir: string; pluginDir: string | null; baseEnv: Record<string, string>; modelBaseUrl: string; modelApiKey: string }
export function createHarness(ctx: HarnessContext): Harness;      // throws SetupFailure, step "harness", for a type other than "claude-code"

// claude-code.ts
export const DEFAULT_TOOLS: readonly string[];                     // Bash, Read, Write, Edit, Glob, Grep, Skill
export function toolsFor(config: HarnessConfig, hasSkills: boolean): string[];
export function claudeCodeEnv(ctx: HarnessContext): Record<string, string>;
export function claudeCodeOptions(ctx: HarnessContext, turn: HarnessTurn): Options;
export type QueryFn = (params: { prompt: string; options?: Options }) => AsyncIterable<SDKMessage>;
export function createClaudeCode(ctx: HarnessContext, queryFn?: QueryFn): Harness;
```

Facts about SDK 0.3.347, checked against its type definitions:

- `options.env` replaces the subprocess environment; it is not merged with `process.env`. `claudeCodeEnv` therefore starts from `ctx.baseEnv`.
- The result message has `subtype` `success`, `error_during_execution`, `error_max_turns`, `error_max_budget_usd` or `error_max_structured_output_retries`. Success carries `result` (text), `structured_output` and `session_id`. Errors carry `errors: string[]` and `session_id`.
- The first message is `type: "system"`, `subtype: "init"`, with `session_id`. Compaction is `type: "system"`, `subtype: "compact_boundary"`, with `compact_metadata.trigger` and `compact_metadata.pre_tokens`.
- Assistant messages are `type: "assistant"` with content blocks at `message.content`; text blocks have `type: "text"` and `text`, tool calls have `type: "tool_use"`, `name` and `input`. The block shapes come from the Anthropic SDK and were not checked against this version; read them defensively and skip a block of any other shape.
- MCP servers: stdio is `{ command, args?, env? }`; remote is `{ type: "http", url, headers? }`.

`claudeCodeEnv` sets, on top of `baseEnv`: `ANTHROPIC_BASE_URL` (the model URL with any trailing `/` or `/v1` removed), `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL`, `ANTHROPIC_DEFAULT_OPUS_MODEL`, `ANTHROPIC_DEFAULT_SONNET_MODEL`, `ANTHROPIC_DEFAULT_HAIKU_MODEL` (all the worker's model), `CLAUDE_CODE_MAX_CONTEXT_TOKENS` and `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` (only when the config value is not null), `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, `DISABLE_TELEMETRY`, `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS` and `CLAUDE_CODE_DISABLE_BUNDLED_SKILLS` (all `1`), and `CLAUDE_CONFIG_DIR`.

`claudeCodeOptions` is the option list in the design's section 9, with: `resume` only when there is a session id; `outputFormat` only when there is a schema; `plugins` only when `pluginDir` is not null; `abortController` tied to the turn's signal; `env` from `claudeCodeEnv`. `toolsFor` returns the config's list or the default, without `Skill` when the worker has no skills.

Mapping the message stream to a result:

| Stream | Result or event |
| --- | --- |
| assistant text block | event `text` |
| assistant tool call | event `tool`: the tool name and its input as JSON, cut to 500 characters |
| compaction boundary | event `compaction`: the trigger and the token count before |
| result `success`, no schema asked | ok, `structured: null` |
| result `success`, schema asked, `structured_output` present | ok with it |
| result `success`, schema asked, `structured_output` absent | failed, kind `error`, "no structured answer" |
| result `error_max_turns` | failed, kind `max_turns` |
| any other result subtype | failed, kind `error`, the `errors` joined |
| the stream throws or ends with no result | failed, kind `error`; kind `cancelled` when the signal is aborted |

Every failed result carries the session id seen so far, from the init message or the result.

- [ ] **Step 1: Write the failing tests** with a fake `queryFn` that yields a scripted list of messages and records the options it was given:

```ts
test("options carry model, cwd, tools, the appended prompt, empty settingSources, and permission prompts off", ...)
test("resume is set only when the turn has a session id", ...)
test("outputFormat is set only when the turn has a schema", ...)
test("plugins holds the plugin folder only when there are skills, and Skill is in tools only then", ...)
test("x-ofsc tools replace the default list", ...)
test("env starts from the base env and adds every variable in the design's table", ...)   // a base variable FOO survives
test("the model URL loses a trailing slash or /v1", ...)
test("context and compaction variables are absent when the config has null", ...)
test("a spec-shaped stdio MCP server and a url one are both passed in the SDK's shape", ...)
test("text, tool calls and compaction become events in order", ...)
test.each(/* each row of the result mapping table */)("%s", ...)
test("an error result keeps the session id from the init message", ...)
test("a thrown error after abort is cancelled, and before abort is error", ...)
test("createHarness refuses another harness type with a SetupFailure", ...)
```

The opt-in file, `describe.skipIf(!process.env.OFS_TEST_MODEL_URL)`, repeats the design's smoke checks through `createClaudeCode` in a temp folder, with model `process.env.OFS_TEST_MODEL ?? "Qwen3.8-Flash-Next-oQ6e-mtp"` and a 120-second timeout each:

```ts
test("a turn writes a file with a tool and reports a session id", ...)
test("a second turn resumes the session and recalls a word from the first without tools", ...)
test("a constrained turn returns one of three declared targets", ...)
test("with a plugin folder, the init message lists factory:<name>", ...)   // record whether bundled skills also appear; do not fail on them
```

- [ ] **Step 2: Run** `npx vitest run packages/agent/test/claude-code.test.ts`. Expected: fail.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same command. Expected: pass.
- [ ] **Step 5: Run the opt-in file** on the host: `OFS_TEST_MODEL_URL=http://127.0.0.1:8000 npx vitest run packages/agent/test/claude-code.model.test.ts`. Expected: pass. The harness refuses to run with permission prompts off as root, so do not run this as root. If the model server is not running, say so in the task report and go on; do not start it.
- [ ] **Step 6: Commit** with message `Add the Claude Code harness adapter`.

### Task 16: The agent client and entry point

**Files:**
- Create: `packages/agent/src/client.ts`
- Modify: `packages/agent/src/main.ts`
- Test: `packages/agent/test/client.test.ts`

**Interfaces:**
- Consumes: protocol types and parsers, `Harness`, `SetupFailure`, the `setup.ts` functions, `createHarness`.
- Produces:

```ts
export interface AgentClientOptions {
  url: string;                                            // "ws://control:7879"; AGENT_PATH is appended
  token: string;
  prepare: (init: InitMessage) => Promise<Harness>;       // may throw SetupFailure
  retryMs?: number;                                       // default 2000
  log?: (line: string) => void;
}
export class AgentClient { constructor(o: AgentClientOptions); start(): void; stop(): Promise<void> }
export function prepareFromEnv(env: Record<string, string | undefined>): (init: InitMessage) => Promise<Harness>;
```

Client behaviour:

- Connect with the bearer token; send `hello`. If the connection fails or closes, abort any running turn and connect again after `retryMs`, for ever, until `stop`.
- On `init`: if not yet prepared in this process, call `prepare`. On success send `ready`. On a throw, send `setup_failed` with the `SetupFailure`'s step, or step `setup` for any other error, and stay connected. On a later `init` after a reconnect, send `ready` without preparing again.
- On `turn`: run it through the harness, forwarding events, and send the result. A `turn` that arrives while one is running, or before the agent is ready, gets a failed result of kind `error` with a message saying which.
- On `cancel` for the running turn: abort its signal. The harness's result is sent as usual.
- Text that fails `parseControlMessage` is ignored.

`prepareFromEnv` is the start-up order in ruling 4: `gitEnv`, `cloneRepositories`, `runSetupCommands`, `installSkills`, then `createHarness` with `harnessCwd`, the set-up environment as `baseEnv`, and `OFS_MODEL_BASE_URL` and `OFS_MODEL_API_KEY`. `main.ts`, when run directly, requires `OFS_CONTROL_URL` and `OFS_RUN_TOKEN`, printing the missing names and exiting 1 otherwise, then starts the client and stops it on `SIGTERM`.

- [ ] **Step 1: Write the failing tests** against a small `ws` server in the test that plays the control service:

```ts
test("the client sends its token and hello, and reports ready after prepare", ...)
test("a failing prepare is reported as setup_failed with its step, and the client stays connected", ...)
test("a turn's events and result are sent back with the turn id", ...)
test("cancel aborts the running turn's signal", ...)
test("a turn sent while another is running gets a failed result", ...)
test("after the connection drops the client reconnects, and prepare is not called a second time", ...)
test("a dropped connection aborts the running turn", ...)
test("stop closes the connection and ends reconnecting", ...)
test("unparseable text from the control service is ignored", ...)
```

- [ ] **Step 2: Run** `npx vitest run packages/agent/test/client.test.ts`. Expected: fail.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm run build && npm test`. Expected: pass.
- [ ] **Step 5: Commit** with message `Add the agent client and entry point`.

### Task 17: A rehearsal of this repository's blueprint, in one process

Joins both halves with no Docker, no database and no model: the real engine, hub, API and `ofs-ctl`; the real agent client; a scripted harness in place of Claude Code.

**Files:**
- Create: `packages/control/test/rehearsal.test.ts`

**Interfaces:**
- Consumes: `start` and `StartOverrides` from Task 13, `AgentClient`, `Harness`, `ctl`, and `check` from `packages/compiler/src/compile.js` (imported by relative path, as is `packages/agent/src/client.js`).

The test defines two helpers:

- `InProcessDriver implements SandboxDriver`: `ensure` starts an `AgentClient` for the run, using `spec.env.OFS_RUN_TOKEN` and the hub's real port; `stop` and `destroy` stop it. It records what it was asked.
- `scriptedHarness(worker)`: a `Harness` that answers from the prompt and schema it is given. With a schema whose `target` has an `enum`, it picks the target the test scripted for that worker's next routing question; with the gate schemas it answers satisfied; otherwise it returns text naming the worker and counting its turns.

- [ ] **Step 1: Write the tests.** The factory is this repository's own, resolved with `check(<repo>/factory)` and written to a temp folder with a matching `compose.target.json`:

```ts
test("a task goes from submit to done through pick, the sign-off gate, implement, review and handoff", async () => {
  // ctl submit -> wait for status waiting; ctl status 1 shows the gate question
  // ctl answer 1 "approved" -> routing scripted: pick -> implement, review -> handoff
  // wait for done; the result is the foreman's handoff output
  // visits are pick 1, implement 1, review 1, handoff 1
  // three runs: foreman, engineer, reviewer; each agent was prepared exactly once per sandbox start
});
test("a review that requests changes sends the task back to implement with the same engineer session", ...)
test("asking for another improvement at the gate visits pick twice and opens the gate twice", ...)
test("rejecting at the gate ends the task with no engineer run", ...)
test("while the task waits at the gate no agent is connected, and answering starts the foreman's agent again", ...)
test("ctl logs prints the stage, gate and transition events in order", ...)
```

- [ ] **Step 2: Run** `npx vitest run packages/control/test/rehearsal.test.ts`. Expected: pass if Tasks 1 to 16 are right. A failure here is a defect in an earlier task: fix it there, with a test in that task's file that shows it.
- [ ] **Step 3: Run** `npm run build && npm test`. Expected: all pass.
- [ ] **Step 4: Commit** with message `Rehearse this repository's blueprint in one process`.

---

## Left for Plan 3

- Putting the built control service into the emitted `runtime/` folder, with its Dockerfile.
- Baking the runner agent and its own Node runtime into each runner image, with `ofs-agent` as the container's command.
- Checking the GitHub command-line tool download against a checksum, before a real token is used.
- The other findings Plan 1's review deferred: what a rebuild deletes, a failed rebuild leaving a half-written folder, and the compiler package's `main` and shipped schemas.
- The finish line: the compiled factory, under Docker Compose, opening a pull request on this repository.
