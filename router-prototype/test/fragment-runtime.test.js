"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { loadNodeType, resolveTypes } = require("../node-types");
const { loadInteraction } = require("../interactions");
const { parseFragment } = require("../repo-fragments");
const { loadBuiltinPipeline, expandFragmentSlots } = require("../line-graph");
const { createFragmentRuntime, serializeFragmentRun, restoreFragmentRun, serializePendingWakes,
  restorePendingWakes, uniqueWorkerName } = require("../fragment-runtime");

const ROOT = path.join(__dirname, "..");
const read = (p) => fs.readFileSync(p, "utf8");
const loadedTypes = {};
for (const name of fs.readdirSync(path.join(ROOT, "node-types"))) {
  loadedTypes[name] = loadNodeType(path.join(ROOT, "node-types", name), read);
}
const interactions = {};
for (const name of fs.readdirSync(path.join(ROOT, "interactions"))) {
  interactions[name] = loadInteraction(path.join(ROOT, "interactions", name), read, { builtIn: true });
}
const catalog = { types: resolveTypes(loadedTypes), interactions };
const clone = (v) => JSON.parse(JSON.stringify(v));

const WEB = `
name: web
entry: [docs, lint]
nodes:
  docs: { type: backend-implementor, inputs: { task: "Update the docs." } }
  docs-check: { type: backend-validator, checks: [docs] }
  lint: { type: script-check, checks: [parent], scripts: [{ name: plain, run: npm run lint }] }
edges:
  - docs -> docs-check: handoff
  - docs-check -> parent: report
  - lint -> parent: report
`;
const LEAD = `
name: lead
entry: [lead]
nodes:
  lead: { type: planner, inputs: { task: "Plan the work." } }
  impl: { type: frontend-implementor }
edges:
  - lead -> impl: start, feedback, accept
  - impl -> lead: report
  - lead -> parent: conclude
`;
const parsed = (text, file) => {
  const { fragment, errors } = parseFragment(text, file, catalog, () => { throw new Error("no file"); });
  assert.deepEqual(errors, []);
  return fragment;
};
const web = parsed(WEB, "apps/web/.duck/pipeline.yaml");
const lead = parsed(LEAD, "apps/lead/.duck/pipeline.yaml");

const SOURCE = { id: "src", name: "Impl-One", runner: "claude", role: "implementor", repo: "app", branch: "feat/one",
  worktreePath: "/wt/src", trackerTicket: "T-1", status: "completed",
  changeset: { files: [{ path: "apps/web/a.js" }, { path: "apps/lead/b.js" }] } };

