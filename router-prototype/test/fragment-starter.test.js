"use strict";

// Messages of fragment members go to their starter (chain-runtime.js, wait-runtime.js).
// Fake dependencies stand for the server.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createChainRuntime } = require("../chain-runtime");
const { createWaitRuntime } = require("../wait-runtime");
const { starterOf } = require("../starter-routing");
const { CHAIN, STAGE, resolve } = require("./choreo-fixtures");

const FRAGMENT = { fragmentRun: "run-1", fragmentScope: "scope-1", fragmentEntry: "impl", fragmentNode: "head",
  startedBy: "run-1" };

// A chain runtime with fake deps. `told` collects the old path and `starter` the tellStarter calls.
function rig({ graph = resolve(CHAIN), fields = FRAGMENT, withStarter = true, rework = { ok: true } } = {}) {
  const told = [];
  const starter = [];
  const head = { id: "h", name: "head", role: "implementor", node: "impl", status: "completed", runGeneration: 1,
    branch: "b/head", repo: "api", sessionId: "s-h", baseCommit: "a".repeat(40), worktreePath: "/tmp/wt",
    lastRunText: "Did the work.", lastCompletedInvocationId: "i-1", chainFields: {}, reworkRounds: {}, stage: null,
    ...fields };
  const line = { id: "l", graph, workers: new Map([[head.id, head]]) };
  const checkers = [];
  const deps = { saveLine: () => true, slog: () => {}, runningCount: () => 0, workerCap: 9, broadcast: () => {},
    afterGate: () => ({ ok: true, passed: [] }), sourceIdentity: (s) => (s.invocationId ? s : null),
    reportForValidation: (_, text) => text,
    createSourceChecker: (l, node, source) => {
      const worker = { id: `c-${node}`, name: node, node, role: "validator", validates: source.id, status: "running",
        branch: "b/head", repo: "api", sessionId: `s-${node}`,
        validationSource: { auto: true, runId: source.runGeneration } };
      l.workers.set(worker.id, worker);
      checkers.push(worker);
      return { ok: true, worker };
    },
    deliverToInstance: () => rework, enqueueRequest: (l, request) => told.push(request),
    interactionReportRequest: (text) => ({ text }), wait: { arrive: () => false, handoffLive: () => false,
      retryHandoff: () => {} } };
  if (withStarter) deps.tellStarter = (l, worker, text, meta) => starter.push({ worker, text, meta });
  const chain = createChainRuntime(deps);
  const end = (worker, verdict) => {
    Object.assign(worker, { status: "completed", verdict, lastRunText: `VERDICT: ${verdict.toUpperCase()}` });
    chain.routeCompleted(line, worker, { timedOut: false });
  };
  return { chain, head, line, told, starter, checkers, end };
}

test("a head checker gets the fragment fields and its own node", () => {
  const r = rig();
  r.chain.routeCompleted(r.line, r.head, { timedOut: false });
  assert.equal(r.checkers.length, 1);
  const [checker] = r.checkers;
  for (const key of ["fragmentRun", "fragmentScope", "fragmentEntry", "startedBy"]) {
    assert.equal(checker[key], FRAGMENT[key], key);
  }
  assert.equal(checker.fragmentNode, undefined, "fragmentNode stays with the head");
  assert.equal(checker.node, "val");
});

test("a head without fragment fields: checkers get none and reports use the old path", () => {
  const r = rig({ fields: {} });
  r.chain.routeCompleted(r.line, r.head, { timedOut: false });
  assert.equal(r.checkers[0].startedBy, undefined);
  r.end(r.checkers[0], "pass");
  assert.equal(r.starter.length, 1, "the arrive fallback has a worker, so tellStarter decides");
  assert.equal(r.starter[0].worker, r.head);
  assert.equal(r.told.length, 0);
});

