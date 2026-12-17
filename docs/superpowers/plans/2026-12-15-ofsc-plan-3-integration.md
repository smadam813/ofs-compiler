# ofsc Plan 3: Integration and the Finish Line — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the folder `ofsc build` emits run under `docker compose up`, and take this repository's own factory to the finish line: a pull request that improves this repository.

**Architecture:** A build script bundles the control service and the runner agent into `packages/compiler/dist-runtime/`. `ofsc build` copies those bundles into the emitted `runtime/` folder and writes the Dockerfiles around them, so the emitted folder needs nothing from this repository afterwards. Each runner image gets the agent and its own Node runtime from a separate build stage, and starts the agent as its command.

**Tech Stack:** As Plans 1 and 2. One new development dependency, exact version: `rolldown` 1.4.0 (already in `package-lock.json` through vitest). Images: `node:22-bookworm-slim` for the control service and for the agent build stage.

**Spec:** `docs/superpowers/specs/2026-12-14-ofsc-compose-compiler-design.md`, sections 1, 8, 11, 12, 13 and 14. Also read `docs/superpowers/plans/2026-12-15-ofsc-plan-3-carry-over.md`, which lists what Plan 2 left for this plan.

**Plan series.** Plans 1 (compiler) and 2 (runtime) are merged. This is the last plan. Tasks 1 to 9 are code. Task 10 is the finish line, run by hand with the owner.

## Global Constraints

- Work on a branch named `plan-3-integration`. Commit at the end of every task. Do not push unless the owner asks.
- Node 22, TypeScript strict, ESM only. No default exports.
- `@anthropic-ai/claude-agent-sdk` is pinned at exactly `0.3.347`, in the repository and in the emitted agent `package.json`.
- The emitted folder runs with only Docker on the host. Nothing in it refers to a path in this repository.
- `factory.resolved.json` stays free of anything specific to Docker, Compose or a harness.
- No stage of the compiler throws on bad input. A failure to write the output is a diagnostic.
- Supported runner base images are Debian- and Ubuntu-family. Any other base fails at image build with a message that says so.
- The sandbox process is not root.
- Never print or log a secret value, a run token or `GITHUB_TOKEN`. Never write one into a file in the repository or into a test.
- Unit tests call no model, no Docker engine and no database. Tests that need one are opt-in and skipped with `test.skipIf`: the existing `OFS_TEST_DATABASE_URL`, `OFS_TEST_DOCKER=1`, `OFS_TEST_MODEL_URL`, and the new `OFS_TEST_COMPOSE=1` (builds images and starts a Compose project).
- `npm test` passes on a fresh clone without `npm run build`.
- Only the owner creates the GitHub token and writes it into `.env`. Only the owner merges the pull request.

### New diagnostic codes

| Code | Sev | Rule |
| --- | --- | --- |
| OFS213 | E | Target: a secret name starts with `OFS_` and is not `OFS_MODEL_BASE_URL` or `OFS_MODEL_API_KEY`; such names are the runtime's own |
| OFS214 | E | Target: two repositories would be checked out into the same folder |
| OFS301 | E | The runtime bundles are missing; run `npm run build` |
| OFS302 | E | The output folder could not be written; a previous build is left as it was |

### Rulings this plan makes

Each is the plan author's call.

1. **The runtime is bundled, not copied as a workspace.** `rolldown` produces one file per entry point with `@ofsc/shared`, `pg` and `ws` inside. The harness SDK stays outside the agent bundle, because it ships a platform-specific binary (321 MB for one platform); the runner image installs it for Linux with `npm install`.
2. **The emitted agent `package.json` pins the SDK and its three peer packages** (`@anthropic-ai/sdk`, `@modelcontextprotocol/sdk`, `zod`) to the exact versions in this repository's `package-lock.json`. Packages below those are not locked. Accepted for the proof of concept.
3. **The compiler writes the Dockerfiles; the bundle folder holds only JavaScript and `package.json` files.** Dockerfiles are Compose-specific and belong to the emitter.
4. **Runner images get the agent through a named build context.** Each runner service declares `additional_contexts: { runtime: ./runtime }` and its Dockerfile copies from it, so the agent files exist once in the emitted folder.
5. **The runner image clears the base image's entry point** (`ENTRYPOINT []`) and sets the agent as `CMD`. A base image with its own entry point would otherwise swallow the command, and the Docker driver's command override (used by its tests) keeps working.
6. **`./factory down` stops the control service, removes every sandbox container of the project, then runs `docker compose down`.** Run volumes and the database volume are kept, so a task can be retried after the next `up`. Sandboxes left running would hold the network and make `down` fail. `README.md` gives the command that removes the volumes.
7. **`./factory up` refuses to run without `.env`, and waits for the control service to be healthy.** If it does not become healthy, the wrapper prints the last 30 lines of the control service's log and exits 1. The health check is `ofs-ctl status`.
8. **A rebuild writes a sibling folder and swaps it in.** An error before the swap leaves the previous build untouched.
9. **OFS214 is checked over all the factory's repositories, not per worker.** It can refuse a factory in which no single worker would have met the collision. Accepted: the fix is to rename nothing, only to drop the odd repository.
10. **The control service redacts secret values in what it writes to the event log and in failure messages**, using the same rule as the agent (values of 6 characters or more). A worker's answer passed to another worker is not redacted (carry-over, "Declined to judge").
11. **MCP servers whose `env` or `headers` refer to secrets stay untested.** This repository's factory declares none.

