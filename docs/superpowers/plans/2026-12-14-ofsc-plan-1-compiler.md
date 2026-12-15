# ofsc Plan 1: The Compiler — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `ofsc check` and `ofsc build`: validate an Open Factory Spec v0.2.0 tree, resolve it into one target-independent model, and emit the Docker Compose folder.

**Architecture:** A pipeline of pure stages over an in-memory tree: load, schema-validate, cross-file checks, resolve, target check, emit. Every stage reports into one shared diagnostics collector and never throws for bad input. The resolved model in `packages/shared` is the only contract with the runtime.

**Tech Stack:** Node 22, TypeScript (ESM, `NodeNext`, strict), npm workspaces, vitest, `yaml` (YAML parsing with duplicate-key detection), `ajv` (JSON Schema 2020-12 via `ajv/dist/2020`). Use the latest stable release of each at install time; `package-lock.json` records them.

**Spec:** `docs/superpowers/specs/2026-12-14-ofsc-compose-compiler-design.md` (the design). The Open Factory Spec itself is `warpdotdev/open-factory-spec` at commit `b1eb020dfc8de1c475c6bfdc8d2a9b6274370785`; its `SPEC.md` is the authority for every validation rule.

**Plan series.** The design is built in three plans, each ending in working, tested software:

1. **This plan: the compiler.** Sections 5 to 8 and 11 of the design.
2. **The runtime:** control service, blueprint walker, runner agent, harness adapter, Docker sandbox driver. Sections 9 and 10. It consumes `packages/shared` from this plan.
3. **Integration:** put the built runtime into the emitted `runtime/` folder, finish the runner images, and run the factory to the finish line.

After this plan the emitted folder is complete except for `runtime/`, so `docker compose up` does not work yet. That is expected.

## Global Constraints

- Open Factory Spec commit: `b1eb020dfc8de1c475c6bfdc8d2a9b6274370785`. The only accepted `schemaVersion` is `"0.2.0"`.
- Node 22. TypeScript strict mode. ESM only (`"type": "module"`).
- No stage throws on bad input. Bad input becomes a diagnostic. A thrown error is a bug.
- All diagnostics are collected and reported together. Exit code is 1 if any has severity `error`, else 0.
- Diagnostic codes in the table below are stable. One rule, one code.
- Cross-file checks run even when schema validation reported errors, so every check must skip a value of the wrong type instead of failing on it.
- Symbolic links inside a Factory tree are never followed.
- `factory.resolved.json` contains nothing specific to Docker, Compose or a harness.
- A declared control that this target cannot enforce is a compile error, never silently dropped.
- Commits: the repository exists (`smadam813/ofs-compiler`, branch `main`). Commit at the end of every task. Do not push unless the owner asks.

### Diagnostic codes

`E` is error, `W` is warning. "§" refers to the Open Factory Spec's `SPEC.md`.

| Code | Sev | Rule |
| --- | --- | --- |
| OFS001 | E | Root is not a directory, or has no `factory.yaml` (§2) |
| OFS002 | E | File is not valid YAML, or is not a single mapping; or a file or directory in the tree cannot be read (§3) |
| OFS003 | E | Duplicate mapping key (§3) |
| OFS004 | E | Frontmatter opening or closing `---` fence missing (§3) |
| OFS005 | E | `schemaVersion` is not `"0.2.0"` (§1) |
| OFS006 | W | Symbolic link not followed (§2) |
| OFS010 | E | JSON Schema violation |
| OFS020 | E | `extends` cannot be resolved by this compiler (§4.1) |
| OFS030 | E | `x-ofsc` harness extension has an unknown key or a value of the wrong type or range |
| OFS100 | E | More than one `codeForges` entry and a repository without `codeForge` (§5.1) |
| OFS101 | E | `requiredRepos` entry matches no declared repository, or matches several and has no `codeForge` (§5.1) |
| OFS102 | E | A `runner` reference has no `runners/<name>.yaml` (§5.2) |
| OFS103 | E | Not exactly one worker with `workerRole: foreman` (§5.2) |
| OFS104 | E | `spawnableBy` names a worker that does not exist (§5.2) |
| OFS105 | E | `spawnableBy` declared while a blueprint exists (§5.2) |
| OFS120 | E | Root scope's worker is not the foreman (§5.3) |
| OFS121 | E | A stage's or scope's worker is not a declared worker (§5.3) |
| OFS122 | E | Stage name used more than once anywhere in the blueprint, nested scopes included (§5.3) |
| OFS123 | E | A `to` target is not a sibling stage or `end`, or `start.to` targets `end` (§5.3) |
| OFS124 | E | `end` is not reachable from `start` in a scope (§5.3) |
| OFS125 | E | Worker containment across nested scopes is cyclic, or the foreman is staffed inside a nested scope (§5.3) |
| OFS126 | E | Stage prompt file is missing, not a regular file, outside the Factory root, unreadable, or empty (§5.3) |
| OFS127 | E | Gate name is a whole number, so its declared order cannot be preserved (§5.3) |
| OFS130 | E | Automation `worker` does not exist (§5.4) |
| OFS131 | E | Automation `stage` does not exist, or there is no blueprint (§5.4) |
| OFS132 | E | More than one inline schedule without a `name` in one automation (§5.4) |
| OFS140 | E | `deliveryIdHeader` is not a valid HTTP header name, or names a credential-bearing header (§5.6) |
| OFS150 | E | Scorer body is empty (§5.7) |
| OFS151 | E | Scorer targets an unknown worker or stage, or targets stages with no blueprint (§5.7) |
| OFS152 | E | Scorer `name` is not unique (§5.7) |
| OFS153 | E | Label values not unique, or labels lack one with `score >= passingScore` and one with `score < passingScore` (§5.7) |
| OFS160 | E | `benchmarks/<slug>/` has no `suite.yaml` (§2) |
| OFS161 | E | Suite `name` is not unique (§5.8) |
| OFS162 | E | Suite targets an unknown worker or stage, or a stage with no blueprint (§5.8) |
| OFS163 | E | Suite `tasks` and the task files do not match one to one (§5.8) |
| OFS164 | E | Configuration name duplicated, or a configuration names an unknown worker (§5.8) |
| OFS170 | E | Hook `repository` is not a repository of the factory (§4) |
| OFS171 | E | Hook `path` invalid: with `repository` it must be relative, use `/`, and have no `..` segment; without, it must be absolute (§4) |
| OFS200 | E | Target: hooks are effective for a worker |
| OFS201 | E | Target: a network policy is effective for a worker |
| OFS202 | E | Target: `cloudProviders` is declared |
| OFS204 | E | Target: a worker's effective runner is macOS or Windows |
| OFS205 | E | Target: a runner in use sets `capabilities.computerUse: true` |
| OFS206 | E | Target: a repository is on a code forge other than `github` |
| OFS207 | E | Target: a worker's harness type is not `claude-code` |
| OFS208 | E | Target: two names produce the same emitted identifier |
| OFS209 | E | Target: a worker's effective harness model is empty or whitespace only |
| OFS210 | E | Target: a factory, worker or in-use runner name does not produce a valid emitted identifier |
| OFS211 | E | Target: a secret name is not a valid environment variable name |
| OFS212 | E | Target: an in-use runner's `dockerImage` is not a plain image reference (letters, digits and `. _ / : @ -` only) |
| OFS250 | W | Target: automations are not executed |
| OFS251 | W | Target: webhooks are not executed |
| OFS252 | W | Target: scorers are not executed |
| OFS253 | W | Target: benchmarks are not executed |
| OFS254 | W | Target: integrations are not connected |
| OFS255 | W | Target: `harness.reasoningLevel` is ignored |
| OFS256 | W | Target: `registryCredentialSecretName` is ignored |
| OFS257 | W | Target: a macOS or Windows runner is declared but unused |
| OFS258 | W | Target: there is no blueprint, so workers other than the foreman never run |
| OFS300 | E | Output directory is unsafe to write (see Task 11) |

Rules the JSON Schemas already enforce get OFS010 and no code of their own. That includes: automation `stage` excluding per-run overrides, trigger `schedule` required or forbidden, webhook `signatureScheme` required or forbidden, exactly one scorer or suite target, at least two scorer labels, runner platform combinations, `model` versus `harness`, `allowDeferred` requiring `repository`, and stage names that are reserved (`start`, `end`, `foreman`) or contain `/`.

### Interpretations of the Open Factory Spec

Where `SPEC.md` leaves a choice, this plan fixes it. These are the plan author's calls.

- **Secrets.** Top-level `secrets` in `factory.yaml` is a registry of names. A worker's effective secrets are its own `secrets` if declared, else `workerDefaults.secrets`, else none.
- **MCP servers.** Effective value is the worker's `mcpServers` if declared, else `workerDefaults.mcpServers` if declared, else top-level `mcpServers`, else none.
- **Network policy.** Effective value is the worker's `networkPolicy` if declared and not `null`, else the top-level one, else none. `{}` counts as a policy.
- **Hooks.** A worker's own `hooks` if declared, else `workerDefaults.hooks`, else none; then the top-level `hooks` list is appended.
- **Harness.** `workerDefaults.model: m` means `{ type: "claude-code", model: m, auth: { source: "environment" } }`. A worker's `harness` merges over the inherited one field by field; a different `type` discards everything inherited. A worker's `model: m` keeps the inherited harness and replaces only its model. `reasoningLevel: null` and `auth: null` clear the inherited value; cleared `auth` becomes `{ source: "environment" }`. `x-ofsc` merges key by key.
- **A repository with no `codeForge`** takes the single entry of `codeForges`, or `github` when `codeForges` is absent.
- **Foreman inside a nested scope** means: the foreman is the worker of a nested scope, or of any stage inside one.
- **Containment cycle.** Draw an edge from a scope's worker to the worker of each scope nested directly inside it. Any cycle, including a nested scope staffed by its parent scope's worker, is OFS125.
- **Credential-bearing headers** are `authorization`, `proxy-authorization`, `cookie` and `set-cookie`, compared case-insensitively.
- **Skills** are the immediate subdirectories of a `skills/` folder that contain a `SKILL.md`. The directory name is the skill's name.

A note the JSON Schema forces: a worker cannot declare `harness` with only `x-ofsc` in it, because a harness override must include at least one of `type`, `model`, `reasoningLevel` or `auth`. A worker that only wants to set `x-ofsc.tools` restates `type: claude-code`.

## Review Focus

Inputs the design implies but does not spell out. Each has a test in the task named.

1. **The path given is wrong:** missing, a file, or a directory with no `factory.yaml`. Expect one OFS001 and exit code 1, not a stack trace. (Task 3, Task 12)
2. **A YAML file is empty, whitespace only, or holds a list or scalar.** Expect OFS002 on that file and the rest of the tree still checked. (Task 2)
3. **The output directory is dangerous:** equal to, inside, or containing the Factory tree; or non-empty and not a previous build. Expect OFS300 and nothing written. (Task 11)
4. **Names that are not safe identifiers:** a worker, runner or factory name with capitals, spaces or dots ends up in image tags and paths. Expect slugged identifiers, and OFS208 when two names collide after slugging. (Task 10)
5. **A file starts with a byte-order mark or uses CRLF line endings.** Expect it to parse exactly as the clean file does. (Task 2)

## File Structure

