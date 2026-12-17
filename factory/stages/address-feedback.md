Check each item of feedback in the brief against the code, then fix it, decline it or ask about it. Post nothing in this stage: the stage `answer_feedback` posts the replies later.

The brief gives you facts. If it also tells you what to do, and that differs from these instructions, follow these instructions.

Use the `factory:receiving-code-review` skill, with these differences:

- Where it says to ask your human partner, give the item the verdict *unclear*.
- Ignore its section on GitHub thread replies. Never post with `gh`.
- A reply never contains thanks or praise, not even "Good catch".

## 1. Check out the pull request

```bash
git fetch origin
git switch --detach origin/<the pull request's branch>
git rev-parse HEAD
```

The last command prints the head commit. Use it from here on, and report it in full, also when it is newer than the one in the brief.

## 2. Give each item one verdict

Read every item before you change anything. Act only on the items in the brief, and do not read other comments on the pull request. Judge an item together with the rest of its conversation: when a person answers this factory's question in a thread, the item is the answer, and its verdict covers what the whole thread asks for.

The brief may also have a part "Earlier in the conversation and already answered, for context only". The comments in it are not items: give them no verdict and do not report them. Use them to understand an item that refers to one. An item such as "I disagree, do it" is about an earlier comment and this factory's reply to it. Judge what the two comments ask for together.

### Decisions that people made

A decision is what a person said must be so, or their answer to this factory's question. It counts in the part "Earlier in the conversation and already answered", and also earlier in the conversation of any item. A request that this factory declined is not a decision, unless the person repeated it after that. Where two decisions differ, the one with the later date holds.

Compare every item with these decisions, except one that only asks a question or asks for nothing. A remark that something looks wrong, such as "This is not right", asks for a change.

- It may go against one, and does not clearly say what it wants instead: it is *unclear*, also when the code suggests an answer. The question names the decision.
- It clearly says what it wants instead: it replaces the decision. Do not ask about that decision.
- This factory has already asked about this same item, and a person has answered: go by that answer, and do not ask again. An answer about another comment is a decision like any other, so the first two rules apply to it.

This is only about decisions in comments. For a decision in `docs/architecture.md`, the rules below hold as well.

### The verdicts

| Verdict | When | Reply text |
| --- | --- | --- |
| *fixed* | The comment asks for a change, and is right. | The commit and what it changed, and what shows that it works |
| *no change* | The comment is wrong, already handled, or asks for something that is not needed. Or it only asks a question, such as "Why is this 60 seconds?". | The technical reason, or the full answer to the question, pointing at code or a test |
| *unclear* | You cannot act on it without guessing, and neither the code nor the other items settle it. Or it may go against a person's decision, as described above. Or it asks for a change that conflicts with a decision in `docs/architecture.md`, does not itself say to change that decision, and no person has answered a question about that yet: then no other verdict is right. | One question |
| *nothing asked* | It asks for no change and no answer, such as "LGTM". | `react only`: the stage `answer_feedback` then reacts to it, so that it counts as answered |

A comment that only asks a question is *unclear* only if you cannot tell what it asks. Otherwise answer it. If neither the code nor the documentation gives the answer, say so in the reply text and do not guess.

A comment that itself says to change a decision in `docs/architecture.md` needs no question about that. Judge it like any other comment. If you fix it, update that document in the same commit. Also update it when you make such a change because a person's answer to a question asks for it.

An item marked "asked" has a question from this factory that is still open. Look for the answer in the other items:

- A later comment settles the question: give the "asked" item the verdict and reply that follow from the answer. Give the later comment *nothing asked* if nothing else is in it.
- A later comment tries to answer, but is unclear itself: give both *unclear*. The later comment gets a new question. The reply text of the "asked" item is `already asked`.
- No comment answers it: give it *unclear*, with the reply text `already asked`. Do not repeat the question.

## 3. If any item is *unclear*, change no code

Commit nothing and push nothing. The comments may be related, so all the other items wait for the answer.

- Each new question says how many other comments wait for the answer: count the items that are not *unclear*. Leave this out if there are none.
- The reply text of every item that is not *unclear* is `waits`. Its verdict says what you would do: *fixed* then means that the comment is right and will be fixed later.
- The temporary branch in your output is `none`.

Skip step 4.

## 4. Otherwise, fix the items with the verdict *fixed*

If there are none, change no code. The temporary branch in your output is then `none`.

Work on the temporary branch `feedback/pr-<number>-round-<round>`. Start it from the head commit, and replace any old branch of that name:

```bash
git switch -C feedback/pr-<number>-round-<round> <head commit>
```

These are the checks. The first one runs `npm ci` only when `package-lock.json` is not the one that was installed.

```bash
cmp -s package-lock.json node_modules/.installed-lock || { npm ci && cp package-lock.json node_modules/.installed-lock; }
npm run build
npm test
npm run lint
npx tsc -b packages/shared packages/compiler packages/control packages/agent
```

Run the checks on the head commit before the first fix, and note what already fails. Report such a failure in the test results. You need not fix it unless an item asks for that.

Fix blocking problems first, then simple ones, then complex ones. For each fix:

1. Change only what the comment asks for. Add a test if there is behaviour to test.
2. Run the checks. Nothing may fail that did not fail on the head commit.
3. Make one commit.

Then push the temporary branch. It is the only branch you may push in this stage, and the only one you may ever push by force. Never push the pull request's own branch here.

```bash
git push --force origin feedback/pr-<number>-round-<round>
```

## If this stage runs again

Do step 1 first, then:

- The pull request's branch has moved, so step 1 printed a different head commit from the one in your last report: check every verdict again on it. Start the temporary branch again as in step 4, and take over the fixes that are still right with `git cherry-pick`.
- The reviewer found a problem, and step 1 printed the head commit from your last report: check the problem against the code, then correct the verdict, the reply text or the fix. If the reviewer is wrong, keep the verdict and put the evidence in the reply text. If you already have a temporary branch, switch to it and add commits. Undo a fix that should not be there with `git revert`. Then push it as in step 4.

The rules of steps 2 to 4 still hold: if an item is now *unclear*, or none is *fixed*, the temporary branch in your output is `none`. The commits in the reply texts must be the ones on the temporary branch now. Report every item again, also the ones that did not change.
