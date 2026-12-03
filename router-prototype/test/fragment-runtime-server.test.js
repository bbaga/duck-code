"use strict";

// The fragment run runtime through a real router. The lines are made with the API, then the source
// implementor is seeded in line.json. The `claude` binary is a fake: a planner run sleeps, and a
// worker run answers at once with the verdict that the file FAKE_VERDICT_FILE gives (HOLD: it sleeps).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { startRouter, stopRouter, wait } = require("./fixtures/router-process");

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
// The entry checkers: a script check (pass and fail) and a validator. Each has its own scope.
const scriptFragment = (name, run) => `name: ${name}
entry: [lint]
nodes:
  lint: { type: script-check, checks: [parent], required: true, scripts: [ { name: ok, run: "${run}", cwd: . } ] }
edges:
  - lint -> parent: report
`;
const VALIDATOR_FRAGMENT = `name: valcheck
entry: [review]
nodes:
  review: { type: backend-validator, checks: [parent], inputs: { criteria: "The change must be correct." } }
edges:
  - review -> parent: report
`;
// The nested case: a fragment with a nested slot as its entry, and a fragment that the nested slot expands.
const OUTER_FRAGMENT = `name: outer
entry: [sub]
nodes:
  sub: { type: repo-fragment, checks: [parent] }
edges:
  - sub -> parent: report
`;
const INNER_FRAGMENT = scriptFragment("inner", "true");
const PIPELINE = `name: fragtest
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
for arg in "$@"; do
  case "$arg" in *"ROLE: PLANNER"*) ${HOLD};; esac
done
verdict=$(cat "$FAKE_VERDICT_FILE" 2>/dev/null || echo PASS)
if [ "$verdict" = "HOLD" ]; then ${HOLD}; fi
text="Fake work done.\\n\\nVERDICT: $verdict"
printf '{"type":"system","subtype":"init","session_id":"fake-%s"}\\n' "$$"
printf '{"type":"assistant","session_id":"fake-%s","message":{"id":"m1","type":"message","role":"assistant","content":[{"type":"text","text":"%s"}]}}\\n' "$$" "$text"
printf '{"type":"result","subtype":"success","session_id":"fake-%s","is_error":false,"result":"%s"}\\n' "$$" "$text"
`;

let root, linesDir, home, bin, src, nestedSrc, router, verdictFile;
const lines = {};