```text
package.json                         # workspaces, scripts: build, test
tsconfig.base.json
.gitignore                           # node_modules, dist, build, *.tsbuildinfo
schemas/0.2.0/*.schema.json          # nine files, copied unmodified from the pinned commit
schemas/0.2.0/SOURCE.md              # repository URL and commit
packages/shared/
  src/resolved-model.ts              # the contract with the runtime
  src/constants.ts
  src/index.ts
packages/compiler/
  src/diagnostics.ts
  src/load/yaml.ts
  src/load/frontmatter.ts
  src/load/tree.ts
  src/validate/schema.ts
  src/validate/extends.ts
  src/validate/crossfile.ts          # factory, workers, runner references
  src/validate/blueprint.ts
  src/validate/resources.ts          # automations, webhooks, scorers, benchmarks, hooks
  src/resolve/harness.ts
  src/resolve/workers.ts
  src/resolve/blueprint.ts
  src/resolve/index.ts
  src/target/compose-check.ts
  src/target/names.ts                # slugging
  src/emit/compose-yaml.ts
  src/emit/runner-dockerfile.ts
  src/emit/env-example.ts
  src/emit/wrapper.ts
  src/emit/index.ts
  src/compile.ts                     # check() and build()
  src/cli.ts
  test/helpers.ts
  test/fixtures/valid-full/          # one tree using every feature
  test/*.test.ts                     # one file per source module
factory/                             # the factory that works on this repository
```

Each `packages/*` has its own `package.json` (`"type": "module"`) and `tsconfig.json` extending the base. `packages/compiler` depends on `@ofsc/shared`. Package names: `@ofsc/shared`, `@ofsc/compiler` (bin `ofsc` → `dist/cli.js`).

---

### Task 1: Workspace, vendored schemas, and the resolved model

**Files:**
- Create: `package.json`, `tsconfig.base.json`, `.gitignore`
- Create: `schemas/0.2.0/` (nine schema files), `schemas/0.2.0/SOURCE.md`
- Create: `packages/shared/package.json`, `packages/shared/tsconfig.json`, `packages/shared/src/{resolved-model,constants,index}.ts`
- Create: `packages/compiler/package.json`, `packages/compiler/tsconfig.json`
- Test: `packages/shared/test/schemas.test.ts`

**Interfaces:**
- Produces, from `@ofsc/shared`:

```ts
// constants.ts
export const SPEC_VERSION = "0.2.0";
export const RESOLVED_MODEL_VERSION = 1;
export const DEFAULT_HARNESS_TYPE = "claude-code";
export const DEFAULT_RUNNER_NAME = "ofsc-default";
export const DEFAULT_RUNNER = { name: "ofsc-default", os: "linux", image: "debian:bookworm", vcpus: 2, memoryGb: 4, setupCommands: [], computerUse: false } as const;
export const CONTROL_PORT = 7878;
export const CONTROL_CLI = "ofs-ctl";           // command the wrapper runs inside the control service

// resolved-model.ts
export type WorkerRole = "foreman" | "triage" | "spec" | "implement" | "review" | "verify" | "custom";
export interface RepoRef { owner: string; name: string; codeForge: string }
export interface ResolvedRepository extends RepoRef { deferred: boolean }
export type HarnessAuth = { source: "environment" } | { source: "secret"; secretName: string };
export interface HarnessExtensions { contextTokens?: number; autoCompactPercent?: number; tools?: string[] }
export interface ResolvedHarness { type: string; model: string; reasoningLevel?: string; auth: HarnessAuth; extensions: HarnessExtensions }
export interface McpServer { command?: string; args?: string[]; env?: Record<string, string>; url?: string; headers?: Record<string, string> }
export interface NetworkPolicy { allowedHosts?: string[]; deniedHosts?: string[] }
export interface HookSource { format: string; path: string; repository?: RepoRef; strict: boolean; onAsk: "deny" | "fail_run"; allowDeferred: boolean }
export interface ResolvedSkill { name: string; path: string }   // path relative to the emitted folder
export interface ResolvedWorker {
  name: string; role: WorkerRole; description?: string; prompt: string;
  harness: ResolvedHarness; runner: string;
  secrets: string[]; mcpServers: Record<string, McpServer>;
  networkPolicy: NetworkPolicy | null; hooks: HookSource[];
  requiredRepos: RepoRef[]; skills: ResolvedSkill[];
}
export interface ResolvedRunner {
  name: string; os: "linux" | "macos" | "windows"; arch?: "x86_64" | "aarch64";
  image?: string; macVersion?: string; vcpus?: number; memoryGb?: number;
  setupCommands: string[]; computerUse: boolean; registryCredentialSecretName?: string;
}
export interface ResolvedEdge { stage: string; when?: string }     // stage may be "end"
export interface ResolvedGate { name: string; when?: string; prompt: string; outputs: string }
interface StageCommon { name: string; displayName?: string; description?: string; worker: string; inputs?: string; outputs?: string; gates: ResolvedGate[]; to: ResolvedEdge[] }
export interface ResolvedLeafStage extends StageCommon { kind: "leaf"; prompt: string }
export interface ResolvedScopeStage extends StageCommon { kind: "scope"; scope: ResolvedScope }
export type ResolvedStage = ResolvedLeafStage | ResolvedScopeStage;
export interface ResolvedScope { worker: string; start: ResolvedEdge[]; stages: Record<string, ResolvedStage> }
export interface ResolvedWarning { code: string; message: string; file?: string }
export interface ResolvedFactory {
  resolvedModelVersion: 1; specVersion: "0.2.0";
  name: string; description?: string;
  repositories: ResolvedRepository[];
  foreman: string;
  workers: Record<string, ResolvedWorker>;
  runners: Record<string, ResolvedRunner>;       // every declared runner, plus DEFAULT_RUNNER when a worker needs it
  blueprint: ResolvedScope | null;
  secretNames: string[];                         // sorted union: top-level secrets, every worker's secrets, every harness secretName
  cloudProviders: unknown | null;
  declared: { automations: string[]; webhooks: string[]; scorers: string[]; benchmarks: string[]; integrations: string[] };
  warnings: ResolvedWarning[];
}
```

- [ ] **Step 1: Confirm the starting point.** Run: `git status`. Expected: on branch `main`, working tree clean.

- [ ] **Step 2: Vendor the schemas.** Clone `https://github.com/warpdotdev/open-factory-spec` into a temporary directory, check out `b1eb020dfc8de1c475c6bfdc8d2a9b6274370785`, and copy `schemas/*.schema.json` unmodified into `schemas/0.2.0/`. Write `SOURCE.md` with the URL and commit.

- [ ] **Step 3: Write the failing test** in `packages/shared/test/schemas.test.ts`:

```ts
const NAMES = ["automation","benchmark-suite","benchmark-task","common","factory","runner","scorer","webhook","worker"];
test("all nine schemas are vendored and are JSON Schema 2020-12", () => {
  for (const n of NAMES) {
    const s = JSON.parse(readFileSync(resolve(repoRoot, `schemas/0.2.0/${n}.schema.json`), "utf8"));
    expect(s.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
  }
});
test("constants", () => {
  expect(SPEC_VERSION).toBe("0.2.0");
  expect(DEFAULT_RUNNER.image).toBe("debian:bookworm");
  expect(CONTROL_PORT).toBe(7878);
});
```

- [ ] **Step 4: Run it and see it fail.** Run: `npm test`. Expected: FAIL, cannot resolve `@ofsc/shared`.

- [ ] **Step 5: Create the workspace and `packages/shared`** with the files and exact exports above. Root scripts: `"build": "tsc -b packages/shared packages/compiler"`, `"test": "vitest run"`.

- [ ] **Step 6: Run the tests.** Run: `npm test`. Expected: PASS. Run: `npm run build`. Expected: no errors.

- [ ] **Step 7: Commit.** `git add -A && git commit -m "Scaffold workspace, vendor spec schemas, define resolved model"`

---

### Task 2: Diagnostics and the two file parsers

**Files:**
- Create: `packages/compiler/src/diagnostics.ts`, `src/load/yaml.ts`, `src/load/frontmatter.ts`
- Test: `packages/compiler/test/load-parsers.test.ts`

**Interfaces:**
- Produces:

```ts
// diagnostics.ts
export type Severity = "error" | "warning";
export interface Diagnostic { severity: Severity; code: string; file: string; path?: string; message: string; specRef?: string }
export class Diagnostics {
  readonly items: Diagnostic[];
  error(code: string, file: string, message: string, extra?: { path?: string; specRef?: string }): void;
  warn(code: string, file: string, message: string, extra?: { path?: string; specRef?: string }): void;
  hasErrors(): boolean;
}
export const SPEC_REFS: Record<string, string>;   // code -> "§n" for every code in the table that names a section; error() and warn() fill specRef from it
// load/yaml.ts — `file` is the path relative to the Factory root, used only for diagnostics
export function parseYamlMapping(text: string, file: string, diags: Diagnostics): Record<string, unknown> | null;
// load/frontmatter.ts
export function splitFrontmatter(text: string, file: string, diags: Diagnostics): { data: Record<string, unknown>; body: string } | null;
```

- [ ] **Step 1: Write the failing tests.**

```ts
const d = () => new Diagnostics();
const codes = (x: Diagnostics) => x.items.map((i) => i.code);

test("specRef is filled from the code table", () => { const x = d(); x.error("OFS103", "f", "m"); x.warn("OFS006", "f", "m"); x.error("OFS010", "f", "m");
  expect(x.items.map((i) => i.specRef)).toEqual(["§5.2", "§2", undefined]); expect(x.hasErrors()).toBe(true); });
test("yaml: mapping parses", () => { const x = d(); expect(parseYamlMapping("a: 1\n", "f.yaml", x)).toEqual({ a: 1 }); expect(x.items).toEqual([]); });
test("yaml: duplicate key is OFS003", () => { const x = d(); expect(parseYamlMapping("a: 1\na: 2\n", "f.yaml", x)).toBeNull(); expect(codes(x)).toEqual(["OFS003"]); });
test.each(["", "   \n", "- a\n- b\n", "just text\n", "a: [1\n"])("yaml: %j is OFS002", (src) => {
  const x = d(); expect(parseYamlMapping(src, "f.yaml", x)).toBeNull(); expect(codes(x)).toEqual(["OFS002"]); expect(x.items[0].file).toBe("f.yaml");
});
test("yaml: byte-order mark and CRLF are tolerated", () => { const x = d(); expect(parseYamlMapping("\uFEFFa: 1\r\nb: 2\r\n", "f.yaml", x)).toEqual({ a: 1, b: 2 }); });

test("frontmatter: data and body", () => { const x = d(); expect(splitFrontmatter("---\nrole: x\n---\nHello\nworld\n", "w.md", x)).toEqual({ data: { role: "x" }, body: "Hello\nworld\n" }); });
test("frontmatter: empty block is {}", () => { const x = d(); expect(splitFrontmatter("---\n---\nBody", "w.md", x)).toEqual({ data: {}, body: "Body" }); });
test("frontmatter: CRLF and byte-order mark normalised", () => { const x = d(); expect(splitFrontmatter("\uFEFF---\r\na: 1\r\n---\r\nB\r\n", "w.md", x)).toEqual({ data: { a: 1 }, body: "B\n" }); });
test.each(["no fence\n", "---\na: 1\nno closing fence\n", "text\n---\na: 1\n---\n"])("frontmatter: %j is OFS004", (src) => {
  const x = d(); expect(splitFrontmatter(src, "w.md", x)).toBeNull(); expect(codes(x)).toEqual(["OFS004"]);
});
test("frontmatter: body is not parsed, later --- lines stay", () => { const x = d(); expect(splitFrontmatter("---\n---\na\n---\nb\n", "w.md", x)!.body).toBe("a\n---\nb\n"); });
test("frontmatter: bad YAML inside is OFS002, duplicate key OFS003", () => {
  const x = d(); splitFrontmatter("---\na: [1\n---\n", "w.md", x); splitFrontmatter("---\na: 1\na: 2\n---\n", "w.md", x); expect(codes(x)).toEqual(["OFS002", "OFS003"]);
});
```

- [ ] **Step 2: Run and see them fail.** Run: `npx vitest run packages/compiler/test/load-parsers.test.ts`. Expected: FAIL, modules not found.