// A line with a slot, the expanded graph and fake deps that record every call.
function setup({ fragments = [web], cap = 10, files, plannerOut, resumeOut = { ok: true } } = {}) {
  const graph = clone(loadBuiltinPipeline("default", fs, ROOT));
  graph.nodes.slot = { type: "repo-fragment", checks: ["backend-impl"] };
  graph.types["repo-fragment"] = clone(catalog.types["repo-fragment"]);
  const snapshot = { commit: "abc", detectedAt: "now", fragments, problems: [] };
  const expanded = expandFragmentSlots(graph, { app: snapshot }, catalog);
  const source = { ...clone(SOURCE), ...(files ? { changeset: { files } } : {}) };
  const line = { id: "L1", graph: expanded, repoFragments: { app: snapshot }, workers: new Map([["src", source]]) };
  const calls = { own: [], checker: [], integration: [], planner: [], resume: [], stopped: [], completed: [], saves: 0 };
  let counter = 0;
  const make = (fields) => {
    const worker = { id: `w${++counter}`, status: "running", runner: "claude", verdict: null, ...fields };
    line.workers.set(worker.id, worker);
    return { ok: true, worker };
  };
  const deps = {
    saveLine: () => { calls.saves++; return true; }, slog: () => {}, broadcast: () => {},
    runningCount: (l) => [...l.workers.values()].filter((w) => w.status === "running" && w.runner !== "fragment").length,
    workerCap: cap, gitHead: (p) => (p === "/wt/src" ? "a".repeat(40) : "b".repeat(40)),
    createOwnWorktree: (l, nodeId, fields) => { calls.own.push({ nodeId, fields });
      return make({ name: fields.name, node: nodeId, branch: `br-${fields.name}`, worktreePath: "/wt/m" }); },
    createSourceChecker: (l, nodeId, target, fields) => { calls.checker.push({ nodeId, target, fields });
      return make({ name: `check-${nodeId}`, node: nodeId }); },
    createIntegration: (l, nodeId, fields) => { calls.integration.push({ nodeId, fields });
      return make({ name: "integ", node: nodeId }); },
    startFragmentPlanner: (l, run, fragment, nodeId) => { calls.planner.push({ fragment: fragment.name, nodeId });
      return plannerOut || make({ name: "planner", node: nodeId }); },
    resumeFragmentPlanner: (l, run, fragment, stopped) => { calls.resume.push(stopped.map((w) => w.id)); return resumeOut; },
    stopWorker: (l, w) => { calls.stopped.push(w.id); w.status = "stopped"; },
    completeRun: (l, run) => calls.completed.push(run.id),
  };
  const runtime = createFragmentRuntime(deps);
  return { line, runtime, calls, source };
}
const start = (ctx) => ctx.runtime.createFragmentRun(ctx.line, "slot", ctx.source).worker;
const member = (ctx, id) => ctx.line.workers.get(id);
const deliver = (ctx, run, from, outcome, extra = {}) =>
  ctx.runtime.receive(ctx.line, run, { from, outcome, text: `text ${outcome}`, ...extra });

test("no applicable fragment: PASS with the exact report", () => {
  const ctx = setup({ files: [{ path: "docs/readme.md" }] });
  const run = start(ctx);
  assert.equal(run.status, "completed");
  assert.equal(run.verdict, "pass");
  assert.equal(run.lastRunText, "FRAGMENT REPORT - slot 'slot' for 'Impl-One': no fragment applies to this change set\n\nVERDICT: PASS");
  assert.deepEqual(ctx.calls.completed, [run.id]);
  assert.equal(run.sourceHead, "a".repeat(40));
});

test("an implementor entry gets the base, the name, the header and the ticket", () => {
  const ctx = setup();
  const run = start(ctx);
  const { nodeId, fields } = ctx.calls.own[0];
  assert.equal(nodeId, "slot--app--web--docs");
  assert.equal(fields.repo, "app");
  assert.equal(fields.base, "a".repeat(40));
  assert.equal(fields.name, "impl-one-web-docs");
  assert.equal(fields.trackerTicket, "T-1");
  assert.equal(fields.task, `You build on the work of 'Impl-One' (branch feat/one, head ${"a".repeat(40)}). `
    + "This task comes from the repository fragment 'web' in apps/web/.duck/pipeline.yaml. "
    + "Work only in your own worktree.\n\nUpdate the docs.");
  const m = member(ctx, run.fragments.web.members[0]);
  assert.deepEqual([m.fragmentRun, m.fragmentScope, m.fragmentEntry, m.startedBy],
    [run.id, "slot--app--web", "slot--app--web--docs", run.id]);
});

test("a checker entry that checks the parent targets the source", () => {
  for (const auto of [false, true]) {
    const ctx = setup();
    const run = ctx.runtime.createFragmentRun(ctx.line, "slot", ctx.source, { source: { auto } }).worker;
    assert.equal(run.validationSource.auto, auto);
    const call = ctx.calls.checker[0];
    assert.equal(call.nodeId, "slot--app--web--lint");
    assert.equal(call.target, ctx.source);
    assert.equal("auto" in call.fields.source, false, `an entry is not a stage member: no auto (run auto ${auto})`);
    assert.equal(call.fields.source.workerId, "src");
  }
});