const start = async () => {
  router = await startRouter(linesDir, { ROUTER_ALLOW_LOCAL_REPOS: "1", DUCK_HOME: home,
    FAKE_VERDICT_FILE: verdictFile, PATH: `${bin}:${process.env.PATH}` });
};
const call = async (method, pathname, body) => {
  const res = await fetch(router.base + pathname, { method, headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const setVerdict = (value) => fs.writeFileSync(verdictFile, value);
const readLine = (line) => JSON.parse(fs.readFileSync(path.join(line.dir, "line.json"), "utf8"));
const runOf = (line) => readLine(line).workers.find((w) => w.runner === "fragment");
const memberOf = (line, node) => readLine(line).workers.find((w) => w.fragmentNode === node && !w.runner);
const startSlot = (line) => call("POST", `/api/protocol/lines/${line.id}/interactions/start`,
  { to: "repo-checks", source: "i1" });

async function until(fn, message) {
  for (let i = 0; i < 400; i++) {
    const value = await fn();
    if (value) return value;
    await wait(25);
  }
  throw new Error(`timeout: ${message}`);
}
const requestsOf = (line) => {
  const meta = readLine(line);
  return [meta.activePlannerRequest, ...(meta.plannerQueue || [])].filter(Boolean);
};
const reportsOf = (line) => requestsOf(line).map((r) => JSON.stringify(r));

// The first state event of the line SSE route, as the dashboard gets it.
async function stateOf(line) {
  const controller = new AbortController();
  const res = await fetch(`${router.base}/api/lines/${line.id}/events`, { signal: controller.signal });
  const reader = res.body.getReader();
  let text = "";
  try {
    while (!/event: state\ndata: .*\n\n/.test(text)) {
      const { value, done } = await reader.read();
      if (done) break;
      text += Buffer.from(value).toString("utf8");
    }
  } finally {
    controller.abort();
  }
  return JSON.parse(text.match(/event: state\ndata: (.*)\n\n/)[1]);
}

// Makes a line with the API. The seed adds the source implementor "impl" with a real worktree and one commit.
async function makeLine(name, changedFile, url = src) {
  const created = await call("POST", "/api/lines", { name, pipelineName: "fragtest", repos: [{ name: "app", url }] });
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
  line.sourceHead = git(worktree, "rev-parse", "HEAD");
  const meta = readLine(line);
  meta.started = true;
  meta.planApproved = true;
  // The members take their harness from the slot: they run on the fake claude.
  meta.nodeSettings = { "repo-checks": { harness: "claude", model: "fake-model", effort: "medium" } };
  meta.workers = [{ id: "i1", name: "impl", node: "backend-impl", role: "implementor", persona: "backend",
    status: "completed", repo: "app", branch: `b/impl-${line.id}`, runGeneration: 1,
    lastCompletedInvocationId: "inv-1", lastRunText: "report of impl", baseCommit, worktreePath: worktree }];
  fs.writeFileSync(path.join(line.dir, "line.json"), JSON.stringify(meta));
}

test.before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "fragment-runtime-server-"));
  linesDir = path.join(root, "lines");
  home = path.join(root, "home");
  bin = path.join(root, "bin");
  verdictFile = path.join(root, "verdict");
  fs.mkdirSync(linesDir);
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(home, "pipelines"), { recursive: true });
  fs.writeFileSync(path.join(home, "pipelines", "fragtest.yaml"), PIPELINE);
  fs.writeFileSync(path.join(bin, "claude"), FAKE_CLAUDE, { mode: 0o755 });
  for (const agent of ["vibe", "codex", "pi"]) {
    fs.writeFileSync(path.join(bin, agent), `#!/bin/sh\n${HOLD}\n`, { mode: 0o755 });
  }
  src = path.join(root, "src");
  fs.mkdirSync(path.join(src, "svc", ".duck"), { recursive: true });
  git(src, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(src, "svc", ".duck", "pipeline.yaml"), FRAGMENT);
  fs.writeFileSync(path.join(src, "a.txt"), "a");
  for (const [scope, text] of [["chk", scriptFragment("scriptpass", "true")], ["chkf", scriptFragment("scriptfail", "false")],
    ["val", VALIDATOR_FRAGMENT]]) {
    fs.mkdirSync(path.join(src, scope, ".duck"), { recursive: true });
    fs.writeFileSync(path.join(src, scope, ".duck", "pipeline.yaml"), text);
  }
  git(src, "add", ".");
  git(src, "commit", "-qm", "init");
  nestedSrc = path.join(root, "nested-src");
  for (const [scope, text] of [["", OUTER_FRAGMENT], ["apps/web", INNER_FRAGMENT]]) {
    fs.mkdirSync(path.join(nestedSrc, scope, ".duck"), { recursive: true });
    fs.writeFileSync(path.join(nestedSrc, scope, ".duck", "pipeline.yaml"), text);
  }
  git(nestedSrc, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(nestedSrc, "a.txt"), "a");
  git(nestedSrc, "add", ".");
  git(nestedSrc, "commit", "-qm", "init");
  setVerdict("PASS");
  // Lines load at boot: make them with a first router, seed them, then start the router for the cases.
  await start();
  const names = { pass: "svc/a.txt", fail: "svc/b.txt", outside: "other.txt", restart: "svc/c.txt",
    stop: "svc/d.txt", state: "svc/e.txt" };
  for (const [key, file] of Object.entries(names)) lines[key] = await makeLine(key, file);
  const entryNames = { scriptPass: "chk/a.txt", scriptFail: "chkf/a.txt", validator: "val/a.txt" };
  for (const [key, file] of Object.entries(entryNames)) lines[key] = await makeLine(key, file);
  lines.nested = await makeLine("nested", "apps/web/a.js", nestedSrc);
  await stopRouter(router);
  for (const line of Object.values(lines)) seedSource(line);
  await start();
});