- [ ] **Step 3: Implement the three modules.** Use `yaml`'s `parseDocument` with `uniqueKeys: true`; map its duplicate-key error to OFS003 and every other error to OFS002. A fence is a line that is exactly `---` after stripping a trailing `\r`. Strip one leading `\uFEFF`.

- [ ] **Step 4: Run the tests.** Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "Add diagnostics collector, YAML and frontmatter parsers"`

---

### Task 3: Tree loader and test helpers

**Files:**
- Create: `packages/compiler/src/load/tree.ts`, `packages/compiler/test/helpers.ts`
- Test: `packages/compiler/test/load-tree.test.ts`

**Interfaces:**
- Consumes: `parseYamlMapping`, `splitFrontmatter`, `Diagnostics`.
- Produces:

```ts
export interface RawDoc { file: string; data: Record<string, unknown>; body?: string }   // file is relative to root, "/" separators
export interface RawSkill { name: string; dir: string }                                   // dir is relative to root
export interface RawWorker extends RawDoc { skills: RawSkill[] }
export interface RawBenchmark { suite: RawDoc | null; tasks: Record<string, RawDoc>; dir: string }
export interface RawTree {
  root: string;                                  // absolute
  factory: RawDoc | null;
  workers: Record<string, RawWorker>;
  skills: RawSkill[];
  automations: Record<string, RawDoc>;
  runners: Record<string, RawDoc>;
  webhooks: Record<string, RawDoc>;
  scorers: Record<string, RawDoc>;               // keyed by slug
  benchmarks: Record<string, RawBenchmark>;      // keyed by suite slug
}
export function loadFactoryTree(root: string, diags: Diagnostics): RawTree;
```

  From `test/helpers.ts`:

```ts
export const MINIMAL: Record<string, string>;                       // see Step 1
export function writeTree(files: Record<string, string | null>): string;   // writes MINIMAL overlaid with files (null removes) to a new temp dir, returns its path
export function errorCodes(d: Diagnostic[]): string[];              // distinct codes of severity "error", sorted
export function warningCodes(d: Diagnostic[]): string[];            // distinct codes of severity "warning", sorted
export function listFiles(dir: string): string[];                   // every file under dir, relative, "/" separators, sorted with the default string sort
```

- [ ] **Step 1: Write the helpers.** `MINIMAL` is exactly:

```ts
export const MINIMAL = {
  "factory.yaml": 'schemaVersion: "0.2.0"\nname: mini\nrepositories:\n  - owner: acme\n    name: app\nworkerDefaults:\n  model: test-model\n',
  "workers/foreman/worker.md": "---\nworkerRole: foreman\n---\nYou are the foreman.\n",
};
```

- [ ] **Step 2: Write the failing tests.**

```ts
const load = (files = {}) => { const d = new Diagnostics(); return { tree: loadFactoryTree(writeTree(files), d), d }; };

test("minimal tree loads", () => { const { tree, d } = load(); expect(d.items).toEqual([]); expect(tree.factory!.data.name).toBe("mini"); expect(Object.keys(tree.workers)).toEqual(["foreman"]); expect(tree.workers.foreman.body).toBe("You are the foreman.\n"); });
test("missing root, a file as root, and no factory.yaml are each one OFS001", () => {
  for (const root of ["/no/such/dir", writeTree({}) + "/factory.yaml", writeTree({ "factory.yaml": null })]) {
    const d = new Diagnostics(); const t = loadFactoryTree(root, d); expect(d.items.map((i) => i.code)).toEqual(["OFS001"]); expect(t.factory).toBeNull();
  }
});
test("every resource kind is discovered by path", () => {
  const { tree, d } = load({
    "workers/dev/worker.md": "---\n---\nDev.\n",
    "workers/dev/skills/lint/SKILL.md": "---\nname: lint\ndescription: x\n---\n",
    "skills/lint/SKILL.md": "---\nname: lint\ndescription: y\n---\n",
    "skills/notes/SKILL.md": "---\nname: notes\ndescription: z\n---\n",
    "skills/not-a-skill/readme.txt": "x",
    "automations/nightly/automation.md": "---\ntriggers: []\n---\nGo.\n",
    "runners/linux.yaml": "platform:\n  linux:\n    dockerImage: node:22\n",
    "webhooks/sentry.yaml": "secretName: S\n",
    "scorers/quality/scorer.md": "---\nname: Quality\n---\nRubric.\n",
    "benchmarks/core/suite.yaml": "name: Core\n",
    "benchmarks/core/tasks/t1.yaml": "title: T\n",
    "README.md": "ignored",
  });
  expect(d.items).toEqual([]);
  expect(Object.keys(tree.workers).sort()).toEqual(["dev", "foreman"]);
  expect(tree.workers.dev.skills).toEqual([{ name: "lint", dir: "workers/dev/skills/lint" }]);
  expect(tree.skills.map((s) => s.name).sort()).toEqual(["lint", "notes"]);
  expect(Object.keys(tree.automations)).toEqual(["nightly"]);
  expect(Object.keys(tree.runners)).toEqual(["linux"]);
  expect(Object.keys(tree.webhooks)).toEqual(["sentry"]);
  expect(tree.scorers.quality.body).toBe("Rubric.\n");
  expect(Object.keys(tree.benchmarks.core.tasks)).toEqual(["t1"]);
});
test("a worker directory without worker.md is not a worker", () => { const { tree } = load({ "workers/ghost/notes.txt": "x" }); expect(tree.workers.ghost).toBeUndefined(); });
test("benchmark directory without suite.yaml is OFS160", () => { const { d } = load({ "benchmarks/core/tasks/t1.yaml": "title: T\n" }); expect(d.items.map((i) => i.code)).toEqual(["OFS160"]); });
test("a bad file is reported and the rest still loads", () => { const { tree, d } = load({ "runners/bad.yaml": "- list\n", "runners/ok.yaml": "description: fine\n" }); expect(d.items.map((i) => i.code)).toEqual(["OFS002"]); expect(tree.runners.ok).toBeDefined(); expect(tree.runners.bad).toBeUndefined(); });
test("symbolic links are not followed and are warned about", () => {
  const root = writeTree({}); const outside = writeTree({ "skills/leak/SKILL.md": "---\nname: leak\ndescription: x\n---\n" });
  symlinkSync(join(outside, "skills"), join(root, "skills"));
  const d = new Diagnostics(); const tree = loadFactoryTree(root, d);
  expect(tree.skills).toEqual([]); expect(d.items.map((i) => [i.severity, i.code])).toEqual([["warning", "OFS006"]]);
});
```

- [ ] **Step 3: Run and see them fail.** Expected: FAIL, `loadFactoryTree` not found.

- [ ] **Step 4: Implement `loadFactoryTree`.** Read directory entries with `withFileTypes` and `lstat` semantics so links are detected, not followed. Result keys are in sorted order.

- [ ] **Step 5: Run the tests.** Expected: PASS.

- [ ] **Step 6: Commit.** `git commit -m "Load a Factory tree from disk"`

---

### Task 4: Schema validation and the `extends` stop

**Files:**
- Create: `packages/compiler/src/validate/schema.ts`, `src/validate/extends.ts`
- Test: `packages/compiler/test/validate-schema.test.ts`

**Interfaces:**
- Consumes: `RawTree`, `Diagnostics`, the schema files in `schemas/0.2.0/`.
- Produces:

```ts
export function validateSchemas(tree: RawTree, diags: Diagnostics): void;   // OFS005, OFS010
export function findExtends(tree: RawTree, diags: Diagnostics): boolean;    // OFS020; true when any was found
```

Which schema validates what: `factory` → `factory.yaml`; `worker`, `automation`, `scorer` → that file's frontmatter; `runner`, `webhook` → the YAML file; `benchmark-suite` → `suite.yaml`; `benchmark-task` → each task file.

- [ ] **Step 1: Write the failing tests.**

```ts
const run = (files = {}) => { const d = new Diagnostics(); const t = loadFactoryTree(writeTree(files), d); validateSchemas(t, d); return { t, d }; };

test("minimal tree has no schema errors", () => expect(run().d.items).toEqual([]));
test.each(['"0.1"', '"0.3.0"', "0.2"])("schemaVersion %s is OFS005 and nothing else", (v) => {
  expect(errorCodes(run({ "factory.yaml": MINIMAL["factory.yaml"].replace('"0.2.0"', v) }).d.items)).toEqual(["OFS005"]);
});
test("unknown key is OFS010 with a path; x- keys are allowed", () => {
  const { d } = run({ "factory.yaml": MINIMAL["factory.yaml"] + "bogus: 1\nx-anything: { ok: true }\n" });
  expect(d.items).toHaveLength(1); expect(d.items[0]).toMatchObject({ code: "OFS010", file: "factory.yaml" }); expect(d.items[0].message).toContain("bogus");
});
test("each resource kind is validated against its own schema", () => {
  const { d } = run({
    "workers/dev/worker.md": "---\nworkerRole: boss\n---\n",
    "runners/r.yaml": "platform:\n  os: linux\n",
    "webhooks/w.yaml": "authMode: token\n",
    "automations/a/automation.md": "---\ntriggers: []\n---\n",
    "scorers/s/scorer.md": "---\nname: S\n---\nRubric\n",
    "benchmarks/b/suite.yaml": "worker: foreman\n",
    "benchmarks/b/tasks/t.yaml": "title: T\n",
  });
  expect([...new Set(d.items.map((i) => i.file))].sort()).toEqual([
    "automations/a/automation.md", "benchmarks/b/suite.yaml", "benchmarks/b/tasks/t.yaml",
    "runners/r.yaml", "scorers/s/scorer.md", "webhooks/w.yaml", "workers/dev/worker.md"]);
  expect(new Set(d.items.map((i) => i.code))).toEqual(new Set(["OFS010"]));
});
test("references into common.schema.json resolve", () => {
  expect(errorCodes(run({ "workers/dev/worker.md": "---\nharness:\n  type: claude-code\n  auth:\n    source: secret\n---\n" }).d.items)).toEqual(["OFS010"]);   // secretName required
});

test.each(["foreman", "start", "end", "a/b"])("stage name %j is rejected by the schema", (name) => {
  const bp = `blueprint:\n  worker: foreman\n  start: { to: x }\n  stages:\n    x: { worker: foreman, prompt: p, to: end }\n    "${name}": { worker: foreman, prompt: p, to: end }\n`;
  expect(errorCodes(run({ "factory.yaml": MINIMAL["factory.yaml"] + bp }).d.items)).toEqual(["OFS010"]);
});

test("extends is found on a worker, the blueprint root, and a stage", () => {
  const d = new Diagnostics();
  const t = loadFactoryTree(writeTree({
    "workers/tw/worker.md": "---\nextends: warp/core/task-worker@^1\n---\n",
    "factory.yaml": MINIMAL["factory.yaml"] + "blueprint:\n  worker: foreman\n  start: { to: eng }\n  stages:\n    eng:\n      extends: warp/core@^1\n      to: end\n",
  }), d);
  expect(findExtends(t, d)).toBe(true);
  expect(d.items.map((i) => [i.code, i.file])).toEqual([["OFS020", "factory.yaml"], ["OFS020", "workers/tw/worker.md"]]);
});
test("no extends returns false", () => { const d = new Diagnostics(); expect(findExtends(loadFactoryTree(writeTree({}), d), d)).toBe(false); });
```

- [ ] **Step 2: Run and see them fail.**

- [ ] **Step 3: Implement.** One `Ajv2020` instance with `allErrors: true` and `strict: false`; add each schema under its file name (for example `ajv.addSchema(common, "common.schema.json")`) so the relative `$ref`s resolve. Check `schemaVersion` first: if it is not `"0.2.0"`, report OFS005 and validate nothing. One OFS010 per Ajv error, with `path` set to the error's instance path and the offending property name included in the message. `findExtends` walks nested blueprint scopes and reports `factory.yaml` first, then workers in name order, one diagnostic per `extends`.

- [ ] **Step 4: Run the tests.** Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "Validate every file against the vendored schemas; stop on extends"`

