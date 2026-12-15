# Carry-over from Plan 2 to Plan 3

Plan 2 (the runtime) was built task by task with a review after each task and one review of the whole branch. This file keeps what that work left for Plan 3 and the decisions made along the way. It was copied from the working notes of that run when the branch was merged; the notes themselves were not kept.

A later review of the branch found six more problems, and all six were fixed before the merge:

- A turn that ended on a model or API error was counted as a successful stage.
- The agent sent results of any size, and the control service closes a connection on a message over 1 MiB.
- A time limit above about 35,791 minutes made every turn time out at once.
- A sandbox volume left from before a database reset was reused by a new run with the same numbers. Volumes now carry an `ofs.owner` label, so the "volume clean-up" item below is only about removing volumes nobody uses.
- A note to a worker was repeated when an interrupted pass was resumed.
- A retry after an unusable structured answer sent the waiting notes a second time.

Two items in the lists below are therefore done: failure messages are now cut by the agent before they are sent (they are still not redacted by the control service), and stale volumes are no longer reused.

## Decisions made while building Plan 2

- Ruling R1: event notification lives in a store wrapper, not inside Engine. Task 9 adds `packages/control/src/store/observed.ts`: `export class ObservedStore implements Store { constructor(inner: Store); onEvent(listener: (e: TaskEvent) => void): () => void }`. Engine's constructor uses `deps.store` as is when it is an ObservedStore, else wraps it; `Engine.onEvent` delegates. Whoever builds RunService and Engine (tests, main.ts) passes the same ObservedStore to both. — Why: RunService appends turn.* events through its own store reference, so a wrapper private to Engine would hide them from `logs -f`. — Cost if wrong: one small file and a constructor line to undo.
- Ruling R2: visits are numbered and looked up per (task, scopeKey, stage); the per-stage limit counts the same way; the per-task limit counts every visit. — Why: two scopes may each have a stage with the same name. — Cost if wrong: a query predicate.
- Ruling R0: the plan file is committed on the branch as its first commit, so briefs and review packages refer to a tracked file. Work is on a branch in the main checkout rather than a worktree, because the plan names the branch and nothing else is in flight here.
Ruling: commit trailer stays "Claude Fable 5.2" — it is the session's attribution instruction; a reviewer's note to the contrary is not adopted.
Ruling R3: close the rerun window. Invariant: a visit with an output and no edge whose stage the cursor is entering is an interrupted pass, never a real revisit. Task 8 makes `enter` resume such a visit (re-note childResult for a child-run leaf, go to gates) instead of creating a new one. Task 9's `route` keeps the invariant true by setting edge "routed" on the cursor stage's latest visit when it has none. — Why: Review Focus 4 asks that a restart never counts a new visit or repeats a finished sub-step. — Cost if wrong: a duplicated childResult note after a crash; two small guards to remove.
Ruling R4: `awaiting` with no open gate means the gate was closed and the cursor write was lost (a gate record always exists before the cursor says awaiting; route resets the cursor). The pass moves to `gates` at index+1. This replaces the plan's "sets status waiting" for that case. — Cost if wrong: one branch.
Ruling R5: Gate gains `judged: number` (answers already judged, 0 at creation), patchable through updateGate. The walker judges only when answers.length > judged, and writes `judged` in the same updateGate call as the follow-up question or the close. Touches records.ts, store.ts, memory.ts, pg.ts (a second migration), the contract suite. — Why: nothing else marks which answers were judged. — Cost if wrong: one column.
Ruling R6: `AgentChannel.waitReady(run, timeoutMs, signal?)` gains an optional AbortSignal; an abort rejects promptly and RunService turns it into TurnCancelled. ScriptedChannel honours it now; the hub (Task 10) must too. — Cost if wrong: one optional parameter.
Ruling R7: a walk that rejects fails the task only if its status is still `running`; a status the walker or a human already wrote stands (reviewer minor 2, promoted: a done task must not be reported failed because clean-up threw).
Ruling R8 (corrects my round-1 instruction): the per-run sticky init failure is wrong. After a failed task the sandboxes are stopped; on a human retry `ensure` restarts the sandbox and `waitReady` is called before the agent reconnects, so a sticky failure would reject every retry at once even after the cause is fixed. The failure rejects current waiters only; a later waiter waits for the next connection, whose init build either succeeds or rejects it then. Fix round 2 dispatched for this controller-found defect.
Ruling R9: promoted into the same fix round because they break a Global Constraint or the step-naming contract: set-up command output is redacted for GITHUB_TOKEN; a set-up script that ends without writing the environment file is a SetupFailure("setup"); "." segments in skill paths are refused.
Ruling R10 (Task 16): the agent client does not reconnect after close code 4000 (replaced by a newer connection) or 4001 (protocol refused); it stops and main exits non-zero. — Why: two live agents with one token would otherwise evict each other for ever. — Cost if wrong: a sandbox that must be restarted by the driver's next ensure, which is what happens anyway.
Ruling R11: all eight Important findings go into the single fix wave now, not Plan 3 — findings 3, 5, 6, 7 are cheap here and Plan 3 is where real Docker and real secrets first meet this code. Plus two one-line Minors (cancel re-reads the status after the walk returns; fixed sandbox env keys written last). Everything else in the review's Minor list and triage table marked "Plan 3" is handed to Plan 3. — Cost if wrong: a larger fix diff to review now.
Ruling R12 (reverses plan Task 6 step 6): a SetupError is not retried; the turn fails with its step and message. — Why: a connect timeout doubled to 30 minutes and other set-up failures were rejected at once anyway.

