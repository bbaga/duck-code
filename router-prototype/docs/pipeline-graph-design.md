# Pipeline graphs, node types and interactions (design proposal)

Status: Implemented. The cleanup of the old code (task D9) is done: the old criteria flow, the presets API, the per-phase settings shape and `validationSkipped` were removed. Old data is converted on load by `normalizeLine`.

## Goal

Today the pipeline shape is code: four fixed phases (`planner`,
`implementor`, `validator`, `integration`), prompts built by functions in
`server.js`, and a fixed route for each interaction. This proposal moves the
shape into files:

- A **pipeline file** defines the nodes, the one start node, and which
  interactions each node may have with which other node.
- A **node type** defines a node's role and system prompt.
- An **interaction** defines one kind of communication: what it does, which
  values the caller must supply, and the message it delivers.

Node types and interactions ship as built-in files. Users add their own as
plugins, in the same way as agent skills: a folder with a markdown file.

Code keeps only what the router must execute: two effects, two triggers,
four target rules, the workspace kinds, and the validation rules.

## Concepts

| Term | Meaning |
|---|---|
| Node type | A reusable role: prompt plus runtime behaviour. Example: `validator`. |
| Node | One use of a type in a pipeline, with its own id and settings. Example: `security-review` of type `validator`. |
| Instance | One running agent of a node. A node can have many: `impl-login`, `impl-login-2`. |
| Interaction | A kind of communication, such as `start`, `feedback` or `report`. |
| Edge | Permission for one node to use one or more interactions toward another node. |

The graph is between nodes. Instances are created at run time, and the
router checks every interaction between instances against the edges between
their nodes.

## Pipeline file

```yaml
# pipelines/review-gate.yaml
name: review-gate
description: Implement, then a security review that can reject the work.
start: planner

nodes:
  planner: { type: planner }
  A:       { type: implementor, harness: vibe, model: glm-5-3-flash }
  B:       { type: security-reviewer }        # a plugin type

edges:
  - planner -> A: start, feedback   # start A, start a fresh A2, or give A feedback
  - A -> planner: report
  - planner -> B: start             # the planner starts B on A's work (source = the A instance)
  - B -> planner: report            # B passes or rejects; the planner decides
```

The `default` pipeline (`pipelines/default.yaml`) lists the edges in the order of
the flow: the implementors, then their checkers, then the integration node.

```yaml
nodes:
  planner:       { type: planner }
  backend-impl:  { type: backend-implementor }
  frontend-impl: { type: frontend-implementor }
  backend-val:   { type: backend-validator, checks: [backend-impl] }
  frontend-val:  { type: frontend-validator, checks: [frontend-impl] }
  integration:   { type: integration-validator }
```

These node keys are optional. A missing key has its default:

| Key | Meaning | Default |
|---|---|---|
| `checks` | The nodes whose work this node checks. | `[]` |
| `after` | The checkers that must PASS before this node runs. Needs `checks`. | `[]` |
| `scripts` | The scripts of a script check node. | none (an agent node has none) |
| `failFast` | A script check node stops at the first failed script. | `true` |
| `required` | A script check node must PASS before the work is accepted. | `false` |
| `checkout` | The tree a script check node runs in. | `worktree` |

`default` and `minimal` use none of `after`, `scripts`, `failFast`, `required`
and `checkout`; the example `example-choreographed` uses one repository-independent
script node.

The syntax of an edge is `<from> -> <to>: <interaction>[, <interaction>...]`.
Either side can be a list, `[a, b]`, and the edge then applies to every pair.
An edge that starts with `[` must be quoted, because YAML would read it as a list.
The names after the colon are interaction names, and nothing more: the
meaning of each name is in its interaction file.

The run settings on a node (`harness`, `model`, `effort`, `timeLimit`,
`maxContext`) replace today's per-phase settings.

### Prompt extensions

A node's system prompt can be extended in the pipeline file itself, with no
separate type or interaction file. `defaults.prompt` applies to every node.
A node's `prompt` is added after it:

```yaml
defaults:
  prompt: |
    The product is a payments service. Never log card numbers or tokens.

nodes:
  A:
    type: implementor
    prompt: |
      Follow the error-handling rules in docs/errors.md.
      Every new endpoint needs an OpenAPI entry.
  B:
    type: security-reviewer
    prompt:
      file: prompts/pci-checks.md        # relative to the pipeline file
    fields:                              # declares this node's own caller placeholders
      riskLevel:
        description: The risk level of the change, from the planner's assessment.
        type: enum
        values: [low, medium, high]
```