test("without the tellStarter dependency the line planner gets the same text", () => {
  const r = rig({ fields: {}, withStarter: false });
  r.chain.routeCompleted(r.line, r.head, { timedOut: false });
  r.end(r.checkers[0], "pass");
  assert.equal(r.told.length, 1);
  assert.match(r.told[0].text, /VALIDATION REPORT|REPORT/);
});

test("the report of a passed chain goes to the starter with the outcome and final", () => {
  const r = rig();
  r.chain.routeCompleted(r.line, r.head, { timedOut: false });
  r.end(r.checkers[0], "pass");
  assert.equal(r.starter.length, 1);
  assert.equal(r.starter[0].worker, r.head);
  assert.deepEqual(r.starter[0].meta, { outcome: "pass", final: true });
  assert.equal(r.told.length, 0);
});

test("a rework that cannot go on sends REWORK BLOCKED to the starter with final true", () => {
  const r = rig({ rework: { ok: false, error: "busy" } });
  r.chain.routeCompleted(r.line, r.head, { timedOut: false });
  r.end(r.checkers[0], "fail");
  assert.equal(r.starter.length, 1);
  assert.match(r.starter[0].text, /^REWORK BLOCKED - busy/);
  assert.equal(r.starter[0].worker, r.head);
  assert.equal(r.starter[0].meta.final, true);
});

test("a rework that goes on tells nobody; the limit message has final true and the failing outcome", () => {
  const r = rig();
  r.chain.routeCompleted(r.line, r.head, { timedOut: false });
  r.end(r.checkers[0], "fail");
  assert.equal(r.starter.length, 0, "the rework went to the head: the chain is not final");
  r.head.reworkRounds = { impl: 3 };
  r.head.runGeneration = 2;
  r.chain.routeCompleted(r.line, r.head, { timedOut: false });
  r.end(r.checkers[1], "fail");
  assert.equal(r.starter.length, 1);
  assert.match(r.starter[0].text, /^REWORK LIMIT REACHED/);
  assert.deepEqual(r.starter[0].meta, { outcome: "reject", final: true });
});

test("a handoff that cannot start sends HANDOFF FAILED to the starter with final true", () => {
  const r = rig();
  r.head.lastCompletedInvocationId = undefined;
  r.head.lastRunText = "";
  r.chain.routeCompleted(r.line, r.head, { timedOut: false });
  assert.equal(r.starter.length, 1);
  assert.match(r.starter[0].text, /^HANDOFF FAILED - val could not start for 'head'/);
  assert.equal(r.starter[0].worker, r.head);
  assert.deepEqual(r.starter[0].meta, { final: true });
});

test("a stage handoff to a second stage is not final and tells nobody", () => {
  const r = rig({ graph: resolve(STAGE) });
  r.chain.routeCompleted(r.line, r.head, { timedOut: false });
  assert.equal(r.checkers.length, 2, "two checkers start");
  assert.equal(r.starter.length, 0);
  for (const c of r.checkers) assert.equal(c.startedBy, "run-1");
});

// A handoff checker of a fragment chain inherits the fields of its head. Its report goes to the starter of the head.
test("chain in a fragment: the checker report goes to the run that started the head", () => {
  const r = rig();
  r.line.workers.set("run-1", { id: "run-1", runner: "fragment" });
  r.chain.routeCompleted(r.line, r.head, { timedOut: false });
  const [checker] = r.checkers;
  assert.equal(checker.startedBy, "run-1", "the checker inherited the fields of the head");
  r.end(checker, "pass");
  assert.equal(r.starter.length, 1);
  assert.equal(r.starter[0].worker, r.head, "the head tells, so the starter is the starter of the head");
  assert.equal(starterOf(r.line, r.starter[0].worker).kind, "run");
  assert.equal(starterOf(r.line, r.starter[0].worker).run.id, "run-1");
  assert.deepEqual(r.starter[0].meta, { outcome: "pass", final: true });
});