## From the review of the whole branch

The section names below are the reviewer's. "Deferred" means left for Plan 3.

### Deferred-item triage

| Item (task) | Verdict | Reason |
| --- | --- | --- |
| Design doc loose list near `compose.target.json` (1) | Leave | Cosmetic. |
| Design doc start-up list numbered from 0 (1) | Leave | Cosmetic; reads correctly. |
| `CONTROL_PORT` unused by compiler (1) | Leave | Resolved: used by `config.ts:54` and `ctl.ts:67`. |
| Parsers accept fractional or negative `runId`, `maxTurns` (2) | Leave | Sender is the control service. |
| No RED run captured for protocol tests (2) | Leave | Process note. |
| Contract: creates reject for unknown task; one `now()`; copy isolation (3) | Leave | Done in Task 4 (`pg.ts:263-266`). |
| `pg.Pool` has no `error` listener (4) | Fix before merge | Finding 4. |
| `store-pg.test` sort, private pool cast (4) | Leave | Test polish. |
| Rollback or unlock errors can mask the original (4) | Leave | Only changes which error is shown. |
| `prompts.test` loose assertions (5) | Leave | Test polish. |
| No upper bound on ports (5) | Leave | Test-only settings. |
| `compose.target.json` fields not validated in `loadEmitted` (5) | Plan 3 | Cheap shape check; a bad file fails late as an internal error. |
| `turn.started` without `turn.finished` on missing runner or driver error (6) | Plan 3 | With the "internal error" wording, Minor above. |
| `waitReady` ignores the caller's abort (6) | Leave | Resolved by R6. |
| Worker secret named `OFS_RUN_TOKEN` / `OFS_CONTROL_URL` (6) | Plan 3 | Reorder plus a compiler diagnostic; factory author is trusted. |
| Late stream event after `turn.finished` (6) | Leave | Not reachable: the hub forgets the turn before resolving, and the log is a chain. |
| `fakes.ts` null reply, mid-file imports; weak assertion `runs.test.ts:106` (6) | Leave | Test polish. |
| No test for abort-wins-over-limit; `timeout` kind untested (6) | Leave | `timeout` kind is dead code; remove it. |
| Pending event-log error rethrown only at next flush; post-loop path (6) | Leave | Checked: every `continue` and throw is preceded by `finish()`, which flushes. See the flush-order Minor. |
| Store failure between saving output and moving the cursor (7, concern) | Leave | Closed by R3. |
| Vacuous `toContain("a")` walker-flow 411, 492; cast in `leaveScope` (7) | Leave | Carried into Task 8. |
| Opening notes delivered twice after a crash (7) | Leave | A duplicate note; harmless. |
| Gates pass reads the full event log (8) | Plan 3 | Grows with every stream event; replace with a flag on the gate. |
| `awaiting` does not check the gate matches the cursor (8) | Leave | One open gate per task by construction. |
| `gate_when` re-asked after an interruption (8) | Leave | Costs one question. |
| Crash between closing a gate and `gate.closed` loses the event (8) | Leave | Log cosmetics. |
| `queuedAt` ties broken by id (9) | Leave | Deterministic. |
| Route away from an outputless visit leaves it open (9) | Fix before merge | Finding 1; the effect is a stale brief, not only a count. |
| Weak timestamp assertion `engine.test.ts:408-410` (9) | Leave | Test polish. |
| `updateTask(running)` then `appendEvent` throwing (9) | Fix before merge | Same fix as finding 2. |
| `timingSafeEqual` after a plain lookup (10) | Leave | 256-bit random token. |
| `ready` after `setup_failed` on one connection (10) | Leave | `ready` is checked first; harmless. |
| `close()` racing a pending authenticate; `wss.close()` never called (10) | Leave | Shutdown only. |
| "Removes the waiter" assertion cannot fail (10) | Leave | Test polish. |
| Commit 2ab6313 carries a different trailer (11, note) | Leave | Tell the owner; do not rewrite history. |
| Vacuous `toContain("r")` `docker.test.ts:347`; status 0 shared; no timeout test (11) | Leave | Test polish; add driver tests with finding 3. |
| `ctl.ts` `res.text()` outside `try` (12) | Leave | Resolved: `ctl.ts:84`. |
| Shallow reply-shape checks in `ctl` (12) | Leave | Same-version server. |
| No test for an event during the backlog read (12) | Leave | Code handles it (`api.ts:66,72`). |
| Bin and shebang untested until build (12) | Plan 3 | Exercised when the images are built. |
| Start-up error printed verbatim could carry the database URL (13, check before merge) | Leave | Checked: `pg` and Node messages do not embed the URL; the Compose URL is fixed `ofs:ofs`. Revisit for Azure. |
| No clean-up test when listen fails; `hub.close` registered after listen (13, check before merge) | Leave | Nothing is listening to close; the process exits. |
| `stop()` closes a caller-owned store override (13, check before merge) | Leave | Tests only. |
| No test that `stop()` ends a follow stream (13, check before merge) | Leave | `closeAllConnections` at `main.ts:62`. |
| Clone failure with empty stderr falls back to execFile's message (14) | Leave | No token in the command line. |
| `checkoutDir` collision `x/app`, `y/app`, `z/x-app` (14) | Plan 3 | Compiler diagnostic. |
| Skill file path that is a prefix of another (14) | Leave | Cannot come from a real folder. |
| Two refusal tests assert less than they appear to; no `.partial` clean-up test (14) | Leave | Test polish. |
| Chunk decoding can split multi-byte characters (14) | Leave | Garbles one character of failure output. |
| `env -0` needs GNU coreutils (14) | Plan 3 | Holds for the supported Debian and Ubuntu bases; state it in the Dockerfile. |
| Bundled skills still listed (15, note) | Leave | Accepted by plan ruling 12. |
| Success with no session id returns `""` (15) | Plan 3 | Would silently start a new session; treat as a failure. |
| Abort listener never removed; no "ends without result after abort" test; env test compares the function with itself (15) | Leave | Per-turn signal; test polish. |
| Synchronous throw from `prepare` leaves `preparing` set (16) | Leave | `prepareFromEnv` is async. |
| Remembered `setup_failed` tested on one connection; `stop()` during reconnect timer untested; `prepareFromEnv` test cannot tell `baseEnv` from start env (16) | Leave | Test polish. |
| No test for `main.ts` (16) | Plan 3 | Covered when the agent runs in an image. |
| `FakeControl` one-liner, unused parameter (16) | Leave | Test polish. |
| Rehearsal: driver's bookkeeping, raw fetch, `afterEach` rethrow, unused gate-when branch (17) | Leave | Test polish; extend the rehearsal per finding 8. |