## Review Focus

Conditions the design implies but no happy-path test would exercise. Each has a test in the task named.

1. **`./factory up` with no `.env`, or with a value missing.** Expect a message that names the file or the missing names and exit code 1; never a control service restarting silently in the background. (Tasks 8, 9)
2. **`ofsc build` on a fresh clone where `npm run build` was never run.** Expect OFS301 and nothing written. (Task 6)
3. **A rebuild that fails half-way** (an unreadable file inside a skill folder). Expect OFS302, and the previous build and its `.env` exactly as they were. (Task 4)
4. **A runner base image that is not Debian or Ubuntu, an architecture with no pinned checksum, or a GitHub CLI download that does not match its checksum.** Expect the image build to stop with a message that names the cause. (Task 7)
5. **`./factory down` while a task is running or waiting, then `up`.** Expect no sandbox left behind, the task shown as interrupted or waiting, and `retry` or `answer` to continue it from its volume. (Tasks 8, 9)

## File Structure

```text
scripts/
  prepare-compiler.mjs            # bundles the runtime, copies the schemas into the compiler package
packages/shared/src/
  checkout.ts                     # checkoutDir, moved here from the agent
  redact.ts                       # redactor, moved here from the agent
packages/compiler/
  dist-runtime/                   # build output, not committed
    control/{main.js,ctl.js,package.json}
    agent/{agent.js,package.json}
  schemas/                        # build output, not committed: a copy of /schemas
  src/index.ts                    # the package's entry: check, build, types
  src/emit/control-dockerfile.ts  # renderControlDockerfile
  src/emit/runtime.ts             # findRuntimeDir, copyRuntime
  test/fixtures/runtime/          # a stand-in bundle folder for unit tests
  test/fixtures/hello/            # a factory with no repository and no blueprint
  test/bundles.test.ts            # runs the real bundles; skipped when not built
  test/wrapper.test.ts            # runs the wrapper against a fake docker
  test/compose.e2e.test.ts        # opt-in: OFS_TEST_COMPOSE=1
```

---

### Task 1: Runtime loose ends

Four small fixes the carry-over file marks "Plan 3", plus ruling 10.

**Files:**
- Create: `packages/shared/src/redact.ts`
- Modify: `packages/shared/src/index.ts`, `packages/agent/src/setup.ts` (import `redactor` and `MIN_REDACTED_LENGTH` from `@ofsc/shared`, re-export both), `packages/control/src/model.ts`, `packages/control/src/runs.ts`, `packages/agent/src/harness/claude-code.ts`
- Test: `packages/control/test/model.test.ts`, `packages/control/test/runs.test.ts`, `packages/agent/test/claude-code.test.ts`

**Interfaces:**
- Produces, in `@ofsc/shared`: `export const MIN_REDACTED_LENGTH = 6;` and `export function redactor(env: Record<string, string>, names: string[]): (text: string) => string` — moved unchanged.
- `loadEmitted(dir)` keeps its signature and now throws `Error` for a malformed `compose.target.json`.

- [ ] **Step 1: Write the failing tests.**

```ts
// model.test.ts — each case writes a folder with a valid factory.resolved.json and one bad compose.target.json
test.each([
  [{ target: "azure" }, "target"],
  [{ project: "" }, "project"],
  [{ network: 5 }, "network"],
  [{ controlUrl: "http://control:7879" }, "controlUrl"],      // must start with ws:// or wss://
  [{ runnerImages: { node: "" } }, "runnerImages"],
  [{ runnerImages: {} }, "runner \"node\""],                    // a worker's runner has no image
])("loadEmitted refuses a compose target with a bad %o", (patch, named) => {
  expect(() => loadEmitted(dirWithTarget({ ...GOOD_TARGET, ...patch }))).toThrow(new RegExp(`compose\\.target\\.json.*${named}`));
});

// runs.test.ts
test("a driver error ends the turn in the log and fails the task with its message", async () => {
  // driver.ensure rejects with new DockerError("docker: could not create container: no such image", 404)
  const err = await ask().catch((e) => e);
  expect(err).toBeInstanceOf(TurnFailed);
  expect(err.message).toContain("could not start the sandbox: docker: could not create container: no such image");
  expect(types(events)).toEqual(["turn.started", "turn.finished"]);            // one attempt; not retried
  expect(last(events).data).toMatchObject({ ok: false, kind: "error" });
});
test("a worker with no known runner also gets turn.finished", ...)            // types end with "turn.finished"
test("secret values are redacted in the event log and in the failure message", async () => {
  // secrets: GITHUB_TOKEN = "ghp_abcdef123456"; the channel streams { kind: "text", text: "token ghp_abcdef123456" }
  // and the turn fails twice with message "auth failed for ghp_abcdef123456"
  const err = await ask().catch((e) => e);
  expect(err.message).toContain("auth failed for ***");
  expect(JSON.stringify(events)).not.toContain("ghp_abcdef123456");
});

// claude-code.test.ts
test("success with no session id is a failed turn", async () => {
  // the stream yields only { type: "result", subtype: "success", result: "ok" }
  expect(await run()).toEqual({ ok: false, sessionId: null, kind: "error", message: "the harness reported success without a session id" });
});
```

