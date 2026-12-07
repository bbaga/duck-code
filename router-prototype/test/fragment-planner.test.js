"use strict";

// These tests check the curl calls of the prompts; code mode (code-mode.js) has its own tests.
process.env.ROUTER_CODE_MODE = "0";

// The fragment planner through a real router. The lines are made with the API, then the source implementor
// is seeded in line.json (as in fragment-runtime-server.test.js). The `claude` binary is a fake. A fake run in
// a folder under "fragments" is a fragment planner: it logs its arguments and acts as FAKE_MODE_FILE says
// (HOLD: it waits for the router, FAIL: it exits with an error, TURN: it ends the turn at once).
// A fake run in a worktree is a member (implementor or validator): FAKE_IMPL_MODE (HOLD, DONE, FAIL) and
// FAKE_IMPL_TEXT say what it does. A planner that holds ends its turn when the file FAKE_RELEASE exists.
// Any other fake run is the line planner: it waits for the router.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { startRouter, stopRouter, wait } = require("./fixtures/router-process");

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args],
  { encoding: "utf8" }).trim();

const FRAGMENT = `name: web-coordinated
entry: [lead]
nodes:
  lead: { type: planner, inputs: { task: "Plan the docs work for the change set. Conclude with PASS when the docs are complete." } }
  impl: { type: frontend-implementor }
  val: { type: frontend-validator, checks: [impl] }
edges:
  - lead -> impl: start, feedback, accept
  - impl -> lead: report
  - lead -> val: start
  - val -> lead: report
  - lead -> parent: conclude
`;
const PIPELINE = `name: plannertest
description: A planner, an implementor and a fragment slot.
start: planner
nodes:
  planner: { type: planner }
  backend-impl: { type: backend-implementor }
  repo-checks: { type: repo-fragment, checks: [backend-impl] }
edges:
  - planner -> backend-impl: start, feedback, accept
  - backend-impl -> planner: report
  - planner -> repo-checks: start
  - repo-checks.pass -> planner: report
  - repo-checks.fail -> planner: report
`;
// A fake agent that must stay alive ends when its parent (the router) ends.
const HOLD = 'while kill -0 "$PPID" 2>/dev/null; do sleep 1; done; exit 0';
const FAKE_CLAUDE = `#!/bin/sh
case "$1" in --version|--help|-h|login|auth|--list-models) echo "fake 1.0"; exit 0;; esac
case "$PWD" in
  */fragments/*) who=planner;;
  */worktrees/*) who=member;;
  *) ${HOLD};;
esac
log="$FAKE_LOG_DIR/$who-$$.txt"
printf '%s\\n' "$PWD" "$@" > "$log"
for arg in "$@"; do [ -f "$arg" ] && cat "$arg" >> "$log"; done
if [ "$who" = member ]; then
  mode=$(cat "$FAKE_IMPL_MODE" 2>/dev/null || echo HOLD)
  text=$(cat "$FAKE_IMPL_TEXT" 2>/dev/null || echo "Member done.")
else
  mode=$(cat "$FAKE_MODE_FILE" 2>/dev/null || echo HOLD)
  text="Turn done."
fi
printf '{"type":"system","subtype":"init","session_id":"fake-%s"}\\n' "$$"
[ "$mode" = "FAIL" ] && exit 1
printf '{"type":"assistant","session_id":"fake-%s","message":{"id":"m1","type":"message","role":"assistant","content":[{"type":"text","text":"%s"}]}}\\n' "$$" "$text"
if [ "$mode" = "HOLD" ] && [ "$who" = planner ]; then
  while kill -0 "$PPID" 2>/dev/null && [ ! -f "$FAKE_RELEASE" ]; do sleep 0.2; done
  rm -f "$FAKE_RELEASE"
elif [ "$mode" = "HOLD" ]; then ${HOLD}; fi
printf '{"type":"result","subtype":"success","session_id":"fake-%s","is_error":false,"result":"%s"}\\n' "$$" "$text"
`;

let root, linesDir, home, bin, src, router, modeFile, logDir, implModeFile, implTextFile, releaseFile;
const lines = {};

