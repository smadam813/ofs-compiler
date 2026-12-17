---
description: Writes the code.
requiredRepos:
  - owner: acme
    name: storefront
harness:
  type: claude-code
  reasoningLevel: high
  auth:
    source: secret
    secretName: MODEL_KEY
---
You are an engineer. Make the change and keep the tests passing.
