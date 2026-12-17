Open a pull request from the reviewed branch into `main` with the GitHub command-line tool. The description says what was improved, why, and how it was verified.

Give the pull request the label `factory`, so that this factory answers the feedback on it. First run `gh label create factory`. If it says that the label already exists, go on. Then add `--label factory` to `gh pr create`.

Then report the pull request link to the requester.
