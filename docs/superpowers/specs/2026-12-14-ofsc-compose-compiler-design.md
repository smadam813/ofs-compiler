# ofsc: an Open Factory Spec compiler targeting Docker Compose

- **Date:** 2026-12-14
- **Status:** approved by the owner on 2026-12-14
- **Spec compiled:** Open Factory Spec v0.2.0, `warpdotdev/open-factory-spec` at commit `b1eb020dfc8de1c475c6bfdc8d2a9b6274370785` (the repository has no `v0.2.0` tag; pin the commit)

Items marked **(my call)** were decided by the design's author, not by the project owner, and can be overturned in review.

## 1. Intent

The Open Factory Spec describes a software factory (workers, skills, blueprint workflows, runners, triggers, scorers) as files in a repository, and deliberately leaves the runtime open. Today the only runtime is Warp's.

`ofsc` reads a Factory tree and emits a self-contained folder that `docker compose up` turns into a running factory. It exists to show that the spec is portable to an open runtime.

Docker Compose is a proof of concept. The long-term target is the same approach running inside Azure, so the parts that would carry over must be kept separate from the parts that are Compose-specific.

### Finish line

The proof of concept is done when a factory compiled by `ofsc`, running under Docker Compose on the owner's Mac, opens a pull request that improves its own repository. The run starts from a task submitted in the terminal and goes through a real blueprint. A human reviews and merges the pull request by hand.

## 2. Goals, non-goals, anti-goals

### Goals

1. Validate a v0.2.0 Factory tree fully: file formats, JSON Schemas, and the cross-file rules in SPEC.md section 5.
2. Resolve inheritance into one target-independent model of the factory.
3. Emit a folder that runs under Docker Compose with no dependency on the compiler afterwards.
4. Execute an inline blueprint end to end: stages, natural-language transitions, human gates, nested scopes, child runs.
5. Run inference on the owner's local model server.
6. Reach the finish line above with the factory defined in this repository.

### Non-goals

- Running automations, webhooks, scorers or benchmarks. They are validated, then reported as not executed.
- macOS or Windows runners.
- Resolving shared components (`extends: warp/...`).
- An Azure target. Only the seams for it are in scope.
- Harnesses other than `claude-code`. The harness is a swappable part, but only one is implemented.
- Any web interface.
- Multi-user or multi-tenant operation.

### Anti-goals

- **Silently dropping a control.** If a factory declares hooks, a network policy or a cloud identity and the runtime cannot enforce it, compilation fails. A factory that runs with fewer protections than it declares is worse than one that does not run.
- **A factory that changes itself while running.** Improvements take effect only after a human merges the pull request and recompiles.
- **Compose details leaking into the resolved model.**

## 3. Constraints

| Constraint | Detail |
| --- | --- |
| Host | macOS on Apple silicon, Docker Desktop (engine `linux/aarch64`), Compose v5 |
| Model server | oMLX on the host at `127.0.0.1:8000`, loopback only, no key required |
| Model | `Qwen3.8-Flash-Next-oQ6e-mtp`, 1,048,576-token context |
| Auto-compaction | 40% of the context window |
| Model reachability | Containers reach the server at `http://host.docker.internal:8000` (verified) |
| Code forge | GitHub only |
| Repository | `smadam813/ofs-compiler` on GitHub, public. |

## 4. Approaches

Blueprint transitions are natural-language conditions, so an agent must judge them. The approaches differ in who holds the loop.

### A. The foreman drives

The blueprint is compiled into a description inside the foreman's prompt plus a few tools (dispatch a stage, ask a gate, finish). One long foreman session runs the whole task.

- Closest to the spec's wording, and the least runtime code.
- A task's progress lives inside one agent conversation: hard to see, hard to resume after a crash.
- A gate that waits a day is a tool call hanging for a day with its sandbox alive.

### B. A control service drives, workers decide (chosen)

The blueprint is compiled into a state machine. A control service walks it: it sends each stage prompt to the right worker session, asks the scope's worker which transition holds, checks the answer is a declared edge, and records it.

- Every task's position is a database row: visible, resumable, diagnosable.
- Nothing runs while a gate waits, which suits Azure.
- More runtime code, and the worker can only choose among declared transitions.

The owner chose B.

### Dropped

- **An existing workflow engine (Temporal or similar).** Heavy inside Compose, and its Azure counterpart is a different product.
- **Pure code generation with no runtime service.** Something has to start sandboxes and hold gate state.

