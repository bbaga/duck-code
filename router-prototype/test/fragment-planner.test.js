"use strict";

// The fragment planner through a real router. The lines are made with the API, then the source implementor
// is seeded in line.json (as in fragment-runtime-server.test.js). The `claude` binary is a fake. A fake run in
// a folder under "fragments" is a fragment planner: it logs its arguments and acts as FAKE_MODE_FILE says
// (HOLD: it waits for the router, FAIL: it exits with an error, TURN: it ends the turn at once).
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
  */fragments/*) ;;
  *) ${HOLD};;
esac
log="$FAKE_LOG_DIR/planner-$$.txt"
printf '%s\\n' "$PWD" "$@" > "$log"
for arg in "$@"; do [ -f "$arg" ] && cat "$arg" >> "$log"; done
mode=$(cat "$FAKE_MODE_FILE" 2>/dev/null || echo HOLD)
printf '{"type":"system","subtype":"init","session_id":"fake-%s"}\\n' "$$"
[ "$mode" = "FAIL" ] && exit 1
text="Turn done."
printf '{"type":"assistant","session_id":"fake-%s","message":{"id":"m1","type":"message","role":"assistant","content":[{"type":"text","text":"%s"}]}}\\n' "$$" "$text"
[ "$mode" = "HOLD" ] && ${HOLD}
printf '{"type":"result","subtype":"success","session_id":"fake-%s","is_error":false,"result":"%s"}\\n' "$$" "$text"
`;

let root, linesDir, home, bin, src, router, modeFile, logDir;
const lines = {};

const start = async () => {
  router = await startRouter(linesDir, { ROUTER_ALLOW_LOCAL_REPOS: "1", DUCK_HOME: home,
    FAKE_MODE_FILE: modeFile, FAKE_LOG_DIR: logDir, PATH: `${bin}:${process.env.PATH}` });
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
const plannerLogs = () => fs.readdirSync(logDir).map((f) => fs.readFileSync(path.join(logDir, f), "utf8"));

async function until(fn, message) {
  for (let i = 0; i < 400; i++) {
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

function seedSource(line) {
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
  meta.planApproved = true;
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
  const names = { begin: "svc/a.txt", fail: "svc/b.txt", restart: "svc/c.txt" };
  for (const [key, file] of Object.entries(names)) lines[key] = await makeLine(key, file);
  await stopRouter(router);
  for (const line of Object.values(lines)) seedSource(line);
  await start();
});

test.after(async () => {
  if (router) await stopRouter(router);
  fs.rmSync(root, { recursive: true, force: true });
});

test("the planner starts in its own folder with the source context, the task and the instance calls", { timeout: 60_000 }, async () => {
  const line = lines.begin;
  setMode("HOLD");
  assert.equal((await startSlot(line)).status, 201);
  const planner = await until(() => { const p = plannerOf(line); return p && p.status === "running" ? p : null; },
    "the planner runs");
  const run = runOf(line);
  const folder = path.join(linesDir, line.id, "fragments", run.id, "lead");
  assert.equal(fs.realpathSync(planner.worktreePath), fs.realpathSync(folder));
  assert.ok(fs.existsSync(path.join(folder, ".git")));
  assert.equal(planner.fragmentRun, run.id);
  assert.equal(planner.startedBy, run.id);
  assert.equal(Object.values(run.fragments)[0].planner, planner.id);
  const log = await until(() => plannerLogs().find((t) => t.includes("FRAGMENT: 'web-coordinated'")), "the prompt log");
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

test("a planner that fails fails its fragment; the line planner gets one report through the fail edge", { timeout: 60_000 }, async () => {
  const line = lines.fail;
  setMode("FAIL");
  assert.equal((await startSlot(line)).status, 201);
  const run = await until(() => { const r = runOf(line); return r && r.status === "completed" ? r : null; },
    "the run completes");
  assert.equal(run.verdict, "fail");
  assert.equal(Object.values(run.fragments)[0].reason, "the fragment planner ended failed without conclude");
  await until(() => reportsOf(line).length, "the slot report");
  await wait(300);
  const reports = reportsOf(line);
  assert.equal(reports.length, 1, "no message from inside the fragment reaches the line planner");
  assert.match(reports[0], /VERDICT: FAIL/);
  assert.match(reports[0], /the fragment planner ended failed without conclude/);
  assert.equal(plannerOf(line).status, "failed");
});

test("a restart while the planner runs: the fragment goes on and the planner gets ROUTER RESTARTED", { timeout: 60_000 }, async () => {
  const line = lines.restart;
  setMode("HOLD");
  assert.equal((await startSlot(line)).status, 201);
  const before = await until(() => { const p = plannerOf(line); return p && p.status === "running" && p.sessionId ? p : null; },
    "the planner has a session");
  setMode("TURN");
  await stopRouter(router);
  await start();
  const log = await until(() => plannerLogs().find((t) => t.includes("ROUTER RESTARTED")), "the restart turn");
  assert.match(log, /These members stopped: none\./);
  assert.ok(log.includes(before.sessionId), "the turn belongs to the session of the planner");
  const run = runOf(line);
  assert.equal(run.status, "running");
  assert.equal(Object.values(run.fragments)[0].status, "running");
  await wait(300);
  assert.equal(requestsOf(line).length, 0, "the line planner hears nothing");
  assert.equal((await call("POST", `/api/protocol/workers/${run.id}/stop`)).status, 202);
});
