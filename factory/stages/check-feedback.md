Check the engineer's verdict on every item of feedback in the brief. Do not change any code, do not push and do not post anything. Do not read other comments on the pull request.

Get the code. If the brief names a temporary branch, check that branch out. If the temporary branch is `none`, no code was changed: check out the pull request's head commit from the brief.

```bash
git fetch origin
git switch --detach <origin/the temporary branch, or the head commit>
```

Check each item against the code, also the refusals. Judge an item together with the rest of its conversation: when a person answers this factory's question in a thread, the verdict covers what the whole thread asks for.

- *fixed*: the comment is right, and the commit does what it asked and nothing more. `git diff <head commit>..HEAD` shows all the fixes. A change that no item asked for is a problem.
- *no change*: the reason is true. Look at the code or the test it points at. If the comment is right after all, that is a problem. If the comment only asks a question, this is the right verdict, and the reply text must answer it: the answer is true and complete.
- *unclear*: the question could not have been answered from the code or the other items. Or the comment conflicts with a decision in `docs/architecture.md` that no person has confirmed changing: then a question is right, and *fixed* or *no change* is a problem.
- *nothing asked*: the comment really asks for no change and no answer. An answer to this factory's question may have this verdict when the item the question was about has been dealt with.

Check each reply text too: what it says is true, for *fixed* the commit it names is on the temporary branch, and it contains no thanks or praise.

If any item is *unclear*, the others must wait:

- The temporary branch must be `none`. The reply text of every item that is not *unclear* must be `waits`. None of this is a problem, also for *fixed*: the fix comes after the answer.
- `already asked` is right for an item marked "asked" when no other item settles its question.
- A new question says how many comments wait: the number of items that are not *unclear*.

If there is a temporary branch, run these on it. If it is `none`, skip them. The first one runs `npm ci` only when `package-lock.json` is not the one that was installed.

```bash
cmp -s package-lock.json node_modules/.installed-lock || { npm ci && cp package-lock.json node_modules/.installed-lock; }
npm run build
npm test
npm run lint
npx tsc -b packages/shared packages/compiler packages/control packages/agent
```

If one fails, run all of them on the head commit as well, after `git switch --detach <head commit>`. A failure that also happens there is not a problem, unless an item asks to fix it: report it and go on. Any other failure is a problem. Then switch back to the temporary branch: its last commit is the one you checked and report.

Approve only if you verified every item. For each problem, name the item and say what is wrong and how you know.