### Harness on a local model

The owner requires local inference, and raised the concern that Claude Code is heavy for a local model. Three options were weighed, with the measurements in section 12:

- **`claude-code` pointed at the local server, restricted to a short tool list (chosen by the owner).** oMLX exposes the Anthropic-style `/v1/messages` route, and a smoke test passed. With seven tools instead of the default 21, its fixed prompt cost drops from about 19,000 tokens per request to about 5,000, below Hermes with comparable tools. It has schema-constrained answers built in, which the control service uses at every transition and gate. Anthropic's documentation states that routing Claude Code to non-Claude models is not supported, so breakage is ours to handle; the SDK version is pinned for that reason.
- **Hermes Agent.** Built for open models on OpenAI-style servers, open source, and already used by the owner. Its command line covers unattended turns, resume by identifier, tool selection and a compaction threshold. No schema-constrained answer was found, so the runtime would need its own ask, validate and re-ask loop. It is a general assistant with messaging, memory and scheduling, so more has to be switched off. The preferred second adapter.
- **OpenCode.** Documented support for a custom endpoint, skills and compaction. Resume by identifier is documented only through its server interface, and no schema-constrained answer is documented. Not run or measured.

The harness sits behind an adapter so that a second one can be added without touching the compiler or the control service.

## 5. Repository layout **(my call)**

One repository, TypeScript on Node 22, npm workspaces.

```text
packages/
  shared/      # resolved-model types, agent protocol types
  compiler/    # the ofsc command
  control/     # control service
  agent/       # runner agent and harness adapter
schemas/       # the spec's JSON Schemas, vendored at the pinned commit
factory/       # the Factory tree for the factory that works on this repository
docs/
```

## 6. The compiler

### Commands

```text
ofsc check <factory-dir> [--format json]
ofsc build <factory-dir> -o <out-dir>
```

`check` runs every stage below up to and including the target check. `build` also emits. Both exit non-zero if any error is reported. All diagnostics are collected and reported together rather than stopping at the first.

### Pipeline

1. **Load.** Walk the tree without following symlinks. Parse YAML files as a single mapping and reject duplicate keys. Parse `worker.md`, `automation.md` and `scorer.md` as frontmatter plus a raw body: the file must open with a `---` fence and have a closing one, an empty frontmatter is `{}`, and line endings are normalised to LF.
2. **Select version.** `schemaVersion` must be `"0.2.0"`. Anything else is an error.
3. **Schema-validate** each file against the vendored JSON Schema 2020-12 documents.
4. **Cross-file checks.** Every rule in SPEC.md sections 4 and 5, including: exactly one foreman; `requiredRepos` match declared repositories; runner references exist; blueprint stage names are globally unique and not reserved; `start.to` targets are siblings and never `end`; `end` is reachable from `start` in every scope; worker containment is acyclic; `spawnableBy` is absent when a blueprint exists; automation, scorer and benchmark targets exist; scorer label rules; benchmark task files match the suite list.
5. **Resolve.** Apply the inheritance rules in SPEC.md section 4 to produce each worker's effective settings. Merge skills, with worker-scoped skills winning over factory-wide ones on a name collision. Read stage prompt files in. Normalise every `to` into an ordered list of edges.
6. **Target check.** Classify each feature for the Compose target (section 7).
7. **Emit** (section 8).

### Diagnostics

Each diagnostic carries a severity, a stable code, the file, a location within it where one is available, a message, and the SPEC.md section it enforces.

## 7. Run it, warn, or refuse

| Treatment | Applies to |
| --- | --- |
| **Runs** | `factory.yaml` core fields; workers; skills; Linux runners (`dockerImage`, `arch`, `instanceShape`, `setupCommands`); inline blueprints; `secrets`; `mcpServers`; GitHub repositories including `deferred` and `requiredRepos`; `model` shorthand (treated as the `claude-code` harness); `harness.auth` |
| **Validated, then a warning that it is not executed** | automations; webhooks; scorers; benchmarks; `integrations`; `harness.reasoningLevel`; `registryCredentialSecretName`; a macOS or Windows runner that no worker uses; workers other than the foreman when there is no blueprint |
| **Compile error** | `hooks` that are effective for any worker or declared at factory level; a non-null `networkPolicy` effective for any worker; `cloudProviders`; any `extends`; a worker whose effective runner is macOS or Windows; `capabilities.computerUse: true`; any code forge other than `github`; any `harness.type` other than `claude-code` |

