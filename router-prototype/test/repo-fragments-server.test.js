"use strict";

// Router API: repository fragments are detected one time for each repo of a
// line, stored on the line, expanded below the slot node and shown by the API.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { startRouter, stopRouter } = require("./fixtures/router-process");

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args],
  { encoding: "utf8" }).trim();

const FRAGMENT = `name: root
entry: [docs]
nodes:
  docs: { type: backend-implementor, inputs: { task: "Update the docs." } }
  docs-check: { type: backend-validator, checks: [docs] }
edges:
  - docs -> docs-check: handoff
  - docs-check -> docs: rework
  - docs-check -> parent: report
`;
const SLOTTED = `name: slotted
description: The default pipeline with a repository fragment slot.
start: planner
nodes:
  planner: { type: planner }
  impl: { type: backend-implementor }
  slot: { type: repo-fragment, checks: [impl] }
edges:
  - planner -> impl: start, feedback, accept
  - planner -> slot: start
  - impl -> slot: handoff
  - slot.pass -> planner: report
  - slot.fail -> impl: rework
  - impl -> planner: report
`;

function sourceRepo(root, name) {
  const dir = path.join(root, "src", name);
  fs.mkdirSync(path.join(dir, ".duck"), { recursive: true });
  fs.mkdirSync(path.join(dir, "tools", ".duck"), { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, ".duck", "pipeline.yaml"), FRAGMENT);
  fs.writeFileSync(path.join(dir, "tools", ".duck", "pipeline.yaml"), "this: is: not valid: [");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "init");
  return dir;
}

async function call(base, method, pathname, body) {
  const res = await fetch(base + pathname, { method, headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) };
}

let root, linesDir, home, router, src;
const start = async () => { router = await startRouter(linesDir, { ROUTER_ALLOW_LOCAL_REPOS: "1", DUCK_HOME: home }); };
const readLine = (id) => JSON.parse(fs.readFileSync(path.join(linesDir, id, "line.json"), "utf8"));

test.before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "repo-fragments-server-"));
  linesDir = path.join(root, "lines");
  home = path.join(root, "home");
  fs.mkdirSync(linesDir);
  fs.mkdirSync(path.join(home, "pipelines"), { recursive: true });
  fs.writeFileSync(path.join(home, "pipelines", "slotted.yaml"), SLOTTED);
  src = sourceRepo(root, "app");
  await start();
});

test.after(async () => {
  if (router) await stopRouter(router);
  fs.rmSync(root, { recursive: true, force: true });
});

const expandedIds = (graph) => Object.keys(graph.nodes).filter((id) => graph.nodes[id].fragment);

test("registering a repo detects its fragments, and GET repos gives the same", async () => {
  const created = await call(router.base, "POST", "/api/lines", { name: "Plain" });
  const id = created.body.id;
  const added = await call(router.base, "POST", `/api/protocol/lines/${id}/repos`, { name: "app", url: src });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  const { fragments } = added.body;
  assert.equal(fragments.commit, git(src, "rev-parse", "HEAD"));
  assert.deepEqual(fragments.fragments, [{ name: "root", file: ".duck/pipeline.yaml", scope: "", entry: ["docs"] }]);
  assert.equal(fragments.problems.length, 1);
  assert.equal(fragments.problems[0].file, "tools/.duck/pipeline.yaml");
  const listed = await call(router.base, "GET", `/api/protocol/lines/${id}/repos`);
  assert.deepEqual(listed.body.repos[0].fragments, fragments);
  // A line without a slot node: nothing is used and nothing is expanded.
  const info = await call(router.base, "GET", `/api/protocol/lines/${id}/fragments`);
  assert.equal(info.status, 200);
  assert.equal(info.body.used, false);
  assert.deepEqual(info.body.groups, []);
  assert.equal(info.body.repos.app.commit, fragments.commit);
  assert.deepEqual(expandedIds(readLine(id).graph), []);
});

test("an unknown line answers 404 on the fragments route", async () => {
  assert.equal((await call(router.base, "GET", "/api/protocol/lines/nope/fragments")).status, 404);
});

