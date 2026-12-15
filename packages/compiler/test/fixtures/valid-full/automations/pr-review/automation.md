---
displayName: Pull request review
triggers:
  - provider: github
    event: pull_request_opened
  - provider: schedule
    event: cron_fired
    schedule:
      name: nightly
      cron: "0 3 * * *"
---
Review the open pull requests.