### Rulings

- **R9** is right but stops short: by its own reasoning (a Global Constraint) the redaction must cover every secret in the sandbox, not only `GITHUB_TOKEN` (finding 5).
- **R3** is right and incomplete: it settles a visit with an output and no edge; `route` away from a visit with no output is the remaining case (finding 1).
- **Plan, Task 6 step 6** (not a ledger ruling): retrying a set-up failure is wrong as specified (finding 6).
- R0, R1, R2, R4, R5, R6, R7, R8, R10 and the trailer ruling: no objection. R2 agrees with the design because stage names are unique across a blueprint (OFS122).

### Declined to judge

- A worker printing a secret in its own text, which then reaches the event log or another worker's prompt: inherent to the design (workers pass text; section 13 accepts open access).
- `host.docker.internal` giving sandboxes reach to every service on the host: accepted in design section 13.
- Run tokens stored unhashed in Postgres: the database is reachable only from the control service.
- A human cannot override a visit limit for one task without restarting with a larger setting: the design says blocked tasks are routed or cancelled.
- `route` cannot leave the scope the task is in: plan ruling 9.
- Repositories on a forge other than GitHub are cloned from github.com: the compiler's concern (Plan 1).
- How MCP server `env` and `headers` values that refer to secrets are filled in: design section 15 leaves MCP passing to the builder and it is untested.
- Whether `docker compose down` should remove sandboxes and run volumes: Plan 3 owns the wrapper.
- Quality of the prompt wording: design section 15 leaves it to the builder.
- The missing `runtime/` folder, agent in runner images, and the GitHub CLI checksum: listed under "Left for Plan 3".