The spec requires rejection for unsupported hooks. Extending that to network policy and cloud identity is **(my call)**.

A factory with no `blueprint` compiles and runs each task as a single foreman run. Spawning other workers outside a blueprint is not implemented **(my call)**.

## 8. What `ofsc build` emits

```text
<out-dir>/
  compose.yaml             # control service, Postgres, runner image builds
  compose.target.json      # Compose-specific facts the runtime reads (my call)
  factory.resolved.json    # the resolved factory, nothing Compose-specific
  runners/<name>/          # Dockerfile for each runner in use
  workers/<name>/skills/   # each worker's merged skills, as SKILL.md directories
  runtime/                 # control service and runner agent, built locally
  .env.example             # every value the operator must supply, blank
  factory                  # command wrapper
  README.md
```

### `factory.resolved.json`

The hand-off between the compiler and any runtime, together with the `workers/<name>/skills/` directories it refers to by relative path. It holds the factory name, repositories, each worker's effective settings, prompt and `mcpServers` (in the spec's own shape), each runner in use, the normalised blueprint as a tree of scopes, and the warnings from compilation. An Azure target would consume the same file and directories.

Two rules keep this seam clean **(my call)**:

- It contains nothing specific to Compose or Docker.
- It contains nothing specific to a harness. Skills stay in the standard `SKILL.md` layout and MCP servers stay in the spec's shape. The harness adapter turns both into whatever its harness needs at run time, so adding a second harness touches the adapter and not the compiler.

A worker with no effective runner uses a built-in default runner: Debian bookworm, 2 vCPUs, 4 GB **(my call)**.

### `compose.yaml`

- **`postgres`** with a named volume.
- **`control`**, built from `runtime/`. It mounts the Docker socket, reads `factory.resolved.json` and the skills directories read-only, takes its configuration from `.env`, and does not publish its API to the host: the API listens on loopback inside the container, and `./factory` reaches it through `docker compose exec` **(my call)**. Runner agents use a second port (7879) on all interfaces **(my call)**. Two networks: `ofs`, which sandboxes join, and `db`, which is internal and holds only Postgres and the control service, with fixed credentials `ofs` / `ofs` / database `ofs` **(my call)**.
- **Runner images** are built before the first task. Sandboxes are not long-running Compose services; the control service starts one container per run on the Compose network.

- **`compose.target.json`** holds what the runtime needs and `factory.resolved.json` must not carry: the project name, the sandbox network name, the address sandboxes use to reach the control service, and each runner's image name. The runtime never derives a name by slugging **(my call)**.

### Runner images **(my call)**

Each runner's generated Dockerfile starts `FROM` the runner's `dockerImage` and adds, without disturbing the image's own toolchain: a self-contained copy of the runner agent with its own Node runtime, `git`, the GitHub command-line tool, and a non-root user. The harness refuses to run with permission prompts off as root, so the sandbox process must not be root.

Supported base images are Debian- and Ubuntu-family images. Other bases fail visibly at image build. This is a known limit of the proof of concept.

### `.env`

| Name | Purpose |
| --- | --- |
| `OFS_MODEL_BASE_URL` | Model server address as seen from a container, for example `http://host.docker.internal:8000` |
| `OFS_MODEL_API_KEY` | Sent to the model server. A placeholder is fine for oMLX. |
| `GITHUB_TOKEN` | Clones repositories, pushes branches, opens pull requests. Should be scoped to the one repository. |
| One entry per name in the factory's `secrets` | Runtime-managed secret values |

The control service refuses to start if a declared secret has no value, and names the missing ones.

The model server's address is runtime configuration, not part of the Factory tree, because it differs between the host, a container and Azure.

### The `factory` wrapper

A shell script that needs only Docker on the host.

```text
./factory up | down
./factory submit "<task prompt>"
./factory status [<task>]
./factory logs <task> [-f]
./factory answer <task> "<text>"
./factory route <task> <stage>
./factory retry <task>
./factory cancel <task>
./factory delete <task>
```

`delete` removes a finished or cancelled task's volumes.

## 9. The runtime

### Control service

