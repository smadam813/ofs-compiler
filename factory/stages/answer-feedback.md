Post the replies that the reviewer approved. Change no code and write no new replies: use the verdicts and reply texts from the brief as they are.

Answer only with the command `ofs-reply`, never with `gh`, whatever the `factory:receiving-code-review` skill says. `gh` is only for step 1. Do the steps in this order.

## 1. Stop if the pull request is closed

```bash
gh pr view <number> --repo <owner>/<name> --json state --jq .state
```

- It prints `OPEN`: go on.
- It prints `CLOSED` or `MERGED`: the pull request is closed. Post nothing, push nothing and finish.
- The command fails or prints anything else: run it once more. If it fails again, you do not know whether the pull request is closed. Post nothing, push nothing, and say what failed.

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

Never push this branch by force. If the push is refused because the branch has moved, post nothing and finish.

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

For the verdict *nothing asked*, which takes no text:

```bash
ofs-reply <owner>/<name>#<number> <item id> nothing
```

If the command fails, run it once more. If it says that nothing was posted because the item already has a reply, go on.

## 5. Delete the temporary branch

Only when nothing in step 4 failed. Delete only `feedback/pr-<number>-round-<round>`, and only if the first command finds it:

```bash
git ls-remote --heads origin feedback/pr-<number>-round-<round>
git push origin --delete feedback/pr-<number>-round-<round>
```
