# router-prototype

A minimal software factory: a single-page web UI plus a Node router server, where
each "production line" is a headless Vibe CLI process. The router queues prompts
per line (strictly serial), keeps each line's Vibe session alive via session
resume so full conversation context is preserved across prompts, and streams
every Vibe output entry to the browser over SSE in real time.

## Run

```
node server.js
```

Then open http://localhost:7788. The dashboard uses one tagged SSE stream at
`GET /api/events` per browser tab; the legacy per-line stream endpoint remains
available for compatibility. Configuration via env: `PORT` (default 7788),
`ROUTER_HOST` (the address the router listens on; default `127.0.0.1`; any
other value lets other computers send commands to the router, which has no
authentication), `ROUTER_ALLOWED_HOSTS` (comma-separated extra host names
accepted in the `Host` header; default empty; use only together with
`ROUTER_HOST`), `LINES_DIR` (default `./lines`), `IMPLEMENTOR_MODEL` (default `glm-5-3-flash`,
the fast model) and `VALIDATOR_MODEL` (default `glm-5-3`, the full-effort
model). Git commands run non-interactively (`GIT_TERMINAL_PROMPT=0` and
`GCM_INTERACTIVE=Never`, inherited by workers). Configure repository credentials
before starting the router; missing credentials fail the operation instead of
prompting for a login in the server terminal.
For a browser-facing HTTPS/HTTP/2 endpoint, start the router with
`HTTPS_PORT=7789 TLS_KEY=/path/to/key.pem TLS_CERT=/path/to/cert.pem`; trust
the certificate's local CA and open `https://localhost:7789`. Node serves this
TLS listener directly while worker and CLI traffic stays on HTTP port 7788. The
router pins each vibe session to its role's model via
`VIBE_ACTIVE_MODEL` in the spawn environment; planner runs inherit the ambient
config. Requires Node >= 18 and the `vibe` CLI on PATH.

## Code mode