- **API** on loopback: submit a task, list tasks, show one task (state, position in the blueprint, pending gate, runs), answer a gate, stream a task's events, route, retry, cancel.
- **Agent endpoint:** runner agents connect outwards to the control service over a WebSocket, authenticated by a per-run token passed into the sandbox. The control service never reaches into a sandbox. This is what lets a runner live anywhere later.
- **State in Postgres:** tasks, runs, stage visits (with outputs and the chosen edge), gates, and an append-only event log. A task's position is written before and after every step, so a control-service restart never loses it. Tasks that were mid-turn at restart are marked interrupted and can be retried.

Three interfaces isolate what changes in Azure:

| Interface | Compose implementation | Azure later |
| --- | --- | --- |
| Sandbox driver: create, stop, start, destroy | Local Docker engine through the socket | A container job or VM service |
| Secret provider: get by name | The control service's environment | Key Vault |
| Run persistence: workspace and session files | A per-run volume | A persistent file share, or the harness SDK's session-store adapter for sessions |

**A run must survive its sandbox being destroyed, not only stopped (my call).** Everything a run needs to continue lives on its volume: the workspace checkouts and the harness's session files. Nothing that matters lives in the container's own filesystem. The sandbox driver's contract is therefore "give me a sandbox for this run and this volume", and a destroyed sandbox can be recreated from the volume. This is what an Azure container job would require, so the Compose driver must not rely on anything weaker.

One task runs at a time; further submissions queue **(my call)**. The local model server is the shared bottleneck, and one active task keeps the proof of concept easy to follow.

### Runner agent

Each time a sandbox starts, in this order **(my call)**. Every step must be safe to repeat, because a sandbox may be recreated mid-run:

0. Connect to the control service, then receive `init`. Skills, repositories and set-up commands arrive over the connection, so the agent connects first **(my call)**.
1. Clone the factory's non-deferred repositories and the worker's `requiredRepos` into the workspace on the volume, using `GITHUB_TOKEN`. A checkout that already exists is left as it is.
2. Run the runner's `setupCommands` in one shell, with the workspace as the working directory. The agent inherits the resulting environment, so `export` lines persist. They run on every sandbox start, so factory authors must write them to be repeatable. A failing command fails the run before any worker turn.
3. Install the worker's merged skills where the harness loads them.
4. Report ready and wait for turns.

A turn carries a prompt, an optional session to resume, and an optional schema for a constrained answer. The agent streams events back and returns the session identifier, the final text, and the constrained answer if one was requested.

Only the secrets named in a worker's effective `secrets` list are placed in that worker's sandbox.

### Harness adapter

One interface, `runTurn`, with one implementation: `claude-code` through `@anthropic-ai/claude-agent-sdk`, pinned at version 0.3.347, the version tested.

The options the adapter passes on each turn:

```ts
{
  model: "<the worker's model>",
  cwd: "<the run's workspace>",
  tools: ["Bash", "Read", "Write", "Edit", "Glob", "Grep", "Skill"],
  systemPrompt: { type: "preset", preset: "claude_code", append: "<worker.md body>" },
  settingSources: [],
  permissionMode: "bypassPermissions",
  allowDangerouslySkipPermissions: true,
  resume: "<session id>",                               // every turn after the first
  outputFormat: { type: "json_schema", schema: ... },   // transition and gate questions only
  maxTurns: 100,
  mcpServers: { /* the worker's, from the resolved model */ },
  plugins: [{ type: "local", path: "<the worker's skills, packaged as a plugin>" }],
}
```

- **Tool list.** The seven tools above are the default. A worker can narrow or replace the list with `x-ofsc.tools`; a reviewer, for example, can run without `Write` and `Edit`. `Skill` is included only when the worker has skills. Dropped from the harness's defaults: spawning agents and workflows (dispatch is the blueprint's job), scheduling and waiting (the control service owns timing), worktrees (each run has its own checkout), web access (untested against the local server), and notebook and review-reporting tools.
- **Prompt.** The worker's Markdown body is appended to the harness's own system prompt rather than replacing it, so the harness keeps its tool instructions. This costs about 1,500 tokens per request more than a minimal prompt. The two have not been compared on real work **(my call)**.
- **Settings.** Nothing is read from the checked-out repository or a user profile, because declaring a repository does not grant permission to run its scripts **(my call)**.
- **Skills.** With settings empty, skills placed in the harness's own config folder do not load (tested). The adapter therefore packages the worker's merged skills as a local plugin named `factory` and passes it in `plugins`. That loads them with settings still empty, and a skill planted in the repository's own `.claude/skills` stayed out (both tested). Skills appear to the worker as `factory:<name>`. The harness also ships about sixteen bundled skills of its own, which show up in the worker's skill list whenever `Skill` is enabled.
- **Permissions.** Prompts are off inside the sandbox.
- **Sessions** are resumed by identifier. Session files live on the run's volume.
- **Prompt caching** stays on. The local server reported cache hits.