test.after(async () => {
  if (router) await stopRouter(router);
  fs.rmSync(root, { recursive: true, force: true });
});

test("PASS: the member starts at the source head, and the planner gets one report through the pass edge", { timeout: 60_000 }, async () => {
  const line = lines.pass;
  setVerdict("PASS");
  assert.equal((await startSlot(line)).status, 201);
  const reports = await until(() => { const r = reportsOf(line); return r.length ? r : null; }, "the slot report");
  await wait(300);
  assert.equal(requestsOf(line).length, 1, "one request: no member report reaches the planner");
  assert.equal(reports.length, 1);
  assert.match(reports[0], /FRAGMENT REPORT/);
  assert.match(reports[0], /VERDICT: PASS/);
  const docs = memberOf(line, "docs");
  assert.equal(docs.baseCommit, line.sourceHead);
  assert.equal(docs.name, "impl-root-docs");
  const run = runOf(line);
  assert.equal(run.status, "completed");
  assert.equal(run.verdict, "pass");
  assert.equal(docs.startedBy, run.id);
});

test("FAIL: a failing checker gives one report through the fail edge", { timeout: 60_000 }, async () => {
  const line = lines.fail;
  setVerdict("FAIL");
  assert.equal((await startSlot(line)).status, 201);
  await until(() => reportsOf(line).length, "the slot report");
  await wait(300);
  const reports = reportsOf(line);
  assert.equal(reports.length, 1);
  assert.match(reports[0], /FRAGMENT REPORT/);
  assert.match(reports[0], /VERDICT: FAIL/);
  assert.equal(runOf(line).verdict, "fail");
});

test("no applicable fragment: the slot completes at once with PASS", { timeout: 60_000 }, async () => {
  const line = lines.outside;
  assert.equal((await startSlot(line)).status, 201);
  const reports = await until(() => { const r = reportsOf(line); return r.length ? r : null; }, "the slot report");
  assert.equal(reports.length, 1);
  assert.match(reports[0], /no fragment applies to this change set/);
  assert.match(reports[0], /VERDICT: PASS/);
  assert.equal(runOf(line).status, "completed");
});

test("restart while a member runs: the fragment fails and the planner gets one fail report", { timeout: 60_000 }, async () => {
  const line = lines.restart;
  setVerdict("HOLD");
  assert.equal((await startSlot(line)).status, 201);
  await until(() => { const m = memberOf(line, "docs"); return m && m.status === "running"; }, "the member runs");
  await stopRouter(router);
  await start();
  const run = await until(() => { const r = runOf(line); return r && r.status === "completed" ? r : null; },
    "the run completes after the load");
  assert.equal(run.verdict, "fail");
  assert.equal(Object.values(run.fragments)[0].reason, "the router restarted while the member ran");
  const reports = await until(() => { const r = reportsOf(line); return r.length ? r : null; }, "the slot report");
  assert.equal(reports.length, 1);
  assert.match(reports[0], /VERDICT: FAIL/);
  assert.match(reports[0], /the router restarted while the member ran/);
});

test("stop of the run worker stops its members", { timeout: 60_000 }, async () => {
  const line = lines.stop;
  setVerdict("HOLD");
  assert.equal((await startSlot(line)).status, 201);
  await until(() => { const m = memberOf(line, "docs"); return m && m.status === "running"; }, "the member runs");
  const run = runOf(line);
  assert.equal((await call("POST", `/api/protocol/workers/${run.id}/stop`)).status, 202);
  await until(() => memberOf(line, "docs").status === "stopped", "the member stops");
  assert.equal(runOf(line).status, "stopped");
});

