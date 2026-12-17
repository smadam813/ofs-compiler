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
| Runs | Workers, skills, Linux runners, inline blueprints, secrets, MCP servers, GitHub repositories, the `claude-code` harness and the `model` shorthand for it, [automations that start from pull request feedback](#automations) |
| Warns, then is ignored | Every other enabled automation (OFS250 names them), webhooks, scorers, benchmarks, integrations, `harness.reasoningLevel`, `registryCredentialSecretName`, a macOS or Windows runner no worker uses, workers other than the foreman when there is no blueprint |
| Is refused | Hooks and network policies that apply to any worker, `cloudProviders`, `extends`, a macOS or Windows runner in use, computer use, code forges other than GitHub, other harness types, a feedback automation with a filter the runtime cannot apply (OFS215), with no or empty `labels` or `authors` (OFS216) or for a repository the factory does not declare (OFS217) |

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

### Automations

The spec leaves the names of events and filters to the runtime. `ofsc` uses the ones Warp documents, so that a factory can move between runtimes.

An automation runs when it targets a stage of the top-level blueprint, overrides nothing (such as `model` or `runner`), and has only triggers with the provider `github` and the event `pull_request_review_submitted` or `pull_request_commented`. If one trigger is something else, the whole automation does not run. One with `enabled: false` starts nothing and gives no warning or filter error.

| Filter | How `ofsc` reads it |
| --- | --- |
| `labels` | Required. The pull request has at least one of them. |
| `authors` | Required. The logins whose feedback counts. A bot's login ends in `[bot]`. |
| `repos` | `owner/name`, spelled as in `repositories`. Without it, every repository of the factory counts. |

A list is shorthand for `{ in: [...] }`. No other form is supported, `not_in` included.

These mistakes are errors and not warnings, because the automation would still run, but not on what its author meant. An ignored filter starts work that the author excluded, and a repository that is not declared is never looked at. Without `authors`, anyone who can comment on a public repository could direct a worker that holds a write token. Without `labels`, no pull request could be kept from the factory or taken back from it.

### The hand-off to the runtime

`factory.resolved.json`, with the `workers/<name>/skills/` folders it points to, is the only contract between the compiler and a runtime. It holds nothing specific to Docker or Compose, so another target can read the same file. It holds nothing specific to a harness either: skills stay `SKILL.md` folders and MCP servers keep the spec's shape, so a second harness needs a new adapter and no compiler change. Automations are in it as declared, and it does not say how a runtime finds the events.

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
| `PullRequestSource` | Asks GitHub at an interval | Could receive webhooks |

These rules keep that possible:

- **Agents connect out to the control service**, which never reaches into a sandbox. A sandbox can then live anywhere. Skills are sent over the same connection for the same reason.
- **A run survives its sandbox being destroyed.** Everything needed to continue, checkouts and harness sessions included, is on its volume at `/ofs/run`.
- **Every step of an agent's start-up can be repeated**, because a sandbox can be created again in the middle of a run. A runner's `setupCommands` run at every start, so they must be repeatable too.
- **A task's position is stored before and after every step**, never held only in memory. A restart of the control service marks the running task as interrupted, and `retry` continues the same stage visit.

### How a task runs

A *scope* is the blueprint or one nested in it. Its *driver* is the run of the scope's worker. A *run* is one worker's session with its sandbox and volume.

- **One run per worker per scope.** Stages with the same worker share its conversation and checkout, also across a loop. Entering a nested scope again reuses its runs.
- **Workers share no files.** Work passes between them as git branches and as the text of stage outputs. The driver writes a brief for another worker's stage and gets the result back. It is asked for the stage's inputs, and why a stage runs again, but not for what to do, because a worker may follow its brief over its stage's prompt. A stage with no inputs, and one made of smaller stages, has only the brief to go by, so there the driver does say what to do.
- **Decisions are constrained answers.** The control service checks each one against the declared choices. A missing or invalid answer is asked for once more, and then the task fails.
- **There is no implicit fallback.** When no transition holds, the task is blocked until a human routes or cancels it.
- **A gate stops every sandbox of the task.** The driver judges whether the human's answer is enough. If it is not, the gate stays open with a follow-up question.
- **One task runs at a time**, because the local model server is the bottleneck. A task that is waiting, blocked, failed or interrupted does not hold up the queue.
- **Text for a run waits in its inbox** and goes at the front of its next turn, so it costs no model request of its own.
- **A failed turn is retried once** in the same session, then the task fails. A set-up failure is not retried.
- **A factory with no blueprint** runs as one stage, `task`, staffed by the foreman.
- **A task can start at a stage** of the top-level blueprint instead of at its start. Only automations use this. No other stage needs to lead there.

Reaching a limit blocks the task instead of failing it, except the time for a sandbox to become ready, which is a set-up failure. The seconds between checks are an interval and stop nothing. Token cost is not a limit, because the harness's figure means nothing for a local model.

| Limit | Default | Variable |
| --- | --- | --- |
| Visits to one stage, per scope | 5 | `OFS_MAX_VISITS_PER_STAGE` |
| Stage visits in a task | 30 | `OFS_MAX_VISITS_PER_TASK` |
| Harness turns in one turn sent | 100 | `OFS_MAX_HARNESS_TURNS` |
| Minutes for one turn | 30 | `OFS_TURN_TIMEOUT_MINUTES` |
| Minutes for a sandbox to become ready | 15 | `OFS_READY_TIMEOUT_MINUTES` |
| Feedback rounds for one pull request that start by themselves | 3 | `OFS_MAX_FEEDBACK_ROUNDS` |
| Seconds between checks of GitHub, at least 15 | 60 | `OFS_GITHUB_POLL_SECONDS` |

### Pull request feedback

The control service compares the labelled pull requests with its tasks, and creates, updates, cancels and reports tasks until they agree. It asks GitHub instead of receiving webhooks, so the host needs no public address. A check starts an interval after the last one ended, so two never overlap.

Two alternatives were rejected. One long task per pull request would stay open for weeks, and feedback arrives after the task has ended. A script outside the factory would put the trust rules outside it too, and the emitted folder would no longer be complete.

**Items.** A pull request counts when it is open, has one of the labels and is not from a fork, because the factory cannot push to a fork. Its feedback is a list of items:

| Item | What it is | Event |
| --- | --- | --- |
| `review-<id>` | The text of a submitted review | `pull_request_review_submitted` |
| `thread-<id>` | The newest comment by a listed author in an unresolved inline thread. Their earlier comments and the factory's replies are its context. | `pull_request_review_submitted` |
| `comment-<id>` | A comment in the pull request's conversation | `pull_request_commented` |

An item's state is read from GitHub each time, so it survives the loss of the database:

- **answered**: a factory reply answers it, or the token's account reacted to it with 👀;
- **asked**: a factory reply asks a question about it, and nothing has answered it yet;
- **unanswered**: neither.

The task's prompt holds the items that are not answered. It also holds, for context only, the reviews, conversation comments and unresolved threads that are answered, also if the factory only reacted. A person who disagrees with a reply in the conversation often writes only "I disagree, do it" below it, and nothing on GitHub links the two. A thread is there because a person may have decided something in it that a new comment elsewhere goes against: in the rehearsal, the factory undid such a decision that it had not been shown. Every comment has the date when others could first read it, so that the later of two decisions holds. For a drafted review that is when it was submitted. Resolving a thread takes it out, which also keeps the prompt of a long pull request short.

A person's reply in a thread is the newest comment there, so it is a new item with the question in its context. Drafts are left out: the token's account can see its own. A review with no text is left out too, because GitHub creates one for every reply in a thread. If any request fails, the whole read fails, so a task is never cancelled because a page was missing.

**The marker.** The factory posts with the token of a person, who may also be the reviewer, so the author of a comment does not show who wrote it. Each comment of the factory therefore ends in a hidden line that names the factory and, for a reply, the item and whether it is an answer or a question. It counts only as the last line of a comment, so quoting a reply does not hide a person's feedback. Only a marker by the token's account answers an item, so nobody else can fake an answer.

A comment by a listed author that ends in a marker is not feedback either, whichever factory it names. Otherwise the factory would answer its own old replies after the token moved to another account, and two factories that list each other would answer each other. After such a move the old replies answer nothing, so what they answered is handled again, except in resolved threads.

Workers reply with `ofs-reply`, a command in every runner image. It first checks that the item is on the named pull request, because a model may mistype an id and the reply is public. It finds the right place, since GitHub takes a reply only to the first comment of a thread, and it adds the marker. It posts nothing if the item already has a reply of that kind, so a repeated turn does not reply twice. It is part of the runtime and not of a factory, because the control service must recognise what it writes. `ofs-reply ... nothing` reacts with 👀, or posts "Nothing to change." if the token may not react.

**Tasks.** An item that no task has included yet starts a task. The task gets every item that is not answered, so comments that were held back and open questions come along.

- **One unfinished task per pull request and automation.** Until a task has started, each check gives it the current items, texts and head commit. If no item is open any more, the task is released, so it does not count as a round. Once it has started it is left alone, and new items wait for the next one.
- **Which items a task included is stored with the task.** Cancelling a task therefore does not start it again. Deleting it removes the record, so its unanswered items count as new.
- **Closing the pull request or removing the label releases its tasks.** An unfinished one is cancelled, also while it runs. Released tasks no longer count: if the pull request comes back, its unanswered items are new and the rounds start again at one.
- **Each task is a round, unless it only asked or waited.** Tasks after the limit are created as blocked, and each needs a `retry` to run. This ends a loop that no other rule catches, such as a worker that posts without the marker. A finished task uses no round if one of its items has a question and it posted no answer itself. It asked, or still waited for a person, and only a new comment starts the next one. Otherwise a longer discussion would reach the limit before anything is fixed. But what such a worker posts looks like a person's reply too, so only as many of these tasks are free as the limit allows rounds. This is read from the replies on GitHub, so nothing more is stored.

**What the control service posts.** One comment each time a task becomes blocked, failed or interrupted. It gives the task's number and the command to look at it, but not the reason: the pull request may be public, and the reason may quote a worker. It does not promise that `retry` helps, because that depends on the reason.

When a task is done, the control service compares its items with the pull request once more and posts links to those without a reply. Without this, a reply that the model forgot would go unnoticed. An item that a later task includes is not missed. A missed item does not start a task by itself, but the next one includes it. While a question is open the other items are held back on purpose, so nothing is posted and the finished task is looked at again at each check. If a person then resolves the question's thread instead of replying, the items held back for it are reported and not forgotten.

**This repository's factory** has three stages for this. Their prompts hold the rest of the behaviour, which another factory may choose differently. The engineer gives each item a verdict and pushes fixes to a temporary `feedback/` branch, so nothing unreviewed reaches the pull request. The reviewer checks every verdict, refusals included, because a weak model may refuse a correct comment. Only then does the engineer move the pull request's branch forward, never by force, and reply. If that fails partway, for example because GitHub is down, the same stage runs again and skips what was done. Without that transition the task would block after the stage had finished, and `retry` would only ask for a transition again. A comment that only asks a question is answered without a code change. If one comment is unclear, only the question about it is posted and no code changes, because the comments may be related.

### Security

- **A worker cannot answer its own gate.** The control API has no authentication, so it listens only on loopback inside its container (port 7878), and `./factory` reaches it with `docker compose exec`. Agents use another port (7879) with a token for each run. Postgres is on a network that sandboxes do not join.
- **A sandbox gets only the secrets its worker lists**, plus `GITHUB_TOKEN` and the model settings. Their values are redacted from the event log, from failure messages and from a worker's answers, which may be passed to another worker. Values shorter than six characters are not, because they would match ordinary text.
- **The sandbox is the boundary.** The harness runs without permission prompts, as a user that is not root, with open outbound access.
- **Only listed authors reach a feedback prompt.** The control service enforces this, not a prompt. What anyone else wrote is only counted, and the pull request's title is left out because its author may be anyone. A label alone lets nobody in.
- **What that does not cover.** A listed author can direct a worker, so their account is trusted fully, and so is a stranger's text that they quote. A worker has the token and open network access, so it could still read a stranger's comment by itself; the prompts only tell it not to. The code on the pull request's branch is not checked against `authors`.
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
- Answering feedback has been tried on two small pull requests, with one author and the local model: a rehearsal, and one that the factory opened by itself. This worked: fixing a comment, refusing a wrong one, asking about an unclear one while the others wait, asking before a vague comment undoes a decision from another thread, sending work back when the engineer's turn ended without a verdict, reacting with 👀, stopping at the round limit, not counting a round that only asked a question, continuing with `retry`, and cancelling a task by removing the label while its first stage ran. The factory did not react to its own replies. A task took three to six minutes.
- Not tried for feedback: several authors or a review bot, a pull request that changes while a task runs, cancelling while replies are posted, the reply "Nothing to change.", a reviewer that rejects a wrong verdict, and a stage that runs again after a failure.
- The model may ask again about something that an answer already settled.
- A worker follows its brief over its own stage's instructions when the two differ. Say what to do in a text that is passed on, not what to leave out: "none" as the reply text for a comment that asks for nothing became "post no reply", and the reaction was skipped too. A brief may also contradict the stage on its own: one told the engineer to fix an unclear comment and to push to the pull request's branch before the review. The engineer did fix it, but kept to the temporary branch. The driver is now asked for facts only, and the feedback workers are told to follow their stage, but nothing enforces either. This holds for every leaf stage that declares `inputs`, in any factory: the brief no longer carries the instructions, so those belong in the stage's own prompt. In the feedback tasks run since then, the briefs held only facts. The stages from `pick` to `handoff` have run once with a model since that change, in the task that opened the pull request above; its briefs carried the correction and the acceptance check.
- When an automation is removed, disabled or no longer covers a repository, its tasks there are neither cancelled nor reported.
- A feedback task that waits at a gate is not reported on the pull request.
- If a sandbox cannot be removed when a pull request is released, it is not tried again.
- A shutdown waits for the GitHub request in progress, and for the rest of that read.
- The temporary `feedback/` branch stays on GitHub if the pull request is closed or the task is cancelled.
- Runner base images must be Debian or Ubuntu. Others fail when the image is built.
- The factory clones from GitHub, so it cannot see work that has not been pushed.
- In the agent's `package.json`, only the SDK and its direct peers have exact versions.