---

### Task 5: Cross-file rules for the factory, workers and runner references

**Files:**
- Create: `packages/compiler/src/validate/crossfile.ts`
- Test: `packages/compiler/test/validate-crossfile.test.ts`

**Interfaces:**
- Consumes: `RawTree`, `Diagnostics`.
- Produces:

```ts
export function checkCrossFile(tree: RawTree, diags: Diagnostics): void;     // OFS100–OFS105
export function findForeman(tree: RawTree): string | null;                   // the one worker with workerRole "foreman", else null
export function declaredRepos(tree: RawTree): RepoRef[];                      // with codeForge defaulted per the Interpretations section
export function matchRepo(ref: { owner: string; name: string; codeForge?: string }, repos: RepoRef[]): RepoRef | "none" | "ambiguous";
```

- [ ] **Step 1: Write the failing test** as a table. `F` is `MINIMAL["factory.yaml"]`. Each row is `[name, files, expected error codes]`. `run(files)` is: load, `validateSchemas`, `checkCrossFile`, then `errorCodes`.

```ts
const W = (fm: string) => `---\n${fm}---\nBody\n`;
const BP = "blueprint:\n  worker: foreman\n  start: { to: a }\n  stages:\n    a: { worker: foreman, prompt: p, to: end }\n";
const rows: [string, Record<string, string | null>, string[]][] = [
  ["two forges, repo without codeForge", { "factory.yaml": F.replace("repositories:", "codeForges: [github, gitlab]\nrepositories:") }, ["OFS100"]],
  ["two forges, repo with codeForge", { "factory.yaml": F.replace("repositories:", "codeForges: [github, gitlab]\nrepositories:").replace("name: app", "name: app\n    codeForge: gitlab") }, []],
  ["requiredRepos unknown", { "workers/dev/worker.md": W("requiredRepos:\n  - { owner: acme, name: nope }\n") }, ["OFS101"]],
  ["requiredRepos known", { "workers/dev/worker.md": W("requiredRepos:\n  - { owner: acme, name: app }\n") }, []],
  ["requiredRepos ambiguous across forges", {
      "factory.yaml": 'schemaVersion: "0.2.0"\nname: mini\ncodeForges: [github, gitlab]\nrepositories:\n  - { owner: acme, name: app, codeForge: github }\n  - { owner: acme, name: app, codeForge: gitlab }\nworkerDefaults:\n  model: m\n',
      "workers/dev/worker.md": W("requiredRepos:\n  - { owner: acme, name: app }\n") }, ["OFS101"]],
  ["worker runner missing", { "workers/dev/worker.md": W("runner: ghost\n") }, ["OFS102"]],
  ["workerDefaults runner missing", { "factory.yaml": F + "  runner: ghost\n" }, ["OFS102"]],
  ["scorerDefaults runner missing", { "factory.yaml": F + "scorerDefaults:\n  runner: ghost\n" }, ["OFS102"]],
  ["runner present", { "workers/dev/worker.md": W("runner: lx\n"), "runners/lx.yaml": "platform:\n  linux:\n    dockerImage: node:22\n" }, []],
  ["no foreman", { "workers/foreman/worker.md": W("workerRole: custom\n") }, ["OFS103"]],
  ["two foremen", { "workers/second/worker.md": W("workerRole: foreman\n") }, ["OFS103"]],
  ["no workers at all", { "workers/foreman/worker.md": null }, ["OFS103"]],
  ["spawnableBy unknown worker", { "workers/dev/worker.md": W("spawnableBy: [ghost]\n") }, ["OFS104"]],
  ["spawnableBy known worker, and empty list", { "workers/dev/worker.md": W("spawnableBy: [foreman]\n"), "workers/qa/worker.md": W("spawnableBy: []\n") }, []],
  ["spawnableBy with a blueprint", { "factory.yaml": F + BP, "workers/dev/worker.md": W("spawnableBy: [foreman]\n") }, ["OFS105"]],
];
test.each(rows)("%s", (_n, files, expected) => expect(run(files)).toEqual(expected));
```

- [ ] **Step 2: Run and see it fail.**

- [ ] **Step 3: Implement `checkCrossFile` and the three exported helpers.** OFS102 also covers `runner` on automations, scorers, and a suite's `correctnessScorer.runner`. A `null` runner is not a reference.

- [ ] **Step 4: Run the tests.** Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "Check factory, worker and runner cross-file rules"`

---

### Task 6: Blueprint graph rules

**Files:**
- Create: `packages/compiler/src/validate/blueprint.ts`
- Test: `packages/compiler/test/validate-blueprint.test.ts`

**Interfaces:**
- Consumes: `RawTree`, `Diagnostics`, `findForeman`.
- Produces:

```ts
export function checkBlueprint(tree: RawTree, diags: Diagnostics): void;   // OFS120–OFS126; no-op without a blueprint
export interface ScopeVisit { path: string[]; scope: Record<string, unknown>; depth: number }   // path = wrapper stage names from the root
export function walkScopes(blueprint: Record<string, unknown>): ScopeVisit[];                    // root first, then nested, depth first
export function allStageNames(blueprint: Record<string, unknown>): string[];                    // every stage in every scope
```

- [ ] **Step 1: Write the failing test** as a table. `bp(yaml)` returns a files object whose `factory.yaml` is `MINIMAL` plus a `blueprint:` block holding `yaml` indented two spaces, with workers `foreman`, `dev` and `qa` present. `run(files)` is: load, `checkBlueprint`, then `errorCodes`. It does not run schema validation.

```ts
const leaf = (worker: string, to: string) => `{ worker: ${worker}, prompt: p, to: ${to} }`;
const rows: [string, string, string[]][] = [
  ["linear, valid", `worker: foreman\nstart: { to: a }\nstages:\n  a: ${leaf("dev", "b")}\n  b: ${leaf("foreman", "end")}`, []],
  ["conditional edges and a loop, valid", `worker: foreman\nstart: { to: a }\nstages:\n  a:\n    worker: dev\n    prompt: p\n    to:\n      - { stage: a, when: again }\n      - { stage: end, when: done }`, []],
  ["root worker not foreman", `worker: dev\nstart: { to: a }\nstages:\n  a: ${leaf("dev", "end")}`, ["OFS120"]],
  ["stage worker unknown", `worker: foreman\nstart: { to: a }\nstages:\n  a: ${leaf("ghost", "end")}`, ["OFS121"]],
  ["stage name reused in a nested scope", `worker: foreman\nstart: { to: a }\nstages:\n  a: ${leaf("dev", "inner")}\n  inner:\n    worker: dev\n    start: { to: a2 }\n    stages:\n      a2: ${leaf("dev", "end")}\n      a: ${leaf("dev", "end")}\n    to: end`, ["OFS122"]],
  ["edge to unknown stage", `worker: foreman\nstart: { to: a }\nstages:\n  a:\n    worker: dev\n    prompt: p\n    to:\n      - { stage: nowhere, when: x }\n      - { stage: end, when: y }`, ["OFS123"]],
  ["start targets end", `worker: foreman\nstart: { to: end }\nstages:\n  a: ${leaf("dev", "end")}`, ["OFS123"]],
  ["edge into a nested scope's stage is not a sibling", `worker: foreman\nstart: { to: inner }\nstages:\n  inner:\n    worker: dev\n    start: { to: x }\n    stages:\n      x: ${leaf("dev", "end")}\n    to: end\n  b: ${leaf("foreman", "x")}`, ["OFS123"]],
  ["end unreachable", `worker: foreman\nstart: { to: a }\nstages:\n  a: ${leaf("dev", "b")}\n  b: ${leaf("dev", "a")}`, ["OFS124"]],
  ["disconnected stage is allowed", `worker: foreman\nstart: { to: a }\nstages:\n  a: ${leaf("dev", "end")}\n  island: ${leaf("qa", "end")}`, []],
  ["nested scope staffed by its parent's worker", `worker: foreman\nstart: { to: inner }\nstages:\n  inner:\n    worker: foreman\n    start: { to: x }\n    stages:\n      x: ${leaf("dev", "end")}\n    to: end`, ["OFS125"]],
  ["foreman staffed on a stage inside a nested scope", `worker: foreman\nstart: { to: inner }\nstages:\n  inner:\n    worker: dev\n    start: { to: x }\n    stages:\n      x: ${leaf("foreman", "end")}\n    to: end`, ["OFS125"]],
  ["containment cycle dev > qa > dev", `worker: foreman\nstart: { to: s1 }\nstages:\n  s1:\n    worker: dev\n    start: { to: s2 }\n    stages:\n      s2:\n        worker: qa\n        start: { to: s3 }\n        stages:\n          s3:\n            worker: dev\n            start: { to: z }\n            stages:\n              z: ${leaf("qa", "end")}\n            to: end\n        to: end\n    to: end`, ["OFS125"]],
  ["prompt file missing", `worker: foreman\nstart: { to: a }\nstages:\n  a: { worker: dev, prompt: { file: stages/none.md }, to: end }`, ["OFS126"]],
  ["prompt file escapes the root", `worker: foreman\nstart: { to: a }\nstages:\n  a: { worker: dev, prompt: { file: ../outside.md }, to: end }`, ["OFS126"]],
];
test.each(rows)("%s", (_n, yaml, expected) => expect(run(bp(yaml))).toEqual(expected));
test("prompt file present is accepted", () => expect(run({ ...bp(`worker: foreman\nstart: { to: a }\nstages:\n  a: { worker: dev, prompt: { file: stages/a.md }, to: end }`), "stages/a.md": "Do it.\n" })).toEqual([]));
```

- [ ] **Step 2: Run and see it fail.**

- [ ] **Step 3: Implement.** Reachability is a search from `start.to` over `to` edges within one scope. It follows edges as written: an edge to `end` counts even from `start`, and an edge to an unknown stage is ignored. Report each rule once per offending stage or scope, with `path` naming it.

- [ ] **Step 4: Run the tests.** Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "Check blueprint graph rules"`

---

### Task 7: Rules for automations, webhooks, scorers, benchmarks and hooks

**Files:**
- Create: `packages/compiler/src/validate/resources.ts`
- Test: `packages/compiler/test/validate-resources.test.ts`

**Interfaces:**
- Consumes: `RawTree`, `Diagnostics`, `allStageNames`, `declaredRepos`, `matchRepo`.
- Produces: `export function checkResources(tree: RawTree, diags: Diagnostics): void;`   // OFS130–OFS171

In this test, `run(files)` is: load, `validateSchemas`, `checkResources`, then `errorCodes`.

- [ ] **Step 1: Write the failing test** as a table. `F`, `W` and `BP` are as in Task 5; `BP` defines stage `a`.

