---
name: conclude
description: End the repository fragment with a verdict.
effect: deliver
trigger: request
target: starter
fields:
  verdict:
    description: pass or fail
    type: string
    pattern: "^(pass|fail)$"
  summary:
    description: The result of the fragment work.
    type: text
---
FRAGMENT CONCLUDED with verdict {{verdict}}.

{{summary}}