Environment the adapter sets, all confirmed by the smoke tests:

| Variable | Value |
| --- | --- |
| `ANTHROPIC_BASE_URL` | `OFS_MODEL_BASE_URL` (no `/v1` suffix; the harness adds the path) |
| `ANTHROPIC_API_KEY` | `OFS_MODEL_API_KEY` |
| `ANTHROPIC_MODEL` and the three `ANTHROPIC_DEFAULT_*_MODEL` variables | The worker's model, so no request asks the local server for a Claude model |
| `CLAUDE_CODE_MAX_CONTEXT_TOKENS` | From `x-ofsc.contextTokens` |
| `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` | From `x-ofsc.autoCompactPercent` |
| `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, `DISABLE_TELEMETRY`, `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS` | `1` |
| `CLAUDE_CONFIG_DIR` | A folder on the run's volume, so session files survive the sandbox |

### Harness settings in the Factory tree

The spec allows `x-` extension keys on `harness`. `ofsc` defines three under `x-ofsc`:

```yaml
workerDefaults:
  harness:
    type: claude-code
    model: Qwen3.8-Flash-Next-oQ6e-mtp
    auth: { source: environment }
    x-ofsc:
      contextTokens: 1048576
      autoCompactPercent: 40
      # tools: optional; omitted means the default list
```

`x-ofsc` follows the same inheritance as the rest of `harness`: a worker that sets `x-ofsc.tools` keeps the inherited `contextTokens` and `autoCompactPercent` **(my call)**.

`auth.source: environment` uses `OFS_MODEL_API_KEY`. `auth.source: secret` uses the named secret's value instead.

## 10. Blueprint execution rules

**Terms.** A *task* is one submitted prompt. A *scope* is the root blueprint or a nested one. A scope's *driver* is the run of that scope's worker. A *run* is one worker's session plus its sandbox and volume.

**Task start.** The control service creates the root run for the foreman, gives it the task prompt and an outline of the root scope, then evaluates `start.to`.

**One run per worker per scope (my call).** A run is identified by the task, the scope's path (the chain of wrapper stage names from the root), and the worker. Consequences:

- Within a scope, every stage staffed by the same non-driver worker uses the same child run, resumed across visits. The README says stages sharing a worker keep one conversation; this also keeps the worker's checkout intact across a revise loop.
- A nested scope staffed by worker X is driven by the parent scope's run for X, the same run that sibling leaf stages staffed by X use.
- Re-entering a nested scope through a loop reuses its existing runs. It does not create fresh ones.
- Visit caps count by stage name within a task.

**Running a stage:**

| Stage kind | What happens |
| --- | --- |
| Leaf, staffed by the scope's worker | The driver gets a turn: the stage prompt, the declared `inputs`, and an instruction to report the declared `outputs`. |
| Leaf, staffed by another worker | The driver writes a hand-off brief covering the declared `inputs`. The child run gets a turn with the stage prompt, the brief and the `outputs` instruction. The child's result is given to the driver. |
| Nested scope | A child run of that worker drives the nested scope. When it reaches `end`, it reports the wrapper stage's `outputs` to the parent driver. |

Sandboxes share no files. Work passes between workers through git branches and the text of stage outputs.

**Gates.** Checked when a stage's work completes, in declared order. For a gate with `when`, the driver gives a constrained yes-or-no answer with a reason. An open gate (or one with no `when`) is recorded as pending with its prompt and the stage's outputs, the task becomes *waiting*, and every sandbox of the task is stopped. `./factory answer` restarts what is needed and gives the driver the answer. The driver judges whether the answer satisfies the gate's `outputs`; if not, the gate stays open with a follow-up question. Answers stay in the driver's session, so later conditions can refer to them.

**Transitions.** A single target is followed directly. For a conditional list, the driver gets the edges in order and returns a constrained answer: one declared target, or *none*, with a reason. The control service rejects anything else. The schema requires a `when` on every list entry, so there is no implicit fallback: *none* makes the task *blocked*, and a human can route it or cancel it.

**Limits (my call).** Defaults, each configurable: 5 visits per stage per task, 30 stage visits per task, 100 harness turns per turn sent, 30 minutes per turn. Exceeding one makes the task *blocked*, not failed. Token cost is not a usable limit, because the harness's cost figure is meaningless for a local model.

**Failure.** A turn that errors is retried once, by resuming the same session. A second failure makes the task *failed* at that stage, and `./factory retry` resumes it in the same session. A turn can end in an error while its session stays usable: in testing, the harness's guard against repeated compaction ended a turn, and the session resumed with everything intact.

**Completion.** When the root scope reaches `end`, the task is *done* and the driver's last output is the task's result. Child sandboxes are removed; volumes are kept until the task is deleted, for inspection.

## 11. The factory that works on this repository

Lives in `factory/`.

- **Repository:** `smadam813/ofs-compiler` on GitHub.
- **Runner:** `node:22-bookworm`, 4 vCPUs, 8 GB.
- **Workers:** `foreman` (`workerRole: foreman`), `engineer` (`implement`), `reviewer` (`review`). All use the model settings in section 9.

```text
start → pick (foreman): chooses one improvement and states how to check it is done
          gate improvement_signoff: the human approves, asks for another, or rejects
            approved             → implement
            asked for another    → pick
            rejected outright    → end
      → implement (engineer): makes the change, runs the tests, pushes a branch
      → review (reviewer): fetches the branch, checks it against pick's check
            changes requested → implement
            approved          → handoff
      → handoff (foreman): opens the pull request from the branch, reports the link → end
