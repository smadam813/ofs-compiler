Check the engineer's verdict on every item of feedback in the brief. Do not change any code, do not push and do not post anything. Do not read other comments on the pull request.

The brief gives you facts. If it also tells you what to do, and that differs from these instructions, follow these instructions.

Get the code. If the brief names a temporary branch, check that branch out. If the temporary branch is `none`, no code was changed: check out the head commit that the engineer checked out.

```bash
git fetch origin
git switch --detach <origin/the temporary branch, or the head commit>
```

Check each item against the code, also the refusals. Judge an item together with the rest of its conversation: when a person answers this factory's question in a thread, the verdict covers what the whole thread asks for. When another item answers the question, judge the item the question was about by that answer.

The brief may also have a part "Earlier in the conversation and already answered, for context only". The comments in it are not items and have no verdict: that is not a problem. Use them to understand an item that refers to one. An item such as "I disagree, do it" is about an earlier comment and this factory's reply to it. Judge what the two comments ask for together.

A decision is what a person said must be so, or their answer to this factory's question. It counts in the part "Earlier in the conversation and already answered", and also earlier in the conversation of any item. A request that this factory declined is not a decision, unless the person repeated it after that. Where two decisions differ, the one with the later date holds.

Compare every item with these decisions, except one that only asks a question or asks for nothing. A remark that something looks wrong, such as "This is not right", asks for a change.

- It may go against one, and does not clearly say what it wants instead: only *unclear* is right, also when the code suggests an answer.
- It clearly says what it wants instead: it replaces the decision, and a question about that decision is a problem.
- This factory has already asked about this same item, and a person has answered: the verdict must follow that answer, and asking again is a problem. An answer about another comment is a decision like any other, so the first two rules apply to it.

This is only about decisions in comments. For a decision in `docs/architecture.md`, the rules below hold as well.

These are the rules for each verdict:

- *fixed*: the comment is right, and the commit does what it asked and nothing more. `git diff <head commit>..HEAD` shows all the fixes. What a fix needs, such as a test for it, belongs to the fix. A fix that changes a decision in `docs/architecture.md` must update that document too. Any other change that no item asked for is a problem.
- *no change*: the reason is true. Look at the code or the test it points at. If the comment is right and the code does not do what it asks yet, that is a problem. If the comment only asks a question, this is the right verdict, and the reply text must answer it: the answer is true and complete. If neither the code nor the documentation gives the answer, a reply text that says so is right: check that this is true.
- *unclear*: the question could not have been answered from the code or the other items. Or the item may go against a person's decision, as described above. Or the comment asks for a change that conflicts with a decision in `docs/architecture.md`, does not itself say to change that decision, and no person has answered a question about that yet: then a question is right, and *fixed* or *no change* is a problem. If the comment itself says to change the decision, asking whether to change it is a problem. A comment that only asks a question is *unclear* only if you cannot tell what it asks.
- *nothing asked*: the comment really asks for no change and no answer. An item that only and clearly answers this factory's question about another item has this verdict too: what it decides belongs to that other item. Its reply text is `react only`. "None" or "no reply" is a problem: without a reaction the item counts as unanswered.

Check each reply text too: what it says is true, for *fixed* the commit it names is on the temporary branch, and it contains no thanks or praise.

If any item is *unclear*, the others must wait:

- The temporary branch must be `none`. The reply text of every item that is not *unclear* must be `waits`. None of this is a problem, whatever the rules above say about fixes and reply texts: those come after the answer.
- `already asked` is right for an item marked "asked" when no other item settles its question.
- A new question says how many comments wait: the number of items that are not *unclear*. If there are none, it does not say this.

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