const start = async () => {
  router = await startRouter(linesDir, { ROUTER_ALLOW_LOCAL_REPOS: "1", DUCK_HOME: home,
    FAKE_MODE_FILE: modeFile, FAKE_LOG_DIR: logDir, FAKE_IMPL_MODE: implModeFile, FAKE_IMPL_TEXT: implTextFile,
    FAKE_RELEASE: releaseFile, PATH: `${bin}:${process.env.PATH}` });
};
const call = async (method, pathname, body) => {
  const res = await fetch(router.base + pathname, { method, headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const setMode = (value) => fs.writeFileSync(modeFile, value);
const readLine = (line) => JSON.parse(fs.readFileSync(path.join(line.dir, "line.json"), "utf8"));
const runOf = (line) => readLine(line).workers.find((w) => w.runner === "fragment");
const plannerOf = (line) => readLine(line).workers.find((w) => w.role === "coordinator");
const startSlot = (line) => call("POST", `/api/protocol/lines/${line.id}/interactions/start`,
  { to: "repo-checks", source: "i1" });
const requestsOf = (line) => {
  const meta = readLine(line);
  return [meta.activePlannerRequest, ...(meta.plannerQueue || [])].filter(Boolean);
};
const reportsOf = (line) => requestsOf(line).map((r) => JSON.stringify(r));
const plannerLogs = () => fs.readdirSync(logDir).filter((f) => f.startsWith("planner-"))
  .map((f) => fs.readFileSync(path.join(logDir, f), "utf8"));
// What the next member run does: HOLD, DONE or FAIL, and the text of its result.
const setMember = (mode, text = "Member done.") => {
  fs.writeFileSync(implModeFile, mode);
  fs.writeFileSync(implTextFile, text);
};

// 2400 tries of 25 ms give one wait a 60-second budget: a fake turn or a queued wake needs it on a loaded
// machine. Every test timeout below is longer than the sum of the wait budgets of the test
// (60 s per turn or wake, 120 s per router start, 10 s for the default 400 tries).
const TURN_TRIES = 2400;
async function until(fn, message, tries = 400) {
  for (let i = 0; i < tries; i++) {
    const value = await fn();
    if (value) return value;
    await wait(25);
  }
  throw new Error(`timeout: ${message}`);
}

async function makeLine(name, changedFile) {
  const created = await call("POST", "/api/lines", { name, pipelineName: "plannertest", repos: [{ name: "app", url: src }] });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const line = { id: created.body.id, dir: path.join(linesDir, created.body.id), changedFile };
  line.clone = path.join(line.dir, "repos", "app");
  return line;
}

function seedSource(line, { planApproved = true } = {}) {
  const worktree = path.join(linesDir, "worktrees", line.id, "app", "impl");
  fs.mkdirSync(path.dirname(worktree), { recursive: true });
  const baseCommit = git(line.clone, "rev-parse", "HEAD");
  git(line.clone, "worktree", "add", "-q", "-b", `b/impl-${line.id}`, worktree);
  fs.mkdirSync(path.dirname(path.join(worktree, line.changedFile)), { recursive: true });
  fs.writeFileSync(path.join(worktree, line.changedFile), "changed\n");
  git(worktree, "add", ".");
  git(worktree, "commit", "-qm", "change");
  const meta = readLine(line);
  meta.started = true;
  meta.planApproved = planApproved;
  // The planner takes its harness from the slot: it runs on the fake claude.
  meta.nodeSettings = { "repo-checks": { harness: "claude", model: "fake-model", effort: "medium" } };
  meta.workers = [{ id: "i1", name: "impl", node: "backend-impl", role: "implementor", persona: "backend",
    status: "completed", repo: "app", branch: `b/impl-${line.id}`, runGeneration: 1,
    lastCompletedInvocationId: "inv-1", lastRunText: "report of impl", baseCommit, worktreePath: worktree }];
  fs.writeFileSync(path.join(line.dir, "line.json"), JSON.stringify(meta));
  line.sourceHead = git(worktree, "rev-parse", "HEAD");
}

test.before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "fragment-planner-"));
  linesDir = path.join(root, "lines");
  home = path.join(root, "home");
  bin = path.join(root, "bin");
  logDir = path.join(root, "logs");
  modeFile = path.join(root, "mode");
  implModeFile = path.join(root, "member-mode");
  implTextFile = path.join(root, "member-text");
  releaseFile = path.join(root, "release");
  for (const dir of [linesDir, bin, logDir, path.join(home, "pipelines")]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(home, "pipelines", "plannertest.yaml"), PIPELINE);
  fs.writeFileSync(path.join(bin, "claude"), FAKE_CLAUDE, { mode: 0o755 });
  for (const agent of ["vibe", "codex", "pi"]) {
    fs.writeFileSync(path.join(bin, agent), `#!/bin/sh\n${HOLD}\n`, { mode: 0o755 });
  }
  src = path.join(root, "src");
  fs.mkdirSync(path.join(src, "svc", ".duck"), { recursive: true });
  git(src, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(src, "svc", ".duck", "pipeline.yaml"), FRAGMENT);
  fs.writeFileSync(path.join(src, "a.txt"), "a");
  git(src, "add", ".");
  git(src, "commit", "-qm", "init");
  setMode("HOLD");
  // Lines load at boot: make them with a first router, seed them, then start the router for the cases.
  await start();
  const names = { begin: "svc/a.txt", fail: "svc/b.txt", restart: "svc/c.txt", calls: "svc/d.txt", pass: "svc/e.txt",
    conclude: "svc/f.txt", memberfail: "svc/g.txt", wake: "svc/h.txt" };
  for (const [key, file] of Object.entries(names)) lines[key] = await makeLine(key, file);
  await stopRouter(router);
  for (const line of Object.values(lines)) seedSource(line, { planApproved: true });
  await start();
}, { timeout: 300_000 });

