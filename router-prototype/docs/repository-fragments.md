# Repository fragment guide

A repository can bring its own pipeline work. You put a small pipeline file in
the repository. The router adds that work to a line when a change set touches
the folder of the file. This guide shows how to write, scope and run such
files. The README section "Repository fragments" is the full reference.

The example files of this guide are in `docs/examples/repository-fragments/`.
A test keeps the guide and the files the same.

## What a fragment is

**Scope.** A fragment is a file named `.duck/pipeline.yaml`. It is at the root
of a repository or in any folder. The folder that holds the `.duck` folder is
the scope of the fragment. The root fragment has the scope of the whole
repository. A fragment runs only when a change set has a file that starts with
its scope. The router reads only these files from a repository.

**Entry nodes.** A fragment file is a pipeline file with `entry` in place of
`start`. `entry` lists the nodes that the run starts first. An entry node needs
a value in `inputs` for each required field of its type. The router sets
`source`, `repo`, `name`, `base` and `members` itself. A fragment has 1 to 30
nodes. The `name` of a fragment is unique in a repository.

**The `parent` pseudo node.** `parent` is the boundary of the fragment. Do not
define it in `nodes`. The edge `x -> parent: report` sends the result of `x` out
of the fragment. A checker with `checks: [parent]` checks the change set that
came in. That checker needs no implementor in the fragment. `parent` is never
the source of an edge.

**The slot node.** A line pipeline uses fragments through a node of type
`repo-fragment`. This node is the slot node. No agent runs in it. The slot
checks the nodes in its `checks`. When a change set of one of them gets a
handoff, a run of the slot starts. The run starts the applicable fragments and
ends with a verdict. The ports `.pass` and `.fail` carry that verdict to the
next node.

## Quick start

1. Add the root fragment. Make the file `.duck/pipeline.yaml` at the root of
   the repository. The example below has one script check. The check has
   `checks: [parent]`, so it checks each change set. Commit the file.
2. Register the repository in the line. Send `POST
   /api/protocol/lines/<id>/repos` with the body `{ "name": "<name>", "url":
   "<url>" }`. The answer is 201 with `{ name, path, fragments }`. The router
   detects the fragments when it registers the repository.
3. Add the slot node to the line pipeline. Put the nodes `planner`,
   `backend-impl` and `fragments`, and the edges, in the pipeline file of the
   line. The example below shows them.
4. See the fragments. Send `GET /api/protocol/lines/<id>/fragments`. The answer
   is `{ used, repos, groups }`. `used` is true when the pipeline has a slot
   node. `repos` has the snapshot of each repository. The Line tab shows the
   same fragments below the slot node.
5. Start work. When `backend-impl` hands off a change set, the slot runs the
   fragments that apply to it.

The root fragment:

`repo/.duck/pipeline.yaml`:

```yaml
name: root-checks
description: A script check for every change set of the repository.
entry: [lint]
nodes:
  lint:
    type: script-check
    checks: [parent]
    required: true
    scripts:
      - { name: lint, run: npm run lint }
edges:
  - lint -> parent: report
```

The line pipeline with the slot node:

`line-pipeline.yaml`:

```yaml
name: fragments-example
description: A planner, a backend implementor and a slot node for repository fragments.
start: planner

nodes:
  planner:      { type: planner }
  backend-impl: { type: backend-implementor }
  fragments:    { type: repo-fragment, checks: [backend-impl], model: sonnet }

edges:
  - planner -> backend-impl: start, feedback, accept
  - backend-impl -> planner: report
  - backend-impl -> fragments: handoff
  - fragments.pass -> planner: report
  - fragments.fail -> planner: report
  - fragments.fail -> backend-impl: rework
```

The router detects the fragments one time for each repository. It reads the
files at `HEAD` of the clone and keeps a frozen snapshot in `line.json`. If you
change a fragment file later, the router does not read it again for that
repository. Commit the fragment files before you register the repository.

## How to scope a fragment to a folder