- `prompt` is either inline text or `{ file: <path> }`. The file must stay
  inside the pipeline file's folder.
- An extension is a template like any other. Router variables work. A
  caller placeholder, such as `{{riskLevel}}` in `pci-checks.md`, must be
  declared under the node's `fields`. It then becomes a required field of
  every `start` of that node.
- An extension adds text only. It cannot change the type's runtime
  behaviour, and it cannot remove the router rules.

## Interactions

An interaction is a folder with an `INTERACTION.md`. The frontmatter declares
what the interaction does and the values it needs. The body is the message
template.

```markdown
---
name: feedback
description: Send follow-up instructions to an existing instance. It resumes its session.
effect: deliver        # create | deliver
trigger: request       # request | complete
target: chosen         # new | chosen | starter | source
fields:
  instructions:
    description: The corrected or additional instructions, written for the instance.
    type: text
    maxLength: 20000
---
Follow-up instructions from {{from.node}} (ASD-STE100):
{{instructions}}

When done, reply with a report: what you changed, files changed, how you
verified it, open issues. That report goes to {{from.node}} verbatim.
```

The building blocks the router implements:

| Field | Values |
|---|---|
| `effect` | `create`: a new instance of the target node; the message is its first turn. `deliver`: the message goes into an existing instance's conversation and wakes it. `accept`: reserved for the built-in `accept` interaction. |
| `trigger` | `request`: the sender calls the router API. `complete`: the router acts when a run of the sender ends. |
| `target` | `new`: the instance this call creates (only with `create`). `chosen`: an instance the caller names. `starter`: the instance that created the sender. `source`: the instance whose work the sender checks. |

### Built-in interactions

| Name | effect | trigger | target | Caller fields |
|---|---|---|---|---|
| `start` | create | request | new | `task`, plus whatever the target type needs (see below) |
| `feedback` | deliver | request | chosen | `instance`, `instructions` |
| `report` | deliver | complete | starter | none: the router fills `report` and `outcome` |
| `accept` | accept | request | chosen | `instance`, `reason`. Records that the coordinator accepts the instance's latest run without a check. This replaces `SKIP VALIDATION`. |

| `handoff` | create | complete | new | none. `when: [done, pass]`. |
| `rework` | deliver | complete | source | none. `when: [reject, missing]`. |
| `arrive` | arrive | complete | waiter | none. `when: [done, pass]`. |

Choreographed pipelines add the interaction keys `when` (the run outcomes the
interaction applies to; default all seven) and `fallback` (fires only when no
non-fallback `complete` interaction applied; `report` is one). The effect
`arrive` is reserved for built-in interactions, as `accept` is. The router runs
`handoff`, `rework` and `arrive`.

Parts of the choreography that need no runtime are pure code. `call-fields.js`
adds the caller fields of the nodes after the called node (complete-create
edges, stop at `arrive`). `choreography.js` holds `routeCompletion`,
`stageOf` and `resolveStage` (stage resolution: broken member, then reject, then
common next step) and the text builders. The planner prompt gets a `## Chains`
section.

`chain-runtime.js` acts on these answers (`workerClosed` calls it). The chain
head, an own-worktree instance that the planner started, keeps `chainFields`,
`reworkRounds` and `stage`. A `done` run of a node with a complete-create edge
starts the stage: every checker has `validates` = the head id. Each checker run
that ends is recorded in the stage. A result of an older head run, or after a
feedback reset, is stale and is ignored. After the last member ended,
`resolveStage` gives one decision: rework to the head (the rounds grow), the
next stage, or one report to the planner. The planner is woken only at a chain
end. `line.pendingHandoffs` holds handoffs that wait for a worker slot; the
router starts them when a run ends and after a line loads. Script checks get
`DUCK_BASE_COMMIT` (the base commit of the head). `pipelines/choreographed.yaml`
is a built-in example. `pipelines/example-choreographed.yaml` is the reference
example: a stage of a validator and a script check, a second chain, a wait node
and integration.

