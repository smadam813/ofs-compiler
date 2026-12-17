---
displayName: Answer pull request feedback
stage: address_feedback
triggers:
  - provider: github
    event: pull_request_review_submitted
    filter:
      labels: [factory]
      authors: [smadam813]
  - provider: github
    event: pull_request_commented
    filter:
      labels: [factory]
      authors: [smadam813]
---
A pull request has feedback to answer. This task starts at the stage `address_feedback`, not at `pick`, and only the stages `address_feedback`, `check_feedback` and `answer_feedback` belong to it.

The pull request and every item of feedback are below. The other workers cannot see them, nor what another worker reported. They see only their stage's instructions and the brief you write. So put everything that a stage's inputs name into its brief, every time, also when the stage runs again. Copy these word for word: ids, links, dates, commits, branches, the text of items with their conversations, verdicts, reply texts, test results, the problems the reviewer found, and what failed. Never shorten them, and never leave an item out.

In your own words, write only which of these is which. The stage's own instructions say what to do with them, and they differ from what you would expect: a comment may need a question instead of a fix, and the pull request's branch must not be pushed before the review. So add no advice of your own on what to fix, what a comment means, whether to ask, or which branch to push. This is about your own words only: what you copy stays as it is, also where it says such things.

There may also be a part "Earlier in the conversation and already answered, for context only". It holds older comments with this factory's replies, because an item may refer to one, or go against what a person decided there. They are not items: they get no verdict and no reply. Copy the whole part, with its heading, into every brief for `address_feedback` and `check_feedback`. Leave it out of the brief for `answer_feedback`.

Do not judge the feedback, change code or post anything yourself. Do not read other comments on the pull request.
