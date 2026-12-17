# CLAUDE.md

## Build and test

- Run `npm run build` before `npm test`. Without the bundles in `packages/compiler/dist-runtime/`, the bundle tests are skipped, not failed.
- After changing `packages/control`, `packages/agent` or `packages/shared`, run `npm run build` again before `ofsc build`: it copies the prebuilt bundles, so it would otherwise emit the old runtime.
- Typecheck with `npx tsc -b packages/shared packages/compiler packages/control packages/agent`. It covers `src` only. Nothing typechecks the test files, so read type changes through to their tests.
- One test: `npx vitest run packages/compiler/test/compile.test.ts -t "<name>"`.
- Run `npm run lint` before committing. If a rule does not fit, change it in `.oxlintrc.json` with a reason instead of rewriting deliberate code. There is no formatter: match the surrounding style.
- The Postgres, Docker, Compose and model tests are skipped unless their `OFS_TEST_*` variable is set (table in `README.md`). `/full-check` runs them.

## Rules for the code

- No default exports. Relative imports end in `.js`.
- No compiler stage throws on bad input: report it through `Diagnostics`, so that every problem is listed in one run. Cross-file checks also run after schema errors, so they must skip values of the wrong type.
- `OFSnnn` diagnostic codes are stable: one rule per code, never renumbered or reused. Use `/add-diagnostic` for a new one.
- `factory.resolved.json` holds nothing specific to Docker, Compose or a harness. Compose facts go in `compose.target.json`. This keeps other targets possible.
- The runtime reads names from `compose.target.json` and never derives one by slugging.
- Nothing in an emitted folder may refer to a path in this repository. It runs with only Docker on the host.
- Never print, log or write a secret value, a run token or `GITHUB_TOKEN`, in tests either. Redact text before cutting it to length, not after.
- Unit tests use no model, Docker engine, database or built bundle. A test that needs one is opt-in through `skipIf`.

## Things that change together

- `factory/` is this repository's own factory, and `packages/compiler/test/dogfood.test.ts` asserts its exact workers, model, tools and stages. Update both.
- The `@anthropic-ai/claude-agent-sdk` version is exact and repeated in `packages/agent/package.json`, `scripts/prepare-compiler.mjs` and `packages/compiler/test/bundles.test.ts`.
- The marker in `packages/shared/src/feedback-marker.ts` is written by `ofs-reply` in the runner images and by the control service, which also reads it to tell answered feedback apart. After a change to it, rebuild the runner images too, and keep reading the old format: comments already on GitHub have it.
- `schemas/` is vendored from a pinned upstream commit (`SOURCE.md`). `packages/compiler/schemas/` is a generated copy, so never edit it.
- A feature the compiler starts to understand must also be used in `packages/compiler/test/fixtures/valid-full`.
- When the golden snapshots in `packages/compiler/test/__snapshots__/valid-full/` change, regenerate them with `npx vitest run -u`, review the diff, and say why each file changed.

## Working in this repository

- Work on a branch and commit at the end of each task. Push or open a pull request only when asked. Only the owner merges.
- Read `docs/architecture.md` before changing how the compiler or the runtime behaves. It holds the decisions and their reasons. Update it when one changes.