```ts
const A = (fm: string) => ({ "automations/x/automation.md": `---\n${fm}---\nGo.\n` });
const TR = "triggers:\n  - { provider: github, event: issue_labeled }\n";
const S = (fm: string, body = "Rubric.\n") => `---\n${fm}---\n${body}`;
const LABELS = "labels:\n  - { value: good, score: 1 }\n  - { value: bad, score: 0 }\npassingScore: 0.5\n";
const rows: [string, Record<string, string | null>, string[]][] = [
  ["automation: defaults to foreman", A(TR), []],
  ["automation: unknown worker", A(TR + "worker: ghost\n"), ["OFS130"]],
  ["automation: stage without blueprint", A(TR + "stage: a\n"), ["OFS131"]],
  ["automation: unknown stage", { "factory.yaml": F + BP, ...A(TR + "stage: zz\n") }, ["OFS131"]],
  ["automation: known stage", { "factory.yaml": F + BP, ...A(TR + "stage: a\n") }, []],
  ["automation: two unnamed schedules", A("triggers:\n  - { provider: schedule, event: cron_fired, schedule: { cron: '0 * * * *' } }\n  - { provider: schedule, event: cron_fired, schedule: { cron: '5 * * * *' } }\n"), ["OFS132"]],
  ["automation: one unnamed and one named schedule", A("triggers:\n  - { provider: schedule, event: cron_fired, schedule: { cron: '0 * * * *' } }\n  - { provider: schedule, event: cron_fired, schedule: { name: late, cron: '5 * * * *' } }\n"), []],
  ["webhook: ordinary delivery header", { "webhooks/w.yaml": "secretName: S\ndeliveryIdHeader: X-Delivery-Id\n" }, []],
  ["webhook: credential header", { "webhooks/w.yaml": "secretName: S\ndeliveryIdHeader: Authorization\n" }, ["OFS140"]],
  ["webhook: credential header, other case", { "webhooks/w.yaml": "secretName: S\ndeliveryIdHeader: cookie\n" }, ["OFS140"]],
  ["webhook: not a header name", { "webhooks/w.yaml": "secretName: S\ndeliveryIdHeader: 'bad header:'\n" }, ["OFS140"]],
  ["scorer: valid, by worker", { "scorers/q/scorer.md": S("name: Q\nworkers: [foreman]\n" + LABELS) }, []],
  ["scorer: empty body", { "scorers/q/scorer.md": S("name: Q\nscopeMode: task\n" + LABELS, "  \n") }, ["OFS150"]],
  ["scorer: unknown worker", { "scorers/q/scorer.md": S("name: Q\nworkers: [ghost]\n" + LABELS) }, ["OFS151"]],
  ["scorer: stages without blueprint", { "scorers/q/scorer.md": S("name: Q\nstages: [a]\n" + LABELS) }, ["OFS151"]],
  ["scorer: duplicate name", { "scorers/q/scorer.md": S("name: Q\nscopeMode: task\n" + LABELS), "scorers/r/scorer.md": S("name: Q\nscopeMode: task\n" + LABELS) }, ["OFS152"]],
  ["scorer: duplicate label value", { "scorers/q/scorer.md": S("name: Q\nscopeMode: task\nlabels:\n  - { value: x, score: 1 }\n  - { value: x, score: 0 }\npassingScore: 0.5\n") }, ["OFS153"]],
  ["scorer: no failing label", { "scorers/q/scorer.md": S("name: Q\nscopeMode: task\nlabels:\n  - { value: a, score: 1 }\n  - { value: b, score: 0.9 }\npassingScore: 0.5\n") }, ["OFS153"]],
  ["scorer: no passing label", { "scorers/q/scorer.md": S("name: Q\nscopeMode: task\nlabels:\n  - { value: a, score: 0.1 }\n  - { value: b, score: 0.2 }\npassingScore: 0.5\n") }, ["OFS153"]],
  ["benchmark: valid", { "benchmarks/b/suite.yaml": "name: B\nworker: foreman\ntasks: [t1]\n", "benchmarks/b/tasks/t1.yaml": "title: T\nprompt: p\nsuccessCriteria: s\n" }, []],
  ["benchmark: duplicate suite name", { "benchmarks/b/suite.yaml": "name: B\nscopeMode: task\n", "benchmarks/c/suite.yaml": "name: B\nscopeMode: task\n" }, ["OFS161"]],
  ["benchmark: unknown worker", { "benchmarks/b/suite.yaml": "name: B\nworker: ghost\n" }, ["OFS162"]],
  ["benchmark: stage without blueprint", { "benchmarks/b/suite.yaml": "name: B\nstage: a\n" }, ["OFS162"]],
  ["benchmark: listed task has no file", { "benchmarks/b/suite.yaml": "name: B\nscopeMode: task\ntasks: [t1]\n" }, ["OFS163"]],
  ["benchmark: task file not listed", { "benchmarks/b/suite.yaml": "name: B\nscopeMode: task\n", "benchmarks/b/tasks/t1.yaml": "title: T\nprompt: p\nsuccessCriteria: s\n" }, ["OFS163"]],
  ["benchmark: duplicate configuration name", { "benchmarks/b/suite.yaml": "name: B\nscopeMode: task\nconfigurations:\n  - { name: c }\n  - { name: c }\n" }, ["OFS164"]],
  ["benchmark: configuration names unknown worker", { "benchmarks/b/suite.yaml": "name: B\nscopeMode: task\nconfigurations:\n  - name: c\n    workers:\n      - { worker: ghost, model: m }\n" }, ["OFS164"]],
  ["hook: repository not in the factory", { "factory.yaml": F + "hooks:\n  - { format: cursor, path: .cursor, repository: { owner: acme, name: other } }\n" }, ["OFS170"]],
  ["hook: repository path with ..", { "factory.yaml": F + "hooks:\n  - { format: cursor, path: ../x, repository: { owner: acme, name: app } }\n" }, ["OFS171"]],
  ["hook: repository path absolute", { "factory.yaml": F + "hooks:\n  - { format: cursor, path: /etc/hooks, repository: { owner: acme, name: app } }\n" }, ["OFS171"]],
  ["hook: no repository and relative path", { "factory.yaml": F + "hooks:\n  - { format: cursor, path: hooks }\n" }, ["OFS171"]],
  ["hook: valid on a worker", { "workers/dev/worker.md": W("hooks:\n  - { format: cursor, path: .cursor, repository: { owner: acme, name: app } }\n") }, []],
];
test.each(rows)("%s", (_n, files, expected) => expect(run(files)).toEqual(expected));
```

- [ ] **Step 2: Run and see it fail.**

- [ ] **Step 3: Implement `checkResources`.** A valid header name matches `/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/`. Hooks are checked wherever they can be declared: top level, `workerDefaults`, and each worker.

- [ ] **Step 4: Run the tests.** Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "Check automation, webhook, scorer, benchmark and hook rules"`

---

### Task 8: Resolve workers and harness settings

**Files:**
- Create: `packages/compiler/src/resolve/harness.ts`, `src/resolve/workers.ts`
- Test: `packages/compiler/test/resolve-workers.test.ts`

**Interfaces:**
- Consumes: `RawTree`, `findForeman`, `declaredRepos`, `matchRepo`, types and constants from `@ofsc/shared`.
- Produces:

```ts
export function resolveHarness(defaults: Record<string, unknown>, worker: Record<string, unknown>): ResolvedHarness;
export function resolveWorkers(tree: RawTree): Record<string, ResolvedWorker>;
export function resolveRunners(tree: RawTree, workers: Record<string, ResolvedWorker>): Record<string, ResolvedRunner>;
```

Precondition for all three: the tree passed Tasks 4 to 7 with no errors. They take no `Diagnostics`.

- [ ] **Step 1: Write the failing tests.** Every expectation follows the Interpretations section.

```ts
const H = { type: "claude-code", model: "m1", auth: { source: "environment" }, "x-ofsc": { contextTokens: 1048576, autoCompactPercent: 40 } };
const base = { type: "claude-code", model: "m1", auth: { source: "environment" }, extensions: { contextTokens: 1048576, autoCompactPercent: 40 } };

test("model shorthand in defaults", () => expect(resolveHarness({ model: "m" }, {})).toEqual({ type: "claude-code", model: "m", auth: { source: "environment" }, extensions: {} }));
test("worker inherits the default harness", () => expect(resolveHarness({ harness: H }, {})).toEqual(base));
test("worker model keeps the inherited harness", () => expect(resolveHarness({ harness: H }, { model: "m2" })).toEqual({ ...base, model: "m2" }));
test("worker harness merges by field, x-ofsc by key", () =>
  expect(resolveHarness({ harness: H }, { harness: { type: "claude-code", "x-ofsc": { tools: ["Bash", "Read"] } } }))
    .toEqual({ ...base, extensions: { contextTokens: 1048576, autoCompactPercent: 40, tools: ["Bash", "Read"] } }));
test("a different type discards inherited settings", () =>
  expect(resolveHarness({ harness: { ...H, reasoningLevel: "high" } }, { harness: { type: "pi", model: "q" } }))
    .toEqual({ type: "pi", model: "q", auth: { source: "environment" }, extensions: {} }));
test("null clears reasoningLevel and auth; null type and model inherit", () =>
  expect(resolveHarness({ harness: { ...H, reasoningLevel: "high", auth: { source: "secret", secretName: "K" } } }, { harness: { type: null, model: null, reasoningLevel: null, auth: null } }))
    .toEqual(base));
test("secret auth is kept", () => expect(resolveHarness({ harness: { ...H, auth: { source: "secret", secretName: "K" } } }, {}).auth).toEqual({ source: "secret", secretName: "K" }));

const fm = (o: string) => `---\n${o}---\nPrompt of worker.\n`;
const tree = (files: Record<string, string | null>) => loadFactoryTree(writeTree(files), new Diagnostics());
test("effective settings cascade", () => {
  const w = resolveWorkers(tree({
    "factory.yaml": MINIMAL["factory.yaml"] + "  runner: lx\n  secrets: [A]\n  mcpServers: { d: { url: 'https://d' } }\n  hooks:\n    - { format: cursor, path: /h1 }\nsecrets: [A, B, C]\nmcpServers: { top: { url: 'https://t' } }\nnetworkPolicy: { allowedHosts: [x.test] }\nhooks:\n  - { format: cursor, path: /h0 }\n",
    "runners/lx.yaml": "platform:\n  linux:\n    dockerImage: node:22\n",
    "workers/inherits/worker.md": fm(""),
    "workers/overrides/worker.md": fm("workerRole: review\ndescription: D\nrunner: null\nsecrets: []\nmcpServers: {}\nnetworkPolicy: {}\nhooks: []\nrequiredRepos:\n  - { owner: acme, name: app }\n"),
  }));
  expect(w.inherits).toMatchObject({ name: "inherits", role: "custom", prompt: "Prompt of worker.\n", runner: "lx", secrets: ["A"],
    mcpServers: { d: { url: "https://d" } }, networkPolicy: { allowedHosts: ["x.test"] },
    hooks: [{ format: "cursor", path: "/h1", strict: false, onAsk: "deny", allowDeferred: false }, { format: "cursor", path: "/h0", strict: false, onAsk: "deny", allowDeferred: false }],
    requiredRepos: [] });
  expect(w.overrides).toMatchObject({ role: "review", description: "D", runner: "lx", secrets: [], mcpServers: {}, networkPolicy: {},
    hooks: [{ format: "cursor", path: "/h0" }], requiredRepos: [{ owner: "acme", name: "app", codeForge: "github" }] });
  expect(w.foreman.role).toBe("foreman");
});
test("top-level mcpServers apply when workerDefaults declares none; no runner means the default", () => {
  const w = resolveWorkers(tree({ "factory.yaml": MINIMAL["factory.yaml"] + "mcpServers: { top: { url: 'https://t' } }\n" }));
  expect(w.foreman.mcpServers).toEqual({ top: { url: "https://t" } }); expect(w.foreman.runner).toBe("ofsc-default"); expect(w.foreman.networkPolicy).toBeNull();
});
test("skills: worker-scoped wins on a name collision; paths point into the emitted folder", () => {
  const w = resolveWorkers(tree({
    "skills/lint/SKILL.md": "---\nname: lint\ndescription: shared\n---\n", "skills/notes/SKILL.md": "---\nname: notes\ndescription: n\n---\n",
    "workers/dev/worker.md": fm(""), "workers/dev/skills/lint/SKILL.md": "---\nname: lint\ndescription: own\n---\n",
  }));
  expect(w.dev.skills).toEqual([{ name: "lint", path: "workers/dev/skills/lint" }, { name: "notes", path: "workers/dev/skills/notes" }]);
  expect(w.foreman.skills).toEqual([{ name: "lint", path: "workers/foreman/skills/lint" }, { name: "notes", path: "workers/foreman/skills/notes" }]);
});
test("runners: declared ones are resolved, the default is added only when used", () => {
  const t = tree({ "runners/lx.yaml": "description: d\ninstanceShape: { vcpus: 4, memoryGb: 8 }\nplatform:\n  os: linux\n  arch: aarch64\n  linux:\n    dockerImage: node:22\nsetupCommands: [a, b]\n",
                   "runners/mac.yaml": "platform:\n  os: macos\n  mac:\n    version: '15'\ncapabilities: { computerUse: true }\n" });
  const r = resolveRunners(t, resolveWorkers(t));
  expect(r.lx).toEqual({ name: "lx", os: "linux", arch: "aarch64", image: "node:22", vcpus: 4, memoryGb: 8, setupCommands: ["a", "b"], computerUse: false });
  expect(r.mac).toEqual({ name: "mac", os: "macos", macVersion: "15", setupCommands: [], computerUse: true });
  expect(r["ofsc-default"]).toEqual({ name: "ofsc-default", os: "linux", image: "debian:bookworm", vcpus: 2, memoryGb: 4, setupCommands: [], computerUse: false });
});
```

- [ ] **Step 2: Run and see them fail.**

- [ ] **Step 3: Implement the three functions.** A tree runner named `ofsc-default` is used as declared and the built-in is not added.

- [ ] **Step 4: Run the tests.** Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "Resolve effective worker, harness and runner settings"`

