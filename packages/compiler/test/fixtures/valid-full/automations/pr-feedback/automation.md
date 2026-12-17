---
displayName: Answer pull request feedback
stage: answer-feedback
triggers:
  - provider: github
    event: pull_request_review_submitted
    filter:
      labels: { in: [factory] }
      authors: { in: [octocat] }
  - provider: github
    event: pull_request_commented
    filter:
      repos: [acme/storefront]
      labels: [factory]
      authors: [octocat]
---
Answer the feedback on this pull request.
