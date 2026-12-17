# ofsc

`ofsc` compiles an [Open Factory Spec](https://github.com/warpdotdev/open-factory-spec) v0.2.0 tree into a folder that runs under Docker Compose. The spec describes a software factory (workers, skills, a blueprint of stages, runners) as files in a repository and leaves the runtime open. `ofsc` supplies one: a control service that walks the blueprint, and sandboxes in which the workers run.

**Status: proof of concept.** On 2026-12-16 the factory defined in [`factory/`](factory/) opened [a pull request](https://github.com/smadam813/ofs-compiler/pull/3) improving this repository. Compose is the first target; the long-term target is Azure. Expect breaking changes.

## Requirements

- Node 22 or later and npm, to build the compiler
- Docker with Compose, to run a compiled factory. It has been run on Docker Desktop for macOS on Apple silicon only.
- A model server that containers can reach and that answers the Anthropic-style `/v1/messages` route. Workers run on Claude Code, pointed at that server.
- A GitHub token for the repositories the factory works on

## Compile a factory

```bash
npm ci
npm run build
node packages/compiler/dist/cli.js check factory
node packages/compiler/dist/cli.js build factory -o build/ofs-compiler
```

`check` only validates. `build` also writes the output folder, which no longer needs the compiler or Node. Both take `--format json` and exit with 0 when there are no errors, 1 for errors in the factory, 2 for wrong usage and 3 for an internal failure.

`factory/` works on `smadam813/ofs-compiler` with a specific local model. To try it on your own repository, change `repositories` and `workerDefaults.harness.model` in [`factory/factory.yaml`](factory/factory.yaml) first, and `authors` in [`factory/automations/pr-feedback/automation.md`](factory/automations/pr-feedback/automation.md), which says [whose comments it acts on](#answer-pull-request-feedback).

Some parts of the spec do not run yet. Automations run only if they start from pull request feedback. Other automations, webhooks, scorers and benchmarks are validated and reported with a warning. A protection the runtime cannot enforce, such as hooks or a network policy, is a compile error. [Architecture](docs/architecture.md#what-runs-what-warns-what-is-refused) has the full list.

## Run it

Read [Security](#security) first.

```bash
cd build/ofs-compiler
cp .env.example .env
```

Fill in every value in `.env`:

| Name | Value |
| --- | --- |
| `OFS_MODEL_BASE_URL` | The model server as a container sees it, for example `http://host.docker.internal:8000` |
| `OFS_MODEL_API_KEY` | Sent to the model server. Use a placeholder such as `local` if it needs no key. |
| `GITHUB_TOKEN` | A fine-grained token for the one repository, with write access to contents and pull requests only |
| Any others listed | Secrets the factory declares |

Then start the factory and give it a task:

```bash
./factory up
./factory submit "Find one small improvement to this repository and carry it through to a pull request."
./factory status 1
./factory logs 1 -f
```

`submit` prints the task's number. When a task stops at a gate, `status` shows the question, and you answer it:

```bash
./factory answer 1 "approved"
```

`./factory help` lists the other commands. `./factory down` stops everything and keeps the database and the run volumes, so tasks are still there after the next `up`. Run `down` before you rebuild the folder and `up` after it; a rebuild keeps `.env`.

## Answer pull request feedback

The factory in `factory/` also answers review feedback on GitHub, without a command. It has been tried on one small pull request so far; [Known limits](docs/architecture.md#known-limits) says what worked and what is untested.

Once a minute it looks at the open pull requests with the label `factory`. It adds that label to the ones it opens. Add it to any other pull request in the repository to hand over its feedback, comments already there included. Pull requests from forks are left alone.

It acts only on the authors listed in [`automation.md`](factory/automations/pr-feedback/automation.md). To trust another reviewer or a review bot, add the login to `authors` under both triggers (a bot's ends in `[bot]`), then build the folder again as under [Run it](#run-it).

It checks each comment against the code first, then replies in the comment's thread, or in the conversation if it has none:

| The comment | What happens |
| --- | --- |
| Is right | It is fixed on the pull request's branch, and the reply names the commit |
| Is wrong, or asks for something not needed | The reply gives the reason, and nothing changes |
| Only asks a question | The reply answers it, and nothing changes |
| Is unclear | The reply asks a question. No code changes and the other comments wait until you answer it. |
| Asks for nothing, such as "LGTM" | It gets a 👀 reaction, or the reply "Nothing to change." if the token may not react |

The replies come from the account that `GITHUB_TOKEN` belongs to. If you move the token to another account, earlier replies no longer count as answers, so the comments they answered are handled again, except in resolved threads. The factory never merges or resolves a thread.

With new comments it also reads what it has already answered, so that it can ask before it undoes something you decided. It does not see resolved threads.

It also posts a comment when a task stops early or finishes without answering something. After a stop, `./factory status <id>` shows why:

- `./factory retry <id>` continues where the task stopped. It does not run a stage again that has finished.
- `./factory route <id> <stage>` runs a stage again, for example `answer_feedback` if the replies are missing.
- If the reason is a limit on visits, the stage does not run again until the limit is higher. Set the variable that the reason names in `.env`, run `./factory up`, then `retry`.

The first three tasks for a pull request start by themselves. Tasks that only asked you something, or still waited for your answer, do not count, up to three of them. Each later one waits for `./factory retry <id>`, and is dropped if nothing is left to answer before that.

To take a pull request back, remove the label. At the next check the factory cancels its task, also one that is running. What it has already pushed or posted stays.

Two optional variables in `.env` change the defaults:

| Name | Default | Value |
| --- | --- | --- |
| `OFS_MAX_FEEDBACK_ROUNDS` | 3 | Tasks for one pull request that start by themselves, and how many that only asked or waited are not counted |
| `OFS_GITHUB_POLL_SECONDS` | 60 | Seconds between checks of GitHub, at least 15 |

If nothing happens, `docker compose logs control` in the built folder shows whether GitHub refused a request.

## Security

This is meant for a machine and a repository you control.

- The control service mounts the Docker socket, which gives it control of the host's Docker engine.
- Workers run without permission prompts. The sandbox container is the boundary, and it has open outbound network access.
- `GITHUB_TOKEN` is present in every sandbox, so keep its scope narrow.
- An author listed in an automation can direct a worker by commenting on a labelled pull request. List only accounts you trust as much as your own.

## Development

| Path | Contents |
| --- | --- |
| `packages/compiler` | The `ofsc` command |
| `packages/control` | The control service |
| `packages/agent` | The runner agent and the Claude Code adapter |
| `packages/shared` | Types and rules the others share |
| `schemas/` | The spec's JSON Schemas, copied from a pinned commit |
| `factory/` | The factory that works on this repository |

```bash
npm run build
npm test
```

Build first: the tests of the runtime bundles are skipped without it. Other tests are skipped unless you set a variable:

| Variable | Turns on |
| --- | --- |
| `OFS_TEST_DATABASE_URL` | The Postgres store tests (also run in CI) |
| `OFS_TEST_DOCKER=1` | The sandbox driver tests against a real Docker engine |
| `OFS_TEST_COMPOSE=1` | Building and starting a small factory under Docker Compose |
| `OFS_TEST_MODEL_URL` | The harness tests against a model server on the host and, with `OFS_TEST_COMPOSE=1`, whole tasks. `OFS_TEST_MODEL` sets the harness tests' model. |

[Architecture](docs/architecture.md) explains how it works and why.

## License

[MIT](LICENSE). The schemas in `schemas/` come from the Open Factory Spec and are [MIT, copyright Warp](schemas/0.2.0/LICENSE).