A monorepo has two fragments. `apps/web/.duck/pipeline.yaml` has the scope
`apps/web/`. `services/api/.duck/pipeline.yaml` has the scope `services/api/`.
The root fragment from the quick start has the scope of the whole repository.

1. Make the folder `.duck` in the folder that you want to scope.
2. Make the file `pipeline.yaml` in it. Give the fragment a unique `name`.
3. Write `entry` and `nodes`. Write `edges` that end in `parent`.
4. Commit the file, then register the repository in the line.
5. Check the answer of `GET /api/protocol/lines/<id>/fragments`. Each fragment
   is in `repos`. A wrong file is in `problems`.

The fragment of the web app:

`repo/apps/web/.duck/pipeline.yaml`:

```yaml
name: web-docs
description: Docs update and review for the web app.
defaults:
  prompt: "You work on the web app only. Keep each change small."
entry: [docs]
nodes:
  docs: { type: frontend-implementor, inputs: { task: "Update apps/web/docs for each changed page. Commit the change." } }
  docs-check: { type: frontend-validator, checks: [docs], maxRounds: 2, inputs: { criteria: "Check that apps/web/docs describes every changed page." } }
edges:
  - docs -> docs-check: handoff
  - docs-check -> docs: rework
  - docs-check -> parent: report
  - docs -> parent: report
```

The fragment of the API service:

`repo/services/api/.duck/pipeline.yaml`:

```yaml
name: api-coordinated
description: A fragment planner coordinates the API work.
entry: [lead]
nodes:
  lead: { type: planner, inputs: { task: "Plan the API docs work for the change set. Conclude with PASS when the docs are complete." } }
  impl: { type: backend-implementor }
  val: { type: backend-validator, checks: [impl] }
edges:
  - lead -> impl: start, feedback, accept
  - impl -> lead: report
  - lead -> val: start
  - val -> lead: report
  - lead -> parent: conclude
```

A fragment is applicable when at least one file of the change set starts with
its scope. These two cases show the result:

- A change only in `apps/web/`: the root fragment runs, because each file is
  inside the root scope. The web fragment runs. The API fragment does not run.
- A change only in `README.md`: the root fragment runs. The web fragment and
  the API fragment do not run, because `README.md` is not in their scope.

A change set with no applicable fragment gives a PASS at once.

## How to add a script check

A script check runs commands and gives a verdict. It needs no agent.

1. Add a node of type `script-check` to `nodes`.
2. Set `checks: [parent]` to check the change set that came in. Set
   `checks: [<node>]` to check the work of a node of the fragment.
3. Add the `scripts` list. Each script has a `name` and a `run` command.
4. Set `cwd` when the command must run in a folder. The `cwd` is relative to
   the scope of the fragment and has no `..` segment (rule F9). A script
   without `cwd` runs in the scope.
5. Add the node to `entry`.
6. Add the edge `<node> -> parent: report`.
7. Set `required: true` when the line integration must wait for a PASS of the
   check. See "Integration and the slot gate".

The `lint` node of the root fragment is a script check. A script node takes
only `timeLimit` (default 1800 seconds) as a setting.

## How to add an implementor and a checker with rework

An implementor changes the code in its own worktree. A checker reviews that
work. If the checker finds a fault, it sends a rework back to the implementor.

1. Add the implementor node. Set `type` to an implementor type. Give it
   `inputs` with the required field of its type, for example `task`.
2. Add the checker node. Set `checks: [<implementor>]`. Set `maxRounds` to the
   number of rework rounds that you allow. Give it the `inputs` that its type
   needs, for example `criteria`.
3. Add both nodes to the graph. Put the implementor in `entry`. The checker
   starts by the edge from the implementor.
4. Add the edge `<implementor> -> <checker>: handoff`.
5. Add the edge `<checker> -> <implementor>: rework`.
6. Add the edges `<checker> -> parent: report` and
   `<implementor> -> parent: report`. They send the results out of the
   fragment.

The web fragment above uses this form: `docs` is the implementor, and
`docs-check` is the checker with `maxRounds: 2`. A member that works in its own
worktree is named `<source>-<fragment>-<node>`.