`wait-runtime.js` runs the wait node. A start call on a wait node creates one
wait worker for each batch: `runner: wait`, no process, no worktree, no branch.
It holds `members` (head ids), `arrivals` (`{ <head id>: { runGeneration,
checkerId, at } }`) and the start fields (`chainFields`, for example
`instructions`). `members` accepts names or ids. A member of another running wait
instance of the same node gives 409 `MEMBER_IN_BATCH`. A wait worker does not
count against the worker cap. The pure functions are in `wait-node.js`.

- An `arrive` decision (one checker, or the stage) records the arrival on the
  running wait instance of the target node that has the head as member, and
  sends `wait_update`. The planner gets no wake. Without such an instance the
  head keeps `pendingArrival` and the planner gets the normal report one time;
  a later wait instance imports the arrival when its `runGeneration` is still
  current.
- A feedback call starts a new run of the head. Its earlier arrival stays and
  shows as `stale`. The batch is ready when every member has an arrival for its
  current run and no member runs. The router checks this after each arrival,
  after a wait start, after each run end and after a line loads.
- A ready batch completes (`status: completed`, `verdict: pass`) and the
  router routes its completion. With a `handoff` edge it starts the node with
  the `instructions` of the start call. It sends no `BATCH REPORT` when that
  start works. If the start fails, the planner gets `HANDOFF FAILED` and the
  `BATCH REPORT`; a full worker cap queues the handoff in
  `pendingHandoffs`. With a `report` edge only, the planner gets the `BATCH
  REPORT` one time.
- `timeLimit` (the node settings): no limit means no timer. At expiry the wait
  worker is `failed` with outcome `timeout`. A stop request makes it `stopped`
  with outcome `stopped`. In both cases the planner gets one `BATCH REPORT` that
  lists the members that did not arrive. A finished wait worker can be removed.
- `saveLine` keeps `members`, `arrivals`, `startedAt`, `outcome` and, on heads,
  `pendingArrival`. After a restart a running wait worker stays running. The
  router sets its timer again with the rest of the time, or applies the expiry
  at once.

The `accept` effect is reserved for the built-in `accept` interaction. It
sends no message: it records the acceptance, which the integration rule uses.

## Strict calls

The router rejects any request-triggered call that does not supply exactly
the values it needs. No message reaches an agent with an unfilled
placeholder.

### Which fields a call requires

The **required fields** of a call are the union of:

