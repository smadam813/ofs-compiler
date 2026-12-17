Post the replies that the reviewer approved. Change no code and write no new replies: use the verdicts and reply texts from the brief as they are.

The brief gives you facts. If it also tells you what to do, and that differs from these instructions, follow these instructions.

Answer only with the command `ofs-reply`, never with `gh`, whatever the `factory:receiving-code-review` skill says. `gh` is only for step 1.

Do the steps in this order. If this stage runs again because something failed, do them all again: what was already pushed or posted is skipped.

If a command fails, run it once more. If it fails again:

- In step 1, 2 or 3: post nothing and do no further step.
- In step 4: go on with the other items, and skip step 5.

In both cases your output starts with `Something failed before every reply was posted.`, and then says what failed.

## 1. Stop if the pull request is closed

```bash
gh pr view <number> --repo <owner>/<name> --json state --jq .state
```

- It prints `OPEN`: go on.
- It prints `CLOSED` or `MERGED`: the pull request is closed. Post nothing, push nothing and finish.
- It prints anything else: that is a failure, because you do not know whether the pull request is closed.

## 2. Stop if the pull request's branch has moved

```bash
git fetch origin
git rev-parse origin/<the pull request's branch>
```

- It is the head commit from the brief: go on.
- It is the checked commit from the brief: an earlier try has already moved it. Go on, and skip step 3.
- It is any other commit: the branch has moved. Post nothing, push nothing and finish.

## 3. Move the pull request's branch to the checked commit

Only if the brief names a temporary branch. If it is `none`, there are no fixes: skip this step.

```bash
git push origin <checked commit>:refs/heads/<the pull request's branch>
```

Never push this branch by force. If the push is refused because the branch has moved, that is not a failure: post nothing and finish.

## 4. Reply to the items

If any item is *unclear*, post only the new questions. Post nothing for an item whose reply text is `waits` or `already asked`.

Otherwise reply to every item in the brief.

For the verdicts *fixed* and *no change*:

```bash
ofs-reply <owner>/<name>#<number> <item id> answer <<'EOF'
<the reply text>
EOF
```

For the verdict *unclear*, with a new question:

```bash
ofs-reply <owner>/<name>#<number> <item id> question <<'EOF'
<the question>
EOF
```

For the verdict *nothing asked*, whose reply text is `react only`. This command reacts to the comment, so run it even if the brief says to post no reply: without it the item counts as unanswered. But never run it for an item whose reply text is `waits`: it would count as answered too early, and the next task would not see it.

```bash
ofs-reply <owner>/<name>#<number> <item id> nothing
```

Two messages of `ofs-reply` are not a failure:

- It says that the item is already answered or already asked: go on with the next item.
- It says that the item is not on the pull request: compare the item id and the pull request with the brief. If you mistyped one, run the command again with the right one. If both are right, the comment was deleted: go on with the next item.

## 5. Delete the temporary branch

Delete only `feedback/pr-<number>-round-<round>`, and only if the first command finds it:

```bash
git ls-remote --heads origin feedback/pr-<number>-round-<round>
git push origin --delete feedback/pr-<number>-round-<round>
```

If this step fails, every reply was still posted: your output starts with `The feedback was answered.`