test("two entries: the fragment ends after both final results", () => {
  const ctx = setup();
  const run = start(ctx);
  const [a, b] = run.fragments.web.members.map((id) => member(ctx, id));
  deliver(ctx, run, a, "done");
  assert.equal(run.fragments.web.status, "running");
  assert.deepEqual(ctx.calls.completed, []);
  deliver(ctx, run, b, "pass");
  assert.equal(run.fragments.web.status, "pass");
  assert.equal(run.verdict, "pass");
  assert.equal(run.status, "completed");
});

test("a result with final false does not end the entry", () => {
  const ctx = setup();
  const run = start(ctx);
  const [a, b] = run.fragments.web.members.map((id) => member(ctx, id));
  deliver(ctx, run, a, "done", { final: false });
  deliver(ctx, run, b, "pass");
  assert.equal(run.fragments.web.status, "running");
  assert.equal(run.fragments.web.results.length, 2);
  deliver(ctx, run, a, "done");
  assert.equal(run.fragments.web.status, "pass");
});

test("a FAIL outcome fails the fragment and the run", () => {
  const ctx = setup();
  const run = start(ctx);
  const [a, b] = run.fragments.web.members.map((id) => member(ctx, id));
  deliver(ctx, run, a, "done");
  deliver(ctx, run, b, "fail");
  assert.equal(run.fragments.web.status, "fail");
  assert.equal(run.verdict, "fail");
  assert.match(run.lastRunText, /Fragment 'web' \(apps\/web\/\.duck\/pipeline\.yaml, scope 'apps\/web\/'\): FAIL/);
  assert.match(run.lastRunText, /- docs impl-one-web-docs: running -, rework 0, branch br-impl-one-web-docs head b+/);
  assert.ok(run.lastRunText.endsWith("VERDICT: FAIL"));
});

test("two fragments: the run ends after both", () => {
  const ctx = setup({ fragments: [web, lead] });
  const run = start(ctx);
  assert.deepEqual(Object.keys(run.fragments), ["web", "lead"]);
  for (const id of run.fragments.web.members) deliver(ctx, run, member(ctx, id), "pass");
  assert.equal(run.status, "running");
  ctx.runtime.concludeFragment(ctx.line, run, "lead", { verdict: "pass", summary: "all good" });
  assert.equal(run.status, "completed");
  assert.equal(run.verdict, "pass");
  assert.match(run.lastRunText, /all good/);
});

test("a member that ends failed without a result fails its fragment", () => {
  const ctx = setup();
  const run = start(ctx);
  const a = member(ctx, run.fragments.web.members[0]);
  a.status = "failed";
  ctx.runtime.memberEnded(ctx.line, a);
  assert.equal(run.fragments.web.status, "fail");
  assert.equal(run.fragments.web.reason, "docs ended failed without a result");
  assert.match(run.lastRunText, /Reason: docs ended failed without a result/);
});

test("a member that ended after its final result changes nothing", () => {
  const ctx = setup();
  const run = start(ctx);
  const a = member(ctx, run.fragments.web.members[0]);
  deliver(ctx, run, a, "done");
  a.status = "stopped";
  ctx.runtime.memberEnded(ctx.line, a);
  assert.equal(run.fragments.web.reason, null);
});

