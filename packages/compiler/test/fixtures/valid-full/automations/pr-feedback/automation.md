---
displayName: Answer pull request feedback
stage: answer-feedback
triggers:
  - provider: github
    event: pull_request_review_submitted
    filter:
      labels: [factory]
      authors: [octocat]
  - provider: github
    event: pull_request_commented
    filter:
      labels: [factory]
      authors: [octocat]
---
Answer the feedback on this pull request.