With code mode, the planner makes its protocol calls by running a short
TypeScript script on the router instead of one `curl` per call. The script
runs in [tsbox-node](https://github.com/bbaga/tsbox-node), a sandbox where
the only reachable functions are the calls the planner's node may make, as
typed functions such as `api.start_backend_impl({ task, repo })`. Each
function goes through the same checks as `POST .../interactions/<name>`.
The planner prompt then lists the TypeScript declarations and one command to
run a script; several calls can go in one script.

Code mode is on when the optional `@bbaga/tsbox` package is installed (a
normal `npm ci` installs it when you can read the repository) and the engine
is configured:

```
TSBOX_ENGINE_PATH=/path/to/tsbox-engine.wasm TSBOX_ENGINE_SHA256=<sha256> node server.js
```

Build the engine with `make engine` in tsbox-node and print its hash with
`make engine-hash`. Set `ROUTER_CODE_MODE=0` to keep the `curl` calls anyway.
Without code mode the prompts are unchanged.

The routes, under `/api/protocol/lines/:id/code` for the line planner and
`/api/protocol/lines/:id/instances/:iid/code` for a fragment planner:
`GET api.d.ts`, `POST execute` (`{"code", "input"?}`), `POST scripts`
(`{"code"}`), `POST scripts/:scriptId/run` (`{"input"?}`) and `GET stats`.
A script's failures come back in the `error` field of a 200 answer.

## Markdown browser fixture

Start the local fixture for browser checks:

```
node test/fixtures/markdown-browser.js
```

Set `PORT` for a specific port. The command prints the fixture URL. Stop it
with Ctrl-C. Tests can call `startMarkdownFixture({ port })` and await `close()`.

## Tests and static validation

Run these commands from the repository root:

```
node --test router-prototype/test/*.test.js
node router-prototype/scripts/validate-build.js
```

The first command runs the complete unit test suite. The second parses the
production server and browser JavaScript, the inline scripts in `web/index.html`,
and checks required and referenced local web assets. It does not execute scripts
or start the router. This plain-JavaScript application has no transpilation or
bundling build; static validation is not a compile or integration test.

Evidence validation requires `ffmpeg` on `PATH` or `EVIDENCE_FFMPEG`; it uses
fixed arguments, one decoded frame, a timeout, and bounded output. Tests generate real media in temporary folders and fail when `ffmpeg` is missing.

## Dashboard browser fixture

A tester can serve the real dashboard page and the real server code on
`127.0.0.1` with a fake planner child and a fake clock. No real planner or
provider runs. Start it from `router-prototype/`:

```
PORT=0 node test/fixtures/dashboard-browser.js
```

`PORT` is optional; the default `0` selects a free port. The fixture prints
the URL and stops on SIGINT or SIGTERM. It seeds one idle line.

## Dashboard browser check

This check opens the dashboard fixture in a real headless Chrome and reports JSON:

```
node test/fixtures/dashboard-browser-check.js
```

Exit codes: `0` pass, `1` fail, `3` no browser (`BROWSER_UNAVAILABLE`; not a pass).
The `CHROME_BIN` variable sets the browser path. The default is Google Chrome on macOS.

## Planner and worker text handoff

The router uses one text contract for a completed message: normalized entries
use `text`; older entries can use a string or an array of `{ type: "text", text }`
blocks in `content`. It accepts text from assistant messages only. It excludes
thinking, tool calls, tool results, malformed blocks, and other roles. Vibe and
Pi preserve the source role and never default an unknown or missing role to
assistant. Codex `agent_message` and Claude `assistant` events imply assistant
only when the schema omits role; an explicit contradictory role is rejected.
Pi finalization flushes only text from `assistantMessageEvent`, and a completed
non-assistant message clears any pending partial text.

Each planner or worker process has a separate output capture. It collects every
assistant text entry from that process run. The UI transcript can keep its
500-entry limit without cutting the criteria or report sent to another stage.
For Pi JSON mode, `message_end.message` is authoritative. The adapter replaces
streaming deltas with the completed message and does not append them twice. A
`text_end` block replaces its partial deltas. If Pi closes before a completed
message, the adapter flushes the buffered block text.
The JSONL decoder handles split records, LF or CRLF framing, and a final record
without LF. It does not split on Unicode line separators.

The planner gives the criteria for validation in an explicit `start` call of a
validator node, with `criteria` and `source` (see "Validation loop"). It
accepts work without a check with the `accept` interaction. The router does not
read criteria from the planner's reply, and the text `SKIP VALIDATION` has no
meaning any more. Each implementor report enters the planner queue as a plain
request that carries the `flow: "interactions"` marker. A validator that the
planner starts records which implementor run it checks (the `validationSource`
of the validator: worker ID, invocation ID, run generation, and the immutable
report body), and the integration rule uses that record. Worker
completion sets status and verdict before
saving state or sending the status event. A verdict requires the final non-empty
report line to be exactly `VERDICT: PASS` or `VERDICT: FAIL`; a missing or
incomplete verdict stays unset and produces a diagnostic. Report bodies are
sent in full, without adding punctuation to the report text.

## Graph lanes

The graph places each standard validator in the lane of the implementor it validates. The first validator shares the implementor row, and later validators use rows below it. Each implementor lane has at least one row. Unmatched validators use an ordered fallback section. Integration validators sit in the right-hand column in time order: each one is placed right after the lane of the last implementor it merged, and implementors created later start below it (several integrations after the same lane stack in creation order). The merged implementors come from the integration manifest the router writes (`merged` in the dashboard state); an old integration without a manifest is inferred from the order of the validators and integrations (it merged the implementors validated before it). An integration that cannot be placed stays in a final section at the bottom. Eligible Preview nodes sit on their integration row. The failed-validator filter runs before row sizing, so hidden validators do not leave empty rows. Graph selection keeps the fixed viewport position.

## Pipelines, node types and interactions

The shape of a line is data, not code. Three kinds of file describe it. Each
is a folder or file of plain text, with no code.

| Kind | File | Defines | Example |
|---|---|---|---|
| Pipeline | `pipelines/<name>.yaml` | The nodes of a line, the start node, and which interactions each node may use toward which other node. | `minimal` |
| Node type | `node-types/<name>/NODE.md` | A role: the prompt, the session and workspace behavior, the caller fields. | `validator` |
| Interaction | `interactions/<name>/INTERACTION.md` | One kind of message: what it does, who triggers it, the fields it needs, the text it delivers. | `feedback` |

A **plugin** is a set of such files in the managed or user layer (see "Plugin
layers"). It can also hold `harnesses/` (see "Harness plugins"). The built-in
files live in `router-prototype/`. The layout of a plugin folder:

```
~/.duck/                      (user layer)
├── pipelines/review-gate.yaml
├── node-types/security-reviewer/NODE.md
├── interactions/nudge/INTERACTION.md
└── harnesses/my-cli/index.js
```

Add your own: see "Write a node type" and "Write an interaction". The design is
in `docs/pipeline-graph-design.md`.

### Concepts

| Term | Meaning |
|---|---|
| Node type | A reusable role: prompt plus runtime behavior. Example: `validator`. |
| Node | One use of a type in a pipeline, with its own id and run settings. Example: `backend-val`. |
| Instance | One running agent of a node (a worker). A node can have many. |
| Interaction | A kind of communication: `start`, `feedback`, `accept`, `report`. |
| Edge | Permission for one node to use one or more interactions toward another node. |

A line stores the resolved pipeline in `line.json` as `graph` when it is
created (`POST /api/lines {pipelineName}`, default `default`; an unknown name is
400 and lists the known names). Editing a file later does not change a running
line. A line saved before this feature gets the `default` graph when it loads
(see "Old data on load" below).

### Only the planner is mandatory

A pipeline needs the start node and nothing else. The start node has a type that
extends `planner`, and no other node has one (rule R17). Implementors, checkers
and the integration node are optional. The planner prompt, the report texts and
the planner turn wrapper follow what the pipeline has (`pipeline.has.*`, see
"Router variables"). Two built-in pipelines show this:

- `planner-only`: one planner node, no edges. The planner writes `plan.md`,
  commits it and reports the plan to the user.
- `implement-only`: a planner and one implementor `impl`. There is no checker and
  no integration node. The planner reads each IMPLEMENTOR REPORT and calls
  `accept` or `feedback`. When it accepts all work, it reports the accepted
  branches and commits to the user. It does not merge them.

The `default` and `minimal` prompts and report texts are byte-equal to the texts
before this change.

### What changed for existing pipelines

Nothing to do. The keys `after`, `scripts`, `failFast`, `required` and
`checkout` and the type key `runner` are optional. A missing key has its
default: `runner: agent`, `after: []`, `required: false`, `checkout: worktree`.
The built-in pipelines `default` and `minimal` keep their behaviour and use none
of these keys; the example `example-choreographed` uses one repository-independent
script node. Managed pipelines and the graphs stored in `line.json` load as
they are, and the layout rules in "How pipelines are drawn" draw them.

### Pipeline file

A pipeline is a YAML file `<name>.yaml` in a `pipelines/` folder. This is the
built-in `pipelines/minimal.yaml`:

```yaml
name: minimal
description: One planner, one implementor, one validator and an integration validator.
start: planner

nodes:
  planner:     { type: planner }
  impl:        { type: backend-implementor }
  val:         { type: backend-validator, checks: [impl] }
  integration: { type: integration-validator }

edges:
  - planner -> impl: start, feedback, accept
  - impl -> planner: report
  - planner -> val: start
  - val -> planner: report
  - planner -> integration: start
  - integration -> planner: report
```

Top-level keys: `name` (required), `description`, `start` (required),
`defaults` (only `prompt`), `nodes`, `edges`. A node has `type` (required), the
run settings `harness`, `model`, `effort`, `timeLimit`, `maxContext`, plus
`prompt`, `fields` and `checks`. Any other key is an error.

- An edge is `<from> -> <to>: <interaction>[, <interaction>...]`. Either side
  can be a list: `"[a, b] -> c: report"`. An edge that starts with `[` must be
  quoted, because YAML would read it as a list. The names after the colon are
  interaction names; their meaning is in the interaction files. Two edges for
  the same `from` and `to` are an error.
- The `from` side of an edge can be `<id>.pass` or `<id>.fail`: a port edge of
  a node whose type has `runner: fragment`. The edge carries its interactions
  only when the node ends with that verdict. Two edges with the same `from`
  and `to` but different ports are allowed. The `to` side has no port.
- `checks: [impl]` on a node whose type has `workspace: source` names the
  implementor nodes it checks. The `source` of a `start` call must be an
  instance of one of them.
- A pipeline name is 1 to 60 characters of `a-z`, `0-9` and `-`, and starts
  with a letter or digit (`^[a-z0-9][a-z0-9-]{0,59}$`).

### Repository fragments

A how-to guide with example files is in [docs/repository-fragments.md](docs/repository-fragments.md).

A repository can hold pipeline fragments: files named `.duck/pipeline.yaml`, at
the root or in any folder. The folder of the `.duck` folder is the scope of the
fragment. The router reads only these files from a repository. A fragment adds
work to a line: it runs when a change set touches its scope.

#### File format

A fragment file is a pipeline file with `entry` instead of `start`.

| Key | Meaning |
|---|---|
| `name` | Required. 1 to 40 characters of `a-z`, `0-9` and `-` (`^[a-z0-9][a-z0-9-]{0,39}$`). It is unique in a repository. |
| `description` | Optional text. |
| `defaults` | Optional. Only `prompt` is allowed. The router checks it (R7). An expanded node uses it in place of the line `defaults` prompt (see "Defaults prompt"). |
| `entry` | Required. A non-empty list of node ids. The run starts these nodes. |
| `nodes` | Required. 1 to 30 nodes. An id has at most 20 characters. |
| `edges` | Optional. Same format as in a pipeline file. |

A node has the keys of a pipeline node (`type`, `harness`, `model`, `effort`,
`timeLimit`, `maxContext`, `prompt`, `fields`, `checks`, `maxRounds`,
`scripts`, `required`, ...). It has one more key:

- `inputs` is a mapping of caller fields. The router uses them when it starts
  the node. Each value is a string of at most 8000 characters. An entry node
  needs a value for each required field of its type, as the planner call
  would. `source`, `repo`, `name`, `base` and `members` are set by the router.
  They are not allowed in `inputs`.

Two things are special:

- `parent` is a pseudo node. It is the boundary of the fragment. Do not define
  it in `nodes`. `x -> parent: report` sends the result of `x` out of the
  fragment. `from` cannot be `parent`.
- `checks: [parent]` on a checker node means: the checker checks the change
  set that came in (the source of the run). The checker then needs no
  implementor in the fragment.

A script `cwd` is relative to the scope of the fragment. The router makes it a
path from the repository root. A script without `cwd` runs in the scope.

Example 1: an implementor, a checker and a script check.

```yaml
name: web-api
description: Docs update and checks for the web app.
entry: [docs, lint]
nodes:
  docs: { type: backend-implementor, model: sonnet, inputs: { task: "Update apps/web/docs/api.md for each changed HTTP route. Commit the change." } }
  docs-check: { type: backend-validator, checks: [docs], maxRounds: 2, inputs: { criteria: "Check that apps/web/docs/api.md lists every route." } }
  lint: { type: script-check, checks: [parent], required: true, scripts: [ { name: eslint, run: npx eslint ., cwd: . } ] }
edges:
  - docs -> docs-check: handoff
  - docs-check -> docs: rework
  - docs-check -> parent: report
  - docs -> parent: report
  - lint -> parent: report
```

Example 2: a fragment with a fragment planner.

```yaml
name: web-coordinated
entry: [lead]
nodes:
  lead: { type: planner, inputs: { task: "Plan the docs work for the change set. Conclude with PASS when the docs are complete." } }
  impl: { type: frontend-implementor }
  val:  { type: frontend-validator, checks: [impl] }
edges:
  - lead -> impl: start, feedback, accept
  - impl -> lead: report
  - lead -> val: start
  - val -> lead: report
  - lead -> parent: conclude
```

#### Rules F0 to F9

The router checks each file. A file that breaks a rule is a problem (`rule`,
`file`, `message`) in the snapshot. The router ignores the file. The other
files still work.

| Rule | Meaning |
|---|---|
| F0 | Detection cannot list the files of the commit, or there are more than 50 fragment files (the router reads the first 50). `file` can be empty. |
| F1 | The file is text of at most 65536 bytes, is valid YAML and is a mapping. Only the keys `name`, `description`, `defaults`, `entry`, `nodes` and `edges` are allowed. `description` is a string. A file that git cannot read is also F1. |
| F2 | `name` is required and valid. Two files with the same name in one repository: the first file (in path order) is used. The second file is a problem. |
| F3 | `nodes` is a mapping with 1 to 30 nodes. A node id matches the node id format, has at most 20 characters and is not `parent` or `parent-source`. |
| F4 | The node keys and the `defaults` parse (same as a pipeline file). A prompt file is a relative path without `..`, read from the folder of the fragment file. |
| F5 | `inputs` is a mapping. Each name is a caller field of the node type, and is not set by the router. Each value is a string of at most 8000 characters. An entry node has all its required fields. |
| F6 | `entry` is a non-empty list of nodes of the fragment. An entry node does not have `runner: wait`. A fragment with a planner node has `entry: [<planner>]` and no other entry. |
| F7 | The edges parse. `parent` is never the source of an edge. `conclude` is only on an edge from the planner to `parent`. An edge to `parent` uses only interactions with `effect: deliver` and `target: starter` (for example `report`, `conclude`). |
| F8 | A fragment with a planner has exactly one edge `<planner> -> parent: conclude`. |
| F9 | A script `cwd` is a relative path without a `..` segment. |

After F1 to F9 pass, the router checks the rules R1 to R21 for the fragment. It
checks it as a pipeline in which `parent` is the start node. Such an error keeps
its R rule. A message that names the source says `parent (the source)`. R21
does not apply to a fragment.

A fragment can have `runner: fragment` nodes (a nested slot). The expansion
stops at depth 3 and never expands a fragment inside itself.

#### Rules R19, R20 and R21

- R19: a slot node needs a non-empty `checks`. Each checked node has a type with
  `workspace: own-worktree`. It sets only `type`, `checks`, `harness`,
  `model`, `effort`, `maxContext` and `timeLimit`.
- R20: a port is only allowed on a slot node, and is `pass` or `fail`. A port
  edge uses only `complete`-triggered interactions. A plain edge and a port
  edge cannot carry the same interaction to the same target.
- R21: a normal pipeline does not use `parent`. The node id `parent`, the
  internal type `fragment-parent` and an edge to or from `parent` are
  errors. Only a fragment file uses them.

#### The slot node

A line pipeline uses fragments through a slot node. Its type is `repo-fragment`
(`runner: fragment`, `workspace: source`, `outcome: verdict`). No agent runs.

```yaml
nodes:
  fragments: { type: repo-fragment, checks: [backend-impl], model: sonnet }
edges:
  - backend-impl -> fragments: handoff
  - fragments.pass -> planner: report
  - fragments.fail -> planner: report
  - fragments.fail -> backend-impl: rework
```

- The slot checks the nodes in `checks`. When a change set of one of them
  gets a handoff, a run of the slot starts.
- `fragments.pass` and `fragments.fail` are ports. A port edge carries its
  interactions only when the run ends with that verdict. `pass` matches the
  outcome `pass`. `fail` matches every other outcome. A plain edge carries
  its interactions for every outcome.
- The slot sets `harness`, `model`, `effort`, `maxContext` and `timeLimit`
  for its fragments (see "Settings inheritance"). The slot has no phase and
  no settings of its own. A slot does not count against the worker cap.
- A slot node can be inside a fragment (a nested slot). It runs the nested
  fragments of its own run.

#### Detection and snapshot

- The router detects the fragments one time for each repository of a line. It
  does this when the repository is registered, or at start for an old line
  that has no snapshot. It reads the files at `HEAD` of the clone.
- The result is a frozen snapshot: `line.repoFragments[<repo>]` in `line.json`
  (`commit`, `detectedAt`, `fragments`, `problems`). The router never detects
  again for a repository that has a snapshot. An invalid file is a problem
  (`rule`, `file`, `message`), not an error. If detection fails, the snapshot
  has no commit and one problem with rule `F0`.
- The fragments are expanded into the graph of the line below each
  `repo-fragment` slot node. The planner prompt lists the fragments.
- An expanded node has the id `<slot>--<repo>--<fragment>--<node>` (a long id
  becomes `<slot>--f<hash>--<node>`). Its `fragment` key holds the scope, the
  slot, the repository, the name, the original id, the depth and `entry`.
  `graph.fragmentGroups` lists one group for each expanded fragment. The router
  builds the expansion again when the graph or the snapshot changes. A
  fragment whose ids are not valid or already used is skipped.
- A `checks: [parent]` becomes the `checks` of the slot.

#### Defaults prompt

- An expanded node uses the `defaults` prompt of its own fragment in place of
  the `defaults` prompt of the line.
- When the fragment has no `defaults` prompt, the node gets none. It never gets
  the one of the line.
- A nested fragment node uses the `defaults` of its own fragment.
- The caller fields of the fragment `defaults` prompt are required for the
  node (`"requiredBy": "fragment defaults"`). The caller fields of the line
  `defaults` prompt are not required.

#### Member names

A fragment member that works in its own worktree is named
`<source>-<fragment>-<node>`. When the name, or the branch that the name gives,
is already used in the line, the router adds `-2`, `-3` and so on. This
happens, for example, after a rework of the source starts a new run. The
fragment planner name follows the same rule. A member with no own worktree
(a checker) keeps the plain name.

#### Settings inheritance

The settings `harness`, `model`, `effort`, `maxContext` and `timeLimit` of a
fragment node come from the first layer that sets the key:

1. The Line tab settings of the node (`line.nodeSettings`).
2. The keys of the fragment node.
3. The settings of the slot: the Line tab entry of the slot, then the keys of
   the slot node. For a nested slot, then the layers of the slot above.
4. The defaults (code, environment and phase defaults, as for any node).

- The harness and the model go together: a model id belongs to one harness. A
  model from a layer below the layer that sets the harness is ignored.
- The effective settings of a fragment node show the layer of each key that
  did not come from the Line tab: `fragment`, `parent` or `default`.
- A script node takes only `timeLimit` (default 1800 seconds). A slot takes
  `harness`, `model`, `effort`, `maxContext` and `timeLimit`, to give them to its
  fragments.

#### The runtime

- A run of a slot is a worker without a process: the run worker. It has
  `runner: fragment` and is created when the checked implementor reaches the
  slot. There is one run for each slot and source. A new run of the same slot
  and source supersedes the running one: the old run is `superseded`, its
  members stop, and it never completes.
- The run reads the snapshot of the repository of the source. A fragment is
  applicable when at least one file of the change set of the source starts with
  the scope of the fragment. The run starts the entry nodes of each applicable
  fragment. A change set with no applicable fragment gives a PASS at once.
- A run keeps one state for each fragment (`running`, `pass` or `fail`), its
  members, its results and a reason for a failure. A fragment that has no entry
  nodes fails.
- A member is a worker that the run (or the planner of the fragment) started.
  It has these fields: `fragmentRun` (the run id), `fragmentScope`,
  `fragmentEntry` (the entry node), `fragmentNode` (the node id in the file) and
  `startedBy`. The fields are saved and restored. A worker that a member
  creates gets the fields from the member.
- The entry nodes start by workspace:
  - `own-worktree` (an implementor): a new worker based on the head of the
    source. Its task starts with a text about the source, the head and the
    fragment. Its name is `<source>-<fragment>-<node>` (see "Member names").
  - `source` (a checker or a script check): a checker of the source, or of
    the member that the node checks. If no such member exists, the fragment
    fails. The checker gets the report of the source. Its result goes to the run.
  - `coordinator` (a planner): the fragment planner (see below).
  - `integration`: an integration worker of the run.
- When the worker cap is reached, the run keeps the member in `pendingMembers`.
  It starts them in order when a worker ends. A member of type `integration`
  does not wait for the cap.
- The starter of a member is the worker with its id in `startedBy`: the run
  worker, or the fragment planner. Every other worker has the line planner as
  its starter. The report, rework and wake texts of a member go to its starter.
  The line planner never gets the text of a member. If the starter does not
  exist, the line planner gets the text and the router logs a warning.
- A fragment without a planner ends when each entry has a final result. It
  passes when each final result has the outcome `done` or `pass`. A member that
  ends (`failed`, `timeout`, `stopped`) with no final result fails its
  fragment. A fragment with a planner ends with `conclude` only.
- The run ends when no fragment runs and no member waits. Its verdict is `pass`
  when every fragment passed, else `fail`. Then the run worker has the text
  `FRAGMENT REPORT - slot '<slot>' for '<source>' (head <sha>)`. It has one block for each fragment:
  the line `Fragment '<name>' (<file>, scope '<scope>'): PASS|FAIL`, one line for
  each member (node, name, status, verdict, rework rounds, branch and head),
  the last 4000 characters of each result, and `Reason:` for a failure. The
  last line is `VERDICT: PASS` or `VERDICT: FAIL`.
- The report goes through the normal path of a checker: the port filter, and
  the `report`, `rework`, `handoff` and `arrive` edges of the slot apply.
- A request to stop the run worker (`POST /api/protocol/workers/<id>/stop`)
  stops each member and the pending list. The starter of the run gets `FRAGMENT RUN STOPPED`.
- After a router restart, no member has a process. A running run goes on. A
  fragment with a member that has no final result fails with the reason "the
  router restarted while the member ran". A fragment with a planner resumes the
  planner instead. The run saves the pending members and restarts them.

#### The fragment planner

A fragment with a node of type `planner` (rule F6) has a fragment planner.

- It starts in its own folder `<workdir>/fragments/<run>/<node>`. The folder is
  a new git repository. The planner coordinates and does not change the code of
  the repository. The router deletes the folder when the planner worker is
  deleted. Only a folder in `<workdir>/fragments` is deleted.
- Its prompt is the preamble `FRAGMENT PLANNER. You coordinate one repository
  fragment. ...`, then the prompt of its node type. The task is the context
  (fragment, source, branch, head, changed files and the source report), then
  the `inputs.task` of the node. No plan approval applies to it. Its prompt has
  the calls of the edges of its fragment only. It has no list of repository
  fragments.
- It makes calls on its own path:
  `POST /api/protocol/lines/<line>/instances/<instance>/interactions/<name>`.
  The body is a JSON object `{ to?, ...fields }` like a call of the line
  planner. The `<instance>` is the id of the planner worker.
- Checks and answers of a call:

  | Answer | Cause |
  |---|---|
  | 404 | No such line, instance, interaction or node. |
  | 405 | The interaction is `complete`-triggered: the router performs it. |
  | 400 | The body is not a JSON object, or a field is missing or invalid. |
  | 403 | The caller is not a running fragment planner of the line. Or the node or instance is outside the fragment of the caller. Or the code is `NO_EDGE`: no edge of the fragment allows the call (the answer lists the allowed calls). |
  | 409 | `conclude` while a member still runs (the answer lists them). |
  | 201 | A `create` call started an instance. |
  | 202 | A `deliver` call was queued. |
  | 200 | An `accept` call, or `conclude`. |

- A `create` call uses the repository and the head of the source of the run as
  the default `repo` and `base`. The new worker becomes a member in the same
  step, so its end is known to the fragment.
- `conclude` has the fields `verdict` (`pass` or `fail`) and `summary`. It ends
  the fragment with that verdict. The `summary` is added to the report.
- The wake queue: a text for the planner (a report, a failure) cannot go in
  while the planner runs. The router keeps it in `pendingWakes` of the worker
  and sends all texts as one message at the end of the turn of the planner.
  The queue is saved and restored.
- If the planner ends without `conclude`, the fragment fails with the reason
  "the fragment planner ended <status> without conclude".
- After a router restart the planner gets one new turn in its session. The
  text is `ROUTER RESTARTED` with the list of the members that stopped and the
  queued texts. The planner can continue the members with feedback, start new
  members, or conclude. A planner without a session cannot go on: the fragment
  fails.

#### Integration

The line integration (`integrationSelection`) reads the fragment runs.

- The slot gate: for each slot S outside a fragment whose `checks` has the
  node of an implementor I, I needs a PASS of S on its latest run. The gate is
  open when no fragment applies to the changed files of I. If the router has no
  file list for I and the repository has fragments, the gate is closed
  (state `missing`). The router names the fragments that apply.
- `accept` and the PASS of other validators do not bypass the slot gate. The
  run of a slot is no acceptance and no validation. Only the gate reads it. A
  checker member never counts as acceptance of the work.
- A closed gate gives the blocker of I with the reason
  `fragment-check-missing`, `fragment-check-running` or `fragment-check-fail`.
  The router reports the first closed gate of I. Each text starts with
  `implementor '<name>' (<id>) `. Then:

  | Reason | Text |
  |---|---|
  | `fragment-check-missing` | `has no PASS from fragment node '<node>' on its latest run (fragments: <names>)` |
  | `fragment-check-running` | `has fragment node '<node>' still running on its latest run (fragments: <names>)` |
  | `fragment-check-fail` | `has no PASS from fragment node '<node>' on its latest run (fragments: <names>)` |

  The text of `fragment-check-fail` is the same as for `fragment-check-missing`.
  The blocker has the key `checkNode` with the slot node.
- The `accept` answer has a `warning` for each closed gate: `fragment node
  '<S>' has no PASS on the latest run (fragments: <names>); integration stays
  blocked`. The warnings are joined with `; `, also the warning about
  required script checks.
- A fragment implementor (a member) enters the line integration only when all
  of these are true. Its source is included. No run in its chain of runs is
  `superseded`. The top run validated the latest run of its source. The top
  run is `completed` with the verdict `pass`. The member is `completed`.
  - The router skips a member with no blocker when its run is superseded, when
    its source is not included, or when the member is stale. A member is stale
    when its top run validated an older run of its source. A completed run is
    never superseded, so the stale rule covers the work after a rework.
  - Else the member is blocked with the reason `fragment-member-not-passed`.
    This happens when the top run validated the latest run of the source and
    has no PASS (it runs, it has FAIL, or the member is not completed). It
    also happens when the chain of runs is missing.
    The text is `fragment implementor '<name>' (<id>) belongs to fragment run
    '<run name>' that has no PASS on the latest run of '<source name>'`. The
    router shows this text. The shorter text `belongs to a fragment run that
    has no PASS on the latest run of its source` is only the generic
    reason text.
  - The source stays protected. If the slot did not run on the latest run of
    the source, the slot gate blocks the source with `fragment-check-missing`.
  - Example: the source is reworked. Run 1 of the slot validated the old run of
    the source. Its member `<source>-<fragment>-<node>` is stale and the router
    skips it. Run 2 validates the new run and has PASS. Its member
    `<source>-<fragment>-<node>-2` enters the integration after the source.
  - A member merges after its source and after the included members that it
    builds on. The other workers keep their order.
- The integration node of a fragment is started with the run id. It selects the
  source of the run and the members of the run and its nested runs. It does not
  apply the line gates. A worker in this scope that runs or is not completed
  blocks it. Its branch is `integration/fragint-<first 8 characters of the run
  id>-<first 8 characters of the worker id>`.
- The planner prompt has this line in `## Gates`: `Before integration, node
  '<S>' must PASS on the latest run of every instance of <checks> whose change
  set touches a detected fragment.` `<checks>` is the `checks` list of the slot.
  The line is only for a slot node outside a fragment.

#### Limits

A slot checks only the change set of the line implementors in its `checks`.
The router does not apply slots again to the change set of a fragment member.
A member enters the integration when its own fragment run has PASS. The
checkers of its own fragment must review its work.

#### API

- `GET /api/protocol/lines/:id/fragments` answers `{ used, repos, groups }`.
  `used` is true when the pipeline has a slot node. `repos` is the snapshot
  of each repository. `groups` is `graph.fragmentGroups`.
- `GET /api/protocol/lines/:id/repos` lists the repositories. `POST` with
  `{ name?, url }` registers one (201 `{ name, path, fragments }`). Each repo
  item has `fragments` (`commit`, `fragments`, `problems`). The registration
  detects the fragments and builds the graph again.
- The dashboard state of a run worker has `fragments`: the state of each
  fragment, without the full text of its results.
- A call of the line planner to an interaction that names an expanded node,
  or an instance of one (in `to`, `instance` or `source`), answers 400:
  `node '<id>' is part of a repository fragment; use the slot node`.

### Node type: `NODE.md`

A node type is a folder with a `NODE.md`: YAML frontmatter, then the prompt
template. Like an agent skill it holds instructions and data only, no code.
This is the head of the built-in `node-types/backend-validator/NODE.md`:

```markdown
---
name: backend-validator
description: Validator with the backend and architecture persona.
extends: validator
---
Your validation persona: backend / architecture.
...

<!-- task -->
The implementor reported:
{{source.report}}

The planner gave these acceptance criteria:
{{criteria}}
```

The folder name must equal `name` (`^[a-z][a-z0-9-]{0,63}$`). Frontmatter keys:

| Key | Values |
|---|---|
| `description` | Text. Shown in the generated protocol text of the planner. |
| `extends` | The name of a parent type. The bodies are joined (parent first), the `fields` are merged, and the child overrides the other keys. A child cannot declare a field of its parent in a different way. A loop is an error. |
| `session` | `resume`: a long-lived session that can be compacted and can receive `feedback`. `fresh`: a new session on every run. |
| `workspace` | `coordinator`: the line workdir. `own-worktree`: a new worktree on one repository and branch. `source`: the worktree of the instance it checks. `integration`: one worktree per repository, built from the accepted commits. |
| `outcome` | `none`, or `verdict`: the router reads the final `VERDICT: PASS` or `VERDICT: FAIL` line. A run without it is reported as `missing`, never as a pass. |
| `coordinator` | `true`: the node gets the generated protocol text for its outgoing edges. Default `false`. |
| `requires` | A list. The only value is `accepted-work`. It is parsed and stored; the router enforces the accepted-work rule when it starts an integration node (409 with `blockers`, see "Remote pipeline"). |
| `fields` | The caller fields the template uses (see "Fields"). |

A type without `extends` must set `session`, `workspace` and `outcome`. The
built-in types: `planner` (resume, coordinator), `implementor` (resume,
own-worktree), `validator` (fresh, source, verdict), `integration-validator`
(fresh, integration, verdict), and the personas `backend-implementor`,
`frontend-implementor`, `backend-validator`, `frontend-validator`. The planner
picks a persona by starting the node of that persona.

Use the persona types for the nodes that do the work. `implementor` and
`validator` are base types that hold only the first part of the prompt: the
task, the report format and the criteria text sit in the persona types. A node
of a base type has no `task` (or `criteria`) field, and its prompt is
incomplete. Use a base type only as the parent of your own type, and put the
rest of the prompt in that type (see "Write a node type").

### Interaction: `INTERACTION.md`

An interaction is a folder with an `INTERACTION.md`. The frontmatter says what it
does and what values it needs; the body is the message template. This is the
built-in `interactions/feedback/INTERACTION.md`:

```markdown
---
name: feedback
description: Send follow-up instructions to an existing instance. It resumes its session.
effect: deliver
trigger: request
target: chosen
fields:
  instructions:
    description: The corrected or additional instructions, written for the instance.
    type: text
    maxLength: 20000
---
Follow-up instructions from the planner (write them in ASD-STE100):
{{instructions}}

When done, reply with a report: what you changed, files changed, how you verified it, open issues. That report goes back to the planner verbatim.
```

| Key | Values |
|---|---|
| `effect` | `create`: a new instance of the target node; the message is its first turn. `deliver`: the message goes into an existing instance and wakes it. `accept`: records an acceptance and sends no message (the body must be empty); only built-in interactions may use it. |
| `trigger` | `request`: the planner calls the router API. `complete`: the router acts when a run of the sender ends. |
| `target` | `new` (only with `create`), `chosen` (an instance the caller names; needs `request`), `starter` (the instance that created the sender), `source` (the instance whose work the sender checks), `waiter` (the wait node; only with `arrive`). |
| `when` | Only with `trigger: complete`. A list of run outcomes: `done`, `pass`, `reject`, `missing`, `timeout`, `failed`, `stopped`. The interaction applies only to those outcomes. Default: all seven. |
| `fallback` | Only with `trigger: complete`. `true` or `false` (default `false`). A fallback interaction fires only when no non-fallback `complete` interaction of the node applied. |

The effect `arrive` records that a task reached a wait node. Like `accept`, only
built-in interactions may use it. It needs `trigger: complete`, `target: waiter`
and an empty body. The effect `create` with `trigger: complete` loads, but rules
R10 and R14 decide where it is allowed.

The built-in interactions:

| Name | effect | trigger | target | Caller fields |
|---|---|---|---|---|
| `start` | create | request | new | whatever the target node needs, see "Strict calls" |
| `feedback` | deliver | request | chosen | `instance`, `instructions` |
| `accept` | accept | request | chosen | `instance`, `reason` |
| `report` | deliver | complete | starter | none. It is a `fallback` interaction. |
| `handoff` | create | complete | new | none. `when: [done, pass]`. Starts the next checkers of the task chain. |
| `rework` | deliver | complete | source | none. `when: [reject, missing]`. Sends the checker report back to the implementor. |
| `arrive` | arrive | complete | waiter | none. `when: [done, pass]`. Records that the task chain reached the wait node. |

The router runs `handoff`, `rework` and `arrive` (see "Choreographed pipelines" below).

A `complete`-triggered interaction has no caller. It declares no `fields` and
its template may use router variables only. Its text depends on the outcome
(`outcome.done`, `outcome.pass`, `outcome.reject`, `outcome.missing`,
`outcome.timeout`, `outcome.failed`, `outcome.stopped`) and on the type of the
sender (`from.type.implementor`, `from.type.validator`, `from.type.integration`).

### Plugin layers

The router reads three folders, highest priority first. Each can hold
`node-types/`, `interactions/` and `pipelines/`.

| Layer | Where | Notes |
|---|---|---|
| managed | `<LINES_DIR>/plugins/` (default `./lines/plugins`) | The pipelines API writes here (`pipelines/` only). Migrated presets land here. |
| user | `$DUCK_HOME`, else `~/.duck` | Your own plugins. Read-only for the API. |
| built-in | `router-prototype/` | Read-only. |

- A name in a higher layer wins over the same name in a lower plugin layer (the
  lower file is ignored).
- A plugin may **not** reuse a built-in name. The built-in one is kept, the
  plugin file is skipped, and the clash is listed under `problems` of
  `GET /api/pipelines` and in the boot log. Use `extends` to build on a built-in
  type instead. `extends` works across layers, so a user type can extend
  `validator`.
- A file that does not load (a format error, a broken template) is skipped and
  listed under `problems`. The other files still work.
- The catalog is read at boot and again after each write through the pipelines
  API. After you edit a file on disk by hand, restart the router.
- The router reads only the files `**/.duck/pipeline.yaml` of the repositories of a
  line, as fragments. See [Repository fragments](#repository-fragments).

### Templates

Templates are [Handlebars](https://handlebarsjs.com), compiled with no HTML escaping and
with only a small part of the language allowed:

- `{{name}}` and `{{a.b}}` insert a value. A missing value is an error. The
  router never sends a prompt with an unfilled placeholder.
- `{{#if name}}...{{else}}...{{/if}}` renders the first part when the value is set
  (not missing, not empty, not `false`) and the `{{else}}` part when it is not.
  `{{else}}` is optional. A missing name in `{{#if}}` is not an error.
- `{{#unless name}}...{{/unless}}` renders its content when the value is not set.
- `{{#each name}}...{{/each}}` renders once per item of a list. Inside it, a name
  is read from the item. Use `{{@root.name}}` for a top-level value.
- `{{! comment }}` renders nothing.
- Nothing else is allowed: no helpers with arguments, partials, sub-expressions,
  `{{{ }}}` raw output, `{{#with}}` or `../` paths. A line that holds only a block
  tag keeps its line break (the router turns off Handlebars standalone-tag removal).
- The marker `<!-- task -->` splits a type body into a role part (before) and a
  task part (after). A prompt has at most one marker. The marker is removed
  from the text. On harnesses with a trusted system-prompt channel (`claude`,
  `codex`, `pi`), the role part, together with the prompt extensions (below), is
  sent through that channel and the task part is the first turn. On `vibe`,
  which has none, the whole prompt is the first turn.

**Router variables and caller fields.** `pipeline.has.implementor`,
`pipeline.has.checker`, `pipeline.has.integration`, `pipeline.has.wait` and
`pipeline.has.chains` are booleans for sections (`{{#if pipeline.has.checker}}`).
The first three are true when a node has a type with workspace `own-worktree`,
`source` or `integration`. `wait` is true when a node has a type with `runner: wait`. `chains` is true when an
edge has a `complete`-triggered `create` interaction, a `complete` `deliver`
interaction with target `source`, or an `arrive` interaction.

**Router variables and caller fields.** The router fills these and never
accepts them from a caller: `line.*`, `node.*`, `instance.*`, `from.*`,
`repo.url`, `repo.name`, `router.url`, `router.workerCap`, `source.name`,
`source.id`, `source.report`, `source.harness`, `source.session`, `report`,
`outcome`, `outcome.*`, `integration.*`, `protocol`, `pipeline.*`. Every other `{{name}}` is
a **caller field**: the caller supplies it, and it must be declared.

### Fields

Every caller field must be declared under `fields` in the interaction, the node
type or the pipeline node that uses it. A placeholder without a declaration
fails loading. A declaration:

```yaml
fields:
  criteria:
    description: Numbered acceptance criteria, one check per line, in the imperative.
    type: text
  trackerTicket:
    description: Ticket id that every branch name must start with.
    type: string
    pattern: "^[A-Z]+-[0-9]+$"
    optional: true
```

Keys: `description` (required, 1 to 300 characters), `type` (required), and
for some types `maxLength`, `pattern`, `values`, `node`, `optional`. Types:
`string` (one line, at most 200 characters unless `maxLength` is set, optional
`pattern`), `text` (at most 20000 characters unless `maxLength` is set), `enum`
(needs `values`), `instance` (an instance of the line; `node` narrows it),
`repo` (a registered repository of the line) and `commit` (40 lowercase hex
characters that exist in the repository) and `instances` (a comma-separated list
of 1 to 50 instance names or ids, with no duplicates; `node` narrows it, as for
`instance`). A field is required and must be
non-empty, unless it has `optional: true`. An optional field may be used only
inside a block for that field (`{{#if trackerTicket}}...{{/if}}`),
so an optional value can never leave a hole in a prompt.

### Strict calls

`POST /api/protocol/lines/:id/interactions/:name` rejects any call that does
not supply exactly the values it needs. The **required fields** of a call are
the union of:

1. The caller fields in the interaction template.
2. For `effect: create`: the caller fields in everything the new instance's
   prompt is built from: the `NODE.md` of the target type and its parents, and
   the prompt extensions of the pipeline file.
3. The fields the effect needs: `instance` for a `chosen` target; `repo` (and
   the optional `base`) when the target type has `workspace: own-worktree`;
   `source` when it has `workspace: source`; and the optional `name` of every
   new instance.

A call with missing, invalid or unexpected fields answers one 400 that lists
every problem, so the caller can fix all of them in one retry. This is a real
answer from the `default` pipeline for
`{"to": "backend-impl", "persona": "x"}`:

```json
{
  "error": "start of node 'backend-impl' is incomplete: fill every listed field",
  "code": "INTERACTION_FIELDS",
  "interaction": "start",
  "to": "backend-impl",
  "missing": [
    { "field": "task", "description": "The complete task for the implementor, as the planner writes it.", "requiredBy": "node type backend-implementor" },
    { "field": "repo", "description": "The registered repository the new instance works in.", "requiredBy": "workspace: own-worktree" }
  ],
  "invalid": [],
  "unexpected": ["persona"],
  "expected": {
    "trackerTicket": "string ^[A-Z]+-[0-9]+$, optional",
    "task": "text, required",
    "repo": "repo, required",
    "base": "string, optional",
    "name": "string, optional"
  }
}
```

Other answers: 403 `NO_EDGE` (with `allowed`: the calls the planner may make
instead) when no edge allows that interaction toward that node; 404 for an
unknown line, interaction, node or instance; 405 for a `complete`-triggered
interaction (the router performs those itself); 409 `plan not approved` before
plan approval. A field of type `instance` must name an existing, idle instance
of the right node. `GET /api/protocol/lines/:id/interactions` lists what the
planner may do, per target node, with the field list of each call.

### Pipeline validation rules

The router rejects a pipeline that breaks a rule when a line is created and
when the pipelines API saves or validates it. Each error has a `rule` and a
`message` that names the node, edge or field.

| Rule | Meaning |
|---|---|
| R1 | The `start` node exists in `nodes`. |
| R2 | Every node can be reached from the start node through `create` interactions. |
| R3 | The `create` edges form no cycle. Loops happen between instances (feedback, a fresh instance), never in the graph. |
| R4 | The result of every other node cannot get lost. Either following `complete`-triggered interactions (rework edges ignored) from the node ends at the start node, or the node has a `complete` interaction with `fallback: true` whose target is the start node. The target `starter` means the nodes that start the node through `request` create edges; if there are none, the same for the nodes that reach it through `complete` create or `arrive` edges. |
| R5 | Only the start node may use `request`-triggered interactions. |
| R6 | A `deliver` interaction needs a target node whose type has `session: resume`. |
| R7 | The prompt extensions (`defaults.prompt`, node `prompt`) parse, every caller field in them is declared, optional fields are used only in their own sections, and the node `fields` declarations are valid. |
| R8 | No unknown node type, unknown node (in an edge or in `checks`), unknown interaction or duplicate edge. |
| R9 | A node with `checks` has a type with `workspace: source`, and each node it checks has a type with `workspace: own-worktree`. |
| R10 | A `complete`-triggered `create` interaction needs a target node whose type has `workspace: source` or `workspace: integration`. R3 still applies to all `create` edges. |
| R11 | A node whose type has `runner: script` has `scripts` and `checks`, sets no agent key, and its type chain starts at `script-check`. Any other node sets no script key. |
| R12 | A node with `after` has `checks`. Each listed node is known, checks a shared target and is not the node itself. |
| R13 | The ordering relations form no loop (see "How pipelines are drawn"). |
| R14 | Handoff shape. For a `complete` create edge F -> T: a `source` target T checks F (or F checks a node that T checks); an `integration` target needs F to be a wait node. A node with an outgoing `arrive` edge has no `complete` create edge. A wait node has at most one. |
| R15 | Rework shape. A `rework` edge (`complete` deliver, target `source`) F -> T needs T in the `checks` of F. `maxRounds` is allowed only on a node with an outgoing rework edge. |
| R16 | Wait shape. An `arrive` edge F -> W needs W with a type with `runner: wait`, and F with `checks` or an `own-worktree` type. A wait node sets no `checks`, `after`, `scripts`, `failFast`, `required`, `checkout`, `harness`, `model`, `effort`, `maxContext`, `prompt` or `fields`. Its `complete` create edges go only to `integration` nodes. |
| R18 | Stage shape. The stage of a node F is the set of targets of its `complete` create edges. The members of a stage have the same outgoing `complete` create targets and `arrive` targets. A script node in a stage with two or more members needs `checkout: clean`. No member lists another member in `after`. |
| R17 | The type chain of the start node starts at `planner`. No other node has a type whose root is `planner`. |
| R19 | A node whose type has `runner: fragment` has a non-empty `checks`; each checked node has a type with `workspace: own-worktree`. It sets only `type`, `checks`, `harness`, `model`, `effort`, `maxContext` and `timeLimit`. |
| R20 | A port (`<id>.pass` or `<id>.fail`) is allowed only on a node whose type has `runner: fragment`. A port edge uses only `complete`-triggered interactions. A plain edge and a port edge cannot carry the same interaction to the same target. |
| R21 | A normal pipeline does not use the fragment boundary. The node id `parent`, the internal type `fragment-parent` and an edge to or from `parent` are errors. Only a repository fragment uses them. |

Two more error codes can appear: `LOAD` (the text, a node type, an interaction
or a prompt file does not parse or load) and `NAME` (the name is not allowed,
differs from the file name, or is a built-in name).

### Choreographed pipelines

A choreographed pipeline lets a task move from left to right through a task
chain without the planner. The router runs handoff, rework, stages and the wait node.

- Node type `wait` (`runner: wait`, `workspace: none`, field `members` of type
  `instances`): it waits until each member task arrived with a PASS. A wait node
  takes only `timeLimit` settings, as a script node does. It has no default time limit: a
  batch can wait for many hours. It has a limit only when the pipeline node or
  the line settings set `timeLimit`. It sets no `maxRounds`. The loader needs root
  type `wait`, `session: fresh`, `workspace: none`, `outcome: verdict` and
  `coordinator: false` for every type with `runner: wait`.
- Node key `maxRounds` (an integer from 1 to 20): the number of automatic
  reworks. With `maxRounds: 3` the router sends 3 reworks. The 4th FAIL gives
  REWORK LIMIT REACHED to the planner. It is stored on the node. When it is absent, the runtime uses 3 (the
  default is not written into the node).
- The pipeline files `default` and `minimal` do not change.

Routing and prompt text (pure code in `choreography.js`):

- Chain fields: a call that creates node T also requires the caller fields of
  each node that T reaches through complete-create edges (`handoff`). The walk
  stops at `arrive` edges and visits each node one time. It adds no effect
  fields (`source`, `repo`, `name`) of those nodes. `requiredBy` is
  `handoff to node <id>`. A wait node also requires `members`.
  `chainFieldNames` in `call-fields.js` lists these downstream fields.
- `routeCompletion` in `choreography.js` picks the actions for one finished run.
  It keeps the interactions whose `when` has the outcome, drops `rework` when
  the rounds reach `maxRounds` (`exhausted`), and uses fallback interactions
  only when no other one is left.
- `resolveStage` decides one time after the last checker of a stage ended:
  a failed, timed out or stopped member gives one report. A reject gives one
  combined rework while rounds are below the smallest `maxRounds`, else a
  report with `exhausted`. If all pass, the stage takes its common handoff or
  arrive, else it reports.
Runtime (`chain-runtime.js`, called from `workerClosed` in `server.js`):

- A chain head is an own-worktree instance that the planner started. It keeps
  `chainFields` (the start-call values of the downstream nodes, such as
  `criteria`), `reworkRounds` (`{ <stage sender node>: n }`) and `stage`
  (`{ sender, headRun, members: { <node>: { status, checkerId, outcome } } }` or
  `null`). `line.json` stores them. A line saved before they existed loads with
  `{}`, `{}` and `null`.
- When a head run ends with `done`, the router starts the checkers of the stage
  (`stageOf`) with `validates` set to the head, the criteria from `chainFields`
  and the last run text as the report. The planner gets no wake.
- When a checker of a stage ends, the router records its outcome. The result of
  a stage of an older head run (or of a stage that feedback reset) is ignored.
  After the last member ended, `resolveStage` gives one decision:
  rework (the combined rework text goes to the head, `reworkRounds` grows by
  one; a blocked delivery sends `REWORK BLOCKED` and the report to the planner),
  handoff (the next stage starts), or report. For `arrive` the planner gets the
  report until the wait runtime exists. A report after the rework limit starts
  with a `REWORK LIMIT REACHED` line.
- The planner gets a message only when the chain ends: a report, the rework
  limit, a failed, timed out or stopped checker, a blocked change set, or a
  handoff error (`HANDOFF FAILED - <node> could not start for '<head>': <error>`).
  A change set that is over the size target only adds the oversize warning.
- `line.pendingHandoffs` (`[{ to, headId, headRun }]`, saved in `line.json`) holds
  handoffs that wait for a free worker slot (cap of 8). The router starts them
  at the end of each `workerClosed` and after a line loads. It drops an entry
  when its head is gone or the head run changed. A stage member that was
  running when the router stopped ends the chain with `HANDOFF FAILED`.
- A `feedback` call to the head sets `reworkRounds` to `{}` and `stage` to `null`.
- The built-in pipeline `choreographed` is the chain `impl -> val` with
  rework (`maxRounds: 3`) and a report to the planner. The planner starts a task
  with `start`; it gets one report when the chain ends.

- The planner prompt has a `## Chains` section only when the pipeline has
  chains. It has one line for each chain head and for each wait node.
- The wait node runtime: a `start` call on a wait node (`members` by name or
  id, plus the fields of its handoff target, for example `instructions`) creates
  a wait worker. A member of another running wait instance of the same node gives
  409 `MEMBER_IN_BATCH`. A wait worker has no process and does not count against
  the worker cap. A head that passed its checkers arrives; if no wait instance
  exists the head keeps `pendingArrival`, the planner gets the normal report
  one time, and a later wait instance imports the arrival. A feedback call makes
  the arrival `stale`. When every member has a current arrival, the wait worker
  completes and the router starts the handoff node with the `instructions` of the
  start call. The planner gets no `BATCH REPORT` when that start works. If it
  fails the planner gets `HANDOFF FAILED` and the `BATCH REPORT`. A pipeline with
  only a report edge gets the `BATCH REPORT` one time. At the `timeLimit`
  (no limit: no timer) or after a stop, the planner gets one `BATCH REPORT` that
  names the members that did not arrive. A running wait worker survives a
  router restart with its arrivals and the rest of its time.

#### Dashboard state of the chain (contract for the UI)

`dashboardStateForLine`, the `worker_spawned` event and the `worker_status`
event carry these fields:

- A wait worker: `runner: "wait"` and `members`, a list of `{ id, name, state }`
  in member order. `state` is `arrived`, `stale` (the arrival is for an older
  run of the member) or `waiting`. `status` is `running`, `completed`, `failed`
  or `stopped`; `worker_status` also carries `outcome` (`pass`, `timeout`,
  `stopped`).
- An own-worktree worker (a chain head): `reworkRounds` (`{ <node>: n }`),
  `maxRounds` (`{ <head node>: n }`, the lowest `maxRounds` of the next stage,
  3 by default) and `stage` (`{ sender, members: [{ node, status, outcome,
  checkerId }] }`, or `null` when no stage runs). The router sends a
  `worker_status` event for the head (`{ workerId, status, verdict, worker: { id,
  reworkRounds, maxRounds, stage } }`) after each change of `stage`: the stage
  start, the start of a member, the end of a member, the end of the stage
  (rework, next stage or report), a failed handoff and the clear by a
  `feedback` call. `worker_spawned` and `worker_status` always carry the current
  value of `stage`.
- The SSE event `wait_update` `{ workerId, members }` follows each arrival and
  each start of a member run (an arrival becomes `stale`).

The dashboard shows this state in a chain panel under the line graph. The panel
has no content, and it is hidden, on a line without a wait worker, rework count
or stage.

- Wait card (`.waitCard`): the status of the wait worker, the outcome when it
  ended (`timed out`, `stopped`, `all members arrived`) and one chip for each
  member in member order. The chip classes are `wait-member-waiting`,
  `wait-member-arrived` and `wait-member-stale`. `wait_update` and
  `worker_status` update it without a reload.
- Head card (`.headCard`): `rework round <n> / <max>` when `reworkRounds` is not
  empty, and one chip for each stage member: `stage-chip-queued`,
  `stage-chip-running`, `stage-chip-pass` (PASS), `stage-chip-fail` (FAIL, for
  `reject` or no outcome) or `stage-chip-outcome` (other outcome text). The
  chips go away when `stage` is `null`.
- The state of a wait worker carries `outcome`, so a page load shows it.


#### Reference example and walkthrough

The built-in pipeline `example-choreographed` (`pipelines/example-choreographed.yaml`)
is the reference example. Backend work goes to `backend-val` and the script check
`backend-lint` at the same time (one stage). Frontend work goes to `frontend-val`.
The wait node `batch` collects the tasks, then `integration` runs one time. The
script of `backend-lint` is `git diff --check "$DUCK_BASE_COMMIT" HEAD`. It does
not depend on the repository. The test `test/example-pipeline-server.test.js`
runs the flow below.

1. The planner starts one backend task (`backend-impl`) and one frontend task
   (`frontend-impl`). Each start call has `task`, `repo` and `criteria`.
2. The planner starts `batch` with `members` (the names of both tasks) and
   `instructions` for the integration.
3. The backend task ends its run. The router starts `backend-val` and
   `backend-lint` on this run at the same time. The planner gets no wake.
4. `backend-lint` fails and `backend-val` passes. After both ended, the router
   sends one combined rework to `backend-impl`. The planner gets no wake.
5. The next backend run ends. Both checkers pass, and the backend task arrives
   at `batch`.
6. The frontend task ends its run. `frontend-val` fails, and the router sends
   one rework to `frontend-impl`. The next run passes, and the frontend task
   arrives at `batch`.
7. All members arrived. `batch` completes, and the router starts `integration`
   one time with the `instructions` of the `batch` start call.
8. The planner gets one report per ended chain or batch only when something
   fails: the rework limit (`maxRounds`), a failed or stopped checker, or a
   handoff error. It gets no PASS report per task and no report per checker.
   At the end, it gets the integration report.

The linear variant runs the script first and the validator after it. The
validator starts only when the script passes. The snippet is a complete pipeline:

```yaml
name: linear
start: planner
nodes:
  planner:     { type: planner }
  impl:        { type: backend-implementor }
  ci:          { type: script-check, checks: [impl], scripts: [{ name: unit, run: "npm test" }] }
  val:         { type: backend-validator, checks: [impl] }
  integration: { type: integration-validator }
edges:
  - planner -> impl: start, feedback, accept
  - impl -> planner: report
  - impl -> ci: handoff     # the implementor ends: the script runs first
  - ci -> impl: rework      # the script fails: the implementor gets the rework
  - ci -> val: handoff      # the script passes: the validator starts
  - val -> impl: rework     # the validator rejects: the implementor gets the rework
  - "[ci, val] -> planner: report"
  - planner -> integration: start
  - integration -> planner: report
```

### How pipelines are drawn

The router computes the relations, the column and the row of each node from
the declarations of the pipeline. The graphs in the UI use only this data
(`relations`, `columns`, `rows` in the line graph and in the validate answer).
Node ids, type names, phases and roles carry no meaning: if you rename every
node and type and keep the relations, the layout stays the same. An edge with an
`arrive` interaction is an ordering relation, as an edge with a `create`
interaction is.

| kind | Declared by | Relation | Ordering |
|---|---|---|---|
| interaction | an edge `F -> T` with interactions | `F -> T`, label = the names joined with ", " | yes, if one interaction has `effect: create`. Dashed if every interaction has `trigger: complete`. |
| checks | `checks: [W]` on node C | `W -> C`, label "checks" | yes |
| after | `after: [X]` on node C | `X -> C`, label "after PASS" | yes |
| accepted-work | `requires: [accepted-work]` in the type of V | `W -> V` for each node W with `workspace: own-worktree`, label "accepted work" | yes |
| required | `required: true` on script node C | `C -> V` for each V whose type requires accepted-work, label "required PASS" | yes |

Extra ordering rule: a node V whose type requires accepted-work comes after
each other node that checks an own-worktree node.

Column rule: the start node is in column 0. Any other node is in the column of
the longest path to it over the ordering relations. A node that nothing
orders is in column 0.

Row rule: inside a column, the nodes are numbered from 0 in the order in which
they first appear as the target of an edge. Nodes that are no edge target
follow, in the order of the `nodes` mapping.

Without `after` there is no gate, and the order comes from the edges and the
other declarations.

Rule R13: the ordering relations must not form a loop. A loop is an error that
names the nodes and the declarations. Example:
`ordering relations form a loop: ci -> lint -> ci (lint: after [ci]; ci: after [lint])`.

### Choreographed pipelines in the graph

The Pipeline tab and the page `/pipelines` draw three more things. They read the
`interactions` list of each relation and the runner of each node.

- **Wait badge.** A node with `runner: wait` shows the badge "wait" (class
  `node-badge-wait`) and a `wait` box outline (class `pgNode wait`). A script
  node shows its own badge in the same place.
- **Edge styles.** An interaction relation gets one of these classes:
  `edge-handoff` (solid line in the accent color), `edge-rework` (dashed back
  edge, label "rework (FAIL)") and `edge-arrive` (solid line, label "arrive
  (PASS)"). Other interactions keep their style. The text list of relations
  keeps its format: `val -> impl: rework`.
- **Fan-out.** A sender with several handoff targets draws one edge for each
  target. The targets are in the same column, in separate rows.
- Relations between the same two nodes share one path. Each next label moves
  down one line, so the labels do not overlap.
- **Optional nodes.** `planner-only` draws one node and no edge.
  `implement-only` draws two nodes. Each node has one settings row.
- **Change the pipeline.** When the answer has a non-empty `removeFirst` list,
  the section shows the text that names the workers to remove first. The
  section does not show the remap table and Apply stays off.

### Script check nodes

A **script check node** runs a list of shell scripts, CI style, in the
worktree of the implementor instance that it checks. No LLM agent runs. The
verdict is PASS only when every script exits 0. Its node type has
`runner: script` (the built-in type `script-check`). A script type needs
`session: fresh`, `workspace: source`, `outcome: verdict` and
`coordinator: false`. The default runner is `agent`.
Starting a script node (`start` with `source`) creates a check worker named
`check-<implementor name>` (`-2`, `-3` for more). It has `runner: script`, no
model and no prompt. It copies the scripts when it starts, so a later graph
change does not change a running check. The router stores the checked commit
(`git rev-parse HEAD` of the source worktree) in `checkedCommit`.

```yaml
name: duck-ci
start: planner
nodes:
  planner:       { type: planner }
  backend-impl:  { type: backend-implementor }
  backend-val:   { type: backend-validator, checks: [backend-impl], after: [ci] }
  ci:
    type: script-check
    checks: [backend-impl]
    required: true
    failFast: true
    checkout: worktree
    timeLimit: 1800
    scripts:
      - name: format
        run: npx prettier --check .
        cwd: router-prototype
        timeout: 300
      - name: unit
        run: node --test router-prototype/test/*.test.js
        env: { NODE_ENV: test }
      - name: py-lint
        run: ruff check .
        repos: [ml-service]
  integration:   { type: integration-validator }
edges:
  - planner -> backend-impl: start, feedback, accept
  - backend-impl -> planner: report
  - planner -> [backend-val, ci]: start
  - "[backend-val, ci] -> planner: report"
  - planner -> integration: start
  - integration -> planner: report
```

Field rules:

- `scripts`: 1 to 50 mappings. A script node needs it, and needs a non-empty `checks`.
  A script node sets no `harness`, `model`, `effort`, `maxContext`, `prompt` or `fields`.
  Only `timeLimit` (default 1800 seconds) can be set for it in the line settings.
- Script `name`: required, `^[a-z0-9][a-z0-9._-]{0,63}$`, unique in the node.
- Script `run`: required, a non-empty string, at most 4000 characters.
- Script `cwd`: optional, relative to the run root. No empty string, absolute path,
  backslash or `..` segment. `./a/` becomes `a`.
- Script `timeout`: optional integer, 1 to 7200 seconds. Default 600.
- Script `env`: optional mapping. Keys match `^[A-Z_][A-Z0-9_]*$`. Values are strings.
- Script `repos`: optional, a non-empty list of non-empty strings.
- `failFast`: boolean, default `true`. `required`: boolean, default `false`.
- `checkout`: `worktree` (default) or `clean`.
- `after`: a non-empty list of node ids. Any node type can set it. The node needs
  `checks`, and each listed node must check a target that this node checks (rule R12).

Gates:

- `required: true` on a script node C: integration is refused until a run of C has
  PASS on the latest run of every implementor instance that C checks. An `accept`
  or an LLM validator PASS does not bypass it. The integration start answers 409
  with a blocker for each such instance. Its `reason` is `required-check-missing`
  (no run of C on the latest run), `required-check-running` (C still runs) or
  `required-check-fail` (the run is not a completed PASS). The text names the node,
  for example `has no PASS from required check 'ci' on its latest run`.
- The `accept` interaction still succeeds when a required check has no PASS. The
  response then has a `warning` field that names those nodes.
- `after: [X]` on a checker node V: `start` of V on an instance needs a PASS of
  each node in X on the latest run of that instance. An older run counts as missing.
  Otherwise the router answers 409:
  `{ "error": "the nodes in 'after' have no PASS on the latest run of '<source name>'",
  "code": "AFTER_NOT_PASSED", "pending": [{ "node": "ci", "state": "missing" }] }`.
  `state` is `missing`, `running` or `fail`. The new worker stores the ids of the
  PASS workers in `afterChecks` (an empty list when the node has no `after`). It is
  in the dashboard state, in the `worker_spawned` event and in `line.json`.
- A coordinator prompt gets a "Gates" section only when such nodes exist. It has
  "Before integration, node '<id>' must PASS on the latest run of every instance of: <checks>."
  for each required node, and "Start '<id>' on an instance only after <after list>
  passed on its latest run." for each node with `after`.

Runner behaviour: `script-runner.js` runs the scripts in order with `/bin/sh -c`
in their own process group. Each script writes a log file outside the run root.
A script that times out gets SIGTERM, then SIGKILL. With `checkout: worktree`
the runner compares `git status` before and after, and a change fails the
check as `worktree-clean`. The report ends with `VERDICT: PASS` or
`VERDICT: FAIL`. The verdict is FAIL when no script applies to the repo.

The report that reaches the planner starts with `CHECK REPORT` and ends with
`FINAL VERDICT: PASS` or `FINAL VERDICT: FAIL`. A PASS on the current run of the
implementor counts as accepted work for the integration node, as a validator PASS does.
Feedback to a check worker is refused.

Run root and files:

- `checkout: worktree`: the scripts run in the worktree of the checked implementor.
- `checkout: clean`: the router makes a detached git worktree at `checkedCommit` in
  `<line dir>/checks/<workerId>/run-<n>/tree`. It removes the tree after the run, also
  after a stop or a timeout. A failed removal is only logged.
- Logs: `<line dir>/checks/<workerId>/run-<n>/logs/<index>-<name>.log` (outside the run root).
  `POST /api/protocol/workers/<id>/remove` deletes `<line dir>/checks/<workerId>`.
- `GET /api/protocol/workers/<id>/check-log?step=<index>` answers `text/plain` with the
  last 1 MB of the log of that step (index from 0, latest run). It answers 400 for a
  step that is not a non-negative integer, and 404 for a worker that is not a script
  worker, an unknown step or a missing log. The `worker_check` event and the worker
  state carry `checkResults`.
- Environment of each script: `DUCK_LINE_ID`, `DUCK_WORKER_ID`, `DUCK_SOURCE_ID`,
  `DUCK_REPO`, `DUCK_BRANCH`, `DUCK_WORKTREE` (the run root) and
  `DUCK_SOURCE_WORKTREE` (the implementor worktree) and `DUCK_BASE_COMMIT` (the base
  commit of the chain head, that is, the checked implementor).
- A script check that is running when the router starts becomes `stopped`.

Security note: scripts are shell commands from pipeline files (built-in,
`~/.duck/`, or the managed layer that the UI writes). They run with the
environment of the router user, as the agents do. The router binds to
localhost (`http-guard.js`). No new trust boundary is created.

### Prompt extensions

A node's system prompt can be extended in the pipeline file, without a new type
file. `defaults.prompt` applies to every node; a node's `prompt` is added after
it. A prompt is inline text or `{ file: <path> }`. The file is relative to the
folder of the pipeline file and must stay inside it.

```yaml
defaults:
  prompt: |
    The product is a payments service. Never log card numbers or tokens.

nodes:
  A:
    type: backend-implementor
    prompt: |
      Follow the error-handling rules in docs/errors.md.
  B:
    type: security-reviewer
    prompt:
      file: prompts/pci-checks.md
    fields:
      riskLevel:
        description: The risk level of the change, from the planner's assessment.
        type: enum
        values: [low, medium, high]
```

An extension is a template: router variables work, and a caller field must be
declared under the node's `fields` (or the type's). It then becomes a required
field of every `start` of that node. An extension adds text only: it cannot
change the runtime behavior of the type.

### How the prompts are built

The prompt of an instance is the rendered `NODE.md` bodies (parents first), then
`defaults.prompt`, then the node `prompt`. The built-in bodies carry the router
rules (container and process hygiene, report format). The planner prompt has
the placeholder `{{protocol}}`. The router fills it for a node whose type has
`coordinator: true` with a section "Calls", generated from the edges that leave
that node and the interaction definitions: for each call that the planner may
make, a short description, the exact `curl` command with the required fields,
and the list of all fields with their type and description. It comes from the
same data as `GET /api/protocol/lines/:id/interactions`, so the planner prompt
documents the fields the router enforces. A node that is not a coordinator gets
no such section.

### Presets are now pipelines

The old pipeline presets are gone. At boot, the router converts each entry of
`<LINES_DIR>/pipeline-presets.json` to `<LINES_DIR>/plugins/pipelines/<name>.yaml`:
the `default` pipeline with the preset settings placed on the nodes of each phase,
and the description `Migrated from preset '<old name>'`. A preset name that is
not a safe file name is changed (lowercase, `a-z0-9-`, at most 60 characters,
`-2`, `-3` ... for a clash) and the boot log shows `preset migrated: '<old>' ->
'<new>'`. The old file is renamed to `pipeline-presets.json.migrated`. This
first-boot conversion is the only thing left of the presets: the routes
`/api/pipeline-presets*` were removed and answer 404 like any unknown route.
Use the pipelines API (`/api/pipelines`) to save and list pipelines.

### Old data on load

Every `line.json` goes through `normalizeLine` (in `line-graph.js`) when the
router loads it. The function is pure and idempotent, and it logs each
conversion as `boot.migrate`. The router writes the converted form on the next
save. It converts five things:

1. The old per-phase `pipeline` overrides become `nodeSettings` on every node of
   the mapped phase (an existing node entry wins; a node with a fresh session
   drops `maxContext`). A line without a `graph` gets the `default` pipeline.
2. A worker's `validationSkipped` becomes an `acceptedRuns` entry
   (`by: "migration"`).
3. Every worker gets a `node` (backend or frontend implementor or validator, or
   the integration node). A node that is not in the graph is kept and logged.
4. An old planner request (a criteria `source` and no `flow`) becomes a report
   request with the text of the new `report` interaction. If its worker is gone
   the request is dropped. If the worker has no completed run, or the report
   cannot be rendered, the request becomes a plain notice (same id,
   `flow: "interactions"`, no `source`) that says an older validation request
   for the implementor could not be restored and that the planner must check the
   instance and call `start` on a validator node, or `accept`.
5. A deferred validation in `pendingValidations` becomes one planner notice
   (`VALIDATION NOT STARTED ...`, with the saved criteria) and the list is
   emptied. The router no longer writes `pendingValidations`.

No old-style request can survive loading.

## Write a node type

This example adds a `security-reviewer`: a validator that checks the work for
security defects and has one extra field of its own, `riskLevel`.

1. **Make the folder.** Put it in the user layer, for example
   `~/.duck/node-types/security-reviewer/NODE.md` (or in
   `<LINES_DIR>/plugins/node-types/`). The folder name must equal `name`.

   ```markdown
   ---
   name: security-reviewer
   description: Reviews the work of an implementor for security defects and gives a verdict.
   extends: validator
   fields:
     riskLevel:
       description: The risk level of the change, from the planner's assessment.
       type: enum
       values: [low, medium, high]
   ---
   Your role: SECURITY REVIEWER. The risk level of this change is {{riskLevel}}.
   Check the work for injection, broken access control, secrets in code or logs,
   unsafe deserialization, and missing input validation. For risk level high,
   also check every new dependency.

   <!-- task -->
   The implementor reported:
   {{source.report}}

   The planner gave these security checks:
   {{criteria}}

   Tasks:
   1. Check the work against each security check. For each check, record PASS
      or FAIL with one sentence of evidence.
   2. Reply with a SECURITY REPORT: one line per check with PASS or FAIL, then
      a final line "VERDICT: PASS" or "VERDICT: FAIL".
   ```

   `extends: validator` gives the type `session: fresh`, `workspace: source`,
   `outcome: verdict`, the field `criteria`, and the validator rules (hygiene,
   remote and CI section). The `<!-- task -->` marker puts the role text
   before it into the system prompt and the rest into the first turn.
   `{{source.report}}` is a router variable; `{{criteria}}` comes from the
   parent; `{{riskLevel}}` is a caller field and so it is declared.

2. **Add it to a pipeline.** Put the node in a pipeline file, and let the
   planner start it on the work of an implementor. Name the node it checks with
   `checks`. Save this as `review-gate.yaml`:

   ```yaml
   name: review-gate
   description: Implement, check the work, then a security review of the same work.
   start: planner

   nodes:
     planner: { type: planner }
     impl:    { type: backend-implementor }
     val:     { type: backend-validator, checks: [impl] }
     sec:     { type: security-reviewer, checks: [impl] }

   edges:
     - planner -> impl: start, feedback, accept
     - impl -> planner: report
     - planner -> [val, sec]: start
     - "[val, sec] -> planner: report"
   ```

   The `report` edge from `sec` to the planner satisfies rule R4: the verdict
   of the reviewer goes back to the planner, which decides.

3. **Check it.** Restart the router so that it reads the user layer. Then send
   the text to the validator. It writes nothing:

   ```
   curl -s -X POST http://localhost:7788/api/pipelines/validate \
     -H 'Content-Type: application/json' \
     -d "$(node -e 'console.log(JSON.stringify({text: require("fs").readFileSync("review-gate.yaml", "utf8")}))')"
   ```

   A good file answers 200 with `"errors": []` and the graph:

   ```json
   {"errors":[],"graph":{"nodes":[{"id":"planner","type":"planner","phase":"planner"},
     {"id":"impl","type":"implementor","phase":"implementor"},
     {"id":"val","type":"validator","phase":"validator"},
     {"id":"sec","type":"security-reviewer","phase":"validator"}],
    "edges":[{"from":"planner","to":"impl","interactions":["start","feedback","accept"]},
     {"from":"impl","to":"planner","interactions":["report"]},
     {"from":"planner","to":"val","interactions":["start"]},
     {"from":"planner","to":"sec","interactions":["start"]},
     {"from":"val","to":"planner","interactions":["report"]},
     {"from":"sec","to":"planner","interactions":["report"]}]}}
   ```

   A broken file answers 200 as well, with the list of errors and
   `"graph": null`. If you remove the edge `planner -> [val, sec]: start`, the
   answer is `{"errors":[{"rule":"R2","message":"node 'sec' cannot be reached
   from start node 'planner' through create interactions"}],"graph":null}`.
   A node type that does not load is not in the catalog: the answer then
   has `R8` (`unknown node type`), and the load error is under `problems` of
   `GET /api/pipelines`.

4. **Save and use it.** `PUT /api/pipelines/review-gate {text}` saves the file
   to the managed layer (201), and `POST /api/lines {pipelineName:
   "review-gate"}` creates a line with it. The call that starts the reviewer
   needs three fields besides `to`:

   ```
   POST /api/protocol/lines/:id/interactions/start
   {"to": "sec", "source": "<implementor id>", "criteria": "1. No secrets in logs.", "riskLevel": "high"}
   ```

   Without `riskLevel` and `source`, the router answers 400
   `INTERACTION_FIELDS` with both in `missing` and the description of each. A
   `riskLevel` that is not `low`, `medium` or `high` is listed under `invalid`
   with the reason `must be one of: low, medium, high`. The field list also
   shows in `GET /api/protocol/lines/:id/interactions` and in the planner prompt.

**Fields declared on a node.** A caller field that a pipeline node declares
under its own `fields`, like `riskLevel` above, is required by every `start`
of that node, checked like any other field, and passed to the prompt of the
new instance, so the node's `prompt` can use it (`{{riskLevel}}`). The same
holds for the fields a node type declares in its `NODE.md`.


## Write an interaction

This example adds `nudge`: the planner reminds a running instance of one thing.

1. **Make the file.** Put it in the user layer:
   `~/.duck/interactions/nudge/INTERACTION.md` (or in
   `<LINES_DIR>/plugins/interactions/`). The folder name must equal `name`.

   ```markdown
   ---
   name: nudge
   description: Remind a running instance of one thing. It resumes its session.
   effect: deliver
   trigger: request
   target: chosen
   fields:
     reminder:
       description: The one thing the instance must not forget, in one sentence.
       type: string
   ---
   Reminder from the planner: {{reminder}}
   Continue your work. Report as before when you are done.
   ```

   - `effect: deliver` puts the message into an existing instance, so the target
     node needs a type with `session: resume` (rule R6).
   - `trigger: request` and `target: chosen`: the planner calls it, and names
     the instance. The router adds the field `instance` itself.
   - `reminder` is a caller field, so it is declared. Router variables
     (`{{line.name}}`, `{{from.name}}`, ...) need no declaration.
   - Only built-in interactions may use the effects `accept` and `arrive`.

2. **Use it on an edge.** List its name after the colon:

   ```yaml
   edges:
     - planner -> impl: start, feedback, accept, nudge
     - impl -> planner: report
   ```

3. **Check it.** Restart the router, then validate the pipeline as in
   "Write a node type" step 3. The call needs `instance` and `reminder`
   (see "Strict calls").

For `trigger: complete` interactions (the router acts when a run ends), the
template has no caller: it declares no `fields` and uses router variables only.
Use `when` to limit it to some outcomes and `fallback: true` for a default.
The built-in `report` is the model.

## Pipelines HTTP API

These routes read and write pipeline files. Only the managed layer
(`<LINES_DIR>/plugins/pipelines/<name>.yaml`) can be changed. Built-in and user
pipelines are read-only: duplicate one to edit it. A pipeline name follows the
rules above. A running line keeps its own resolved copy, so changing or
deleting a file never changes a running line. The web UI for these routes is
the `/pipelines` page (a "Pipelines" button in the sidebar of the dashboard).

| Route | Answer |
|---|---|
| `GET /api/pipelines` | 200 `{pipelines: [{name, description, layer, editable, problems}], nodeTypes: [{name, layer}], interactions: [{name, layer}], problems: [{layer, path, errors}]}`. `layer` is `managed`, `user` or `built-in`; `editable` is true for `managed` only. A pipeline that does not resolve has its errors in its own `problems`. Other methods: 405. |
| `GET /api/pipelines/:name` | 200 `{name, layer, editable, text, resolved, errors}`: the file text, and the resolved definition (`resolved` is `null` and `errors` is filled when it does not resolve). 404 for an unknown or malformed name. |
| `POST /api/pipelines/validate {text}` | 200 `{errors: [{rule, message}], graph}` where `graph` is `{nodes: [{id, type, phase}], edges: [{from, to, interactions}]}`, or `null` when `errors` is not empty. It runs the same validation as line creation and writes nothing. A name that clashes with a built-in or user pipeline is a `NAME` error. 400 when `text` is not a string or the body is not JSON; 413 when `text` is larger than 256 KB. |
| `PUT /api/pipelines/:name {text}` | Validates, then writes the file atomically and reloads the catalog. 201 when the file is new, 200 when it replaced one: `{name, layer: "managed", editable: true}`. 400 `{error}` for a bad name or a body without a text; 400 `{error, errors}` for a validation error (the `name` in the text must equal `:name`); 403 when `:name` is built-in or in the user layer; 413 for text over 256 KB. |
| `DELETE /api/pipelines/:name` | 200 `{deleted: true}`. 403 for a built-in or user pipeline; 404 when there is no such file. |
| `POST /api/pipelines/:name/duplicate {newName, nodeSettings?}` | Copies a pipeline of any layer into the managed layer under `newName`; the `name:` value changes, and the optional `nodeSettings` (`{<nodeId>: {harness?, model?, effort?, timeLimit?, maxContext?}}`, the same rules as line creation; an unknown node is 400) are written into the node entries of the copy. 201 `{name, layer: "managed", editable: true}`. 404 for an unknown source; 400 for a bad `newName` or a copy that does not validate; 409 when `newName` already exists. |

Errors of the write routes carry `error` (a one-line text of the rules) and
`errors` (the list of `{rule, message}`). Any other method or path below
`/api/pipelines` answers 405 or 404.

### Visual editor API

The browser has no YAML library, so three routes convert between the pipeline
text and a JSON model. The visual editor uses them. None of them writes a file.

| Route | Answer |
|---|---|
| `POST /api/pipelines/model {text}` | 200 `{model, errors}`. `model` is `{name, description (or null), start, defaults, nodes: [{id, ...keys of the node}], edges: [{from, to, interactions, item}], extra}`. `nodes` keep the order of the text. `edges` has one entry for each pair of nodes; a grouped item such as `[a, b] -> c: report` gives two entries with the same `item` (the index in the YAML list). Unknown top-level keys are in `extra`; unknown node keys stay in the node. `model` is `null` and `errors` has a `LOAD` error when the YAML is not valid. 400 for a bad body; 413 for text over 256 KB. Other methods: 405. |
| `POST /api/pipelines/text {model, baseText}` | 200 `{text}`. The text writer starts from `baseText` (it can be empty) and changes only what differs from the model, so comments and layout of unchanged parts stay. An unchanged model returns `baseText` byte for byte. An edge item whose pairs or interactions changed is written again as single-pair strings `<from> -> <to>: <a>, <b>`; new edges (no `item`) go at the end. 400 `{error}` when the model has not the documented shape. Other methods: 405. |
| `GET /api/pipelines/palette` | 200 `{nodeTypes, interactions, nodeKeys}` of the live catalog. Each node type is `{name, description, layer, extends, session, workspace, outcome, runner, coordinator, base, fields}` (resolved, `base` is true for `implementor` and `validator`). Each interaction is `{name, description, layer, effect, trigger, target, when, fallback, fields}`. `nodeKeys` is `{keys, settingKeys, checkouts, maxRoundsLimit, scriptKeys, idPattern}`. Other methods: 405. |
| `POST /api/pipelines/edge-options {text, from, to}` | 200 `{current, options, excluded}` for an arrow from node `from` to node `to`. `current` lists the interactions already on that edge. `options` lists the interactions of the catalog that add no new rule error to the pipeline: `{name, description, effect, trigger, target}`. `excluded` lists the others: `{name, reasons}`. Both are sorted by name. Rules R2 and R4 are ignored, so an incomplete pipeline works. 400 `{errors}` for a YAML or load error; 400 `{error}` when `from` or `to` is not a node, or they are equal. Other methods: 405. |

The model does not validate the pipeline: send the text from `/text` to
`/api/pipelines/validate`.

## Pipeline settings

Every node of a line has run settings: `harness`, `model`, `effort`,
`timeLimit` and, for a node whose type has `session: resume`, `maxContext` (see
Context compaction). Unset fields use the router defaults and the
`<PHASE>_HARNESS` / `_MODEL` / `_EFFORT` environment variables. The phase of a
node comes from its type: `planner` is `planner`; `implementor` and every type
that extends it are `implementor`; `validator` and its children are
`validator`; `integration-validator` is `integration`. An environment variable
applies to every node of its phase.

- Settings of a new line: `POST /api/lines {pipelineName?, nodeSettings?}`.
  `nodeSettings` is `{ "<nodeId>": {harness?, model?, effort?, timeLimit?,
  maxContext?} }`. An unknown node or an unknown key is 400. The pipeline file
  can also hold the settings of its nodes (`harness`, `model`, ...); the line
  settings win over them.
- The old per-phase shape `pipeline: {<phase>: settings}` was removed.
  `POST /api/lines` and `PUT /api/lines/:id/pipeline` answer 400 `{"error": "the
  per-phase 'pipeline' shape was removed: send 'nodeSettings' (a map from node id
  to run settings)"}` when the body has a `pipeline` field.
- Change a running line with `PUT /api/lines/:id/pipeline {nodeSettings}`. The
  new map replaces the old one; `nodeSettings: {}` resets to the defaults. This call changes only the run settings; to change the graph see "Change the pipeline of a line". Changes apply
  to the next run of every node: the planner, new workers, and the next
  continuation of an existing worker. A run in progress is never stopped.
  Explicit per-worker overrides win: the fields `harness`, `model` and `effort`
  of the start call and of `POST /api/protocol/lines/:id/workers`. The router
  stores them as `worker.overrides` (`{harness, model, effort}`, `null` for a
  value that is not set) in `line.json`. A legacy worker without `overrides`
  follows the pipeline settings. `worker.harness`, `worker.model` and
  `worker.effort` only record the last run; they name the harness that owns
  `worker.sessionId` and are never read as overrides. A session belongs to the
  harness that created it. After a planner or worker harness change the router
  compacts the session on the old harness and continues in a fresh session on
  the new one. If that compaction fails, the run starts fresh with a note to
  recover the state from the files and the router API.
- Line state and the `PUT` answer carry `graph`, `nodeSettings` and
  `effectiveNodeSettings` (the result per node). The old per-phase `pipeline`
  and `pipelineOverrides` fields are gone.
- Presets (named settings in `pipeline-presets.json`) no longer exist; they
  became pipeline files (see "Presets are now pipelines").
- The web UI sends `pipelineName` and `nodeSettings` (create panel and Pipeline
  tab).

### Change the pipeline of a line

`POST /api/lines/:id/graph {pipelineName, remap?, dryRun?}` replaces the graph
of a line with another pipeline of the catalog (the same names as the create
panel). `remap` is `{ "<oldNodeId>": "<newNodeId>" }`.

- Checks, in this order: 404 unknown line; 400 unknown `pipelineName` (the
  answer lists the known names), a pipeline that does not resolve (`rules`), or
  a malformed `remap`/`dryRun`; 409 `INSTANCES_RUNNING` `{running: [names]}`
  while any instance of the line runs; 409 `PLANNER_BUSY` while the planner runs
  or compacts. Nothing changes under a running turn.
- A node of an existing worker is kept when the new graph has a node with the
  same id and the same phase. Any other node is an orphan and needs a remap
  entry to a node of the same phase. Many orphans can go to one target.
  Without the entry the answer is 409 `GRAPH_REMAP_REQUIRED` `{orphans: [{node,
  phase, workers, workerNames, candidates}]}`. A bad entry (not an orphan,
  unknown source, unknown target, target of another phase) is 400
  `GRAPH_REMAP_INVALID` `{errors}`. A worker without a node stays as it is.
- `dryRun: true` changes nothing and answers 200 `{ok, moves, orphans,
  candidates, droppedSettings, unchanged}`. With orphans and no remap it answers
  200 with `ok: false` and the orphan list, so a UI can show the mapping dialog.
- The same pipeline (same name, nodes and edges) is a no-op: 200 `unchanged:
  true`.
- Node settings of nodes with the same id stay (`maxContext` is dropped for a
  node with a fresh session). The settings of a remapped node are copied to its
  target when the target has none. The settings of the old start node go to the
  new start node when the ids differ. All other settings are dropped and listed
  in `droppedSettings`.
- Apply: the line gets its own copy of the resolved graph, the `node` of each
  moved worker is rewritten, and the line is saved. A failed save restores the
  old graph (500). The router logs `line.graph.changed`, sends the `pipeline`
  and `state` events and answers 200 `{graph, nodeSettings,
  effectiveNodeSettings, moves, droppedSettings, noticeQueued}`. The stored
  planner role prompt (harnesses with a system-prompt channel) is built again
  from the new graph.
- A line that was started gets one planner notice (new flow, no source): the
  pipeline changed from A to B, the moved workers (`name: old -> new`), that
  calls for nodes that no longer exist are not valid and that earlier calls in
  its history may name old nodes, the generated protocol section of the new
  graph, and that existing workers keep their prompt. A line that is not started
  gets no notice: its first prompt is built from the new graph.
- Limits: existing workers keep the prompt they were created with (it may name
  the old node); the router does not rewrite their history. Nothing runs during
  the change.
- In the web UI: open the line's Pipeline tab, go to "Change the pipeline"
  (below the graph), pick a pipeline and press Check. The check shows one of:
  the line already uses it; blocked (running instances are listed by name, or
  the planner is busy: wait or stop them); the pipeline's errors; ready (the
  moved workers and the settings that will be dropped); or a mapping table
  with one row per node that does not exist in the new pipeline (the workers
  on it, and a choice of nodes of the same phase; a single candidate is
  preselected). Apply is enabled when every row has a choice. It changes the
  graph, the settings rows and the effective settings in place and says
  whether the planner was told.

## Context compaction

Planner and implementor sessions are resumed on every run, so their context
grows. The router compacts a session in two steps that work the same on every
harness: a summary turn on the old session asks for a handoff summary, then the
router drops the session id. The next run starts a fresh session whose prompt
carries the role brief (planner brief or the worker's original brief), the
summary, and the new message. Validators start fresh on every run and are never
compacted.

Context size comes from the harness itself. For claude, the router prefers the
latest main-session assistant usage in
`~/.claude/projects/<workdir-slug>/<session>.jsonl` (`CLAUDE_CONFIG_DIR` overrides
`~/.claude`). The slug replaces every non-alphanumeric work-directory character
with `-`; workers use their own worktree directory. The reader checks the last
4 MiB and falls back to streamed assistant usage if no usable saved usage is
available. This handles providers that report usage after the assistant stream
event. Final-result totals are not used: they sum multiple calls, not current
context. Other sources are `usage` on the pi stream, `stats.context_tokens` in
vibe's `~/.vibe/logs/session/*/meta.json` (`VIBE_HOME`), and the last `token_count`
in codex's `~/.codex/sessions/**/rollout-*-<session>.jsonl` (`CODEX_HOME`). Without
usable usage, the router estimates prompt and reply characters / 4. That lower
bound ignores tool output and is shown as `~` in the UI.

- Automatic: before the next run, a session at or above its threshold is
  compacted. Set it per line with `nodeSettings.<node>.maxContext` for a node
  whose type has `session: resume` (tokens; the create form
  takes `200K`, `50K`, `1M`). The default is `COMPACT_AUTO_TOKENS` (150000; `0` turns it
  off). A failed automatic compaction is not retried on the same session.
- Manual: the Compact button next to the context meter of the selected
  planner or implementor, or `POST /api/lines/:id/compact` and
  `POST /api/protocol/workers/:id/compact` (idle sessions only).

## Production lines

Clicking "Create new line" adds a standing-by "Draft line" (work directory under
`lines/`, git-initialized) and selects it. The first prompt typed into the line
is the initial prompt: the router wraps it in the planner brief and sends it to
a headless Vibe run (`vibe --workdir ... --trust --agent accept-edits --output
streaming`). The first run yields a `sessionId`; every later prompt is sent with
`--resume <sessionId>`, so each line is one long-lived, stateful Vibe
conversation.

## Factory protocol

Each line is a graph: a planner (the line's Vibe session) plus the implementor
workers it spawns. On creation the planner writes `plan.md` (markdown, including
a mermaid diagram of the task graph) in its workdir and waits. A human reviews
the plan in the UI and either sends feedback through the line's prompt input
(while a plan is proposed and unapproved, every prompt is plan feedback; the
planner revises `plan.md`) or approves it. The router blocks worker spawning
until approval.

On approval the planner spawns workers by calling the router's protocol API
(agents reach it with curl from bash):

- `POST /api/protocol/lines/:id/workers {name, persona, repo, prompt, base?}` —
  **deprecated**; use `POST /api/protocol/lines/:id/interactions/start {to: "backend-impl", name, task, repo, base?}`
  (see Interactions API). Spawn a
  worker (role implementor). Optional `base` is a full 40-character commit SHA
  or the name of a non-running implementor of the same line and repo (its
  branch head, `origin/<branch>` first, is used). The worktree starts there;
  the response and `GET .../workers` show `base` and `baseResolved`
  (`{kind, sha, ref}`). Errors: 404 unknown, 400 malformed or other repo,
  409 running. A stack child uses its parent's validated implementor name or
  head SHA as `base`; its draft PR base is the parent's branch. Persona: `backend` (architecture, data, APIs,
  logic — the default) or `frontend` (UI, pages, interaction); the persona
  selects the worker's brief (priorities and verification approach), and the
  validator spawned after the implementor inherits the same persona with the
  matching validation focus (frontend validators run headless UI tests with
  the playwright tools). The required `repo` field names the one registered
  repository the worker works in (400 without it - there is no default). 409 before
  plan approval, on a duplicate worker name, or with 8 workers/validators
  already RUNNING concurrently - the cap counts running implementors and
  validators together, never finished ones (large pipelines with many
  completed workers are fine); 404 for an
  unregistered repo name. Each worker runs in its own
  git worktree of its repo (`lines/worktrees/<lineId>/<repo>/<name>`) on
  branch `<lineIdPrefix>/<name>`, with no shared
  context with the planner: worker prompts must be self-contained.
- `GET /api/protocol/lines/:id/repos` / `POST /api/protocol/lines/:id/repos
  {name?, url}` — the line's repository registry. A line works across several
  repositories, and none of them is special: the line workdir holds only the
  planner state (`line.json`, `plan.md`) and is never a code repository.
  Every repository is registered by name (default: derived from the URL) and
  cloned under `lines/<lineId>/repos/<name>`. Each implementor and validator
  works on exactly one repository, one branch, and one worktree; the planner
  coordinates work that spans repositories. Lines saved before this rule
  adopt their workdir clone in place as a named repository (named after its
  remote, or `workdir`) the first time they load. Remotes are resolved at spawn time
  (`git remote get-url origin`), so an origin the planner added later is
  still detected.
- `GET /api/protocol/lines/:id/workers` — worker statuses, including role
  (implementor/validator) and which implementor a validator validates
  (planner polling fallback).
- `POST /api/protocol/workers/:id/stop` — stop a worker; the planner is woken
  with a WORKER STOPPED prompt (or VALIDATOR STOPPED for validators).
- `POST /api/protocol/workers/:id/remove` — remove a stopped/failed worker
  from the line: frees its name and branch for reuse, cascades to its
  finished validators, and (for implementors and integration validators)
  deletes its worktree and branch - the local work is discarded, pushed
  branches stay on the remote. 409 while the worker (or a validator of it)
  is still running. The planner brief documents the command and the
  semantics.
- `POST /api/protocol/workers/:id/continue {prompt}` — **deprecated**; use
  `POST /api/protocol/lines/:id/interactions/feedback {instance: "<id>", instructions}`.
  Resume the ORIGINAL
  implementor session in its worktree with follow-up instructions. 404 unknown
  worker; 409 for validators, while the worker is running, or before it has a
  session. When the continued run finishes, the report and validation loop run
  again as usual.
- `GET /api/protocol/workers/:id/port` — idempotent per-worker port allocation
  (base `UI_PORT_BASE`, default 4100). Frontend workers serve their app on this
  port (directly or in a docker container with `-p <port>:<containerPort>`) and
  record it in `ui.port`; frontend validators read it to reach the app.
- `POST /api/protocol/workers/:id/uitest` / `.../uitest/release` — UI test
  slot semaphore (`UI_TEST_SLOTS`, default 1). Acquire long-polls up to 120 s
  while other validators hold slots (408 on timeout); release is idempotent;
  slots auto-release when a worker stops. Only running workers can acquire.
  Validators that cannot acquire a slot are told to prefer parallel-safe
  scenarios instead: unique ports, isolated containers or headless browsers,
  no shared fixtures. Each worker session has its own playwright MCP server
  and therefore its own browser.

### Interactions API

The planner talks to its pipeline through interactions. The old routes
`/workers`, `/continue` and `/integration` are deprecated aliases for the
`default` pipeline (see below).

- `POST /api/protocol/lines/:id/interactions/:name {to, ...fields}` — the one
  call for every request-triggered interaction. For interactions whose target
  is `chosen` (for example `feedback` and `accept`), `instance` replaces
  `to`. The `start` interaction answers 201 `{instance: {...}}`; `feedback`
  answers 202 `{queued, compacting}`. 404 for an unknown line, interaction,
  node or instance; 403 `NO_EDGE` when the pipeline has no edge from the
  planner to that node for that interaction; 409 before plan approval, at the
  worker cap, and (for a validator) with `code: "CHANGESET_LIMIT"` when the
  router measures the change set of the implementor again right before the
  start and a safety blocker exists (binary, dirty or untracked work, or an
  uncountable diff). A total over the review-size target is only a warning:
  the validator starts and judges reviewability. The planner then sends
  `feedback` to the implementor.
- `GET /api/protocol/lines/:id/interactions` — what the planner may do, with
  the field list of every call.
- A call with missing, invalid or unexpected fields answers 400:

```json
{ "error": "start of node 'B' is incomplete: fill every listed field",
  "code": "INTERACTION_FIELDS", "interaction": "start", "to": "B",
  "missing": [{ "field": "task", "description": "...", "requiredBy": "..." }],
  "invalid": [{ "field": "task", "reason": "longer than 20000 characters" }],
  "unexpected": ["persona"],
  "expected": { "task": "text, required" } }
```

- `accept` records that the planner accepts the latest finished run of an
  instance: `POST .../interactions/accept {instance, reason}` answers 200
  `{accepted, instance, runId}`, or 409 while the instance is running.

Deprecated aliases. Every response of these three routes (success and error)
carries `Deprecation: true` and a `Link` header with
`rel="successor-version"` that points to the interactions route. Request
validation, response bodies and status codes stay as before.

| Old call | New call |
|---|---|
| `POST /api/protocol/lines/:id/workers {name, persona, repo, prompt, base?}` | `POST .../interactions/start {to: "backend-impl" or "frontend-impl", name, task, repo, base?}` |
| `POST /api/protocol/workers/:id/continue {prompt}` | `POST .../interactions/feedback {instance, instructions}` |
| `POST /api/protocol/lines/:id/integration {prompt}` | `POST .../interactions/start {to: "integration", instructions}` |

A line whose pipeline has no matching node or edge answers the old routes with
409 `this pipeline does not support <route>; use POST /api/protocol/lines/:id/interactions/<name>`.

### Container lifecycle

Every stage labels its containers: workers set both
`--label duck.line=<lineId> --label duck.worker=<workerId>`, the planner sets
`--label duck.line=<lineId>`. Stages register background processes that
outlive their commands: `POST /api/protocol/lines/:id/inventory` with
`{kind: "process", pid, name}`.

When the project depends on docker itself (compose, image builds, nested
containers), stages give the container docker-in-docker capability instead of
sharing the host daemon socket:

```
docker run -d --privileged --label duck.line=... --label duck.worker=... --name <name>-dind docker:27-dind
```

Wait for the inner daemon (docker exec <name>-dind docker info), then run the
docker work inside with docker exec. Everything started inside the dind
container dies with the labeled parent when the router removes it, and the
router removes labeled containers with -v, so their anonymous volumes (the
DinD image declares VOLUME /var/lib/docker) do not leak disk space. A
--privileged container is NOT a security boundary - use it for trusted
project code only. Mounting the host docker socket is forbidden: containers
started through a shared socket escape the label-based cleanup.

Nothing survives unless the user asks: each
line keeps an inventory of its processes and containers (containers are
auto-discovered from the labels; the UI panel shows every item with a keep
toggle and a Kill button, plus Kill-all). Worker close, planner run close,
and line deletion kill their items — skipping only items the user marked
keep, which survive stage end and line deletion. Stage cleanup matches the
EXACT `duck.worker` owner label: a container carrying only `duck.line` (no
worker label) has unknown ownership and is never reaped by a stage — it dies
with the line deletion. Every reap is logged (`docker.reap`). A router
restart does NOT purge: it only removes orphans (containers labeled for
lines that no longer exist); containers of restored lines stay alive and
remain in the inventory. Registered processes are not swept on restart (a
pid may have been reused).

`DELETE /api/lines/:id` (two-step Delete button in the UI) kills the planner
and all running workers, releases their UI test slots, closes their SSE
streams, removes the line's workdir and worktrees, and cleans the inventory
per the keep rule. Unlabeled containers are never touched.

Planner-to-worker prompts and worker reports use ASD-STE100 Simplified
Technical English (the router injects the rule into both briefs): approved
words only, short sentences, one topic per sentence, imperative numbered
steps for procedures, active voice, no idioms or jargon.

### Validation loop

When an implementor finishes, the router wakes the planner with the
IMPLEMENTOR REPORT (the `report` interaction of the pipeline). The report tells
the planner to start a validator with acceptance criteria, or to accept the
work. Both are explicit calls to the interactions API; the router no longer
reads the criteria from the planner's reply (the older flow was removed):

- `POST /api/protocol/lines/:id/interactions/start {to: "<validator node>",
  criteria, source: "<implementor id>"}` starts a VALIDATOR. `source` must be
  an idle instance of a node that the validator node `checks` (in the `default`
  pipeline `backend-val` checks `backend-impl`, and `frontend-val` checks
  `frontend-impl`); `criteria` is a numbered list. The call is checked like
  every other call (see "Strict calls").
- `POST /api/protocol/lines/:id/interactions/accept {instance, reason}`
  accepts the latest run of an instance without a check. The integration rule
  counts it like a `PASS`.

The validator is a fresh session, running in the implementor's worktree (no new
worktree, no new branch), with a brief containing the implementor's report and
the criteria; its harness and model come from the node settings of the validator
node (by default the full-effort model). The validator checks the work — it may
run the code, the unit tests, and headless UI tests through the playwright
browser tools — and replies with a VALIDATION REPORT ending in `VERDICT: PASS`
or `VERDICT: FAIL`. The router wakes the planner with that report, and the
planner decides: accept the work, send follow-up instructions to the original
implementor session through the `feedback` interaction (the implementor keeps
its session memory and worktree, and validation repeats after it finishes
again), or start a new implementor.

A planner request of an older release that still waits for criteria is
converted when the line loads (see "Old data on load"); the router never reads
criteria from a reply.

Validators are never resumed: each validation is a fresh session by
construction, so no validator state can pollute later runs. A second
validation of the same implementor gets a deduplicated validator name
(`validator-<name>`, `validator-<name>-2`, ...).

### Change-set size policy (implementors)

The router measures every implementor change set and holds a review-size
target of 500 changed lines (additions plus deletions). The target is
strongly preferred, not an unconditional rejection: reviewability is the
goal, and a count alone never rejects work. When a worker worktree is
created, the router records its HEAD as the `baseCommit` (the resolved
`base` when the spawn gave one, so a stacked child does not recount its
parent's lines); the base stays fixed across continued runs and router
restarts. After each successful implementor run — and again immediately
before a validator is created — the router runs `git diff --numstat` from
the base commit to the branch HEAD and counts additions plus deletions
over code, tests, documentation, and configuration.

Two different outcomes:

- Safety blockers reject the work. Binary files, dirty worktree changes,
  and untracked files cannot enter validation. A malformed non-empty
  numstat row, a failed git command, or a missing commit makes the change
  set uncountable, which rejects as well; the result reports only the
  offending lines, never unrelated command output, and keeps the resolved
  HEAD. A numstat row is binary only when BOTH count columns are dashes;
  one dash plus one number is malformed. The router wakes the planner with
  `CHANGESET BLOCKED` (worker and session IDs, base and head commits,
  additions, deletions, total, target, binary/dirty/untracked paths, and
  per-file values). The implementor session and worktree are preserved
  for the `feedback` interaction.
- Oversize is a warning, not a rejection. A total over the target keeps
  `ok: true` and sets `oversized: true` in the change-set result. The
  work enters independent review: the router wakes the planner with
  `CHANGESET OVERSIZE WARNING` (totals, per-file sizes, and the feedback
  interaction) together with the full implementor report, and a validator
  start proceeds. The planner decides between accepting the size with a
  recorded rationale and a real split into coherent, independently
  testable parts. Never minify code, join unrelated statements, or remove
  tests, assertions, or explanations to pass the count: a compressed
  unreadable diff can still fail review, while a clean cohesive diff just
  above the target can pass.

Examples: a clean 501-line cohesive diff gets the warning and independent
review; a compressed 499-line unreadable diff can fail review; dirty,
untracked, binary, or uncountable work stays blocked. The base commit is
part of the implementor brief; the latest result is
persisted in `line.json` and exposed in the worker API responses
(`baseCommit`, `changeset`). Legacy `changeset` records from before this
policy may carry `reason: "oversized"` with `ok: false`; current records
report oversize with `ok: true`, `oversized: true`, and `reason: null`.
The size rule applies to implementors only. The implementor and planner
briefs teach the size assessment, the early escalation, and the real
split. The validator brief carries the same policy as a reviewability
check: it judges readability, cohesion, and retained test coverage, not
only the size. The validator prompt holds the review-size target, and —
when the change set is over the target — a size warning with the exact
total, the base and head commits, and the per-file counts. The warning
accompanies the full implementor report; it never replaces it. The
validator fails the review when the change is unreadable, when it
removes an essential test, or when it was compressed to pass the count,
even below the target. It does not fail a readable, cohesive change only
because its total is over the target.

### Test scope

Implementors and validators run UNIT TESTS only — they never run
integration tests. The CI pipelines of the repository run the
integration tests (on lines with a remote, the validator opens the
draft PR and waits for CI, so integration failures still gate the
loop). Only the integration validator runs integration tests locally.

### Concurrency

The cap of 8 counts concurrently RUNNING implementors and validators
together — never finished, stopped, or failed workers, which stay in
the line's history (implementors are only removed explicitly). The
planner-driven starts (implementors, validators and the integration
validator) get a 409 at the cap (`code: "WORKER_CAP"` on a validator start), and
the planner prompt tells the planner to wait for completions and retry. The
router keeps no queue of deferred validations. Run generations
persist in `line.json`; a continuation advances the generation of its
implementor.

### Worktree discipline

Every implementor works exclusively in its own git worktree of its assigned
repository and must never use the shared checkout of the line. Each
implementor reports the location of its worktree (`git rev-parse
--show-toplevel`) in its final report; the planner passes that location to
the validator, and the validator checks the work in that same worktree.

Independent tasks are spawned in parallel as parallel processes. Worker output
streams to the UI live, drawn as nodes connected to the planner node. When a
worker finishes (or fails, or is stopped), the router wakes the planner with
its report, and the planner decides what to do next: spawn follow-up workers,
restart a failed task under a new name, or conclude. The user can prompt the
planner at any time and stop any worker from the UI.

## Harness configuration

A line can configure, per node of its pipeline, which agent harness runs it and
with which model, effort level, and time limit (see "Pipeline settings"). The
environment variables and the code defaults are per phase (`planner`,
`implementor`, `validator`, `integration`); the phase of a node comes from its
type.

Supported harnesses: `vibe`, `pi`, `codex`, `claude`. Effort levels:
`low`, `medium`, `high`.

Precedence, most specific wins:

1. Code defaults: harness `vibe`; effort `medium`; models `glm-5-3-flash`
   (implementor) and `glm-5-3` (validator, integration); time limits
   `PLANNER_TIME_LIMIT` (planner) and `WORKER_TIME_LIMIT` (other phases).
   The default models are Vibe models: every other harness defaults to no
   model, and the router omits `--model` so the CLI uses its own default.
2. Environment variables, read at resolve time. Each applies to every node
   of its phase.
3. The settings in the node of the pipeline file (`harness`, `model`, ...).
4. The line settings: `nodeSettings.<node>` (set at line creation or with
   `PUT /api/lines/:id/pipeline`, persisted in `line.json`).
5. A per-worker override: `harness`, `model`, and `effort` fields on the body of
   the deprecated `POST .../workers` call (they win over the node settings and
   are stored on the worker record).

Environment variables per phase (`PLANNER_`, `IMPLEMENTOR_`, `VALIDATOR_`,
`INTEGRATION_`): `<PHASE>_HARNESS`, `<PHASE>_MODEL`, `<PHASE>_EFFORT`.
`IMPLEMENTOR_MODEL` and `VALIDATOR_MODEL` keep their existing meaning.
A model id belongs to one harness: `<PHASE>_MODEL` applies only while the
phase runs the env/default harness. A line or worker that switches the
phase to another harness without naming a model gets that harness's
default, never a model id meant for a different CLI.
`VIBE_MODELS` is a comma-separated list of extra Vibe model choices offered
in the UI (empty values are ignored); it does not change the resolved
node model, which stays a plain string. `authMode` is never
saved in the pipeline.

Example settings on `POST /api/lines` (node ids of the `default` pipeline):

```json
{
  "name": "my line",
  "pipelineName": "default",
  "nodeSettings": {
    "backend-impl": { "harness": "pi", "model": "glm-5-3-flash", "effort": "high" },
    "backend-val": { "harness": "vibe", "timeLimit": 900 }
  }
}
```

The old per-phase shape `"pipeline": {"implementor": {...}}` answers 400 (see
above).

`GET /api/harnesses` probes every harness (version and auth commands, 2 s
timeout each) and returns `{ harnesses: [...], probedAt, pluginProblems }`.
Results are cached for 30 seconds; `?refresh=1` skips the cache. Per harness
it reports `installed`, `auth` (`ok`, `missing`, or `unknown`), `version`,
`loginHint`, `displayName`, and `capabilities` (`resume`, `systemPrompt`,
`nativeTimeLimit`, `providers`). A harness that is not built in also has
`plugin: { layer, folder }`. `pluginProblems` is
`[{ layer, path, errors }]`: one item for each plugin that did not load. The `vibe` entry also carries `models`: a deduplicated
`[{value, label}]` list built from the code defaults, the per-phase
`<PHASE>_MODEL` env values, `VIBE_ACTIVE_MODEL`, and `VIBE_MODELS`
(a comma-separated list of extra model ids; empty values are ignored).
The `claude` entry also carries `models`. It reads exactly three local JSON
files: `~/.claude/settings.json`, `~/.claude/settings.local.json`, and
`~/.claude/cache/gateway-models.json`. Choices appear in this order: aliases,
settings options, local settings options, then gateway models. Duplicate model
values are removed. A gateway row is removed when its display label matches a
picker label. Invalid or missing files contribute no rows. Claude environment
model values are ignored, and no network access occurs. Rows use only `value`
and `label`; picker fields use `model` and optional `label`, while gateway
fields use `id` and optional `display_name`. The list has at most 100 rows.
Its `auth` comes from `claude auth status`.
The `pi` entry carries `authModes` (`[{value, label}]`, the providers
discovered from `pi --list-models`) and provider-qualified `models`
(`value` is `provider/model`). A failed `pi --list-models` command yields
no providers and no models; error output never becomes a catalog row. pi
has no provider-free auth check: its
base `auth` stays `unknown` because the auth state depends on the
provider. Creating a line or spawning a worker with a harness that is not
installed fails with 400.

`GET /api/harnesses/:id?provider=<provider>` works for each harness with
`capabilities.providers`. `/api/harnesses/pi` is the same route. An unknown id
returns 404. A harness without providers returns 400. For pi it returns the
detail for one provider: `{ id: "pi", authMode, auth, loginHint, models }`, where `auth`
is `ok`, `missing`, or `unknown`, and `models` are the provider-qualified
choices (`provider/model`). The provider is validated against the
discovered provider list; a missing or unknown provider returns 400 with a
clear error. The auth check runs `pi auth check --provider <provider>
--json` per request (never cached, one provider's result never serves
another) and only the auth state, login hint, and model choices are
returned — never credentials or raw command output.

### How the router starts a phase

1. It resolves the phase config and creates one adapter per child process
   with `createHarness(harness)`.
2. `buildRun()` produces `{ cmd, args, env, cwd }`; `env` holds only extra
   variables and is merged over `process.env`.
3. Each stdout JSON line goes through `normalize()`; the returned entry
   lands in the transcript and carries the captured session id.
4. At close, `finalize()` flushes a partial message, then `outcome()`
   maps the exit to `ok`, `timeout`, or `fail`.
5. `vibe` enforces its time limit itself; for `pi`, `codex`, and `claude`
   the router starts a kill timer that sends `SIGTERM`.

`claude` runs headless as `claude -p --output-format stream-json --verbose
[--model <model>] --dangerously-skip-permissions --effort <level> --
<prompt>` in the stage workdir, with `--resume <sessionId>` on later turns
and the planner policy through `--append-system-prompt-file`. The prompt
comes last, after `--`: the planner turn wrapper starts with `---`, which
the CLI would otherwise reject as an unknown option. The router effort
levels map 1:1 to Claude Code's `--effort`. The session runs with the
user's own Claude Code settings, so MCP servers (for example playwright for
frontend validators) come from that configuration.

Login hints per harness: `vibe --setup`; `pi /login` (in the pi TUI);
`codex login`; `claude login`.

### Failure reporting

Planner and worker runs report a failure the same way for every harness
(`run-failure.js`). The message names the command and how it ended (not
found on PATH, time limit, signal, or exit code), then the error the
harness reported on its own stream, then stderr. Stream errors are
collected by the adapters and never become assistant text or a report:
claude API error messages (`is_api_error_message`) and results with
`is_error` (which also fail a run that exits 0), pi `message_end` with
`stopReason: "error"`, and codex `error` / `turn.failed` events. vibe
reports failures through its exit code and stderr. stderr keeps its first
and last part, so an echoed argument cannot push the error out.

A planner failure goes to the line's error banner (click to dismiss). A
worker failure is stored on the worker as `lastError` (persisted, and
listed by the workers API), shown in the banner, the worker node tooltip,
and the worker view, and appended to the planner wake prompt as
`FAILURE DETAIL`. Runs that cannot start no longer crash the router.

### Harness plugins

A harness plugin adds a coding CLI or a pure JavaScript runner. The four
built-in harnesses (`vibe`, `pi`, `codex`, `claude`) use the same interface.
Put `harnesses/<id>/index.js` in the managed or user plugin layer. The file
exports a factory that returns the plugin object (interface v1). The ids of
the built-ins are reserved. `GET /api/harnesses` lists each plugin with its
`plugin: { layer, folder }`, and `pluginProblems` lists each plugin that did
not load. Two examples are in `docs/examples/harness-plugins/`. The
[authoring guide](docs/harness-plugins.md) describes the contract, the SDK,
resume, the time limit, and the system prompt modes.

## Work registry (cross-line coordination)

The registry lets lines see each other's work. It avoids duplicate work between planners.

### Purpose and trust boundary
- One local router process serves the registry. One writer changes the data.
- The acting line is the `:lineId` segment in the write path. The router does not authenticate it.
- There is no multi-user authentication. Any local client can name any line.
- The data stays in local storage. The router sends nothing to a remote service.
- A write route returns 404 `UNKNOWN_LINE` when the line does not exist.

### Concepts
- **Claim.** One line announces material work. Fields: `title`, `summary`, `tags` (20 at most), `repo`, `branch`, `commit` (40 hex characters), `contract`. The router sets `id`, `ownerLineId`, `revision` and the times.
- **Statuses.** There are six: `planned`, `active`, `available`, `superseded`, `stale`, `merged`.
- **Who sets a status.** The owner sets `planned`, `active`, `available` and `superseded`. Only the router sets `stale` and `merged`. An owner who sets them gets 403 `FORBIDDEN_STATUS`.
- **Current statuses.** `planned`, `active` and `available` are current. Lists show only current claims unless `status` says otherwise.
- **Renew.** The owner confirms a claim again. A stale claim returns to `active` unless the owner gives a current status.
- **Supersede.** The owner replaces a claim. It can name the new claim in `byClaimId`. A superseded or merged claim cannot change (409 `TERMINAL`).
- **Revisions.** Each change needs `expectedRevision`. A wrong value gives 409 `STALE_REVISION` with `currentRevision`.
- **Stale rules.** The router marks a current claim stale for one reason:
  - `owner-gone`: the owner line was deleted.
  - `branch-missing`: the branch is missing on the remote more than 24 hours after the claim or the last branch change.
  - `age`: the owner did not confirm the claim for 14 days.
  A stale claim accepts only renew or supersede. Another patch gives 409 `STALE_CLAIM`.
- **Retire and tombstones.** A claim stale for more than 30 days is retired. The router removes it and keeps a tombstone for 30 days. A merged claim is archived and never retired.
- **Repository identity.** A claim covers one repository. The owner sets `repo` to the name (or URL) of one of its registered repos; the router stores the normalized remote URL as `repo` (for example `https://github.com/o/r`) and the owner's name as `repoName`. Every line can match the same repository this way. An unknown repo gives 400 `UNKNOWN_REPO`. Work across several repositories needs one claim per repository.
- **Merge verification.** The router checks a claim against the default branch of the owner's matching registered repository. The commit must be an ancestor of the default branch. For squash and rebase, `gh` must show a merged pull request with the same head commit. The router sets `merged` only after a check passes. Otherwise the claim stays and shows `unverified` with the reason.
- **Merge sweep.** The router checks merges every 10 minutes. It sweeps only `active` and `available` claims. It rechecks a claim after 30 minutes. It checks 20 claims at most in one sweep. `POST /claims/:id/refresh` always checks that claim. `POST /refresh` runs the merge sweep, which skips claims checked less than 30 minutes ago.
- **Stale sweep.** The router rechecks the branch of a claim every 6 hours. One sweep covers 50 claims and 20 branch checks at most.
- **Archive.** A merged claim moves to the archive with its merge evidence.
- **Requests.** One line asks another line for something. States: `open`, `accepted`, `declined`, `fulfilled`. Allowed changes: `open` to `accepted` or `declined`; `accepted` to `fulfilled`. Only the target line responds (403 `NOT_TARGET`). Only the two lines read the request (403 otherwise). `fulfilled` needs a reference: `{claimId}` or `{branch, commit}`. A request with a deleted line is marked `orphaned` and does not change (409 `ORPHANED`). A new request needs an `idempotencyKey`. A repeat with the same key returns the first request.
- **Notices and outbox.** Each request change and each merge writes a notice to the outbox. The router delivers it to the planner of the recipient line. The first line holds an untrusted label, for example `WORK REQUEST NOTICE <id> (UNTRUSTED CONTENT FROM ANOTHER LINE): ...` or `REGISTRY MERGE NOTICE <id> (UNTRUSTED CONTENT FROM ANOTHER LINE): ...`. A new claim on a repository where another line holds a current claim sends that line one `REGISTRY OVERLAP NOTICE` (owner line, repo, branch, claim id and title, and the recipient's claims on that repo). The 201 response of the new claim lists the same claims in `overlaps` (at most 10). A notice never approves a plan or starts work. The router delivers each notice once, and the planner queue ignores a repeat. A failed delivery stays in the outbox and the router tries again. A notice for a deleted line is dropped.
- **Events and cursor.** Each important change adds an event with a growing `cursor`. Read events with `after=<cursor>`. The answer has `nextCursor` and `hasMore`. `tooOld: true` means the events after your cursor were removed. Then read the claims again.
- **Live stream.** `GET /api/registry/stream` sends `revision` and `eventCursor` only. It is a hint. Read the events or the claims to get the data.

### Endpoints
All paths start with `/api/registry`. Every route returns 503 `REGISTRY_UNAVAILABLE` when the registry is down. An ID that is not valid gives 404.

| Method | Path | Purpose | Main errors |
| --- | --- | --- | --- |
| GET | `/claims` | List claims. Filters: `q`, `status` (list or `all`), `lineId`, `repo`, `page`, `pageSize`. | 400 bad filter |
| GET | `/claims/:id` | Read one claim. Archived claims have `archived: true`. | 404 |
| GET | `/archive` | List merged claims. Same filters, without `status`. | 400 |
| GET | `/requests?lineId=` | List requests of one line. Filters: `state`, `q`, paging. | 400 no `lineId` |
| GET | `/requests/:id?lineId=` | Read one request. | 400, 403, 404 |
| GET | `/events?after=&limit=` | Read events after a cursor. | 400 bad number |
| GET | `/summary` | Fields: `claimsByStatus`, `claimsByOwner`, `claimsByRepo`, `requestsByState`, `archiveCount`, `snapshotRevision`, `eventCursor`. | none |
| GET | `/stream` | Server-sent events with revision hints. | 503 `STREAM_LIMIT`, 503 `REGISTRY_UNAVAILABLE` |
| POST | `/lines/:lineId/claims` | Create a claim. `idempotencyKey` is optional. | 400, 403, 409 |
| PATCH | `/lines/:lineId/claims/:id` | Change a claim. | 400, 403, 409 |
| POST | `/lines/:lineId/claims/:id/renew` | Renew a claim. | 403, 404, 409 |
| POST | `/lines/:lineId/claims/:id/supersede` | Supersede a claim. | 403, 404, 409 |
| POST | `/lines/:lineId/requests` | Open a request. | 400, 404, 409 |
| PATCH | `/lines/:lineId/requests/:id` | Accept, decline or fulfil. Body: `state`, `expectedRevision`, `reference`. | 400, 403, 409 |
| POST | `/refresh` | Run the merge sweep now. 202 if a run is active. | 400 `FORBIDDEN_FIELD`, 400 `INVALID_JSON`, 400 `BODY_TOO_LARGE` |
| POST | `/claims/:id/refresh` | Check one claim for a merge now. | 400 `FORBIDDEN_FIELD`, 400 `INVALID_JSON`, 400 `BODY_TOO_LARGE`, 404 |
| POST | `/staleness/sweep` | Run the stale sweep now. 202 if a run is active. | 500 |

### Storage and operations
- **File.** `LINES_DIR/work-coordination.json`.
- **Writes.** The router writes a temporary file and renames it. One transaction runs at a time.
- **Corrupt file.** The router loads the file at start. If the file is corrupt, it answers 503 on all registry routes. It never overwrites the file. Fix or remove the file, then restart the router.
- **Retention.** The router keeps the archive, events, delivered notices and tombstones for 30 days.
- **Schedules.** Delivery runs every 30 seconds. The stale and merge sweeps run every 10 minutes. The first sweep runs 60 seconds after start.
- **Limits.** Page size: 100 at most (default 20). Request body: 64 KB. Stream clients: 100. Search `q`: 200 characters.

### Known limitations
- One router only. Two routers on one directory are not supported.
- If the registry is unavailable, a restart is needed after the fix.
- Stale checks need git access to the repository registered for the owner line.
- Squash and rebase detection needs the `gh` tool.

## Limitations

Single user, no authentication, and prompts on a line execute strictly one at
a time. Plan approval is a router-side gate only — the router blocks worker
spawning until a human approves, but does not check the plan's content. The
validation loop trusts the planner's criteria and the validator's verdict;
the router does not interpret the report beyond the final `VERDICT:` line.
Lines (id, name, session, planApproved, worker list with role and validates)
persist to `lines/<id>/line.json` and are rehydrated on restart; transcripts
are in memory and do not survive a restart; workers that were running when the
router stopped come back as "stopped", and a validator whose implementor is
missing is dropped on restore.

## Security

Lines run with `--auto-approve`: a headless process has no one to answer
approval prompts, so every tool call (including `git push`, `gh`, file
deletion) runs without asking. Set `LINE_AUTO_APPROVE=0` to run lines under
`--agent accept-edits` instead — side-effecting commands will then be denied,
not queued.

Harness plugins run inside the router process with its user rights. Install
only trusted code (see [docs/harness-plugins.md](docs/harness-plugins.md)).

## Logging

Everything is logged as JSON lines to `logs/router.log`: every HTTP request
and response (method, path, status, duration), planner runs (start, streamed
entries, end with exit code and duration), decisions (validation skip vs
spawn, wake retries and drops), worker lifecycle (spawn, run start, entries,
close with report), validators, UI slot acquire/release, port assignment,
inventory (discovery, registration, keep, kills), docker cleanups with
counts, SSE connections, and server boot/shutdown. Warnings and errors are
mirrored to stdout.

Log rotation: when `router.log` would exceed `LOG_MAX_BYTES` (default 1 MB),
it rotates to `router.log.1`, shifting older files up to `LOG_KEEP` (default
5) backups. Entries carry `t` (ISO timestamp), `level`, `event`, and
event-specific fields; prompt/report text is previewed with a length cap.

## Remote pipeline (lines with a repository)

Create a line with its repositories to work on a real project:
`POST /api/lines {"name": "...", "repos": [{"name": "web", "url": "<git URL>"}, ...]}`
clones each repository under `lines/<lineId>/repos/<name>`. `{"repoUrl": "<git URL>"}`
is a shorthand for one repository named after its URL. The planner can register
more repositories later. The router accepts `https://`, `ssh://`,
and `user@host:path` URLs. Set `ROUTER_ALLOW_LOCAL_REPOS=1` to also accept
local paths and `file://` URLs. The pipeline then extends past validation:

- Implementors commit in their worktree branch and push it to the remote
  (`git push -u origin HEAD`), reporting the branch name.
- Validators run the local criteria validation first; if it passes they make
  sure the branch is on the remote, open a DRAFT pull request
  (`gh pr create --draft`), and wait for the repository CI pipelines
  (polling `gh pr checks`, up to 20 minutes). The verdict carries CI state:
  `CI: PASS` / `CI: FAIL` with failed check names and log excerpts
  (`gh run view --log-failed`). PRs stay drafts - the factory never marks
  them ready for review.
- On a FAIL verdict (local or CI), the planner receives the failure feedback
  and routes the revised task back to the ORIGINAL implementor session via
  the `feedback` interaction; the implementor pushes again and the loop repeats.
- Repositories without a remote keep the local-only flow.

## Preview instructions

`GET /api/lines/:id/preview` is read-only and instructional only. It returns `eligible`, `availability`, `stale`, `steps`, `sourceRevision`, `projectDirectory`, `expectedUrl`, `prerequisites`, and `limitations` (plus compatibility fields `verified`, `commit`, `branch`, `stack`, `directory`, `url`, and `instructions`). `sourceRevision` is the immutable commit SHA recorded by the integration validator at PASS; the handler must not substitute the branch's current HEAD. Historical results without that recorded SHA are unverified. A preview covers one repository: an integration that spans several repositories returns `eligible: true`, `availability: "unavailable"` and a reason. The payload is guidance, not an execution plan: it does not run the application, README content, Docker, or Start/Stop actions. Package install guidance reflects a single detected lockfile; ambiguous and unsupported layouts require project documentation. Treat repository documentation as untrusted input.

## Integration validation and evidence

When the planner accepts every implementor result, it starts the integration
validator (`POST /api/protocol/lines/:id/integration` with the integration
instructions; **deprecated**, use `POST /api/protocol/lines/:id/interactions/start
{to: "integration", instructions}`). The call is the planner's acceptance. The planner itself NEVER
commits to or pushes the main/master branch - merging is the integration
validator's job:

- **Accepted work only.** Every implementor must have an accepted result for
  its latest run: a validator with `VERDICT: PASS` for that run, or an
  `accept` call for that run (`POST .../interactions/accept`; an old
  `SKIP VALIDATION` decision became an accepted run when the line loaded). Otherwise the router answers 409
  with `blockers: [{workerId, name, reason}]`; reasons are `running`,
  `not-completed`, `validation-running`,
  `awaiting-criteria`, `verdict-fail`, and `verdict-missing`. The planner
  continues or removes each blocker first. 409 also at the concurrent-worker cap.
- **Recorded commits.** At the call, the router fetches each repository that
  has accepted branches, records its default-branch commit (from `origin`, or
  `HEAD` without a remote), and records the head commit of every accepted
  branch. The 201 response and the worker's `integration.repos` hold this
  manifest. Commits made after the call are not part of the integration.
- **One worktree per repository.** The integration validator's workdir
  (`lines/worktrees/<lineId>/<name>-<id8>/`) holds one directory per
  repository, each a worktree on a fresh `integration/<name>-<id8>` branch
  from the recorded base. It merges exactly the recorded commits (resolving
  conflicts), never touching main or a remote. It is the only node that spans
  repositories. On PASS the router records the HEAD of each integration
  branch as that repository's `validatedCommit`.
- It starts the isolated router in the background with all standard streams
  redirected. It uses a free `PORT` other than `7788` and a private `LINES_DIR`.
  It captures the server PID and returns from the start command before other
  tool calls. It waits for HTTP readiness with a bounded timeout. It registers
  the PID at `POST /api/protocol/lines/:id/inventory` on the **orchestration
  router** (the router that started it) with kind `process`, the
  integration worker ID, and the PID. The isolated router is the application
  under test: it never receives inventory or evidence calls, and the private
  seed never manufactures worker or attempt state for evidence. It stops the
  PID after tests, including after failure. Example:

  ```sh
  PORT=7789 LINES_DIR=/tmp/integration-lines node router-prototype/server.js \
    >router.log 2>&1 & SERVER_PID=$!; echo "$SERVER_PID"
  ```

- It runs all acceptance tests, then records one complete showcase for the
  integration attempt. It uses one browser context and one continuous WebM.
  It captures PNG or JPEG screenshots for significant steps in demonstration
  order. Each screenshot stays paired with its matching title and
  explanation. It closes the context before registration. It registers the
  versioned request `{kind: 'showcase', version: 1, useCase, file, steps:
  [{title, explanation, screenshot}]}` with the worker evidence endpoint on
  the orchestration router. All media paths are relative to the workdir.
  Accepted API revision:
  `362eff17942182a62baf05ef12423afa2dbf6613`. POST returns
  `{evidenceId, attemptId}`; `attemptId` is always a nonempty string on 201.
  A worker without router-run state has no attempt: the router answers
  409 with `worker has no current attempt` instead of storing evidence that
  can never count as a verified current attempt. GET returns `{items,
  history, currentAttemptId, currentAttemptIds}`. The router owns attempt
  identity.
  Each record in `items` and `history` has `addedBy: {id, name, role}`.
  `role` is `integration validator`, `validator`, `implementor`, or null.
  The router stores the name and role at registration, so they stay correct
  after the worker is removed. For old records it reads the live worker, and
  gives null name and role if the worker is gone. `at` is epoch milliseconds.
  Both lists are sorted by `at`, newest first.
  It reports capture and registration failures. It does not replace a failed
  showcase with short clips. It restarts the router after an API change.

- Its INTEGRATION REPORT wakes the planner with the merged result branch, the
  per-branch conflict resolutions, and the verdict. On FAIL the planner routes
  fixes back to the ORIGINAL implementors and starts a fresh integration
  validator afterwards.
- In the UI, clicking a validator node reveals an Evidence tab in the line
  toolbar; it lists every tested use case with the video recording underneath,
  streamed from `GET /api/lines/:id/evidence/:id/video`.

### Where videos live and how they stream

- Each evidence video is recorded by the integration validator inside its own
  worktree: `router-prototype/lines/worktrees/<lineId>/integration-validator-<id8>/evidence/*.webm`
  (the worker's workdir). The absolute file path is stored in
  `lines/<lineId>/line.json`, so evidence survives restarts as long as the
  worktree is not deleted.
- The router streams the file from disk with HTTP range support
  (`Accept-Ranges: bytes`, `206 Partial Content`, `416` for invalid ranges),
  which browsers require for video seeking and streaming.
- The evidence registration endpoint rejects unfinalized recordings
  (0-byte or <1 KB files). A WebM is only playable after the browser
  context that recorded it is closed. The integration brief requires this.
  It requires explicit capture and registration failure reports. It does
  not replace a failed showcase with short clips. Restart the router after
  an API change when the running process has an older version.
- Integration workers, their branches, and evidence items persist across
  restarts.

### Evidence example

Two base URLs exist. `ORCH` is the orchestration router that started the
worker; it serves the protocol API. `APP` is an isolated application router
under test; it never receives evidence or inventory calls. `WORKER_ID` is the
worker's own id, and media paths are relative to that worker's worktree.

```sh
ORCH=http://localhost:7788   # orchestration router (protocol API)
APP=http://localhost:7789    # isolated application under test (no evidence calls)

# Register a finalized recording (browser context closed, file > 1 KB):
curl -s -X POST "$ORCH/api/protocol/workers/$WORKER_ID/evidence" \
  -H 'Content-Type: application/json' \
  -d '{"kind":"showcase","version":1,"useCase":"Complete demo","file":"evidence/showcase.webm",
       "steps":[{"title":"Step 1","explanation":"The visible proof","screenshot":"evidence/step-1.png"}]}'
# -> 201 {"evidenceId":"<id>","attemptId":"<nonempty>"}
# Errors: 400 invalid media or path outside the worktree; 404 no such worker;
# 409 worker has no current attempt (report it, do not retry blindly).

# Verify the registration is a current attempt:
curl -s "$ORCH/api/lines/$LINE_ID/evidence"
# -> {"items":[...],"history":[...],"currentAttemptId":"<id>|null","currentAttemptIds":{...}}
# The item with id evidenceId must be in items with the same attemptId.

# Retrieve the video:
curl -s "$ORCH/api/lines/$LINE_ID/evidence/$EVIDENCE_ID/video" -o check.webm
```

Inventory holds processes and containers that a stage started and must not
leak. For an integration validator that is the isolated application router's
PID (and any containers it started, with the line and worker labels). The
validator stops the PID itself after tests; the router kills anything left at
cleanup. Register it on the orchestration router:

```sh
curl -s -X POST "$ORCH/api/protocol/lines/$LINE_ID/inventory" \
  -H 'Content-Type: application/json' \
  -d '{"kind":"process","pid":'"$SERVER_PID"',"name":"integration-router","worker":"'"$WORKER_ID"'"}'
# -> 201 {"itemId":"<id>"}
# Errors: 400 pid not a positive live process, or worker not on this line.
```

The graph renders four tiers: planner -> implementors -> validators ->
integration validators. When a validator or integration validator pushes
back on a change (VERDICT: FAIL in its report), the router records the
verdict and the node renders in an amber "issue found" state - visually
distinct from the red error state (a worker that crashed) and from green
completed. Verdicts persist across restarts.