- [ ] **Step 2: Run** `npx vitest run packages/control/test/model.test.ts packages/control/test/runs.test.ts packages/agent/test/claude-code.test.ts`. Expected: the new tests fail.
- [ ] **Step 3: Implement.**
  - `loadEmitted`: check `target === "compose"`; `project`, `network`, `controlUrl` are non-empty strings; `controlUrl` starts with `ws://` or `wss://`; `runnerImages` is an object whose values are non-empty strings; every `runner` named by a worker in the factory is a key of `runnerImages`. Each failure throws `Error("compose.target.json: <field> ...")`.
  - `RunService.ask`, step 1's `catch`: every path calls `finish` before it throws. A `DockerError` becomes `TurnFailed("<worker> failed at stage <stage>: could not start the sandbox: <message>")`. Anything else is rethrown after `finish({ ok: false, kind: "error", message })`.
  - `RunService`: build one redactor per `ask` from `sandboxVariables(run)` (names with `secret: true`). Apply it to `turn.event` text, to the `message` of every `turn.finished`, and to the message of every `TurnFailed` and `TurnBlocked` thrown from `ask`.
  - `createClaudeCode`: on `success`, a `null` session id returns the failure in the test instead of `sessionId: ""`.
- [ ] **Step 4: Run** `npm test`. Expected: all pass.
- [ ] **Step 5: Commit** with message `Close runtime loose ends before real containers`.

---

### Task 2: A flag on the gate instead of a scan of the event log

**Files:**
- Modify: `packages/control/src/records.ts`, `packages/control/src/store/store.ts`, `packages/control/src/store/memory.ts`, `packages/control/src/store/pg.ts`, `packages/control/src/engine/walker.ts`
- Test: `packages/control/test/store-contract.ts`, `packages/control/test/walker-gates.test.ts`

**Interfaces:**
- Produces: `Gate` gains `announced: boolean` (`false` at creation). `updateGate`'s patch type gains `"announced"`.

- [ ] **Step 1: Write the failing tests.**

```ts
// store-contract.ts
test("a gate starts unannounced and the flag can be set", async () => {
  const g = await store.createGate(gateInput); expect(g.announced).toBe(false);
  expect((await store.updateGate(g.id, { announced: true })).announced).toBe(true);
});
// walker-gates.test.ts
test("opening a gate does not read the event log", async () => {
  const spy = vi.spyOn(store, "listEvents"); await walkToOpenGate(); expect(spy).not.toHaveBeenCalled();
});
test("a pass repeated after an interruption announces the gate once", ...)   // exactly one "gate.opened" event
```

- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.** A third entry in `MIGRATIONS`: `alter table gates add column announced boolean not null default false;`. In the walker, replace the `listEvents` scan: when `!gate.announced`, append `gate.opened`, then `updateGate(gate.id, { announced: true })`, in that order.
- [ ] **Step 4: Run** `npm test`; with a database at hand also `OFS_TEST_DATABASE_URL=... npx vitest run packages/control/test/store-pg.test.ts`. Expected: pass.
- [ ] **Step 5: Commit** with message `Mark an announced gate on the gate itself`.

---

### Task 3: Two compiler diagnostics

**Files:**
- Create: `packages/shared/src/checkout.ts`
- Modify: `packages/shared/src/index.ts`, `packages/agent/src/setup.ts` (import `checkoutDir` from `@ofsc/shared` and re-export it), `packages/compiler/src/target/compose-check.ts`
- Test: `packages/compiler/test/target-compose.test.ts`

**Interfaces:**
- Produces, in `@ofsc/shared`: `export function checkoutDir(repo: RepoRef, all: RepoRef[]): string` — moved unchanged.

- [ ] **Step 1: Write the failing tests.**

```ts
test.each(["OFS_RUN_TOKEN", "OFS_CONTROL_URL", "OFS_DATABASE_URL", "OFS_MAX_VISITS_PER_TASK"])("secret %s is refused", (name) => {
  expect(codes(withSecrets([name]))).toEqual(["OFS213"]);
});
test.each(["OFS_MODEL_API_KEY", "OFS_MODEL_BASE_URL", "GITHUB_TOKEN", "OFSX", "MY_OFS_KEY"])("secret %s is allowed", (name) => {
  expect(codes(withSecrets([name]))).toEqual([]);
});
test("repositories that share a checkout folder are refused, once, naming both", () => {
  const d = diags(withRepos(["x/app", "y/app", "z/x-app"]));
  expect(d.map((x) => x.code)).toEqual(["OFS214"]); expect(d[0]!.message).toContain("x/app"); expect(d[0]!.message).toContain("z/x-app");
});
test("repositories with the same name and different owners are fine", () => { expect(codes(withRepos(["x/app", "y/app"]))).toEqual([]); });
```

- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement** both in `checkComposeTarget`, reported against `factory.yaml`. OFS213 covers `f.secretNames` and every worker's `harness.auth.secretName`. OFS214 groups `f.repositories` (deferred ones included) by `checkoutDir(r, f.repositories)`.
- [ ] **Step 4: Run** `npm test`. Expected: pass, the dogfood test included.
- [ ] **Step 5: Commit** with message `Refuse runtime-owned secret names and colliding checkouts`.