test("memberSettled fails a fragment only for a completed member whose result reached no one", () => {
  const cases = [
    { name: "a report that went nowhere", node: "lint", reason: "lint completed without a result" },
    { name: "a final result", node: "lint", prepare: (ctx, run, m) => deliver(ctx, run, m, "pass") },
    { name: "a handoff carries the result on", node: "docs" },
    { name: "a stage checker reports to its stage", node: "lint",
      prepare: (ctx, run, m) => { m.validationSource = { auto: true }; } },
    { name: "a member that did not complete", node: "lint", status: "failed" },
    { name: "a planner fragment", fragments: [lead], node: "lead" },
  ];
  for (const c of cases) {
    const ctx = setup(c.fragments ? { fragments: c.fragments } : {});
    const run = start(ctx);
    const fragment = Object.values(run.fragments)[0];
    const m = fragment.members.map((id) => member(ctx, id)).find((w) => w.fragmentNode === c.node);
    assert.ok(m, c.name);
    if (c.prepare) c.prepare(ctx, run, m);
    const before = fragment.status;
    m.status = c.status || "completed";
    ctx.runtime.memberSettled(ctx.line, m);
    if (c.reason) {
      assert.equal(fragment.status, "fail", c.name);
      assert.equal(fragment.reason, c.reason, c.name);
    } else {
      assert.equal(fragment.status, before, c.name);
      assert.equal(fragment.reason, null, c.name);
    }
  }
});

test("coordinator entry: a planner error fails, and conclude ends the fragment", () => {
  const bad = setup({ fragments: [lead], plannerOut: { ok: false, error: "no planner", status: 409 } });
  const failed = start(bad);
  assert.equal(failed.fragments.lead.status, "fail");
  assert.equal(failed.fragments.lead.reason, "no planner");
  assert.equal(failed.verdict, "fail");

  const ctx = setup({ fragments: [lead] });
  const run = start(ctx);
  assert.deepEqual(ctx.calls.planner, [{ fragment: "lead", nodeId: "slot--app--lead--lead" }]);
  ctx.runtime.concludeFragment(ctx.line, run, "lead", { verdict: "fail", summary: "bad" });
  assert.equal(run.fragments.lead.status, "fail");
  assert.equal(run.verdict, "fail");
});

test("a new run supersedes the running run of the same slot and source", () => {
  const ctx = setup();
  const old = start(ctx);
  const first = old.fragments.web.members.map((id) => member(ctx, id));
  const fresh = start(ctx);
  assert.equal(old.superseded, true);
  assert.equal(old.status, "stopped");
  assert.deepEqual(ctx.calls.stopped, first.map((m) => m.id));
  for (const m of first) deliver(ctx, old, m, "pass");
  assert.deepEqual(ctx.calls.completed, []);
  assert.notEqual(fresh.id, old.id);
  assert.equal(fresh.status, "running");
});

test("a second run of the same slot and source starts its members with new names", () => {
  const ctx = setup();
  ctx.source.trackerTicket = "T-1";
  const old = start(ctx);
  const fresh = start(ctx);
  assert.equal(old.superseded, true);
  assert.equal(fresh.status, "running");
  assert.deepEqual(ctx.calls.own.map((c) => c.fields.name), ["impl-one-web-docs", "impl-one-web-docs-2"]);
  const third = start(ctx);
  assert.equal(ctx.calls.own[2].fields.name, "impl-one-web-docs-3");
  assert.equal(third.status, "running");
  assert.equal(fresh.superseded, true);
});

test("uniqueWorkerName: a name is not free when a worker has its branch", () => {
  const line = { workers: new Map([["a", { name: "x" }], ["b", { name: "other", branch: "T-1/x-2" }]]) };
  assert.equal(uniqueWorkerName(line, "y"), "y");
  assert.equal(uniqueWorkerName(line, "x"), "x-2");
  assert.equal(uniqueWorkerName(line, "x", (name) => `T-1/${name}`), "x-3");
});

test("stop stops members and a nested run, and clears pendingMembers", () => {
  const ctx = setup();
  const run = start(ctx);
  const nested = { id: "nest", runner: "fragment", status: "running", fragments: {}, pendingMembers: [{ fragment: "x", nodeId: "y" }] };
  const inner = { id: "inner", status: "running", runner: "claude" };
  nested.fragments.x = { members: ["inner"] };
  ctx.line.workers.set("nest", nested);
  ctx.line.workers.set("inner", inner);
  run.fragments.web.members.push("nest");
  run.pendingMembers.push({ fragment: "web", nodeId: "slot--app--web--docs" });
  ctx.runtime.stop(ctx.line, run, "user");
  assert.deepEqual(ctx.calls.stopped.sort(), [...run.fragments.web.members.filter((m) => m !== "nest"), "inner"].sort());
  assert.deepEqual(run.pendingMembers, []);
  assert.deepEqual(nested.pendingMembers, []);
  assert.equal(run.status, "stopped");
});