test("chain in a fragment planner: the checker report goes to the instance that started the head", () => {
  const r = rig({ fields: { ...FRAGMENT, startedBy: "lead-1" } });
  r.line.workers.set("lead-1", { id: "lead-1", runner: "claude", role: "implementor" });
  r.chain.routeCompleted(r.line, r.head, { timedOut: false });
  assert.equal(r.checkers[0].startedBy, "lead-1");
  r.end(r.checkers[0], "pass");
  assert.equal(r.starter.length, 1);
  assert.equal(r.starter[0].worker, r.head);
  const target = starterOf(r.line, r.starter[0].worker);
  assert.equal(target.kind, "instance");
  assert.equal(target.instance.id, "lead-1");
  assert.deepEqual(r.starter[0].meta, { outcome: "pass", final: true });
});

test("a fragment entry checker (no auto) tells its own starter, not the head of its source", () => {
  // A graph where the checker has only a report edge, as an entry of a fragment has (after the expansion).
  const graph = resolve(`name: entry
start: planner
nodes:
  planner: { type: planner }
  impl: { type: backend-implementor }
  val: { type: backend-validator, checks: [impl] }
edges:
  - planner -> impl: start, feedback, accept
  - impl -> planner: report
  - planner -> val: start
  - val -> planner: report
`);
  const r = rig({ graph, fields: {} });
  const entry = { id: "e1", name: "lint", node: "val", role: "validator", validates: r.head.id, status: "running",
    branch: "b/head", repo: "api", sessionId: "s-e1", startedBy: "run-1", fragmentRun: "run-1",
    validationSource: { auto: false } };
  r.line.workers.set(entry.id, entry);
  r.end(entry, "pass");
  assert.equal(r.starter.length, 1);
  assert.equal(r.starter[0].worker, entry);
  assert.deepEqual(r.starter[0].meta, { outcome: "pass", final: true });
});

// The wait runtime.
function waitRig() {
  const told = [];
  const created = [];
  const member = { id: "m1", name: "m1", ...FRAGMENT };
  const line = { id: "l", graph: resolve(CHAIN), workers: new Map([[member.id, member]]), pendingHandoffs: [] };
  const deps = { saveLine: () => true, slog: () => {}, broadcast: () => {}, runningCount: () => 0, workerCap: 9,
    resolveNodeSettings: () => ({}),
    createIntegration: (l, node) => {
      const worker = { id: `i-${created.length}`, node, kind: "integration" };
      created.push(worker);
      return { ok: true, worker };
    },
    tell: (l, text, worker, meta) => told.push({ text, worker, meta }) };
  const wait = createWaitRuntime(deps);
  return { wait, line, member, told, created };
}

test("a wait instance gets the fragment fields of its first member and its report goes to tell with it", () => {
  const r = waitRig();
  const out = r.wait.createWaitInstance(r.line, "batch", { members: "m1", instructions: "Merge." });
  assert.equal(out.ok, true, out.error);
  const w = out.worker;
  for (const key of ["fragmentRun", "fragmentScope", "fragmentEntry", "startedBy"]) assert.equal(w[key], FRAGMENT[key]);
  assert.equal(w.fragmentNode, undefined);
  r.wait.stop(r.line, w);
  assert.equal(r.told.length, 1);
  assert.equal(r.told[0].worker, w);
  assert.match(r.told[0].text, /^BATCH REPORT/);
  assert.equal(r.told[0].meta.final, true);
});

test("the integration that a wait instance starts gets the fragment fields", () => {
  const r = waitRig();
  const { worker: w } = r.wait.createWaitInstance(r.line, "batch", { members: "m1", instructions: "Merge." });
  r.wait.arrive(r.line, r.member, "batch", { id: "c" });
  assert.equal(w.status, "completed");
  assert.equal(r.created.length, 1);
  assert.equal(r.created[0].startedBy, "run-1");
  assert.equal(r.created[0].fragmentRun, "run-1");
});