---

### Task 4: A rebuild that cannot leave half a folder

**Files:**
- Modify: `packages/compiler/src/emit/index.ts`, `packages/compiler/src/compile.ts`
- Test: `packages/compiler/test/emit.test.ts`, `packages/compiler/test/compile.test.ts`

**Interfaces:**
- `emitCompose` keeps its signature; it may throw on an I/O error, and then `outDir` is as it was before the call.
- `build` catches that and reports OFS302 with the error's message.

- [ ] **Step 1: Write the failing tests.**

```ts
test("a rebuild that fails leaves the previous build and its .env untouched", () => {
  const out = build({}); writeFileSync(join(out, ".env"), "GITHUB_TOKEN=kept\n");
  const before = listing(out);                                            // relative path -> content, every file
  const tree = treeWithSkill(); chmodSync(join(tree, "skills/testing/notes.txt"), 0o000);   // an extra file the loader never reads
  const r = buildTree(tree, out);
  expect(errorCodes(r.diagnostics)).toEqual(["OFS302"]);
  expect(listing(out)).toEqual(before);
  expect(readdirSync(dirname(out)).filter((n) => n.includes(".ofsc-"))).toEqual([]);   // no temporary folder left
});
test("a first build that fails leaves no folder", ...)                    // existsSync(out) is false
test("a rebuild keeps .env and drops a stale file", ...)                  // the existing behaviour, still true
```

Skip the first two with `test.skipIf(process.getuid?.() === 0)`: root can read a mode-000 file.

- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.** `emitCompose` writes everything into `<out>.ofsc-new-<pid>` (a sibling, so the rename stays on one disk), copies an existing `<out>/.env` into it, renames `<out>` to `<out>.ofsc-old-<pid>`, renames the new folder to `<out>`, then removes the old one. Any error removes the new folder, puts the old one back if it was moved, and is rethrown.
- [ ] **Step 4: Run** `npm test`. Expected: pass.
- [ ] **Step 5: Commit** with message `Swap a finished build in instead of writing in place`.

---

### Task 5: Bundle the runtime and finish the compiler package

**Files:**
- Create: `scripts/prepare-compiler.mjs`, `packages/compiler/src/index.ts`, `packages/compiler/test/bundles.test.ts`
- Modify: `package.json` (devDependency `rolldown` `1.4.0`; script `"build": "tsc -b packages/shared packages/compiler packages/control packages/agent && node scripts/prepare-compiler.mjs"`), `packages/compiler/package.json` (`"types": "dist/index.d.ts"`, `"files": ["dist", "dist-runtime", "schemas"]`), `packages/compiler/src/validate/schema.ts`, `.gitignore` (add `dist-runtime` and `packages/compiler/schemas`)

**Interfaces:**
- Produces on disk, under `packages/compiler/dist-runtime/`:
  - `control/main.js`, `control/ctl.js`, `control/package.json` = `{ "name": "ofs-control-runtime", "private": true, "type": "module" }`
  - `agent/agent.js`, `agent/package.json` = `{ "name": "ofs-agent-runtime", "private": true, "type": "module", "dependencies": { ... } }` with exactly four dependencies: `@anthropic-ai/claude-agent-sdk` `0.3.347`, and `@anthropic-ai/sdk`, `@modelcontextprotocol/sdk`, `zod` at the versions under `node_modules/<name>` in the root `package-lock.json`.
- Produces: `packages/compiler/schemas/0.2.0/*`, a copy of `schemas/0.2.0/`.
- Produces, from `@ofsc/compiler`: `check`, `build`, `main`, and the types `CompileResult`, `Diagnostic`.

- [ ] **Step 1: Write the failing test** `bundles.test.ts`. The whole file is under `describe.skipIf(!existsSync(RUNTIME))`, where `RUNTIME` is `packages/compiler/dist-runtime`.

```ts
const node = (file: string, args: string[], env = {}) => spawnSync(process.execPath, [join(RUNTIME, file), ...args], { env: { PATH: process.env.PATH, ...env }, encoding: "utf8" });
test("ofs-ctl with no arguments prints its usage and exits 2", () => { const r = node("control/ctl.js", []); expect(r.status).toBe(2); expect(r.stderr).toContain("submit"); });
test("ofs-control with no factory folder exits 1 and says what it could not read", () => {
  const r = node("control/main.js", [], { OFS_FACTORY_DIR: "/nonexistent" }); expect(r.status).toBe(1); expect(r.stderr).toContain("factory.resolved.json");
});
test("ofs-agent with no environment exits 1 and names what is missing", () => {
  const r = node("agent/agent.js", []); expect(r.status).toBe(1); expect(r.stderr).toContain("OFS_CONTROL_URL");
});
test("the agent bundle leaves the harness SDK outside and nothing else", () => {
  const text = readFileSync(join(RUNTIME, "agent/agent.js"), "utf8");
  expect(text).toContain('from "@anthropic-ai/claude-agent-sdk"'); expect(text).not.toContain("@ofsc/shared"); expect(text).not.toMatch(/from "ws"/);
});
test("the agent package pins the SDK and its peers exactly", () => {
  const deps = JSON.parse(readFileSync(join(RUNTIME, "agent/package.json"), "utf8")).dependencies;
  expect(Object.keys(deps).sort()).toEqual(["@anthropic-ai/claude-agent-sdk", "@anthropic-ai/sdk", "@modelcontextprotocol/sdk", "zod"]);
  expect(deps["@anthropic-ai/claude-agent-sdk"]).toBe("0.3.347"); for (const v of Object.values(deps)) expect(v).toMatch(/^\d+\.\d+\.\d+$/);
});
test("the compiler package would ship its entry, the bundles and the schemas", () => {
  const files = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json"], { cwd: COMPILER, encoding: "utf8" }))[0].files.map((f) => f.path);
  for (const f of ["dist/index.js", "dist/cli.js", "dist-runtime/control/main.js", "dist-runtime/agent/agent.js", "schemas/0.2.0/factory.schema.json"]) expect(files).toContain(f);
});
```