test("a line with a slot node expands the fragments, keeps them frozen and survives a restart", async () => {
  const created = await call(router.base, "POST", "/api/lines", { name: "Slot", pipelineName: "slotted", repos: [{ name: "app", url: src }] });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.id;
  const info = await call(router.base, "GET", `/api/protocol/lines/${id}/fragments`);
  assert.equal(info.body.used, true);
  assert.equal(info.body.groups.length, 1);
  assert.equal(info.body.groups[0].slot, "slot");
  const saved = readLine(id);
  assert.deepEqual(expandedIds(saved.graph).sort(), info.body.groups[0].nodes.slice().sort());
  const commit = saved.repoFragments.app.commit;

  // A new commit in the clone must not trigger a second detection.
  const clone = path.join(linesDir, id, "repos", "app");
  fs.writeFileSync(path.join(clone, ".duck", "pipeline.yaml"), FRAGMENT.replace("name: root", "name: changed"));
  git(clone, "commit", "-qam", "change the fragment");
  await stopRouter(router);
  await start();
  const again = await call(router.base, "GET", `/api/protocol/lines/${id}/fragments`);
  assert.equal(again.body.repos.app.commit, commit);
  assert.deepEqual(again.body.repos, saved.repoFragments);
  assert.deepEqual(again.body.groups, info.body.groups);
  assert.deepEqual(readLine(id).graph.nodes, saved.graph.nodes);
});

test("a graph change to a pipeline with a slot expands the graph", async () => {
  const created = await call(router.base, "POST", "/api/lines", { name: "Switch", repos: [{ name: "app", url: src }] });
  const id = created.body.id;
  const preview = await call(router.base, "POST", `/api/lines/${id}/graph`, { pipelineName: "slotted", dryRun: true });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.deepEqual(expandedIds(readLine(id).graph), [], "a preview changes nothing");
  const changed = await call(router.base, "POST", `/api/lines/${id}/graph`, { pipelineName: "slotted" });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  const info = await call(router.base, "GET", `/api/protocol/lines/${id}/fragments`);
  assert.equal(info.body.used, true);
  assert.equal(info.body.groups.length, 1);
  assert.ok(expandedIds(readLine(id).graph).length > 0);
});

test("the planner interactions refuse a node of a fragment and its instances", async () => {
  const created = await call(router.base, "POST", "/api/lines", { name: "Refuse", pipelineName: "slotted", repos: [{ name: "app", url: src }] });
  const id = created.body.id;
  const inner = expandedIds(readLine(id).graph)[0];
  const refusal = { error: `node '${inner}' is part of a repository fragment; use the slot node` };
  const to = await call(router.base, "POST", `/api/protocol/lines/${id}/interactions/start`, { to: inner });
  assert.equal(to.status, 400);
  assert.deepEqual(to.body, refusal);

  // Add a worker on the expanded node, then restart so the router loads it.
  await stopRouter(router);
  const meta = readLine(id);
  meta.workers = [{ id: "w-frag", name: "frag-worker", role: "implementor", status: "completed", node: inner,
    repo: "app", branch: "b/frag", worktreePath: path.join(linesDir, "worktrees", id, "frag-worker") }];
  fs.writeFileSync(path.join(linesDir, id, "line.json"), JSON.stringify(meta));
  await start();
  const feedback = await call(router.base, "POST", `/api/protocol/lines/${id}/interactions/feedback`,
    { instance: "w-frag", instructions: "Fix it." });
  assert.equal(feedback.status, 400);
  assert.deepEqual(feedback.body, refusal);
  const source = await call(router.base, "POST", `/api/protocol/lines/${id}/interactions/start`, { to: "slot", source: "w-frag" });
  assert.equal(source.status, 400);
  assert.deepEqual(source.body, refusal);
});

test("a failed detection stores the F0 snapshot and does not throw", async () => {
  const empty = path.join(root, "src", "empty");
  fs.mkdirSync(empty, { recursive: true });
  git(empty, "init", "-q", "-b", "main");
  const created = await call(router.base, "POST", "/api/lines", { name: "Empty" });
  const added = await call(router.base, "POST", `/api/protocol/lines/${created.body.id}/repos`, { name: "empty", url: empty });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  assert.equal(added.body.fragments.commit, null);
  assert.deepEqual(added.body.fragments.fragments, []);
  assert.equal(added.body.fragments.problems.length, 1);
  assert.equal(added.body.fragments.problems[0].rule, "F0");
  assert.equal(added.body.fragments.problems[0].file, "");
});
