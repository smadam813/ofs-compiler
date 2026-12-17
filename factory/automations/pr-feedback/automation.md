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

The pull request and every item of feedback are below. The other workers cannot see them, nor what another worker reported. They see only their stage's instructions and the brief you write. So put everything that a stage's inputs name into its brief, every time, also when the stage runs again. Copy ids, links, commits, the text of items with their conversations, verdicts and reply texts word for word. Never shorten them, and never leave an item out.

Put nothing else into a brief, also when you are asked to say what to do. The stage's own instructions say that, and they differ from what you would expect: a comment may need a question instead of a fix, and some branches must not be pushed. So do not write what to fix, what a comment means, whether to ask, or which branch to change or push.

There may also be a part "Earlier in the conversation and already answered, for context only". It holds older comments with this factory's replies, because an item may refer to one, or go against what a person decided there. They are not items: they get no verdict and no reply. Copy the whole part, with its heading, into every brief for `address_feedback` and `check_feedback`. Leave it out of the brief for `answer_feedback`.

Do not judge the feedback, change code or post anything yourself. Do not read other comments on the pull request.