1. The caller placeholders in the interaction's message template.
2. For `effect: create`: the caller placeholders in everything the new
   instance's prompt is built from. That means the target node type's
   `NODE.md`, its `extends` parents, and the prompt extensions in the
   pipeline file (`defaults.prompt` and the node's `prompt`).
3. The fields the effect needs:
   - `instance` for target `chosen`.
   - `repo` (and the optional `base`) when the target type's workspace is
     `own-worktree`.
   - `source` when it is `source`.

A **caller placeholder** is any `{{name}}` that is not a router variable.
Router variables are filled by the router and are never accepted from the
caller: `line.*`, `node.*`, `instance.*`, `from.*`, `repo.url`, `router.url`,
`source.name`, `source.report`, `report`, `outcome`, `pipeline.*`. A call that
supplies one of them is rejected.

`pipeline.has.implementor`, `.checker` and `.integration` are booleans from
`pipelineCapabilities(graph)`: a node has a type with workspace `own-worktree`,
`source` or `integration`. `pipeline.has.chains` is true when the pipeline has a
complete-create, rework or arrive edge. `pipeline.has.wait` is true when a node has a
type with `runner: wait`. The planner prompt and the report
texts use them in sections. The built-in pipelines `planner-only` (one node)
and `implement-only` (planner and implementor) have no checker and no
integration node.

### Field declarations

Every caller placeholder must have an entry under `fields`, in the
interaction, node type or pipeline node that uses it. A placeholder without an entry
fails loading. The entry carries what the error messages and the generated
API documentation show:

```yaml
fields:
  criteria:
    description: Numbered acceptance criteria, one check per line, in the imperative.
    type: text            # string (one line) | text | enum | commit | instance | repo
    maxLength: 8000
  trackerTicket:
    description: Ticket id that every branch name must start with.
    type: string
    pattern: "^[A-Z]+-[0-9]+$"
    optional: true        # used only inside {{#if trackerTicket}}...{{/if}}
```

A field is required and must be non-empty, unless it is `optional: true`. An
optional field may appear only inside a section for that field. Loading fails
otherwise, so an optional value can never leave a hole in a prompt.

`type: instance`, `type: repo` and `type: commit` are checked against the
line state. The instance must exist, belong to the right node, and not be
running; the repo must be registered; the commit must exist.

### The error a caller gets

A call with missing, invalid or unexpected fields gets a 400. The response
lists every problem at once, with each field's description, so the caller can
fix everything in one retry:

```json
{
  "error": "start of node 'B' is incomplete: fill every listed field",
  "code": "INTERACTION_FIELDS",
  "interaction": "start",
  "to": "B",
  "missing": [
    { "field": "criteria", "description": "Numbered acceptance criteria, one check per line, in the imperative.", "requiredBy": "node type security-reviewer" },
    { "field": "source", "description": "The instance whose work B checks.", "requiredBy": "workspace: source" }
  ],
  "invalid": [
    { "field": "task", "reason": "longer than 20000 characters" }
  ],
  "unexpected": ["persona", "report"],
  "expected": {
    "task": "text, required",
    "criteria": "text, required",
    "source": "instance of A, required",
    "trackerTicket": "string ^[A-Z]+-[0-9]+$, optional"
  }
}
```

A call is also rejected (403, `NO_EDGE`) when no edge allows that interaction
between the caller's node and the target. The error lists what the caller
may do instead.

### Introspection and prompts

`GET /api/protocol/lines/:id/interactions` returns the interactions the
caller may use, per target node, with the full field list. The coordinator's
protocol section is generated from the same data. The fields the prompt
documents are therefore always the ones the router enforces.

### Complete-triggered interactions

`report` and other interactions with `trigger: complete` have no caller:
the router fills them from the finished run. Their templates may use only
router variables, and loading fails otherwise. For a node type with
`outcome: verdict`, a run without a valid final `VERDICT:` line is delivered
as `outcome: missing`, as today. It never counts as a pass.

## Node types (plugins)

A node type is a folder with a `NODE.md`. Like an agent skill, it carries
instructions and data only, no code:

```
node-types/
  security-reviewer/
    NODE.md
    references/owasp-checklist.md    # optional; listed in the prompt, read on demand
```

```markdown
---
name: security-reviewer
description: Reviews a worktree for security defects and gives a verdict.
extends: validator
session: fresh              # fresh | resume
workspace: source           # coordinator | own-worktree | source | integration
outcome: verdict            # none | verdict
coordinator: false
fields:
  criteria:
    description: Numbered security checks for this change, in the imperative.
    type: text
---
You are the SECURITY REVIEWER for the work of '{{source.name}}'.
The implementor reported:
{{source.report}}

Check each item:
{{criteria}}
...
```

The runtime behaviour comes from a fixed set the router implements. Plugins
choose from that set but cannot add behaviour:

| Field | Values |
|---|---|
| `session` | `resume`: a long-lived session that can be compacted and can receive `deliver`. `fresh`: a new session on every run. |
| `workspace` | `coordinator`: the line workdir. `own-worktree`: a new worktree on one repo and branch. `source`: the worktree of the instance it checks. `integration`: one worktree per repo, built from the accepted commits. |
| `outcome` | `none`, or `verdict`: the router parses `VERDICT: PASS/FAIL`. |
| `coordinator` | `true`: gets the protocol section for its outgoing edges, plus registry access. |
| `runner` | `agent` (default): the node runs a harness agent. `script`: the node runs the scripts of its `scripts` key. A type with `runner: script` extends `script-check`. |
| `requires` | `accepted-work`: the router creates the node only if every own-worktree instance's latest run has a PASS from a checker or an `accept`. This is today's integration rule. |

### Templates

Templates are Handlebars, with no escaping and only a small part of the language:

- `{{name}}` and `{{a.b}}` insert a value.
- `{{#if name}}...{{else}}...{{/if}}` renders its content if the value is set.
- `{{#unless name}}...{{/unless}}` renders its content if the value is not set.
- `{{#each name}}...{{/each}}` renders once per item of a list. `{{@root.name}}` reads a top-level value.

Blocks are what the current prompts need: the remote block only when a
repo has a remote, the tracker-ticket line, and the per-repo commit list of
the integration brief. The rules on fields above apply to every template.

### Built-in types and personas

The current nodes become `NODE.md` files under `router-prototype/node-types/`.
Their prompts move out of `server.js` unchanged, and a test proves the
rendered text is equal.

| Type | session | workspace | outcome | coordinator |
|---|---|---|---|---|
| `planner` | resume | coordinator | none | yes |
| `implementor` | resume | own-worktree | none | no |
| `validator` | fresh | source | verdict | no |
| `integration-validator` | fresh | integration | verdict | no (`requires: accepted-work`) |

Personas are node types:
- `backend-implementor` and `frontend-implementor` extend `implementor`.
- `backend-validator` and `frontend-validator` extend `validator`.
- The frontend types add the browser, port and docker tools section.

The planner picks a persona by picking which node to start. The `default`
pipeline reproduces today's behaviour:

```yaml
name: default
start: planner
nodes:
  planner:       { type: planner }
  backend-impl:  { type: backend-implementor }
  frontend-impl: { type: frontend-implementor }
  backend-val:   { type: backend-validator }
  frontend-val:  { type: frontend-validator }
  integration:   { type: integration-validator }
edges:
  - planner -> [backend-impl, frontend-impl]: start, feedback, accept
  - "[backend-impl, frontend-impl] -> planner: report"
  - planner -> [backend-val, frontend-val]: start
  - "[backend-val, frontend-val] -> planner: report"
  - planner -> integration: start
  - integration -> planner: report
```

The router checks that a validator's `source` is an instance of a node that
pairs with it. The pairing comes from an optional `checks:` list on the
validator node, for example `backend-val: { type: backend-validator, checks: [backend-impl] }`.

**Change from today.** The router no longer reads acceptance criteria from
the planner's reply and starts the validator itself. The planner now calls
`start` on the validator with `criteria` and `source`, and calls `accept`
where it used to reply `SKIP VALIDATION`. This is one explicit API call
instead of text parsing, and the call is checked like every other call.

### Where plugins live

The router reads these folders, highest priority first. A plugin may not
reuse a built-in name; it uses `extends` to build on one instead.

1. `<LINES_DIR>/plugins/`: the managed layer. The UI writes pipelines here,
   and migrated presets land here.
2. `~/.duck/`: user plugins.
3. `router-prototype/`: built-in. Read-only.

Each layer can have three folders: `node-types/`, `interactions/` and
`pipelines/`.

The router reads only the files `**/.duck/pipeline.yaml` of the repositories
of a line, as fragments. It reads no other file of a `.duck/` folder. See
"Repository fragments" below.

## Validation rules for a pipeline

The router rejects a pipeline that breaks any rule. The error names the rule
and the offending node, edge or field.

1. Exactly one start node. It receives the user's prompts.
2. Every node is reachable from the start node through `create` interactions.
3. The `create` edges form no cycle. Loops happen between instances
   (feedback, a fresh A2), never in the graph. This matches ADR-0005.
4. Every node except the start node has a `complete`-triggered interaction.
   Following those interactions from any node ends at the start node, so no
   result can get lost.
5. In v1, only the start node may use `request`-triggered interactions.
   Other coordinators come later and need per-instance caller tokens.
6. A `deliver` needs a target type with `session: resume`.
7. Every node type, interaction and template must load: every caller
   placeholder declared, optional fields only inside their own sections,
   `complete` templates using only router variables.
8. Unknown node types, unknown interactions, unknown nodes and duplicate
   edges are errors.
9. A `checks` node has a `source` type. The nodes it checks have an
   `own-worktree` type (R9).
10. A `complete`-triggered `create` needs a target with workspace `source` or
    `integration` (R10).
11. R11: a node of a type with `runner: script` has `scripts` and `checks`,
    sets no agent key, and its type chain starts at `script-check`. Any other
    node sets no script key.
12. R12: a node with `after` has `checks`. Each listed node is known, checks a
    shared target and is not the node itself.
13. R13: the ordering relations form no loop. An `arrive` edge is an ordering
    relation.
    R14 (handoff shape), R15 (rework shape and `maxRounds`), R16 (wait shape)
    and R18 (stage shape) check the choreographed pipelines. R4 accepts a
    `fallback: true` interaction to the start node as a path. The new node type
    `wait` (`runner: wait`, `workspace: none`, field type `instances`) and the
    node key `maxRounds` (1 to 20, default 3 applied by the runtime) belong to
    the same feature. `maxRounds` is the number of automatic reworks. With
    `maxRounds: 3` the router sends 3 reworks. The 4th FAIL gives REWORK LIMIT
    REACHED to the planner.
14. R17: the type chain of the start node starts at `planner`, and no other
    node has a type whose root is `planner`. Only the planner is mandatory:
    implementors, checkers and the integration node are optional.
15. R19: a node whose type has `runner: fragment` (a slot node) has a
    non-empty `checks`. Each checked node has an `own-worktree` type. It sets
    only `type`, `checks`, `harness`, `model`, `effort`, `maxContext` and
    `timeLimit`.
16. R20: a port (`<id>.pass` or `<id>.fail`) is allowed only on a slot node.
    A port edge uses only `complete`-triggered interactions. A plain edge and
    a port edge cannot carry the same interaction to the same target.
17. R21: a normal pipeline does not use the node id `parent`, the type
    `fragment-parent` or an edge to or from `parent`. Only a repository
    fragment uses them.

## Repository fragments

A project repository can add pipeline work through `.duck/pipeline.yaml`
files. A fragment has `entry` nodes and a pseudo node `parent`, and runs
when a change set touches its folder. A slot node (`repo-fragment`) in the
pipeline of the line runs the fragments. The slot has the ports `.pass` and
`.fail`. The router detects the fragments one time for each repository and
keeps a frozen snapshot.

Short rules, as the code does them:

- A slot gate closes the line integration of an implementor in the `checks`
  of the slot when a fragment applies and the slot has no PASS on the latest
  run. `accept` and other validators do not bypass it. The reasons are
  `fragment-check-missing`, `fragment-check-running` and `fragment-check-fail`.
  The `accept` answer has a warning that names the slot.
- A fragment implementor enters the integration when its run is not
  superseded, validated the latest run of its source, and has PASS. The router
  skips it with no blocker when its run is superseded or stale (its run
  validated an older run of the source, for example before a rework). The
  blocker `fragment-member-not-passed` stays for a run on the latest source
  run that has no PASS, or a missing run chain. The slot gate protects the
  source. A member merges after its source. The integration node of a fragment has the branch
  `integration/fragint-<8 run id>-<8 id>`.
- An expanded node uses the `defaults` prompt of its own fragment in place of
  the line `defaults` prompt.
- A member name is `<source>-<fragment>-<node>`. The router adds `-2`, `-3`
  when the name or its branch is used.
- A slot checks only the change set of the line implementors in its `checks`.
  It does not apply again to the change set of a member. The checkers of the
  fragment must review the work of the member.

This document does not repeat the details. The file format, the rules F0 to
F9, the runtime, the fragment planner, the integration gate and the API are in
`README.md`, section "Repository fragments".

## How pipelines are drawn

The router computes `relations`, `columns` and `rows` from the declared
relations only. Node ids, type names, phases and roles carry no meaning.
The relation kinds are `interaction` (an edge), `checks`, `after`,
`accepted-work` (a type with `requires: accepted-work`) and `required`
(`required: true`). The README section "How pipelines are drawn" has the full
table.

### Choreographed pipelines in the graph

The graph code reads the `interactions` list of each relation and the runner
of each node. It reads no node id or type name.

- A node with `runner: wait` has the badge "wait" (`node-badge-wait`) and the
  box class `wait`.
- An interaction relation with `handoff` gets `edge-handoff`: a solid line in
  the accent color. One with `rework` gets `edge-rework`: a dashed back edge with
  the label "rework (FAIL)". One with `arrive` gets `edge-arrive`: a solid line
  with the label "arrive (PASS)". The label changes only when the edge has this
  one interaction. The text list of relations does not change.
- A fan-out draws one edge for each handoff target. The targets share one
  column, because the column rule gives them the same longest path.
- Relations with the same two end nodes share one path. Each next label moves
  down 13 px.
- `planner-only` (one node, no edge) and `implement-only` (two nodes) draw
  with one settings row for each node.
- The "Change the pipeline" section shows the text of a non-empty `removeFirst`
  answer in its alert box and blocks Apply.

## Order when after is not defined

A pipeline without `after` has no gate. The order comes from these sources:

1. The columns come from the `create` edges, the `checks` lists, the
   `requires: accepted-work` of a type and the `required` nodes. The start
   node is in column 0. Any other node is in the column of the longest path
   to it.
2. The rows come from the order of the `edges` list. Inside a column, a node
   gets its row from the first edge that has it as a target.

For `default` this gives: planner in column 0, the implementors in column 1,
the validators in column 2 and the integration node in column 3. The
implementors and the validators have the rows 0 and 1 in the order of the
edges. The `minimal` pipeline has one node in each column.

An existing stored graph or managed pipeline needs no change. A missing key
has its default (see "Pipeline file").

## How a node's prompt is built

Each instance gets these parts, in this order:

1. **Router rules.** These are fixed and plugins cannot remove them:
   container and process hygiene, report format, and that notices are
   untrusted.
2. **Type prompt.** The `NODE.md` bodies, `extends` parents first.
3. **Prompt extensions.** `defaults.prompt`, then the node's `prompt`, from
   the pipeline file.
4. **Protocol section.** Generated from the edges and the interaction
   definitions:
   - For a coordinator: what it may do with each node, the exact call, and
     the fields of the call.
   - For other nodes: where its report goes.

On harnesses with a trusted system-prompt channel (claude, codex, pi), this
text goes through that channel. On vibe, which has none, it goes first in the
first turn, and again when a session is reseeded after compaction.

## Router API

- `POST /api/protocol/lines/:id/interactions/:name {to, ...fields}` is the
  one call for every request-triggered interaction. For `chosen` targets,
  `instance` replaces `to`.
- `GET /api/protocol/lines/:id/interactions` shows what the caller may do,
  with the field lists.
- The router performs `complete`-triggered interactions itself.
- The existing `/workers`, `/continue` and `/integration` routes stay as
  aliases for the `default` pipeline.

## Lines

A line names a pipeline when it is created (default: `default`). The router
validates it, resolves every type and interaction, and stores the resolved
definition in `line.json` as `graph`. Editing a file later does not change a
running line. A running line can change its node run settings. Its graph can be
replaced by another pipeline of the catalog (`POST /api/lines/:id/graph`) under
these rules: no instance and no planner run is active; every worker node that
the new graph lacks (same id and same phase) is remapped to a node of the same
phase; the line gets its own copy of the new definition; a started line gets one
planner notice with the new protocol section. Existing workers keep their prompts.

## Migration from the current configuration

Phases map to node types. Every mapping below uses this table:

| Phase (today) | Node types it maps to | Env prefix |
|---|---|---|
| `planner` | `planner` | `PLANNER_` |
| `implementor` | `implementor` and every type that extends it | `IMPLEMENTOR_` |
| `validator` | `validator` and every type that extends it | `VALIDATOR_` |
| `integration` | `integration-validator` and its children | `INTEGRATION_` |

- **Environment variables.** `PLANNER_HARNESS`, `IMPLEMENTOR_MODEL` and the
  other prefixed variables keep working. Each is the default for every node
  whose type maps to that phase. Node settings in the pipeline file win over
  them.
- **Lines.** A `line.json` without `graph` loads with the `default`
  pipeline:
  - Its `pipeline` overrides become run settings on the nodes of the mapped
    types.
  - Each worker gets a `node`:
    - An implementor maps to `backend-impl` or `frontend-impl`, by persona.
    - A validator maps to `backend-val` or `frontend-val`, by persona.
    - An integration validator maps to `integration`.
  - A `SKIP VALIDATION` already recorded becomes an `accept` record.

  The router writes the migrated form on the next save.
- **Presets.** On the first start, each entry in `pipeline-presets.json`
  becomes `<LINES_DIR>/plugins/pipelines/<preset-name>.yaml`. The file is the
  `default` pipeline with the preset's settings on the mapped nodes. The
  router renames the old file to `pipeline-presets.json.migrated`. A preset
  name that is not a safe file name is changed, and the boot log shows the
  new name.
- **In-flight criteria.** A planner request that already waits for
  acceptance criteria is converted when the line loads: it becomes a report
  request, or a plain notice that tells the planner to check the instance and
  call `start` on a validator node or `accept`. The router no longer reads
  criteria from a reply (removed in D9).
- **API.** The per-phase `pipeline` request shape was removed in D9:
  `POST /api/lines` and `PUT /api/lines/:id/pipeline` answer 400 and ask for
  `nodeSettings`. The old routes `/workers`, `/continue` and `/integration`
  stay as deprecated aliases for interactions. `/workers` with `persona`
  starts the matching implementor node.
- **UI.** The phase rows and the presets bar are replaced (see below). A
  bookmark or script that uses the preset API gets 404: the preset routes were
  removed in D9.

## UI

- **Create panel.**
  - A pipeline picker lists the pipelines from every layer, with name,
    description and layer.
  - Under the picker, a settings form shows one row for each node of the
    chosen pipeline: harness, auth mode, model, effort and max context, as
    today's phase rows have.
  - "Save as pipeline" writes the chosen pipeline, with the form's settings,
    to the managed layer under a new name. It replaces "Save as preset".
- **Pipeline tab of a line.**
  - The graph view: nodes, with arrows labelled by interaction names.
  - The effective settings per node, and the settings form for this line.
    The graph structure is changed in the "Change the pipeline" section
    between the graph and the form: pick a pipeline, "Check" (dry run),
    map each node that no longer exists to a node of the new pipeline (one
    row per node, with the workers it holds; a single candidate is
    preselected), see the settings that will be dropped, then "Apply". The
    section shows the blocked cases (running instances, busy planner) and
    the router's errors, and the graph, the settings rows and the effective
    settings follow the answer.
- **Pipelines page** (`/pipelines`).
  - Lists every pipeline, node type and interaction, by layer.
  - Built-in and user files are read-only and have a "Duplicate to edit"
    button.
  - Managed files open in an editor: YAML text on one side, the live graph
    preview and the validation errors on the other.
  - Saving runs the same validation as line creation. A file with errors
    cannot be saved.
  - A pipeline that a line uses can still be edited, because the line keeps
    its own resolved copy.

## Delivery plan

1. **Formats.** The loaders for node types, interactions and pipelines, the
   template engine, field derivation, and the pipeline validation rules. All
   of it is pure and tested. The built-in files are extracted, and a test
   proves the rendered prompts equal today's briefs.
2. **Graph-driven router.** Nodes replace phases, `line.json` stores the
   resolved definition, and the `default` pipeline reproduces today's flow.
   The full suite stays green.
3. **Strict interactions.** The generic interaction endpoint with field
   checking and the error format, the introspection route, the generated
   protocol section, and `accept`.
4. **Plugins, migration and UI.** Plugin layers, the preset migration, the
   pipelines API, the create panel, the pipeline tab, the pipelines page,
   and an end-to-end plugin example.

The task list for these steps is in `pipeline-graph-tasks.md`.

## Decisions

- **Format: YAML.** Pipeline files and frontmatter use YAML, parsed with the
  `yaml` npm package, the router's first dependency.
- **Coordinators: the start node only in v1** (rule 5).
- **Rejections go to the coordinator.** Edges carry no outcome conditions.
- **Personas are node types** that extend the base types.
- **Interactions are files** built on fixed effects, triggers and targets.
  Edges name interactions and have no grammar of their own.
- **Strict calls.** The required fields are derived from every template the
  call fills. Every caller placeholder must be declared. A call that is
  missing, invalid or carries extra fields gets one 400 that lists every
  problem.
- **Prompt extensions in the pipeline file.** `defaults.prompt` and a node's
  `prompt` (inline or `{file}`) extend system prompts with no extra plugin
  file. They follow the same field rules.

## Chain cards on the line dashboard

The line graph puts a wait worker in the lane of its first member. It has its
own column after the validators and stands in the row of its members. Under
the graph, the chain panel shows one card for each wait worker and for each
chain head with a rework count or a stage:

- The wait card shows the status, the outcome and a chip for each member
  (`wait-member-waiting`, `wait-member-arrived`, `wait-member-stale`).
- The head card shows `rework round <n> / <max>` and a chip for each stage
  member (`stage-chip-queued`, `-running`, `-pass`, `-fail`, `-outcome`).
- A line on the default pipeline has none of these and looks as before.
- The cards wrap in the panel width. There is no sideways page scroll at 320 px.