- [ ] **Step 2: Run** `npm run build && npx vitest run packages/compiler/test/bundles.test.ts`. Expected: fail, since nothing writes `dist-runtime`.
- [ ] **Step 3: Write `scripts/prepare-compiler.mjs`.** It removes and rewrites `dist-runtime/` and `packages/compiler/schemas/`. Three `rolldown` builds from the TypeScript sources (`packages/control/src/main.ts`, `packages/control/src/ctl.ts`, `packages/agent/src/main.ts`): `format: "esm"`, `platform: "node"`, `@ofsc/shared` aliased to `packages/shared/src/index.ts`, one output file each with no code splitting. External for all three: `pg-native`, `pg-cloudflare`, `bufferutil`, `utf-8-validate`. External for the agent only: `@anthropic-ai/claude-agent-sdk`. The script exits non-zero with the package's name if a peer version is not in the lock file.
- [ ] **Step 4: Add `src/index.ts`** with the exports above. In `schema.ts`, use the repository's `schemas/0.2.0/` when it exists, else the package's own `schemas/0.2.0/` (`../../schemas/0.2.0/` from the module).
- [ ] **Step 5: Run** `npm run build && npm test`. Expected: all pass. Then run `npm test` after `rm -rf packages/compiler/dist-runtime`; expected: pass, with `bundles.test.ts` skipped. Rebuild afterwards.
- [ ] **Step 6: Commit** with message `Bundle the runtime into the compiler package`.

---

### Task 6: Emit `runtime/`

**Files:**
- Create: `packages/compiler/src/emit/control-dockerfile.ts`, `packages/compiler/src/emit/runtime.ts`, `packages/compiler/test/fixtures/runtime/{control/main.js,control/ctl.js,control/package.json,agent/agent.js,agent/package.json}` (one-line stand-ins)
- Modify: `packages/compiler/src/emit/index.ts`, `packages/compiler/src/emit/compose-yaml.ts`, `packages/compiler/src/compile.ts`, `packages/compiler/src/cli.ts`, `packages/compiler/test/helpers.ts`
- Test: `packages/compiler/test/emit.test.ts`, `packages/compiler/test/compile.test.ts`, the `valid-full` snapshot folder (add `runtime/Dockerfile`)

**Interfaces:**
- Produces:

```ts
export const CONTROL_BASE_IMAGE = "node:22-bookworm-slim";               // control-dockerfile.ts
export function renderControlDockerfile(): string;
export const RUNTIME_FILES = ["control/main.js", "control/ctl.js", "control/package.json", "agent/agent.js", "agent/package.json"] as const;   // runtime.ts
export function defaultRuntimeDir(): string;                             // packages/compiler/dist-runtime, from import.meta.url
export function checkRuntimeDir(dir: string, diags: Diagnostics): boolean;   // OFS301 naming the first missing file; at most one
export interface BuildOptions { runtimeDir?: string }
export function build(root: string, outDir: string, options?: BuildOptions): CompileResult;
export function emitCompose(f: ResolvedFactory, tree: RawTree, outDir: string, runtimeDir: string): void;
```

- The test helpers pass `runtimeDir: test/fixtures/runtime` everywhere they call `build` or `emitCompose`.
- Emitted `runtime/` holds `Dockerfile`, `control/` and `agent/`, the last two copied byte for byte.

- [ ] **Step 1: Write the failing tests.**

```ts
test("build without runtime bundles reports OFS301 and writes nothing", () => {
  const out = freshOut(); const r = build(FULL, out, { runtimeDir: join(tmp(), "missing") });
  expect(errorCodes(r.diagnostics)).toEqual(["OFS301"]); expect(r.diagnostics[0]!.message).toContain("npm run build"); expect(existsSync(out)).toBe(false);
});
test("the emitted runtime folder is the bundles plus a Dockerfile", () => {
  const out = build({}); for (const f of RUNTIME_FILES) expect(readFileSync(join(out, "runtime", f))).toEqual(readFileSync(join(FIXTURE_RUNTIME, f)));
  expect(readdirSync(join(out, "runtime")).sort()).toEqual(["Dockerfile", "agent", "control"]);
});
test("the control image runs the bundle and has ofs-ctl on its path", () => {
  const d = renderControlDockerfile();
  expect(d.startsWith("FROM node:22-bookworm-slim\n")).toBe(true);
  expect(d).toContain("COPY control/ /opt/ofs-control/"); expect(d).toContain("/usr/local/bin/ofs-ctl"); expect(d).toContain('CMD ["node", "/opt/ofs-control/main.js"]');
  expect(d).not.toContain("agent");
});
test("the control service has a health check that asks its own API", () => {
  expect(compose({}).services.control.healthcheck).toEqual({ test: ["CMD", "ofs-ctl", "status"], interval: "2s", timeout: "5s", retries: 30 });
});
test("the README no longer says the runtime is missing, and says how to remove volumes", () => {
  const readme = readFileSync(join(build({}), "README.md"), "utf8");
  expect(readme).not.toContain("supplied by the build"); expect(readme).toContain("docker volume ls -q --filter label=ofs.project=ofs-");
});
```

- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.** `ofs-ctl` in the image is a two-line `sh` script that runs `exec node /opt/ofs-control/ctl.js "$@"`. `build` calls `checkRuntimeDir` after `checkOutDir` and before `emitCompose`. The command line uses `defaultRuntimeDir()`. The README's "Runtime" section is replaced by one that says what `down` keeps and gives `docker volume rm $(docker volume ls -q --filter label=ofs.project=<project>)` for removing run volumes.
- [ ] **Step 4: Run** `npm test -- -u` once to write the new snapshot files, read the diff of `__snapshots__/valid-full/` to confirm only the expected lines changed, then `npm test`. Expected: pass.
- [ ] **Step 5: Commit** with message `Emit the runtime folder and the control image`.

---

### Task 7: Runner images that start the agent

**Files:**
- Modify: `packages/compiler/src/emit/runner-dockerfile.ts`, `packages/compiler/src/emit/compose-yaml.ts`
- Test: `packages/compiler/test/emit.test.ts`, the `valid-full` snapshot folder

**Interfaces:**
- Produces: `export const AGENT_NODE_IMAGE = "node:22-bookworm-slim";`, `export const GITHUB_CLI_SHA256: Record<"amd64" | "arm64", string>;`
- In an image: the agent at `/opt/ofs-agent/` (`agent.js`, `node_modules/`, `node`), started by `CMD ["/opt/ofs-agent/node", "/opt/ofs-agent/agent.js"]` as user `ofs` in `/ofs`.

- [ ] **Step 1: Record the checksums.** Run `curl -fsSL https://github.com/cli/cli/releases/download/v2.62.0/gh_2.62.0_checksums.txt | grep -E 'linux_(amd64|arm64)\.tar\.gz$'` and copy the two SHA-256 values into `GITHUB_CLI_SHA256`. Expected: two lines, each a 64-character hex value and a file name.
- [ ] **Step 2: Write the failing tests.**

```ts
const d = renderRunnerDockerfile({ ...runner, image: "ubuntu:24.04", arch: "aarch64" });
test("the agent is installed in its own stage, for the runner's platform", () => {
  expect(d.startsWith("FROM --platform=linux/arm64 node:22-bookworm-slim AS agent\n")).toBe(true);
  expect(d).toContain("COPY --from=runtime agent/ /opt/ofs-agent/"); expect(d).toContain("npm install --omit=dev --no-audit --no-fund");
  expect(d).toContain("FROM --platform=linux/arm64 ubuntu:24.04\n"); expect(d).toContain("COPY --from=agent /opt/ofs-agent /opt/ofs-agent");
});
test("the image clears the base entry point and starts the agent as the ofs user", () => {
  const tail = d.trimEnd().split("\n").slice(-4);
  expect(tail).toEqual(["WORKDIR /ofs", "USER ofs", "ENTRYPOINT []", 'CMD ["/opt/ofs-agent/node", "/opt/ofs-agent/agent.js"]']);
});
test("the GitHub CLI download is checked against a pinned checksum", () => {
  for (const sum of Object.values(GITHUB_CLI_SHA256)) { expect(sum).toMatch(/^[0-9a-f]{64}$/); expect(d).toContain(sum); }
  expect(d).toContain("sha256sum -c -"); expect(d).not.toMatch(/curl[^\n]*\|\s*tar/);       // never unpacked straight from the network
  expect(d).toContain("ofsc: no pinned GitHub CLI checksum for architecture");
});
test("a base image without apt-get stops the build with a clear message", () => {
  expect(d).toContain("ofsc: runner base images must be Debian or Ubuntu");
});
test("the Dockerfile says what it relies on", () => { expect(d).toContain("# Needs GNU coreutils (env -0) and bash"); });
test("each runner service gets the runtime folder as a named build context", () => {
  expect(compose({}).services["runner-linux-standard"].build).toEqual({ context: "./runners/linux-standard", additional_contexts: { runtime: "./runtime" } });
});
```

- [ ] **Step 3: Run them and see them fail.**
- [ ] **Step 4: Implement.** The agent stage runs `npm install` in `/opt/ofs-agent`, then copies its own `node` binary to `/opt/ofs-agent/node`. The final stage: check for `apt-get` first (`command -v apt-get >/dev/null || { echo "ofsc: runner base images must be Debian or Ubuntu" >&2; exit 1; }`); install `git ca-certificates curl bash`; download the GitHub CLI tarball to a file, choose the checksum with a `case` on `dpkg --print-architecture`, verify, then unpack. A runner with no `arch` has no `--platform` on either `FROM`.
- [ ] **Step 5: Run** `npm test -- -u`, read the snapshot diff, then `npm test`. Expected: pass.
- [ ] **Step 6: Commit** with message `Bake the runner agent into runner images`.