test.after(async () => {
  if (router) await stopRouter(router);
  fs.rmSync(root, { recursive: true, force: true });
});

test("the planner starts in its own folder with the source context, the task and the instance calls", { timeout: 150_000 }, async () => {
  const line = lines.begin;
  setMode("HOLD");
  assert.equal((await startSlot(line)).status, 201);
  const planner = await until(() => { const p = plannerOf(line); return p && p.status === "running" ? p : null; },
    "the planner runs", TURN_TRIES);
  const run = runOf(line);
  const folder = path.join(linesDir, line.id, "fragments", run.id, "lead");
  assert.equal(fs.realpathSync(planner.worktreePath), fs.realpathSync(folder));
  assert.ok(fs.existsSync(path.join(folder, ".git")));
  assert.equal(planner.fragmentRun, run.id);
  assert.equal(planner.startedBy, run.id);
  assert.equal(Object.values(run.fragments)[0].planner, planner.id);
  const log = await until(() => plannerLogs().find((t) => t.includes("FRAGMENT: 'web-coordinated'")), "the prompt log", TURN_TRIES);
  assert.match(log, /FRAGMENT: 'web-coordinated' in svc\/\.duck\/pipeline\.yaml, scope svc\//);
  assert.ok(log.includes(`SOURCE: 'impl' (instance i1), repository app, branch b/impl-${line.id}, head ${line.sourceHead}.`));
  assert.match(log, /svc\/a\.txt/);
  assert.match(log, /SOURCE REPORT:\nreport of impl/);
  assert.match(log, /Plan the docs work for the change set\./);
  assert.ok(log.includes(`/api/protocol/lines/${line.id}/instances/${planner.id}/interactions/conclude`));
  assert.ok(!log.includes('"to":"repo-checks"') && !log.includes("node 'backend-impl'"),
    "no node of the line pipeline in the calls");
  // The stop of the run worker stops the planner. The line planner hears about the run only.
  assert.equal((await call("POST", `/api/protocol/workers/${run.id}/stop`)).status, 202);
  await until(() => plannerOf(line).status === "stopped", "the planner stops");
  assert.equal(runOf(line).status, "stopped");
  await wait(300);
  const requests = requestsOf(line).map((r) => JSON.stringify(r));
  assert.equal(requests.length, 1, "one message for the line planner");
  assert.match(requests[0], /FRAGMENT RUN STOPPED/);
});

test("a planner that fails fails its fragment; the line planner gets one report through the fail edge", { timeout: 150_000 }, async () => {
  const line = lines.fail;
  setMode("FAIL");
  assert.equal((await startSlot(line)).status, 201);
  const run = await until(() => { const r = runOf(line); return r && r.status === "completed" ? r : null; },
    "the run completes", TURN_TRIES);
  assert.equal(run.verdict, "fail");
  assert.equal(Object.values(run.fragments)[0].reason, "the fragment planner ended failed without conclude");
  await until(() => reportsOf(line).length, "the slot report", TURN_TRIES);
  await wait(300);
  const reports = reportsOf(line);
  assert.equal(reports.length, 1, "no message from inside the fragment reaches the line planner");
  assert.match(reports[0], /VERDICT: FAIL/);
  assert.match(reports[0], /the fragment planner ended failed without conclude/);
  assert.equal(plannerOf(line).status, "failed");
});

test("a restart while the planner runs: the fragment goes on and the planner gets ROUTER RESTARTED", { timeout: 300_000 }, async () => {
  const line = lines.restart;
  setMode("HOLD");
  assert.equal((await startSlot(line)).status, 201);
  const before = await until(() => { const p = plannerOf(line); return p && p.status === "running" && p.sessionId ? p : null; },
    "the planner has a session", TURN_TRIES);
  setMode("TURN");
  await stopRouter(router);
  await start();
  const log = await until(() => plannerLogs().find((t) => t.includes("ROUTER RESTARTED")), "the restart turn", TURN_TRIES);
  assert.match(log, /These members stopped: none\./);
  assert.ok(log.includes(before.sessionId), "the turn belongs to the session of the planner");
  const run = runOf(line);
  assert.equal(run.status, "running");
  assert.equal(Object.values(run.fragments)[0].status, "running");
  await wait(300);
  assert.equal(requestsOf(line).length, 0, "the line planner hears nothing");
  assert.equal((await call("POST", `/api/protocol/workers/${run.id}/stop`)).status, 202);
});

// ---- The calls of the planner ----

const instancePath = (line, planner, name) =>
  `/api/protocol/lines/${line.id}/instances/${planner.id}/interactions/${name}`;
const planCall = (line, planner, name, body) => call("POST", instancePath(line, planner, name), body);
// The node ids of the fragment have the prefix of the scope: "lead" is the node of the planner.
const nodeOf = (planner, name) => planner.node.replace(/lead$/, name);
const memberOf = (line, planner, name) => readLine(line).workers.find((w) => w.node === nodeOf(planner, name));

async function startPlanner(line) {
  setMode("HOLD");
  setMember("HOLD");
  assert.equal((await startSlot(line)).status, 201);
  return until(() => { const p = plannerOf(line); return p && p.status === "running" ? p : null; }, "the planner runs", TURN_TRIES);
}
const waitWakes = (line, count) => until(() => {
  const planner = plannerOf(line);
  return (planner.pendingWakes || []).length === count ? planner : null;
}, `${count} queued wake texts`, TURN_TRIES);
// The planner ends its turn; the router delivers the queue as the next turn.
const releasePlanner = (line, text) => {
  fs.writeFileSync(releaseFile, "");
  return until(() => plannerLogs().find((t) => t.includes(text)), `a planner turn with '${text}'`, TURN_TRIES);
};

test("the planner calls: the caller, the fragment limits, the defaults and conclude", { timeout: 420_000 }, async () => {
  const line = lines.calls;
  let planner = await startPlanner(line);
  assert.ok(planner.prompt.startsWith("FRAGMENT PLANNER. You coordinate one repository fragment."));
  const log = await until(() => plannerLogs().find((t) => t.includes("FRAGMENT PLANNER.")), "the first prompt", TURN_TRIES);
  assert.match(log, /No plan approval applies to you: start the work now\./);
  const impl = nodeOf(planner, "impl");
  // The line path needs an approved plan to start the slot. The API cannot take the approval back, so the
  // line file changes while the router is down; the restart resumes the planner (it holds again).
  await until(() => plannerOf(line).sessionId, "the planner has a session", TURN_TRIES);
  await stopRouter(router);
  const meta = readLine(line);
  meta.planApproved = false;
  fs.writeFileSync(path.join(line.dir, "line.json"), JSON.stringify(meta));
  await start();
  planner = await until(() => { const p = plannerOf(line); return p && p.status === "running" ? p : null; },
    "the planner runs again", TURN_TRIES);
  // 404 and 403: the caller must be a running fragment planner of the line.
  assert.equal((await call("POST", `/api/protocol/lines/${line.id}/instances/nope/interactions/start`, {})).status, 404);
  assert.equal((await call("POST", `/api/protocol/lines/nope/instances/${planner.id}/interactions/start`, {})).status, 404);
  assert.equal((await planCall(line, planner, "nothing", {})).status, 404);
  const asImplementor = await call("POST", `/api/protocol/lines/${line.id}/instances/i1/interactions/start`, { to: impl });
  assert.equal(asImplementor.status, 403);
  assert.equal(asImplementor.body.error, "the caller is not a running fragment planner of this line");
  // The fragment limits: a node of the line, and an instance of the line.
  const outsideNode = await planCall(line, planner, "start", { to: "backend-impl", task: "x" });
  assert.equal(outsideNode.status, 403);
  assert.equal(outsideNode.body.error, "the node or instance is outside the fragment of the caller");
  const outsideSource = await planCall(line, planner, "start", { to: nodeOf(planner, "val"), source: "i1" });
  assert.equal(outsideSource.status, 403);
  // The line plan is not approved (seeded so): no plan approval applies to the planner. The defaults give
  // the repository and the head of the source.
  assert.equal(readLine(line).planApproved, false);
  const started = await planCall(line, planner, "start", { to: impl, task: "Write the docs." });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const member = memberOf(line, planner, "impl");
  assert.equal(started.body.instance.baseCommit, line.sourceHead);
  assert.equal(member.baseCommit, line.sourceHead);
  assert.equal(member.repo, "app");
  assert.deepEqual([member.fragmentRun, member.fragmentScope, member.fragmentEntry, member.fragmentNode, member.startedBy],
    [planner.fragmentRun, planner.fragmentScope, planner.node, "impl", planner.id]);
  assert.ok(Object.values(runOf(line).fragments)[0].members.includes(member.id));
  // conclude: the fields, then the members that still run.
  const maybe = await planCall(line, planner, "conclude", { verdict: "maybe", summary: "s" });
  assert.equal(maybe.status, 400);
  assert.equal(maybe.body.code, "INTERACTION_FIELDS");
  const busy = await planCall(line, planner, "conclude", { verdict: "pass", summary: "s" });
  assert.equal(busy.status, 409);
  assert.equal(busy.body.error, "members of the fragment still run");
  assert.deepEqual(busy.body.running.map((w) => w.id), [member.id]);
  assert.equal(requestsOf(line).length, 0, "nothing reaches the line planner");
  assert.equal((await call("POST", `/api/protocol/workers/${runOf(line).id}/stop`)).status, 202);
});

test("a pass: reports queue while the planner runs, then the next turn; one report for the line planner", { timeout: 540_000 }, async () => {
  const line = lines.pass;
  const planner = await startPlanner(line);
  setMember("DONE", "IMPL REPORT ONE");
  const started = await planCall(line, planner, "start", { to: nodeOf(planner, "impl"), task: "Write the docs." });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const implId = started.body.instance.workerId;
  // The report of the member waits for the end of the turn; the line planner never gets it.
  assert.match((await waitWakes(line, 1)).pendingWakes[0], /IMPL REPORT ONE/);
  assert.equal(requestsOf(line).length, 0);
  await releasePlanner(line, "IMPL REPORT ONE");
  await until(() => { const p = plannerOf(line); return p.status === "running" && !(p.pendingWakes || []).length; },
    "the queue is empty and a new turn runs", TURN_TRIES);
  setMember("DONE", "VERDICT: PASS the docs are complete");
  const checked = await planCall(line, planner, "start", { to: nodeOf(planner, "val"), source: implId,
    criteria: "The docs are complete." });
  assert.equal(checked.status, 201, JSON.stringify(checked.body));
  const valId = checked.body.instance.validatorId;
  assert.equal(readLine(line).workers.find((w) => w.id === valId).startedBy, planner.id);
  const noEdge = await planCall(line, planner, "feedback", { instance: valId, instructions: "Again." });
  assert.equal(noEdge.status, 403);
  assert.equal(noEdge.body.code, "NO_EDGE");
  assert.ok(noEdge.body.allowed.length > 0);
  await waitWakes(line, 1);
  await releasePlanner(line, "VERDICT: PASS the docs are complete");
  await until(() => plannerOf(line).status === "running", "a new turn runs", TURN_TRIES);
  const done = await planCall(line, planner, "conclude", { verdict: "pass", summary: "The docs are complete." });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual(done.body, { concluded: true, verdict: "pass" });
  await until(() => reportsOf(line).length, "the slot report", TURN_TRIES);
  await wait(300);
  const reports = reportsOf(line);
  assert.equal(reports.length, 1, "exactly one report for the line planner");
  assert.match(reports[0], /FRAGMENT REPORT/);
  assert.match(reports[0], /VERDICT: PASS/);
  // The fragment ended: the planner may not call again.
  const late = await planCall(line, planner, "start", { to: nodeOf(planner, "impl"), task: "More." });
  assert.equal(late.status, 403);
});

test("a fail: conclude fail gives one report through the fail port", { timeout: 150_000 }, async () => {
  const line = lines.conclude;
  const planner = await startPlanner(line);
  const done = await planCall(line, planner, "conclude", { verdict: "fail", summary: "The docs are not complete." });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  await until(() => reportsOf(line).length, "the slot report", TURN_TRIES);
  await wait(300);
  assert.equal(reportsOf(line).length, 1);
  assert.match(reportsOf(line)[0], /VERDICT: FAIL/);
  assert.match(reportsOf(line)[0], /The docs are not complete\./);
  assert.equal(runOf(line).verdict, "fail");
});

test("a member that fails: the planner hears it, the line planner does not, the fragment goes on", { timeout: 150_000 }, async () => {
  const line = lines.memberfail;
  const planner = await startPlanner(line);
  setMember("FAIL");
  assert.equal((await planCall(line, planner, "start", { to: nodeOf(planner, "impl"), task: "Write the docs." })).status, 201);
  const waiting = await waitWakes(line, 1);
  assert.match(waiting.pendingWakes[0], /WORKER FAILURE/);
  await wait(300);
  assert.equal(requestsOf(line).length, 0, "the line planner hears nothing");
  const run = runOf(line);
  assert.equal(run.status, "running");
  assert.equal(Object.values(run.fragments)[0].status, "running");
  assert.equal((await call("POST", `/api/protocol/workers/${run.id}/stop`)).status, 202);
});

test("a restart with a queued wake: the planner turn has ROUTER RESTARTED and the queued text", { timeout: 420_000 }, async () => {
  const line = lines.wake;
  const planner = await startPlanner(line);
  setMember("DONE", "IMPL REPORT QUEUED");
  assert.equal((await planCall(line, planner, "start", { to: nodeOf(planner, "impl"), task: "Write the docs." })).status, 201);
  await waitWakes(line, 1);
  setMode("TURN");
  await stopRouter(router);
  assert.equal(plannerOf(line).pendingWakes.length, 1, "the queue is saved");
  await start();
  const log = await until(() => plannerLogs().find((t) => t.includes("ROUTER RESTARTED") && t.includes("IMPL REPORT QUEUED")),
    "the restart turn with the queued text", TURN_TRIES);
  assert.ok(log.indexOf("ROUTER RESTARTED") < log.indexOf("IMPL REPORT QUEUED"));
  await until(() => !(plannerOf(line).pendingWakes || []).length, "the queue is empty", TURN_TRIES);
  assert.equal((await call("POST", `/api/protocol/workers/${runOf(line).id}/stop`)).status, 202);
});