test("over the cap, members wait in pendingMembers and drain in order", () => {
  const ctx = setup({ cap: 1 });
  const run = start(ctx);
  assert.equal(run.fragments.web.members.length, 1);
  assert.deepEqual(run.pendingMembers, [{ fragment: "web", nodeId: "slot--app--web--lint" }]);
  ctx.runtime.drainPending(ctx.line);
  assert.equal(run.pendingMembers.length, 1);
  member(ctx, run.fragments.web.members[0]).status = "completed";
  ctx.runtime.drainPending(ctx.line);
  assert.deepEqual(run.pendingMembers, []);
  assert.equal(ctx.calls.checker.length, 1);
  assert.equal(run.fragments.web.members.length, 2);
});

test("serialize and restore give the same run; bad values get defaults", () => {
  const ctx = setup();
  const run = start(ctx);
  deliver(ctx, run, member(ctx, run.fragments.web.members[0]), "done", { final: false });
  run.pendingMembers.push({ fragment: "web", nodeId: "n" });
  const saved = JSON.parse(JSON.stringify({ ...serializeFragmentRun(run), id: run.id, name: run.name, node: run.node }));
  const back = restoreFragmentRun(saved, "L1");
  for (const key of ["id", "name", "node", "validates", "validationSource", "sourceHead", "superseded", "fragments",
    "pendingMembers", "status", "verdict", "lastRunText", "startedAt"]) {
    assert.deepEqual(back[key], run[key], key);
  }
  assert.deepEqual([back.runner, back.role, back.kind, back.lineId], ["fragment", "validator", "fragment", "L1"]);

  const bad = restoreFragmentRun({ id: "x", name: "n", node: "slot", status: 5, verdict: "maybe", superseded: "yes",
    sourceHead: 7, fragments: { a: "nope", b: { status: "odd", members: [1, "m"], results: ["z", { text: 4 }] } },
    pendingMembers: [{ fragment: 1 }, { fragment: "b", nodeId: "n" }] }, "L1");
  assert.equal(bad.status, "stopped");
  assert.equal(bad.verdict, null);
  assert.equal(bad.superseded, false);
  assert.equal(bad.sourceHead, null);
  assert.deepEqual(Object.keys(bad.fragments), ["b"]);
  assert.equal(bad.fragments.b.status, "fail");
  assert.deepEqual(bad.fragments.b.members, ["m"]);
  assert.deepEqual(bad.fragments.b.results, [{ entry: "", from: "", outcome: "", text: "", final: true }]);
  assert.deepEqual(bad.pendingMembers, [{ fragment: "b", nodeId: "n" }]);
});

test("recoverAfterLoad fails a fragment whose member was running", () => {
  const ctx = setup();
  const run = start(ctx);
  ctx.runtime.recoverAfterLoad(ctx.line);
  assert.equal(run.fragments.web.status, "fail");
  assert.equal(run.fragments.web.reason, "the router restarted while the member ran");
  assert.equal(run.status, "completed");
  assert.equal(run.verdict, "fail");
});

test("completeRun is called one time only", () => {
  const ctx = setup();
  const run = start(ctx);
  const [a, b] = run.fragments.web.members.map((id) => member(ctx, id));
  deliver(ctx, run, a, "pass");
  deliver(ctx, run, b, "pass");
  deliver(ctx, run, b, "pass");
  ctx.runtime.recoverAfterLoad(ctx.line);
  ctx.runtime.drainPending(ctx.line);
  ctx.runtime.memberEnded(ctx.line, a);
  assert.deepEqual(ctx.calls.completed, [run.id]);
});