---

### Task 8: The wrapper's `up` and `down`

**Files:**
- Modify: `packages/compiler/src/emit/wrapper.ts`
- Create: `packages/compiler/test/wrapper.test.ts`
- Test: also the `valid-full` snapshot of `factory`

**Interfaces:**
- `renderWrapper(f)` now uses `composeProject(f)` for the sandbox label filter `label=ofs.project=<project>`.

- [ ] **Step 1: Write the failing tests.** Each writes the wrapper for the `valid-full` factory into a temporary folder and runs it with `sh`, with a fake `docker` first on `PATH`. The fake appends its arguments as one line to `$FAKE_LOG`, prints `c1` and `c2` on separate lines when its first argument is `ps`, and exits with `$FAKE_UP_STATUS` (default 0) when its arguments contain `up`.

```ts
test("the script parses", () => { expect(spawnSync("sh", ["-n", wrapper]).status).toBe(0); });
test("up without .env exits 1, names the file, and never calls docker", () => {
  const r = run(["up"]); expect(r.status).toBe(1); expect(r.stderr).toContain(".env.example"); expect(log()).toEqual([]);
});
test("up builds every image, then starts and waits", () => {
  touchEnv(); expect(run(["up"]).status).toBe(0);
  expect(log()).toEqual(["compose --profile runners build", "compose up -d --wait"]);
});
test("up that never becomes healthy shows the control log and exits 1", () => {
  touchEnv(); const r = run(["up"], { FAKE_UP_STATUS: "1" }); expect(r.status).toBe(1); expect(log().at(-1)).toBe("compose logs --tail 30 control");
});
test("down stops the control service, removes the sandboxes, then takes the project down", () => {
  run(["down"]);
  expect(log()).toEqual(["compose stop control", "ps -aq --filter label=ofs.project=ofs-acme-engineering", "rm -f c1 c2", "compose down"]);
});
test("down with no sandboxes skips the removal", ...)          // the fake prints nothing for ps; no "rm" line
test("submit passes its arguments through unchanged", () => {
  run(["submit", "fix the  typo; rm -rf /"]); expect(log()).toEqual(["compose exec -T control ofs-ctl submit fix the  typo; rm -rf /"]);
});
```

- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement** in `renderWrapper`, following rulings 6 and 7. The `.env` message is `factory: no .env file here. Copy .env.example to .env and fill in every value.`
- [ ] **Step 4: Run** `npm test -- -u`, read the snapshot diff, then `npm test`. Expected: pass.
- [ ] **Step 5: Commit** with message `Make up wait for health and down remove sandboxes`.

---

### Task 9: The emitted folder under real Docker Compose

Opt-in. This is where the bundles, the images, the Docker driver and the agent first run together.

**Files:**
- Create: `packages/compiler/test/fixtures/hello/factory.yaml`, `packages/compiler/test/fixtures/hello/workers/foreman/worker.md`, `packages/compiler/test/compose.e2e.test.ts`

**Interfaces:**
- Consumes: the built command line (`packages/compiler/dist/cli.js`) and bundles. Run `npm run build` first.
- The `hello` factory: name `hello`, no repositories, no blueprint, no runner (so the built-in default, `debian:bookworm`), one worker `foreman` with `workerRole: foreman`, harness `claude-code`, model `Qwen3.8-Flash-Next-oQ6e-mtp`, `auth: { source: environment }`, `x-ofsc: { contextTokens: 1048576, autoCompactPercent: 40 }`.

- [ ] **Step 1: Write the test file**, all under `describe.skipIf(!process.env.OFS_TEST_COMPOSE)`, tests run in order, with a 15-minute timeout on the first. `beforeAll` builds `hello` into a temporary folder with the real command line. `afterAll` runs `./factory down` and removes the project's volumes and images.

```ts
test("up with no .env exits 1 and starts nothing", ...)                 // stderr contains ".env.example"; `docker compose ps -q` prints nothing
test("up with a value missing exits 1 and names it", ...)               // .env has OFS_MODEL_BASE_URL only; stderr contains "OFS_MODEL_API_KEY"
test("up with a full .env becomes healthy", ...)                        // OFS_MODEL_BASE_URL = OFS_TEST_MODEL_URL with its host replaced by host.docker.internal, or http://host.docker.internal:8000 when unset; key "local"; exit 0
test("status answers through the wrapper", ...)                         // ./factory status exits 0
test("the runner image is fit to be a sandbox", () => {
  const sh = (cmd: string) => execFileSync("docker", ["run", "--rm", "ofs-hello-runner-ofsc-default", "bash", "-c", cmd], { encoding: "utf8" });
  expect(sh("id -un").trim()).toBe("ofs"); expect(sh("/opt/ofs-agent/node --version")).toMatch(/^v22\./);
  expect(sh("gh --version")).toContain("2.62.0"); expect(sh("git --version")).toContain("git version");
  expect(sh("env -0 | tr '\\0' '\\n' | grep -c ^HOME=").trim()).toBe("1"); expect(sh("touch /ofs/run/x && echo ok").trim()).toBe("ok");
});
test("the agent in the image refuses to start without its environment", ...)   // docker run --rm <image> exits 1; stderr contains "OFS_CONTROL_URL"

describe.skipIf(!process.env.OFS_TEST_MODEL_URL)("with the local model", () => {
  test("a submitted task runs in a sandbox and finishes", ...)          // ./factory submit "Reply with the single word ready."; poll ./factory status <id> every 5 s, up to 10 min, until it shows done
  test("its log shows the turn start and finish", ...)                  // ./factory logs <id> contains "turn.started" and "turn.finished"
  test("down leaves no sandbox, and the task is still there after up", ...)   // docker ps -aq --filter label=ofs.project=ofs-hello prints nothing; after ./factory up, status <id> still shows done
  test("delete removes the task's volume", ...)                         // docker volume ls -q --filter label=ofs.project=ofs-hello prints nothing after ./factory delete <id>
});
```