---

### Task 9: Resolve the blueprint and assemble the resolved factory

**Files:**
- Create: `packages/compiler/src/resolve/blueprint.ts`, `src/resolve/index.ts`
- Test: `packages/compiler/test/resolve-factory.test.ts`

**Interfaces:**
- Consumes: Task 8's functions, `RawTree`.
- Produces:

```ts
export function resolveBlueprint(tree: RawTree): ResolvedScope | null;
export function resolveFactory(tree: RawTree): ResolvedFactory;    // warnings is []; the caller fills it
```

- [ ] **Step 1: Write the failing tests.**

```ts
test("blueprint is normalised", () => {
  const t = tree({
    "workers/dev/worker.md": "---\n---\nDev\n", "stages/build.md": "Build it.\n",
    "factory.yaml": MINIMAL["factory.yaml"] + `blueprint:
  worker: foreman
  start: { to: plan }
  stages:
    plan:
      worker: foreman
      displayName: Plan
      outputs: A plan.
      prompt: Make a plan.
      gates:
        signoff: { prompt: Approve?, outputs: yes or no }
        second: { when: It is risky., prompt: Sure?, outputs: yes or no }
      to:
        - { stage: work, when: Approved. }
        - { stage: end, when: Rejected. }
    work:
      worker: dev
      start: { to: build }
      stages:
        build: { worker: dev, inputs: The plan., prompt: { file: stages/build.md }, to: end }
      to: end
` });
  const bp = resolveBlueprint(t)!;
  expect(bp.worker).toBe("foreman"); expect(bp.start).toEqual([{ stage: "plan" }]);
  expect(bp.stages.plan).toEqual({ kind: "leaf", name: "plan", displayName: "Plan", worker: "foreman", outputs: "A plan.", prompt: "Make a plan.",
    gates: [{ name: "signoff", prompt: "Approve?", outputs: "yes or no" }, { name: "second", when: "It is risky.", prompt: "Sure?", outputs: "yes or no" }],
    to: [{ stage: "work", when: "Approved." }, { stage: "end", when: "Rejected." }] });
  const work = bp.stages.work; expect(work.kind).toBe("scope"); expect(work.to).toEqual([{ stage: "end" }]);
  if (work.kind === "scope") expect(work.scope.stages.build).toMatchObject({ kind: "leaf", worker: "dev", inputs: "The plan.", prompt: "Build it.\n", gates: [], to: [{ stage: "end" }] });
});
test("no blueprint resolves to null", () => expect(resolveBlueprint(tree({}))).toBeNull());
test("the resolved factory", () => {
  const f = resolveFactory(tree({
    "factory.yaml": 'schemaVersion: "0.2.0"\nname: mini\ndescription: Demo\nrepositories:\n  - { owner: acme, name: app }\n  - { owner: acme, name: docs, deferred: true }\nsecrets: [B, A]\nintegrations:\n  - { type: slack }\nworkerDefaults:\n  harness: { type: claude-code, model: m, auth: { source: secret, secretName: KEY } }\n  secrets: [C]\n',
    "automations/nightly/automation.md": "---\ntriggers:\n  - { provider: github, event: push }\n---\nGo\n",
    "webhooks/sentry.yaml": "secretName: S\n",
  }));
  expect(f).toMatchObject({ resolvedModelVersion: 1, specVersion: "0.2.0", name: "mini", description: "Demo", foreman: "foreman", blueprint: null, cloudProviders: null, warnings: [],
    repositories: [{ owner: "acme", name: "app", codeForge: "github", deferred: false }, { owner: "acme", name: "docs", codeForge: "github", deferred: true }],
    secretNames: ["A", "B", "C", "KEY"],
    declared: { automations: ["nightly"], webhooks: ["sentry"], scorers: [], benchmarks: [], integrations: ["slack"] } });
  expect(JSON.parse(JSON.stringify(f))).toEqual(f);   // plain JSON, no undefined-vs-missing surprises
});
```

- [ ] **Step 2: Run and see them fail.**

- [ ] **Step 3: Implement.** Omit optional properties rather than setting them to `undefined`. Gate order is the mapping's order in the file.

- [ ] **Step 4: Run the tests.** Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "Resolve the blueprint and assemble the resolved factory"`

---

### Task 10: Compose target check and safe names

**Files:**
- Create: `packages/compiler/src/target/compose-check.ts`, `src/target/names.ts`
- Test: `packages/compiler/test/target-compose.test.ts`

**Interfaces:**
- Consumes: `ResolvedFactory`, `Diagnostics`.
- Produces:

```ts
export function slug(name: string): string;                                  // lowercase; each run of characters outside [a-z0-9_-] becomes "-"; leading and trailing "-" trimmed
export function runnersInUse(f: ResolvedFactory): string[];                  // sorted, distinct runner names of all workers
export function checkComposeTarget(f: ResolvedFactory, diags: Diagnostics): void;   // OFS200–OFS258
```

- [ ] **Step 1: Write the failing tests.** Add two helpers to `test/helpers.ts`: `resolved(files): ResolvedFactory` loads, schema-validates and resolves a tree; `target(files)` then runs `checkComposeTarget` and returns `{ errors, warnings }` using `errorCodes` and `warningCodes`.

```ts
test.each([["Node 22 Runner", "node-22-runner"], ["a.b", "a-b"], ["--X--", "x"], ["ok_name-1", "ok_name-1"]])("slug(%j)", (a, b) => expect(slug(a)).toBe(b));
test("minimal tree: no errors, no warnings", () => expect(target({})).toEqual({ errors: [], warnings: [] }));

const F = MINIMAL["factory.yaml"]; const W = (fm: string) => `---\n${fm}---\nBody\n`;
const errs: [string, Record<string, string | null>, string[]][] = [
  ["factory-level hooks", { "factory.yaml": F + "hooks:\n  - { format: cursor, path: /h }\n" }, ["OFS200"]],
  ["worker hooks", { "workers/dev/worker.md": W("hooks:\n  - { format: cursor, path: /h }\n") }, ["OFS200"]],
  ["network policy, including the empty one", { "workers/dev/worker.md": W("networkPolicy: {}\n") }, ["OFS201"]],
  ["cloud providers", { "factory.yaml": F + "cloudProviders:\n  aws: { roleArn: arn:aws:iam::1:role/x }\n" }, ["OFS202"]],
  ["worker on a macOS runner", { "workers/dev/worker.md": W("runner: mac\n"), "runners/mac.yaml": "platform:\n  os: macos\n" }, ["OFS204"]],
  ["runner in use wants computer use", { "workers/dev/worker.md": W("runner: lx\n"), "runners/lx.yaml": "platform:\n  linux:\n    dockerImage: node:22\ncapabilities: { computerUse: true }\n" }, ["OFS205"]],
  ["repository on gitlab", { "factory.yaml": F.replace("name: app", "name: app\n    codeForge: gitlab") }, ["OFS206"]],
  ["harness type pi", { "workers/dev/worker.md": W("harness: { type: pi, model: q }\n") }, ["OFS207"]],
  ["worker names collide after slugging", { "workers/Dev.A/worker.md": W(""), "workers/dev-a/worker.md": W("") }, ["OFS208"]],
];
test.each(errs)("error: %s", (_n, files, expected) => expect(target(files).errors).toEqual(expected));

const warns: [string, Record<string, string | null>, string[]][] = [
  ["automation", { "automations/a/automation.md": "---\ntriggers:\n  - { provider: github, event: push }\n---\nGo\n" }, ["OFS250"]],
  ["webhook", { "webhooks/w.yaml": "secretName: S\n" }, ["OFS251"]],
  ["scorer", { "scorers/q/scorer.md": "---\nname: Q\nscopeMode: task\nlabels:\n  - { value: a, score: 1 }\n  - { value: b, score: 0 }\npassingScore: 0.5\n---\nR\n" }, ["OFS252"]],
  ["benchmark", { "benchmarks/b/suite.yaml": "name: B\nscopeMode: task\n" }, ["OFS253"]],
  ["integration", { "factory.yaml": F + "integrations:\n  - { type: slack }\n" }, ["OFS254"]],
  ["reasoning level", { "workers/dev/worker.md": W("harness: { type: claude-code, reasoningLevel: high }\n") }, ["OFS255", "OFS258"]],
  ["registry credential", { "runners/lx.yaml": "platform:\n  linux:\n    dockerImage: node:22\n    registryCredentialSecretName: R\n", "workers/dev/worker.md": W("runner: lx\n") }, ["OFS256", "OFS258"]],
  ["unused macOS runner", { "runners/mac.yaml": "platform:\n  os: macos\n" }, ["OFS257"]],
  ["extra worker without a blueprint", { "workers/dev/worker.md": W("") }, ["OFS258"]],
];
test.each(warns)("warning: %s", (_n, files, expected) => { const r = target(files); expect(r.errors).toEqual([]); expect(r.warnings).toEqual(expected); });
test("one warning per kind, naming every resource", () => {
  const d = new Diagnostics(); checkComposeTarget(resolved({ "webhooks/a.yaml": "secretName: S\n", "webhooks/b.yaml": "secretName: S\n" }), d);
  expect(d.items).toHaveLength(1); expect(d.items[0].message).toContain("a"); expect(d.items[0].message).toContain("b");
});
```

- [ ] **Step 2: Run and see them fail.**

- [ ] **Step 3: Implement.** OFS208 covers worker names against each other, runner names against each other, and is reported once per colliding pair. OFS258 applies only when `blueprint` is `null`.

- [ ] **Step 4: Run the tests.** Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "Classify features for the Compose target"`

---

### Task 11: Emit the Compose folder

**Files:**
- Create: `packages/compiler/src/emit/{compose-yaml,runner-dockerfile,env-example,wrapper,index}.ts`
- Test: `packages/compiler/test/emit.test.ts`

**Interfaces:**
- Consumes: `ResolvedFactory`, `RawTree`, `slug`, `runnersInUse`, `CONTROL_PORT`, `CONTROL_CLI`.
- Produces:

```ts
export function checkOutDir(root: string, outDir: string, diags: Diagnostics): boolean;   // OFS300; true when safe
export function emitCompose(f: ResolvedFactory, tree: RawTree, outDir: string): void;     // precondition: no errors, checkOutDir true
export function renderComposeYaml(f: ResolvedFactory): string;
export function renderRunnerDockerfile(r: ResolvedRunner): string;
export function renderEnvExample(f: ResolvedFactory): string;
export function renderWrapper(f: ResolvedFactory): string;
```