test("a nested slot entry starts through createSourceChecker with the member fields", () => {
  const ctx = setup();
  ctx.line.graph.nodes["slot--app--web--lint"].type = "repo-fragment";
  const run = start(ctx);
  const call = ctx.calls.checker.find((c) => c.nodeId === "slot--app--web--lint");
  assert.ok(call, "the nested slot calls createSourceChecker");
  assert.equal(call.target, ctx.source);
  assert.deepEqual(call.fields.memberFields, { fragmentRun: run.id, fragmentScope: "slot--app--web",
    fragmentEntry: "slot--app--web--lint", fragmentNode: "lint", startedBy: run.id });
  const nested = member(ctx, run.fragments.web.members[1]);
  assert.equal(nested.startedBy, run.id);
  assert.notEqual(call.fields.source.auto, true, "a nested slot entry has no auto");
  assert.equal(call.fields.source.workerId, "src");
  assert.equal(run.fragments.web.reason, null);
});

test("a fragment without entry nodes fails at once with its reason", () => {
  const ctx = setup();
  for (const group of ctx.line.graph.fragmentGroups) group.entry = [];
  const run = start(ctx);
  assert.equal(run.fragments.web.status, "fail");
  assert.equal(run.fragments.web.reason, "the fragment has no entry nodes");
  assert.equal(run.status, "completed");
  assert.equal(run.verdict, "fail");
  assert.deepEqual(ctx.calls.completed, [run.id]);
  assert.match(run.lastRunText, /Reason: the fragment has no entry nodes/);
});

// A planner fragment: the planner member and one more member (an instance that the planner started).
function plannerSetup(options) {
  const ctx = setup({ fragments: [lead], ...options });
  const run = start(ctx);
  const fragment = run.fragments.lead;
  const planner = member(ctx, fragment.planner);
  Object.assign(planner, { fragmentRun: run.id, fragmentScope: fragment.scope, fragmentEntry: "slot--app--lead--lead" });
  const other = { id: "o1", name: "other", status: "running", runner: "claude", fragmentRun: run.id,
    fragmentScope: fragment.scope, fragmentEntry: "slot--app--lead--lead", startedBy: planner.id };
  ctx.line.workers.set(other.id, other);
  fragment.members.push(other.id);
  return { ...ctx, run, fragment, planner, other };
}

test("the planner of a fragment is recorded, saved and restored; a run without the field gets null", () => {
  const ctx = plannerSetup();
  assert.equal(ctx.fragment.planner, ctx.planner.id);
  const saved = JSON.parse(JSON.stringify(serializeFragmentRun(ctx.run)));
  assert.equal(restoreFragmentRun(saved, "L1").fragments.lead.planner, ctx.planner.id);
  delete saved.fragments.lead.planner;
  assert.equal(restoreFragmentRun(saved, "L1").fragments.lead.planner, null);
});

test("a planner that ends without conclude fails the fragment with the exact reason", () => {
  for (const status of ["failed", "timeout", "stopped"]) {
    const ctx = plannerSetup();
    ctx.planner.status = status;
    ctx.runtime.memberEnded(ctx.line, ctx.planner);
    assert.equal(ctx.fragment.status, "fail");
    assert.equal(ctx.fragment.reason, `the fragment planner ended ${status} without conclude`);
    assert.equal(ctx.run.verdict, "fail");
  }
});

test("a planner turn that ends normally changes nothing", () => {
  const ctx = plannerSetup();
  for (const status of ["completed", "done", "idle"]) {
    ctx.planner.status = status;
    ctx.runtime.memberEnded(ctx.line, ctx.planner);
  }
  assert.equal(ctx.fragment.status, "running");
});

