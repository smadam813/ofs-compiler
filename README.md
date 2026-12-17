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

`factory/` works on `smadam813/ofs-compiler` with a specific local model. To try it on your own repository, change `repositories` and `workerDefaults.harness.model` in [`factory/factory.yaml`](factory/factory.yaml) first.

Some parts of the spec do not run yet. Automations, webhooks, scorers and benchmarks are validated and reported with a warning. A protection the runtime cannot enforce, such as hooks or a network policy, is a compile error. The [design](docs/superpowers/specs/2026-12-14-ofsc-compose-compiler-design.md#7-run-it-warn-or-refuse) has the full list.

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

## Security

This is meant for a machine and a repository you control.

- The control service mounts the Docker socket, which gives it control of the host's Docker engine.
- Workers run without permission prompts. The sandbox container is the boundary, and it has open outbound network access.
- `GITHUB_TOKEN` is present in every sandbox, so keep its scope narrow.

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

The [design](docs/superpowers/specs/2026-12-14-ofsc-compose-compiler-design.md) explains how it works and why. The [plans](docs/superpowers/plans/) record how it was built.

## License

[MIT](LICENSE). The schemas in `schemas/` come from the Open Factory Spec and are [MIT, copyright Warp](schemas/0.2.0/LICENSE).