Names in the emitted folder, with `<fac>` = `slug(f.name)` and `<r>` = `slug(runner name)`:

| Thing | Value |
| --- | --- |
| Compose project name | `ofs-<fac>` |
| Network | `ofs` |
| Services | `postgres` (image `postgres:17`, volume `pgdata`), `control` (build context `./runtime`) |
| Runner build service | `runner-<r>`, build context `./runners/<r>`, image `ofs-<fac>-runner-<r>`, `profiles: ["runners"]` |
| Control port | `127.0.0.1:7878:7878` |
| Control mounts | `/var/run/docker.sock`, `./factory.resolved.json` read-only at `/ofs/factory.resolved.json`, `./workers` read-only at `/ofs/workers` |
| Control `env_file` | `.env` |

- [ ] **Step 1: Write the failing tests.** Local to this test file: `build(files)` resolves a tree and calls `emitCompose` into a new temp directory, returning its path; `rebuildInto(out, files)` does the same into an existing directory.

```ts
test("the folder layout", () => {
  const out = build({ "workers/dev/worker.md": "---\nrunner: lx\n---\nDev\n", "runners/lx.yaml": "platform:\n  linux:\n    dockerImage: node:22\nsetupCommands: [corepack enable]\n",
                      "skills/notes/SKILL.md": "---\nname: notes\ndescription: n\n---\nBody\n", "skills/notes/assets/data.bin": "\u0000\u0001" });
  expect(listFiles(out)).toEqual([".env.example", "README.md", "compose.yaml", "factory", "factory.resolved.json",
    "runners/lx/Dockerfile", "runners/ofsc-default/Dockerfile",
    "workers/dev/skills/notes/SKILL.md", "workers/dev/skills/notes/assets/data.bin",
    "workers/foreman/skills/notes/SKILL.md", "workers/foreman/skills/notes/assets/data.bin"]);
  expect(readFileSync(join(out, "workers/dev/skills/notes/assets/data.bin"))).toEqual(Buffer.from("\u0000\u0001"));
  expect(statSync(join(out, "factory")).mode & 0o111).not.toBe(0);
  expect(JSON.parse(readFileSync(join(out, "factory.resolved.json"), "utf8")).name).toBe("mini");
});
test("compose.yaml", () => {
  const c = YAML.parse(renderComposeYaml(resolved({ "factory.yaml": MINIMAL["factory.yaml"].replace("name: mini", "name: My Factory"), "workers/dev/worker.md": "---\nrunner: Node.22\n---\nD\n", "runners/Node.22.yaml": "platform:\n  linux:\n    dockerImage: node:22\n" })));
  expect(c.name).toBe("ofs-my-factory");
  expect(Object.keys(c.services).sort()).toEqual(["control", "postgres", "runner-node-22", "runner-ofsc-default"]);
  expect(c.services.control.build).toEqual({ context: "./runtime" });
  expect(c.services.control.ports).toEqual(["127.0.0.1:7878:7878"]);
  expect(c.services.control.env_file).toEqual([".env"]);
  expect(c.services.control.volumes).toEqual(["/var/run/docker.sock:/var/run/docker.sock", "./factory.resolved.json:/ofs/factory.resolved.json:ro", "./workers:/ofs/workers:ro"]);
  expect(c.services.control.depends_on).toEqual(["postgres"]);
  expect(c.services.postgres.image).toBe("postgres:17");
  expect(c.services["runner-node-22"]).toMatchObject({ image: "ofs-my-factory-runner-node-22", build: { context: "./runners/node-22" }, profiles: ["runners"] });
  for (const s of Object.values<any>(c.services)) expect(s.networks).toEqual(["ofs"]);
});
test("only runners in use get an image; no default when every worker has a runner", () => {
  const c = YAML.parse(renderComposeYaml(resolved({ "factory.yaml": MINIMAL["factory.yaml"] + "  runner: lx\n", "runners/lx.yaml": "platform:\n  linux:\n    dockerImage: node:22\n", "runners/spare.yaml": "platform:\n  linux:\n    dockerImage: python:3\n" })));
  expect(Object.keys(c.services).filter((k) => k.startsWith("runner-"))).toEqual(["runner-lx"]);
});
test("runner Dockerfile", () => {
  const df = renderRunnerDockerfile({ name: "lx", os: "linux", arch: "aarch64", image: "node:22-bookworm", setupCommands: [], computerUse: false });
  expect(df.split("\n")[0]).toBe("FROM --platform=linux/arm64 node:22-bookworm");
  expect(df).toMatch(/apt-get install[^\n]*\bgit\b/); expect(df).toContain("/usr/local/bin/gh");
  expect(df).toMatch(/useradd[^\n]*\bofs\b/); expect(df.trimEnd().split("\n").at(-1)).toBe("USER ofs");
  expect(renderRunnerDockerfile({ name: "d", os: "linux", image: "debian:bookworm", setupCommands: [], computerUse: false }).split("\n")[0]).toBe("FROM debian:bookworm");
});
test(".env.example", () => expect(renderEnvExample(resolved({ "factory.yaml": MINIMAL["factory.yaml"] + "secrets: [ZED, ALPHA]\n" })).split("\n").filter((l) => l && !l.startsWith("#")))
  .toEqual(["OFS_MODEL_BASE_URL=", "OFS_MODEL_API_KEY=", "GITHUB_TOKEN=", "ALPHA=", "ZED="]));
test("wrapper script", () => {
  const w = renderWrapper(resolved({})); expect(w.startsWith("#!/bin/sh\n")).toBe(true);
  expect(w).toContain("docker compose --profile runners build"); expect(w).toContain("docker compose up -d");
  expect(w).toContain("docker compose exec -T control ofs-ctl");
  for (const cmd of ["up", "down", "submit", "status", "logs", "answer", "route", "retry", "cancel", "delete"]) expect(w).toContain(cmd);
});

test("output directory safety", () => {
  const root = writeTree({}); const ok = (dir: string) => { const d = new Diagnostics(); return [checkOutDir(root, dir, d), d.items.map((i) => i.code)]; };
  expect(ok(root)).toEqual([false, ["OFS300"]]);                      // equal to the tree
  expect(ok(join(root, "build"))).toEqual([false, ["OFS300"]]);       // inside the tree
  expect(ok(dirname(root))).toEqual([false, ["OFS300"]]);             // contains the tree
  const stray = mkdtempSync(join(tmpdir(), "x-")); writeFileSync(join(stray, "notes.txt"), "mine");
  expect(ok(stray)).toEqual([false, ["OFS300"]]);                     // non-empty, not a previous build
  expect(ok(join(tmpdir(), "does-not-exist-yet-" + Date.now()))).toEqual([true, []]);
  const prev = mkdtempSync(join(tmpdir(), "p-")); writeFileSync(join(prev, "factory.resolved.json"), "{}"); writeFileSync(join(prev, "stale.txt"), "old");
  expect(ok(prev)).toEqual([true, []]);
});
test("a rebuild replaces the previous build's files", () => {
  const out = build({}); writeFileSync(join(out, "stale.txt"), "old"); rebuildInto(out, {}); expect(existsSync(join(out, "stale.txt"))).toBe(false);
});
```

- [ ] **Step 2: Run and see them fail.**

- [ ] **Step 3: Implement the renderers and `emitCompose`.** Decisions the tests do not fix:
  - `arch` maps `x86_64` → `linux/amd64` and `aarch64` → `linux/arm64`; no `arch` means no `--platform`.
  - The runner Dockerfile installs `git`, `ca-certificates` and `curl` with `apt-get`, downloads a pinned GitHub CLI release tarball for the image's architecture into `/usr/local/bin/gh`, creates user `ofs` with `useradd --create-home ofs` (no fixed uid, since base images often already use 1000), creates `/ofs` owned by `ofs`, and ends with `USER ofs`. Plan 3 adds the runner agent to this file.
  - `checkOutDir` compares real paths, so a symbolic link in a temp path does not hide that two directories are the same. It reports at most one OFS300.
  - `emitCompose` deletes everything in a previous build's directory before writing. Skills are copied byte for byte from the tree, and each worker gets its own copy.
  - `README.md` says how to fill `.env`, lists the wrapper's commands, and states that `runtime/` is supplied by the build that includes the runtime.
  - `factory.resolved.json` is written with two-space indentation and a trailing newline.