test("another member that fails in a planner fragment does not fail it", () => {
  const ctx = plannerSetup();
  ctx.other.status = "failed";
  ctx.runtime.memberEnded(ctx.line, ctx.other);
  assert.equal(ctx.fragment.status, "running");
  assert.equal(ctx.fragment.reason, null);
});

test("a delivery to the parent does not end a planner fragment; conclude does", () => {
  const ctx = plannerSetup();
  deliver(ctx, ctx.run, ctx.other, "done");
  deliver(ctx, ctx.run, ctx.planner, "pass");
  assert.equal(ctx.fragment.status, "running");
  assert.equal(ctx.fragment.results.length, 2);
  ctx.runtime.concludeFragment(ctx.line, ctx.run, "lead", { verdict: "pass", summary: "docs complete" });
  assert.equal(ctx.fragment.status, "pass");
  assert.equal(ctx.run.verdict, "pass");
  assert.equal(ctx.fragment.results.at(-1).text, "docs complete");
});

test("recoverAfterLoad resumes the planner and does not fail its fragment", () => {
  const ctx = plannerSetup();
  ctx.planner.status = "stopped";
  ctx.other.status = "stopped";
  ctx.runtime.recoverAfterLoad(ctx.line);
  assert.deepEqual(ctx.calls.resume, [["o1"]]);
  assert.equal(ctx.fragment.status, "running");
  assert.equal(ctx.run.status, "running");
});

test("recoverAfterLoad fails a planner fragment when the planner cannot resume", () => {
  const error = "the router restarted before the fragment planner had a session";
  const ctx = plannerSetup({ resumeOut: { ok: false, error } });
  ctx.runtime.recoverAfterLoad(ctx.line);
  assert.equal(ctx.fragment.status, "fail");
  assert.equal(ctx.fragment.reason, error);
});

test("adoptMember sets the five member fields and adds the member to its fragment", () => {
  const ctx = plannerSetup();
  const worker = { id: "n1", name: "impl-1", node: "slot--app--lead--impl", status: "running" };
  ctx.line.workers.set(worker.id, worker);
  assert.equal(ctx.runtime.adoptMember(ctx.line, ctx.run, "lead", worker, ctx.planner.id), true);
  assert.deepEqual([worker.fragmentRun, worker.fragmentScope, worker.fragmentEntry, worker.fragmentNode, worker.startedBy],
    [ctx.run.id, ctx.fragment.scope, ctx.planner.node, "impl", ctx.planner.id]);
  assert.ok(ctx.fragment.members.includes("n1"));
  ctx.runtime.adoptMember(ctx.line, ctx.run, "lead", worker, ctx.planner.id);
  assert.equal(ctx.fragment.members.filter((id) => id === "n1").length, 1, "no double entry");
});

test("adoptMember refuses a fragment or a planner that does not exist", () => {
  const ctx = plannerSetup();
  const worker = { id: "n2", node: "slot--app--lead--impl" };
  assert.equal(ctx.runtime.adoptMember(ctx.line, ctx.run, "none", worker, ctx.planner.id), false);
  assert.equal(ctx.runtime.adoptMember(ctx.line, ctx.run, "lead", worker, "missing"), false);
  assert.equal(worker.startedBy, undefined);
});

test("the wake queue of a planner is saved and restored; bad values are dropped", () => {
  assert.deepEqual(serializePendingWakes({ pendingWakes: ["a", "b"] }), { pendingWakes: ["a", "b"] });
  assert.deepEqual(serializePendingWakes({ pendingWakes: [] }), {});
  assert.deepEqual(serializePendingWakes({}), {});
  assert.deepEqual(restorePendingWakes({ pendingWakes: ["a", 3, null, "b"] }), { pendingWakes: ["a", "b"] });
  assert.deepEqual(restorePendingWakes({ pendingWakes: "x" }), {});
  assert.deepEqual(restorePendingWakes(JSON.parse(JSON.stringify(serializePendingWakes({ pendingWakes: ["q"] })))),
    { pendingWakes: ["q"] });
});
