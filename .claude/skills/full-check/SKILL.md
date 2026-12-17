---
name: full-check
description: Run everything CI runs, plus the opt-in Postgres, Docker, Compose and model tests that plain `npm test` skips. Use before opening a pull request, or after changing the store, the sandbox driver, the emitter, the runtime bundles or the harness adapter.
---

Run the steps in order from the repository root. Stop at the first failure and fix it.

## 1. What CI runs

Start a throwaway Postgres on a port that does not clash with a local one. The first line removes one left by an interrupted run:

```bash
docker rm -f ofs-full-check-pg
docker run -d --rm --name ofs-full-check-pg -e POSTGRES_USER=ofs -e POSTGRES_PASSWORD=ofs -e POSTGRES_DB=ofs -p 127.0.0.1:55432:5432 postgres:17
until docker exec ofs-full-check-pg pg_isready -h 127.0.0.1 -U ofs; do sleep 1; done
```

Then lint, and build before testing, or the bundle tests are skipped:

```bash
npm run lint
npm run build
OFS_TEST_DATABASE_URL=postgres://ofs:ofs@127.0.0.1:55432/ofs npm test
node packages/compiler/dist/cli.js check factory
```

Always remove the container afterwards, also after a failure: `docker stop ofs-full-check-pg`.

If Docker is not running, run the rest without `OFS_TEST_DATABASE_URL` and report that the Postgres tests were skipped.

## 2. What CI does not run

Run the suites that match the change (`git diff main --stat`), or all of them if asked:

| Changed | Command |
| --- | --- |
| `packages/control/src/sandbox/` | `OFS_TEST_DOCKER=1 npx vitest run packages/control/test/docker.test.ts` |
| `packages/compiler/src/emit/`, `scripts/prepare-compiler.mjs`, or how control and agent start or connect | `OFS_TEST_COMPOSE=1 npx vitest run packages/compiler/test/compose.e2e.test.ts` |
| `packages/agent/src/harness/` | `OFS_TEST_MODEL_URL=<url> npx vitest run packages/agent/test/claude-code.model.test.ts` |

- The Compose suite builds images, so run it in the background. It uses the project name `ofs-hello` and deletes that project's containers, volumes and images when it ends.
- With `OFS_TEST_MODEL_URL` also set, the Compose suite runs whole tasks against the model.
- The model suite needs a model server on the host. If `OFS_TEST_MODEL_URL` is not set, ask for it. Do not guess one.

## 3. Report

List each suite as passed, failed or skipped, with the reason for every skip.