- [ ] **Step 2: Run** `npm run build && OFS_TEST_COMPOSE=1 npx vitest run packages/compiler/test/compose.e2e.test.ts`. Expected: the tests outside the model block pass. A failure is a defect in an earlier task or in Plan 2's code: fix it there, with a unit test in that code's own test file that shows it, and note it in the commit message.
- [ ] **Step 3: Run it again with the model:** `OFS_TEST_COMPOSE=1 OFS_TEST_MODEL_URL=http://127.0.0.1:8000 npx vitest run packages/compiler/test/compose.e2e.test.ts`. Expected: all pass. The oMLX server must be running on the host.
- [ ] **Step 4: Run** `OFS_TEST_DOCKER=1 npx vitest run packages/control/test/docker.test.ts` and `npm test`. Expected: pass.
- [ ] **Step 5: Commit** with message `Run the emitted folder under Docker Compose`.

---

### Task 10: The finish line

Run by hand, with the owner present. No code is planned; a defect found here is fixed where it lives, with a test, in its own commit.

**Files:**
- Modify: `docs/superpowers/specs/2026-12-14-ofsc-compose-compiler-design.md` (a new subsection at the end of section 12, and "Still not covered" brought up to date)

- [ ] **Step 1: Build the factory.** Run `npm run build && node packages/compiler/dist/cli.js build factory -o build/ofs-compiler`. Expected: `0 error(s), 0 warning(s)`. `build/` is already ignored by git.
- [ ] **Step 2: Ask the owner for the token.** The owner creates a fine-grained GitHub token limited to `smadam813/ofs-compiler` with Contents and Pull requests set to read and write, copies `build/ofs-compiler/.env.example` to `.env`, and fills it in: `OFS_MODEL_BASE_URL=http://host.docker.internal:8000`, `OFS_MODEL_API_KEY=local`, and the token. Do not read, print or copy `.env`.
- [ ] **Step 3: Start it.** In `build/ofs-compiler`: `./factory up`. Expected: exit 0. Then check the model from a sandbox's point of view: `docker run --rm --network ofs-ofs-compiler --add-host host.docker.internal:host-gateway ofs-ofs-compiler-runner-node curl -fsS http://host.docker.internal:8000/v1/models`. Expected: JSON that lists `Qwen3.8-Flash-Next-oQ6e-mtp`.
- [ ] **Step 4: Submit.** `./factory submit "Find one small improvement to this repository and carry it through to a pull request."`, then `./factory logs <task> -f` in a second terminal. Expected: the foreman's `pick` turn, then the task waiting at gate `improvement_signoff`, with every sandbox stopped (`docker ps` shows none for the project).
- [ ] **Step 5: The owner answers the gate** with `./factory answer <task> "approved"`, or asks for another. Expected: `implement` in the engineer's sandbox, a pushed branch, `review` in the reviewer's sandbox, then either a return to `implement` or `handoff`.
- [ ] **Step 6: Watch it end.** Expected: `./factory status <task>` shows done and its result contains a pull request link on `smadam813/ofs-compiler`. If the task becomes blocked or failed, read the reason, and use `route` or `retry`; record what happened and why.
- [ ] **Step 7: Check the pull request without merging it.** `gh pr view <number> --json headRefName,files,commits` and `gh pr checkout <number> && npm ci && npm test`. Expected: the change is on its own branch, `main` is untouched, and the tests pass. The owner reviews and merges, or closes it.
- [ ] **Step 8: Record the run** in section 12 of the design as "Finish line run (date)": the task prompt, the improvement chosen, the stages visited in order, the count of turns and how long the run took (from `./factory logs`), each time a human stepped in beyond the gate, each defect found and its commit, and the pull request link. In "Still not covered", strike what this run covered (a revise loop only if the reviewer asked for changes) and keep the rest.
- [ ] **Step 9: Clean up and commit.** `./factory down`. Commit the design change with message `Record the finish line run`.

---

## Not in this plan

- MCP servers that take secrets (ruling 11), macOS and Windows runners, automations, webhooks, scorers and benchmarks: non-goals of the design.
- Locking the agent's dependencies below the SDK's peers (ruling 2).
- Carry-over items with the verdict "Leave".
- The Azure target. This plan adds nothing Compose-specific to `factory.resolved.json` or to the control service's three interfaces.