- [ ] **Step 4: Run the tests.** Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "Emit the Docker Compose folder"`

---

### Task 12: `check`, `build` and the command line

**Files:**
- Create: `packages/compiler/src/compile.ts`, `src/cli.ts`
- Create: `packages/compiler/test/fixtures/valid-full/` (a tree)
- Test: `packages/compiler/test/compile.test.ts`, `packages/compiler/test/cli.test.ts`

**Interfaces:**
- Consumes: every stage above.
- Produces:

```ts
export interface CompileResult { diagnostics: Diagnostic[]; resolved: ResolvedFactory | null }
export function check(root: string): CompileResult;
export function build(root: string, outDir: string): CompileResult;    // emits only when there are no errors
export function main(argv: string[], io: { out(s: string): void; err(s: string): void }): number;   // returns the exit code
```

Stage order inside `check`, stopping where stated:

1. `loadFactoryTree`. Stop if `factory` is `null`.
2. `validateSchemas`. Stop if it reported OFS005.
3. `findExtends`. Stop if it returned `true`.
4. `checkCrossFile`, `checkBlueprint`, `checkResources`. All three always run. Stop if there are any errors so far.
5. `resolveFactory`, then `checkComposeTarget`.
6. Copy every warning into `resolved.warnings`.

`build` runs `check`, then `checkOutDir`, then `emitCompose` if there are still no errors.

Command line: `ofsc check <dir> [--format text|json]` and `ofsc build <dir> -o <out> [--format text|json]`. Text format prints one line per diagnostic to standard error as `<file>[#<path>]: <severity> <code>: <message>`, sorted by file then code, then a summary line `<n> error(s), <m> warning(s)`. JSON format prints `{"diagnostics":[...]}` to standard output and nothing else. Wrong usage prints a usage message and returns 2.

- [ ] **Step 1: Create `test/fixtures/valid-full/`.** It must load with zero errors and contain all of the following, using these names because the tests refer to them:
  - `factory.yaml`: name `acme-engineering`; repositories `acme/storefront` and `acme/docs` (the second `deferred: true`); top-level `secrets`, `mcpServers` and `integrations`; `workerDefaults` with a `claude-code` harness carrying `x-ofsc` and `runner: linux-standard`; `scorerDefaults`; a blueprint with stages `triage`, `spec` (with a gate and a prompt file `stages/spec.md`), a nested scope `build` staffed by `engineer` containing `implement` and `review`, and `handoff`.
  - Workers `foreman`, `engineer`, `reviewer`; `reviewer` narrows `x-ofsc.tools`; `engineer` has a worker-scoped skill `testing` that collides with a factory-wide skill `testing`; one more factory-wide skill `release-notes`.
  - `runners/linux-standard.yaml` and an unused `runners/mac-builder.yaml`.
  - One automation with a GitHub trigger and a named schedule, one webhook using `authMode: signature`, one scorer targeting stages, one benchmark suite with two task files.

- [ ] **Step 2: Write the failing tests.**

```ts
const FULL = resolve(__dirname, "fixtures/valid-full");
test("the full fixture checks clean, with exactly the expected warnings", () => {
  const r = check(FULL); expect(errorCodes(r.diagnostics)).toEqual([]);
  expect(warningCodes(r.diagnostics)).toEqual(["OFS250", "OFS251", "OFS252", "OFS253", "OFS254", "OFS257"]);
  expect(r.resolved!.warnings.map((w) => w.code).sort()).toEqual(["OFS250", "OFS251", "OFS252", "OFS253", "OFS254", "OFS257"]);
  expect(Object.keys(r.resolved!.workers).sort()).toEqual(["engineer", "foreman", "reviewer"]);
  expect(r.resolved!.workers.reviewer.harness.extensions.tools).toBeDefined();
  expect(r.resolved!.blueprint!.stages.build.kind).toBe("scope");
});
test("errors from independent rules are reported together", () => {
  const r = check(writeTree({ "workers/dev/worker.md": "---\nrunner: ghost\nspawnableBy: [nobody]\n---\n", "webhooks/w.yaml": "secretName: S\ndeliveryIdHeader: Cookie\n" }));
  expect(errorCodes(r.diagnostics)).toEqual(["OFS102", "OFS104", "OFS140"]); expect(r.resolved).toBeNull();
});
test("a schema error does not hide cross-file errors in other files", () => {
  expect(errorCodes(check(writeTree({ "runners/r.yaml": "bogus: 1\n", "workers/dev/worker.md": "---\nrunner: ghost\n---\n" })).diagnostics)).toEqual(["OFS010", "OFS102"]);
});
test("extends stops before cross-file rules", () => {
  expect(errorCodes(check(writeTree({ "workers/foreman/worker.md": "---\nextends: warp/core/foreman@^1\n---\n" })).diagnostics)).toEqual(["OFS020"]);   // no OFS103
});
test("build writes nothing when there are errors", () => { const out = join(mkdtempSync(join(tmpdir(), "o-")), "b"); build(writeTree({ "workers/foreman/worker.md": null }), out); expect(existsSync(out)).toBe(false); });
test("build of the full fixture matches the snapshot", async () => {
  const out = join(mkdtempSync(join(tmpdir(), "o-")), "b"); expect(errorCodes(build(FULL, out).diagnostics)).toEqual([]);
  for (const f of ["compose.yaml", "factory.resolved.json", ".env.example", "runners/linux-standard/Dockerfile", "factory"])
    await expect(readFileSync(join(out, f), "utf8")).toMatchFileSnapshot(`__snapshots__/valid-full/${f}`);
});

const cli = (...argv: string[]) => { let out = "", err = ""; const code = main(argv, { out: (s) => (out += s), err: (s) => (err += s) }); return { code, out, err }; };
test("check: clean tree exits 0", () => expect(cli("check", writeTree({})).code).toBe(0));
test("check: warnings alone exit 0", () => { const r = cli("check", FULL); expect(r.code).toBe(0); expect(r.err).toContain("0 error(s), 6 warning(s)"); });
test("check: errors exit 1 with one line each", () => {
  const r = cli("check", writeTree({ "workers/dev/worker.md": "---\nrunner: ghost\n---\n" }));
  expect(r.code).toBe(1); expect(r.err).toContain("workers/dev/worker.md: error OFS102:"); expect(r.err).toContain("1 error(s), 0 warning(s)");
});
test("check: a missing path is one OFS001, not a stack trace", () => { const r = cli("check", "/no/such/dir"); expect(r.code).toBe(1); expect(r.err).toContain("OFS001"); expect(r.err).not.toContain("    at "); });
test("check --format json", () => { const r = cli("check", writeTree({ "workers/dev/worker.md": "---\nrunner: ghost\n---\n" }), "--format", "json"); expect(JSON.parse(r.out).diagnostics[0].code).toBe("OFS102"); expect(r.err).toBe(""); });
test("build writes the folder and exits 0", () => { const out = join(mkdtempSync(join(tmpdir(), "o-")), "b"); expect(cli("build", writeTree({}), "-o", out).code).toBe(0); expect(existsSync(join(out, "compose.yaml"))).toBe(true); });
test.each([[[]], [["build", "x"]], [["frobnicate"]], [["check"]]])("usage error %j exits 2", (argv) => expect(cli(...argv).code).toBe(2));
```

- [ ] **Step 3: Run and see them fail.**

- [ ] **Step 4: Implement `compile.ts` and `cli.ts`.** Parse arguments with `node:util` `parseArgs`. `cli.ts` ends with a guarded call that runs `main(process.argv.slice(2), …)` and sets `process.exitCode` when the file is the entry point. Wrap the whole of `main` in a `try` that reports an unexpected exception as one line and returns 3.

- [ ] **Step 5: Run the whole suite.** Run: `npm test`. Expected: PASS. Run: `npm run build && node packages/compiler/dist/cli.js check packages/compiler/test/fixtures/valid-full`. Expected: six warning lines, `0 error(s), 6 warning(s)`, exit code 0.

- [ ] **Step 6: Review the snapshot files by eye** against the design's section 8 before committing them.

- [ ] **Step 7: Commit.** `git commit -m "Add check, build and the ofsc command line"`

---

### Task 13: The factory that works on this repository

**Files:**
- Create: `factory/factory.yaml`, `factory/runners/node.yaml`
- Create: `factory/workers/{foreman,engineer,reviewer}/worker.md`
- Create: `factory/stages/{pick,implement,review,handoff}.md`
- Test: `packages/compiler/test/dogfood.test.ts`

**Interfaces:**
- Consumes: `check`, `build`.
- Produces: the Factory tree Plan 3 runs to the finish line.

- [ ] **Step 1: Write the failing test.**

```ts
const TREE = resolve(repoRoot, "factory");
test("this repository's factory compiles with no errors and no warnings", () => {
  const r = check(TREE); expect(r.diagnostics).toEqual([]);
  const f = r.resolved!;
  expect(f.foreman).toBe("foreman"); expect(Object.keys(f.workers).sort()).toEqual(["engineer", "foreman", "reviewer"]);
  for (const w of Object.values(f.workers)) {
    expect(w.harness).toMatchObject({ type: "claude-code", model: "Qwen3.8-Flash-Next-oQ6e-mtp", auth: { source: "environment" } });
    expect(w.harness.extensions).toMatchObject({ contextTokens: 1048576, autoCompactPercent: 40 }); expect(w.runner).toBe("node");
  }
  expect(f.workers.reviewer.harness.extensions.tools).toEqual(["Bash", "Read", "Glob", "Grep"]);
  expect(f.workers.engineer.harness.extensions.tools).toBeUndefined();
  const s = f.blueprint!.stages;
  expect(f.blueprint!.start).toEqual([{ stage: "pick" }]);
  expect(Object.keys(s)).toEqual(["pick", "implement", "review", "handoff"]);
  expect(s.pick.worker).toBe("foreman"); expect(s.pick.gates.map((g) => g.name)).toEqual(["improvement_signoff"]); expect(s.pick.gates[0].when).toBeUndefined();
  expect(s.pick.to.map((e) => e.stage)).toEqual(["implement", "pick", "end"]);
  expect(s.implement.worker).toBe("engineer"); expect(s.implement.to).toEqual([{ stage: "review" }]);
  expect(s.review.worker).toBe("reviewer"); expect(s.review.to.map((e) => e.stage)).toEqual(["implement", "handoff"]);
  expect(s.handoff.worker).toBe("foreman"); expect(s.handoff.to).toEqual([{ stage: "end" }]);
});
test("it builds", () => { const out = join(mkdtempSync(join(tmpdir(), "o-")), "b"); expect(build(TREE, out).diagnostics).toEqual([]); expect(existsSync(join(out, "runners/node/Dockerfile"))).toBe(true); });
```

- [ ] **Step 2: Run and see it fail.** Expected: one OFS001.

- [ ] **Step 3: Write `factory/factory.yaml`** exactly:

```yaml
schemaVersion: "0.2.0"
name: ofs-compiler
description: Improves the ofsc compiler and runtime, one reviewed change at a time.
codeForges:
  - github
repositories:
  - owner: smadam813
    name: ofs-compiler
workerDefaults:
  harness:
    type: claude-code
    model: Qwen3.8-Flash-Next-oQ6e-mtp
    auth:
      source: environment
    x-ofsc:
      contextTokens: 1048576
      autoCompactPercent: 40
  runner: node
blueprint:
  worker: foreman
  start:
    to: pick
  stages:
    pick:
      worker: foreman
      outputs: The chosen improvement, why it matters, and an acceptance check a reviewer can run.
      prompt:
        file: stages/pick.md
      gates:
        improvement_signoff:
          prompt: Review the chosen improvement and say whether to go ahead.
          outputs: "'approved' to go ahead, 'another' to choose a different improvement, or 'rejected' to stop."
      to:
        - stage: implement
          when: The human approved the chosen improvement.
        - stage: pick
          when: The human asked for a different improvement.
        - stage: end
          when: The human rejected making any improvement.
    implement:
      worker: engineer
      inputs: The chosen improvement, the files involved, and the acceptance check.
      outputs: The branch name, what changed, and a summary of the test output.
      prompt:
        file: stages/implement.md
      to: review
    review:
      worker: reviewer
      inputs: The branch name and the acceptance check.
      outputs: A verdict of 'approved' or 'changes requested', with reasons.
      prompt:
        file: stages/review.md
      to:
        - stage: implement
          when: The reviewer requested changes.
        - stage: handoff
          when: The reviewer approved the change.
    handoff:
      worker: foreman
      outputs: The pull request link and a short summary of what was improved.
      prompt:
        file: stages/handoff.md
      to: end
```

- [ ] **Step 4: Write `factory/runners/node.yaml`** exactly:

```yaml
description: Node 22 on Debian, for building and testing this repository.
instanceShape:
  vcpus: 4
  memoryGb: 8
platform:
  os: linux
  linux:
    dockerImage: node:22-bookworm
setupCommands:
  - (cd ofs-compiler && npm ci)
```

- [ ] **Step 5: Write the three workers.** `foreman/worker.md`:

```markdown
---
description: Drives the workflow and talks to the requester.
workerRole: foreman
---
You are the foreman of a software factory working on the repository in the current directory.

You drive a workflow one stage at a time. You are given each stage's instructions in turn, and asked which transition to take. You do not choose stages yourself, and you do not do other workers' stages.

When you write a hand-off brief for another worker, remember that they work in a separate checkout and cannot see this conversation. Put everything they need in the brief.
```

  `engineer/worker.md`:

```markdown
---
description: Makes one small, tested change on a branch.
workerRole: implement
---
You are the engineer of a software factory, working on the repository in the current directory.

Make small, well-tested changes. Work on a new branch, run the tests before you commit, and push the branch to origin. Never commit to or push `main`. Keep to the scope you were given; note anything else you notice instead of fixing it.
```

  `reviewer/worker.md`:

```markdown
---
description: Reviews a pushed branch against its acceptance check.
workerRole: review
harness:
  type: claude-code
  x-ofsc:
    tools: [Bash, Read, Glob, Grep]
---
You are the reviewer of a software factory, working in your own checkout of the repository.

You review a pushed branch against an acceptance check. Fetch the branch, read the change, and run the tests yourself. You never change code and never push. Approve only what you have verified.
```

- [ ] **Step 6: Write the four stage prompts.** `stages/pick.md`:

```markdown
Inspect the repository and choose ONE small, self-contained improvement that fits in a single change. Prefer a place where the code, the tests and the documentation disagree, or a rule the design document states that has no test. Do not make the change yourself.
```

  `stages/implement.md`:

```markdown
Make the change described in the brief on a new branch. Run the tests, commit, and push the branch to origin. Do not push `main`. If the reviewer has requested changes, address them on the same branch.
```

  `stages/review.md`:

```markdown
Fetch the branch from origin. Check the change against the acceptance check, confirm it stays within the agreed scope, and run the tests. Do not change any code.
```

  `stages/handoff.md`:

```markdown
Open a pull request from the reviewed branch into `main` with the GitHub command-line tool. The description says what was improved, why, and how it was verified. Then report the pull request link to the requester.
```

- [ ] **Step 7: Run the tests.** Run: `npm test`. Expected: PASS, whole suite.

- [ ] **Step 8: Commit.** `git commit -m "Add the factory that works on this repository"`