## How to use a fragment planner

A fragment planner coordinates the members of one fragment. It does not change
the code of the repository.

1. Add a node of type `planner`. Give it `inputs.task`.
2. Set `entry: [<planner>]`. A fragment with a planner has no other entry
   (rule F6).
3. Add the nodes that the planner starts, for example an implementor and a
   validator.
4. Add edges from the planner to its nodes, for example
   `lead -> impl: start, feedback, accept`. Add edges back to the planner, for
   example `impl -> lead: report`.
5. Add exactly one edge `<planner> -> parent: conclude` (rule F8).
6. Write the task so that the planner knows when to conclude.

The planner makes its calls on this path:
`POST /api/protocol/lines/<line>/instances/<instance>/interactions/<name>`.
The `<instance>` is the id of the planner worker. The body is a JSON object.
The planner can start a member (`create`), send `feedback`, `accept` work and
`conclude`.

`conclude` has two fields: `verdict` (`pass` or `fail`) and `summary`. It ends
the fragment with that verdict. The router adds the `summary` to the report.

The router answers 409 to `conclude` while a member still runs. The answer
lists the members. The planner waits for the reports of these members, then
calls `conclude` again. If the planner ends without `conclude`, the fragment
fails.

The fragment of the API service has a planner:

`repo/services/api/.duck/pipeline.yaml`:

```yaml
name: api-coordinated
description: A fragment planner coordinates the API work.
entry: [lead]
nodes:
  lead: { type: planner, inputs: { task: "Plan the API docs work for the change set. Conclude with PASS when the docs are complete." } }
  impl: { type: backend-implementor }
  val: { type: backend-validator, checks: [impl] }
edges:
  - lead -> impl: start, feedback, accept
  - impl -> lead: report
  - lead -> val: start
  - val -> lead: report
  - lead -> parent: conclude
```

## How to set the model, harness and prompt

The settings `harness`, `model`, `effort`, `maxContext` and `timeLimit` of a
fragment node come from the first layer that sets the key:

1. The Line tab settings of the node.
2. The keys of the fragment node.
3. The settings of the slot: the Line tab entry of the slot, then the keys of
   the slot node.
4. The defaults (code, environment and phase defaults).

The harness and the model go together. The router ignores a model from a layer
below the layer that sets the harness.

Do this to set the model for all fragments of a line:

1. Set `model` (and `harness` if needed) on the slot node. The line example
   sets `model: sonnet`.
2. Set the key on a fragment node if one node needs a different value.
3. Use the Line tab to change a node for one line without a commit.

Do this to set the prompt of a fragment:

1. Add `defaults: { prompt: ... }` to the fragment file. The value is a text,
   or `{ file: <relative path> }`. The path has no `..` and is read from the
   folder of the fragment file.
2. Know the rule: an expanded node uses the `defaults` prompt of its own
   fragment. It never uses the `defaults` prompt of the line. A fragment with
   no `defaults` prompt gives its nodes no `defaults` prompt.
3. Know the fields: the caller fields of the fragment prompt are required for
   its nodes.

The web fragment above has a `defaults.prompt`.

## How the slot decides PASS or FAIL

A run of the slot has a state for each applicable fragment.

A fragment without a planner ends when each entry has a final result. It passes
when each final result has the outcome `done` or `pass`. An implementor entry
with no checker passes when it ends with `done`. A member that ends (`failed`,
`timeout`, `stopped`) with no final result fails its fragment. A fragment that
has no entry nodes fails.

A fragment with a planner ends with `conclude` only. The `verdict` of
`conclude` is the result of the fragment. If the planner ends without
`conclude`, the fragment fails.

The run ends when no fragment runs and no member waits. Its verdict is `pass`
when every fragment passed, else `fail`. A change set with no applicable
fragment gives PASS at once.

Then the run worker has the text `FRAGMENT REPORT - slot '<slot>' for
'<source>' (head <sha>)`. It has one block for each fragment:

