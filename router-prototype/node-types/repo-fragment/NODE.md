---
name: repo-fragment
description: Runs the pipeline fragments of the repository that the source change set touches. No agent runs.
runner: fragment
session: fresh
workspace: source
outcome: verdict
coordinator: false
---
This node runs the repository pipeline fragments. No agent runs.