test("the dashboard state shows the fragments of the run and the fields of the members", { timeout: 60_000 }, async () => {
  const line = lines.state;
  setVerdict("HOLD");
  assert.equal((await startSlot(line)).status, 201);
  await until(() => { const m = memberOf(line, "docs"); return m && m.status === "running"; }, "the member runs");
  const state = await stateOf(line);
  const run = state.workers.find((w) => w.runner === "fragment");
  assert.equal(run.status, "running");
  assert.equal(run.fragments.length, 1);
  const [fragment] = run.fragments;
  assert.deepEqual([fragment.name, fragment.file, fragment.scopePath, fragment.status, fragment.reason],
    ["root", "svc/.duck/pipeline.yaml", "svc/", "running", null]);
  const docs = state.workers.find((w) => w.fragmentNode === "docs");
  assert.equal(fragment.members[0], docs.id);
  assert.equal(docs.fragmentRun, run.id);
  assert.equal(docs.startedBy, run.id);
  assert.ok(docs.fragmentScope && docs.fragmentEntry);
  const plain = state.workers.find((w) => w.id === "i1");
  assert.equal(plain.fragmentRun, undefined);
  assert.equal((await call("POST", `/api/protocol/workers/${run.id}/stop`)).status, 202);
});

// The dashboard state of the run: no fragment is "running", and no member report reached the line planner queue.
async function assertEntryEnded(line, suffix, verdict) {
  const reports = await until(() => { const r = reportsOf(line); return r.length ? r : null; }, "the slot report");
  await wait(300);
  assert.equal(requestsOf(line).length, 1, "one request: no member report reaches the planner");
  assert.equal(reports.length, 1);
  assert.match(reports[0], /FRAGMENT REPORT/);
  assert.match(reports[0], new RegExp(`VERDICT: ${verdict}`));
  const state = await stateOf(line);
  const run = state.workers.find((w) => w.runner === "fragment" && w.node === "repo-checks");
  assert.equal(run.verdict, suffix);
  assert.ok(run.fragments.length >= 1);
  for (const fragment of run.fragments) assert.notEqual(fragment.status, "running");
  return run;
}

test("script-check entry PASS: the report reaches the run and the fragment ends", { timeout: 60_000 }, async () => {
  const line = lines.scriptPass;
  assert.equal((await startSlot(line)).status, 201);
  const run = await assertEntryEnded(line, "pass", "PASS");
  assert.equal(run.fragments[0].status, "pass");
});

test("script-check entry FAIL: the report reaches the run and the fragment fails", { timeout: 60_000 }, async () => {
  const line = lines.scriptFail;
  assert.equal((await startSlot(line)).status, 201);
  const run = await assertEntryEnded(line, "fail", "FAIL");
  assert.equal(run.fragments[0].status, "fail");
});

test("validator entry that checks the parent: PASS reaches the run", { timeout: 60_000 }, async () => {
  const line = lines.validator;
  setVerdict("PASS");
  assert.equal((await startSlot(line)).status, 201);
  const run = await assertEntryEnded(line, "pass", "PASS");
  assert.equal(run.fragments[0].status, "pass");
});

test("nested slot entry: the nested run result reaches the parent run", { timeout: 60_000 }, async () => {
  const line = lines.nested;
  assert.equal((await startSlot(line)).status, 201);
  const run = await assertEntryEnded(line, "pass", "PASS");
  assert.equal(run.fragments[0].status, "pass");
  const runs = readLine(line).workers.filter((w) => w.runner === "fragment");
  assert.equal(runs.length, 2, "the parent run and the nested run");
  for (const each of runs) assert.equal(each.status, "completed");
});
