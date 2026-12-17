# Architecture

How `ofsc` and its runtime work, and why they are built this way. The [README](../README.md) covers how to use them. When a decision here changes, change this file in the same pull request.

## Aims

`ofsc` shows that the [Open Factory Spec](https://github.com/warpdotdev/open-factory-spec) is portable to an open runtime. Docker Compose is the first target and a proof of concept. The long-term target is the same approach inside Azure, so what would carry over is kept apart from what is specific to Compose.

Three things it must never do:

- **Silently drop a control.** If a factory declares a protection the runtime cannot enforce, it does not compile. A factory that runs with fewer protections than it declares is worse than one that does not run.
- **Let a factory change itself while it runs.** An improvement takes effect only after a human merges it and compiles again.
- **Let Compose details into the resolved model.**

## The compiler

```text
load → schemas → extends → cross-file checks → resolve → target check → emit
```

Every stage reports into one collector, so that one run lists as many problems as it can. A missing `factory.yaml`, an unsupported `schemaVersion` or any `extends` stops it early. The target check needs a resolved factory, so it runs only when the earlier stages found no errors. Nothing is emitted if there is an error. `build` writes to a sibling folder and swaps it in, so a failed build leaves the previous one, and its `.env`, as they were.

### What runs, what warns, what is refused

| Treatment | Applies to |
| --- | --- |
| Runs | Workers, skills, Linux runners, inline blueprints, secrets, MCP servers, GitHub repositories, the `claude-code` harness and the `model` shorthand for it |
| Warns, then is ignored | Automations, webhooks, scorers, benchmarks, integrations, `harness.reasoningLevel`, `registryCredentialSecretName`, a macOS or Windows runner no worker uses, workers other than the foreman when there is no blueprint |
| Is refused | Hooks and network policies that apply to any worker, `cloudProviders`, `extends`, a macOS or Windows runner in use, computer use, code forges other than GitHub, other harness types |

The spec requires unsupported hooks to be refused. Refusing network policies and cloud identity as well is this project's choice, for the first reason under [Aims](#aims).

### Where the spec leaves a choice

| Setting | How `ofsc` reads it |
| --- | --- |
| Secrets | Top-level `secrets` only declares names. A worker gets its own list, else the one in `workerDefaults`, else none. |
| MCP servers | The worker's, else those in `workerDefaults`, else the top-level ones. They are not merged. |
| Network policy | The worker's unless it is `null`, else the top-level one. `{}` counts as a policy. |
| Hooks | The worker's, else those in `workerDefaults`. The top-level ones are then added. |
| Harness | A worker's fields merge over the inherited ones, and `x-ofsc` merges key by key. A different `type` discards everything inherited. `null` clears `reasoningLevel` or `auth`. |
| Model shorthand | `model: m` on a worker replaces only the model of its inherited harness. |
| Skills | The folders in `skills/` that hold a `SKILL.md`. A worker's skill wins over a factory-wide one of the same name. |
| Code forge | A repository that names none gets the only entry of `codeForges`, or `github` when there are none. |
| Nested scopes | The foreman may not be staffed anywhere inside one. A nested scope staffed by its parent scope's worker counts as a cycle. |
| No runner | The worker runs on `debian:bookworm` with 2 vCPUs and 4 GB. |

The JSON Schema does not accept a `harness` with only `x-ofsc` in it. A worker that only wants to set `x-ofsc.tools` repeats `type: claude-code`.

### The hand-off to the runtime

`factory.resolved.json`, with the `workers/<name>/skills/` folders it points to, is the only contract between the compiler and a runtime. It holds nothing specific to Docker or Compose, so another target can read the same file. It holds nothing specific to a harness either: skills stay `SKILL.md` folders and MCP servers keep the spec's shape, so a second harness needs a new adapter and no compiler change.

`compose.target.json` holds what the runtime needs and the resolved model must not carry: the project, network and image names, and the address of the control service.

The emitted folder needs only Docker on the host. `npm run build` bundles the control service and the agent, and `ofsc build` copies the bundles. The harness SDK is left out of the bundle because it ships a large binary for each platform, so the runner image installs it.

## The runtime

A control service walks the blueprint. Each worker runs in its own sandbox container, where a small agent runs the harness.

Transitions in a blueprint are conditions in natural language, so a model must judge them. The alternative was to let one long foreman session drive the whole task, which is closer to the spec's wording. The control service drives instead, for three reasons: a task's position is a database row that can be seen and resumed, nothing runs while a gate waits for a human, and the model can only choose among the declared transitions.

### What would change for Azure

| Part | Compose | Azure |
| --- | --- | --- |
| `SandboxDriver` | The local Docker engine, through its socket | A container job or VM service |
| `SecretProvider` | The control service's environment | Key Vault |
| A run's files | One Docker volume per run | A persistent file share |

These rules keep that possible:

- **Agents connect out to the control service**, which never reaches into a sandbox. A sandbox can then live anywhere. Skills are sent over the same connection for the same reason.
- **A run survives its sandbox being destroyed.** Everything needed to continue, checkouts and harness sessions included, is on its volume at `/ofs/run`.
- **Every step of an agent's start-up can be repeated**, because a sandbox can be created again in the middle of a run. A runner's `setupCommands` run at every start, so they must be repeatable too.
- **A task's position is stored before and after every step**, never held only in memory. A restart of the control service marks the running task as interrupted, and `retry` continues the same stage visit.

### How a task runs

A *scope* is the blueprint or one nested in it. Its *driver* is the run of the scope's worker. A *run* is one worker's session with its sandbox and volume.

- **One run per worker per scope.** Stages with the same worker share its conversation and checkout, also across a loop. Entering a nested scope again reuses its runs.
- **Workers share no files.** Work passes between them as git branches and as the text of stage outputs. The driver writes a brief for another worker's stage and gets the result back.
- **Decisions are constrained answers.** The control service checks each one against the declared choices. A missing or invalid answer is asked for once more, and then the task fails.
- **There is no implicit fallback.** When no transition holds, the task is blocked until a human routes or cancels it.
- **A gate stops every sandbox of the task.** The driver judges whether the human's answer is enough. If it is not, the gate stays open with a follow-up question.
- **One task runs at a time**, because the local model server is the bottleneck. A task that is waiting, blocked, failed or interrupted does not hold up the queue.
- **Text for a run waits in its inbox** and goes at the front of its next turn, so it costs no model request of its own.
- **A failed turn is retried once** in the same session, then the task fails. A set-up failure is not retried.
- **A factory with no blueprint** runs as one stage, `task`, staffed by the foreman.

Reaching a limit blocks the task instead of failing it, except the last one, which is a set-up failure. Token cost is not a limit, because the harness's figure means nothing for a local model.

| Limit | Default | Variable |
| --- | --- | --- |
| Visits to one stage, per scope | 5 | `OFS_MAX_VISITS_PER_STAGE` |
| Stage visits in a task | 30 | `OFS_MAX_VISITS_PER_TASK` |
| Harness turns in one turn sent | 100 | `OFS_MAX_HARNESS_TURNS` |
| Minutes for one turn | 30 | `OFS_TURN_TIMEOUT_MINUTES` |
| Minutes for a sandbox to become ready | 15 | `OFS_READY_TIMEOUT_MINUTES` |

### Security

- **A worker cannot answer its own gate.** The control API has no authentication, so it listens only on loopback inside its container (port 7878), and `./factory` reaches it with `docker compose exec`. Agents use another port (7879) with a token for each run. Postgres is on a network that sandboxes do not join.
- **A sandbox gets only the secrets its worker lists**, plus `GITHUB_TOKEN` and the model settings. Their values are redacted from the event log, from failure messages and from a worker's answers, which may be passed to another worker. Values shorter than six characters are not, because they would match ordinary text.
- **The sandbox is the boundary.** The harness runs without permission prompts, as a user that is not root, with open outbound access.
- **Nothing in a checkout configures the harness.** Declaring a repository does not grant it the right to change how workers run.

## The Claude Code harness

Claude Code runs against a local model through its SDK. Anthropic does not support using it with other models, so the SDK version is exact, and a change to it needs the model tests (`OFS_TEST_MODEL_URL`). It was chosen because it has schema-constrained answers built in. Hermes Agent is the preferred second adapter, but it would need its own loop for those answers.

What was found by testing version 0.3.347:

- **The short tool list matters.** All 21 default tools cost about 19,000 prompt tokens per request. The core tools cost about 5,000.
- **Skills load only as a local plugin** when settings are empty, as they are here. Workers see them as `factory:<name>`.
- **A session resumes in a new container** when `CLAUDE_CONFIG_DIR` is on the run's volume.
- **Compaction starts below the percentage set**, because the harness first reserves room for output. With a small window it can end a turn with "Autocompact is thrashing"; the session still resumes.

## Known limits

- Not yet exercised for real: MCP servers that take secrets, long sessions, compaction in a full-size window, a review that asks for changes, and a change to production code carried through to a pull request.
- Runner base images must be Debian or Ubuntu. Others fail when the image is built.
- The factory clones from GitHub, so it cannot see work that has not been pushed.
- In the agent's `package.json`, only the SDK and its direct peers have exact versions.