```

This exercises inline stages, child runs, a reused child run, conditional routing, two loops and a gate.

The pull request is opened once, at `handoff`, as an ordinary pull request. Draft pull requests are avoided because they are not available on every GitHub plan for private repositories **(my call)**.

## 12. Smoke test results (2026-12-14)

A throwaway container (`node:22-bookworm`, Claude Agent SDK 0.3.347, non-root user) ran against the local model with the environment in section 9.

| Check | Result |
| --- | --- |
| Tool calls: write a file, run a shell command | Pass, 9 s |
| Resume the same session by identifier and recall earlier content without tools | Pass, 4 s |
| Constrained answer on the resumed session, choosing one of three transitions | Pass, 4 s, chose the expected edge |
| Small coding task: find and fix a failing test without editing the test | Pass, 7 turns, 10 s |

Also observed: the harness reported a 1,048,576-token context window for the model, and token usage is reported through the cache fields, so compaction has real numbers to work from.

Fixed prompt cost per model request (harness prompt plus tool definitions, measured with a one-word reply):

| Harness and settings | Prompt tokens per request |
| --- | --- |
| Claude Code, all 21 default tools | 19,289 |
| Claude Code, six core tools (Bash, Read, Write, Edit, Glob, Grep), its own prompt | 5,185 |
| Claude Code, six core tools, minimal prompt | 3,723 |
| Hermes Agent 1.0.1, default toolsets | 11,619 |
| Hermes Agent 1.0.1, terminal, file and skills toolsets | 6,720 |
| Hermes Agent 1.0.1, terminal and file toolsets | 4,506 |

Most of Claude Code's default cost is definitions for tools a factory worker should not have anyway (scheduling, worktrees, spawning agents, web access).

### Second smoke test (2026-12-14)

Same container and SDK version, with the slimmed settings from section 9.

| Check | Result |
| --- | --- |
| Skill in the harness's config folder, settings empty | Does not load |
| Skill in the config folder, user settings enabled | Loads; a skill planted in the repository stayed out |
| Skill packaged as a local plugin, settings empty | Loads and is used; the planted repository skill stayed out |
| Resume in a brand-new container from the run's volume (`CLAUDE_CONFIG_DIR` on the volume) | Pass: same session, earlier content recalled without tools |
| Auto-compaction, with the window shrunk to 100,000 tokens so that 40% is reachable | Fires automatically; 2 of 4 runs finished cleanly; every run recalled a codeword and all seven markers afterwards |
| Blueprint rehearsal on a three-file fixture project | Pass, 94 s end to end |

**Compaction detail.** Compaction fired at 30,000 to 33,000 tokens rather than 40,000, so the percentage appears to apply after the harness reserves room for output. Each compaction took 13 to 19 seconds. Two runs of four ended their first turn with an error. The one whose output was captured reported "Autocompact is thrashing", a guard in the harness that trips when the context refills right after compacting three times in a row; the other's output was not kept. The test provokes that guard by reading 10,000-token files into a 32,000-token budget, and a single read cannot refill a 1M window that way. In both runs the session resumed normally afterwards.

**Rehearsal detail.** A script played the control service's part by hand: three separate sessions (foreman, engineer, reviewer), three separate checkouts, and a shared bare repository as the only link between them. The reviewer had no `Write` or `Edit` tool.

- The foreman inspected the project, found three places where the code contradicted the README, and chose one.
- Both constrained routing answers were valid and correct (`implement` after sign-off, `handoff` after approval).
- The engineer made the fix with a regression test on a new branch and pushed it: 2 files changed, 1 commit, `main` untouched, tests 4 of 4 passing in a fresh clone.
- The reviewer fetched the branch, ran the checks, approved, and left its checkout clean.
- 8 turns sent, 42 model requests, about 11,000 output tokens, no errors.

This is one run on a tiny project. The review approved on the first round, so the revise loop was not exercised.

### Finish line run (2026-12-16)

This repository's own factory, compiled by `ofsc build` and started with `./factory up` on the owner's Mac, opened a pull request on its own repository: <https://github.com/smadam813/ofs-compiler/pull/3>.

- **Task prompt:** "Find one small improvement to this repository and carry it through to a pull request."
- **Improvement chosen:** make the compiler's `valid-full` fixture use the six features it left out (runner `arch` and registry credentials; worker `reasoningLevel`, `harness.auth`, `requiredRepos` and `model` shorthand). Eight files under `packages/compiler/test/`, one commit, no production code.
- **Stages visited:** `pick`, `pick`, `implement`, `review`, `handoff`.
- **Turns:** 12 (foreman 10, engineer 1, reviewer 1), none failed.
- **Time:** 15 minutes from submission to done, of which about 12 were the factory working and about 3 were spent waiting at the gate.
- **Human steps:** the gate was answered twice, and nothing else was needed. The first answer was "another": the factory had proposed a diagnostic that already existed on a local branch. It clones GitHub's `main`, so it cannot see work that has not been pushed.
- **Defects found in the compiler or runtime:** none.
- **Check of the pull request:** in a fresh checkout of its branch, `npm ci && npm test` gave 638 passed and 23 skipped. `main` was untouched. One claim in its description is too strong: it says a regression in the `arch` mapping would have passed the whole suite, but `emit.test.ts` already covered that line.

This is one run, and the change it made was small and confined to tests. The reviewer approved on the first round.

### Still not covered

MCP servers, long sessions, compaction at the real 419,000-token threshold, a revise loop, and a change to production code carried through to a pull request.

## 13. Security notes

- The control service mounts the Docker socket, which is control of the host's Docker engine. Acceptable for a local proof of concept; replaced in Azure by a scoped cloud identity.
- Workers run with permission prompts off. The sandbox is the boundary, and with network policy unsupported it has open outbound access.
- `GITHUB_TOKEN` is present in every sandbox. Scope it to the one repository, with contents and pull-request write only.
- The control API listens on loopback inside the control container, is not published to the host, and has no authentication. Sandboxes reach the control service only on the agent port, so a worker cannot answer its own gate **(my call)**.

## 14. Testing

- **Compiler:** a fixture tree per diagnostic (one valid tree that uses every feature, and a minimal invalid tree for each rule); a golden test of the emitted folder for `factory/`.
- **Blueprint walker:** unit tests with a scripted fake harness and an in-memory sandbox driver, covering linear flow, conditional routing, a loop hitting its cap, gates (closed, open, unsatisfied answer), nested scopes, child-run reuse, a *none* answer, and failure with retry. No model is called.
- **Harness adapter:** an opt-in integration test against the local model, repeating the smoke test checks.
- **Acceptance:** the finish line, run by hand.

## 15. Left to the builder

- Database schema and migrations.
- The agent protocol's message shapes.
- How the `factory` wrapper reaches the control service.
- Exact Dockerfile contents for runner images.
- Build and test tooling inside the workspaces.
- Wording of the driver's preamble, hand-off briefs, and routing and gate questions, provided routing and gate decisions use constrained answers.
- How MCP servers are passed to the harness; not covered by the smoke tests.
- Whether the harness's own bundled skills can be switched off, so a worker sees only the factory's. If not, accept them.

## 16. Open items for the owner

None. The repository is `smadam813/ofs-compiler`, public, initialised on 2026-12-14, and the owner has allowed commits as the work goes.