- The line `Fragment '<name>' (<file>, scope '<scope>'): PASS|FAIL`.
- One line for each member (node, name, status, verdict, rework rounds, branch
  and head).
- The last 4000 characters of each result.
- `Reason:` for a failure.

The last line is `VERDICT: PASS` or `VERDICT: FAIL`.

The report goes through the normal path of a checker. The port `.pass` carries
its edges only when the verdict is `pass`. The port `.fail` carries its edges
for every other verdict. A plain edge from the slot carries its interactions
for every verdict. In the line example, both ports send a `report` to the
planner. Only `.fail` sends a `rework` to `backend-impl`.

## Integration and the slot gate

The line integration reads the runs of the slot. For each slot outside a
fragment, each implementor in its `checks` needs a PASS of the slot on its
latest run. The gate is open when no fragment applies to the changed files. The
gate is closed when the router has no file list for the implementor and the
repository has fragments.

A closed gate gives a blocker with one of these reasons. Each text starts with
`implementor '<name>' (<id>) `.

| Reason | Text | What you do |
|---|---|---|
| `fragment-check-missing` | `has no PASS from fragment node '<node>' on its latest run (fragments: <names>)` | The slot did not run on the latest run. Hand off the work again, or start the slot. |
| `fragment-check-running` | `has fragment node '<node>' still running on its latest run (fragments: <names>)` | Wait for the run to end. |
| `fragment-check-fail` | `has no PASS from fragment node '<node>' on its latest run (fragments: <names>)` | Read the `FRAGMENT REPORT`. Fix the fault and rework the implementor. |

The text of `fragment-check-fail` is the same as the text of
`fragment-check-missing`. Look at the `reason` field to tell them apart.

The `accept` answer has a `warning` for each closed gate: `fragment node '<S>'
has no PASS on the latest run (fragments: <names>); integration stays
blocked`. `accept` and the PASS of other validators do not open the gate. Fix
the cause with the steps in the table.

A fragment implementor (a member) enters the integration only when its run has
PASS on the latest run of its source. Else it is blocked with the reason
`fragment-member-not-passed`. The text is `fragment implementor '<name>' (<id>)
belongs to fragment run '<run name>' that has no PASS on the latest run of
'<source name>'`. Do this:

1. Find the fragment run in the text.
2. Read its `FRAGMENT REPORT`.
3. If the run fails or runs, fix the fault or wait. Then the run must end with
   PASS.
4. Check that the member is `completed`.

The stale-member rule: a member whose run checked an older run of its source
is skipped. The router does not block it. This happens after a rework of the
source. Run 1 of the slot checked the old run. Its member is stale and the
router skips it. Run 2 checks the new run. If run 2 has PASS, its member
`<source>-<fragment>-<node>-2` enters the integration after the source. The
source stays protected: if the slot did not run on the latest run of the
source, the slot gate gives `fragment-check-missing`.

## Troubleshooting

1. Read the `problems` list. Each item has `rule`, `file` and `message`. It is
   in the `fragments` answer, in `repos`, for each repository. A file with a
   problem is ignored. The other files still work.
2. Find the rule F0 to F9 in the table
   [Rules F0 to F9](../README.md#rules-f0-to-f9) in the README. The table is the
   reference for these rules. The rules R1 to R21 apply after F1
   to F9 pass.
3. Fix the file and commit it. The snapshot does not change: the router never
   detects again for a repository that has a snapshot. A repository that has no
   snapshot, for example in a new line, uses the fixed file.
4. If the router restarted during a run: no member has a process. The run goes
   on. A fragment with a member that has no final result fails with the reason
   "the router restarted while the member ran". A fragment with a planner
   resumes the planner. The planner gets the text `ROUTER RESTARTED` and can
   continue the members, start new members or conclude.
5. If a member name ends with `-2` or `-3`: this is normal. The router adds the
   number when the name, or its branch, is already used in the line. It
   happens after a rework of the source starts a new run.
6. Know the limits. A slot checks only the change set of the line implementors
   in its `checks`. The router does not apply slots again to the change set of
   a fragment member. See [Limits](../README.md#limits) in the README.
