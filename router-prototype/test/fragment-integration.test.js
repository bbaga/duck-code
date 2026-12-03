"use strict";

// The line integration is blocked until the fragment slot passes on the latest run of the source.
// One router serves all cases on one line. The `claude` binary is a fake: it answers at once with the
// verdict that the file FAKE_VERDICT_FILE gives. The members of the slot run use the same fake.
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
const PIPELINE = `name: fragint
description: A planner, an implementor, a fragment slot and an integration validator.
start: planner
nodes:
  planner: { type: planner }
  backend-impl: { type: backend-implementor }
  repo-checks: { type: repo-fragment, checks: [backend-impl] }
  integration: { type: integration-validator }
edges:
  - planner -> backend-impl: start, feedback, accept
  - backend-impl -> planner: report
  - planner -> repo-checks: start
  - repo-checks.pass -> planner: report
  - repo-checks.fail -> planner: report
  - planner -> integration: start
  - integration -> planner: report
`;
// A fake agent that must stay alive ends when its parent (the router) ends.
const HOLD = 'while kill -0 "$PPID" 2>/dev/null; do sleep 1; done; exit 0';
const FAKE_CLAUDE = `#!/bin/sh
case "$1" in --version|--help|-h|login|auth|--list-models) echo "fake 1.0"; exit 0;; esac
for arg in "$@"; do
  case "$arg" in *"ROLE: PLANNER"*) ${HOLD};; esac
done
verdict=$(cat "$FAKE_VERDICT_FILE" 2>/dev/null || echo PASS)
text="Fake work done.\\n\\nVERDICT: $verdict"
printf '{"type":"system","subtype":"init","session_id":"fake-%s"}\\n' "$$"
printf '{"type":"assistant","session_id":"fake-%s","message":{"id":"m1","type":"message","role":"assistant","content":[{"type":"text","text":"%s"}]}}\\n' "$$" "$text"
printf '{"type":"result","subtype":"success","session_id":"fake-%s","is_error":false,"result":"%s"}\\n' "$$" "$text"
`;

const INTEGRATION = { to: "integration", instructions: "Merge and test." };
let root, linesDir, router, verdictFile, line;
const lines = {};

const start = async (home, bin, src) => {
  router = await startRouter(linesDir, { ROUTER_ALLOW_LOCAL_REPOS: "1", DUCK_HOME: home,
    FAKE_VERDICT_FILE: verdictFile, PATH: `${bin}:${process.env.PATH}` });
  return src;
};
const call = async (method, pathname, body) => {
  const res = await fetch(router.base + pathname, { method, headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const interact = (name, body) => call("POST", `/api/protocol/lines/${line.id}/interactions/${name}`, body);
const readLine = () => JSON.parse(fs.readFileSync(path.join(line.dir, "line.json"), "utf8"));
const runsOf = () => readLine().workers.filter((w) => w.runner === "fragment");
const startSlot = () => interact("start", { to: "repo-checks", source: "i1" });

// 2400 tries of 25 ms give one wait a 60-second budget: a fake run of the slot needs it on a loaded
// machine. The test timeout below is longer than the sum of the wait budgets of the test.
const TURN_TRIES = 2400;
async function until(fn, message, tries = 400) {
  for (let i = 0; i < tries; i++) {
    const value = await fn();
    if (value) return value;
    await wait(25);
  }
  throw new Error(`timeout: ${message}`);
}

test.before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "fragment-integration-"));
  linesDir = path.join(root, "lines");
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  verdictFile = path.join(root, "verdict");
  fs.mkdirSync(linesDir);
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(home, "pipelines"), { recursive: true });
  fs.writeFileSync(path.join(home, "pipelines", "fragint.yaml"), PIPELINE);
  fs.writeFileSync(path.join(bin, "claude"), FAKE_CLAUDE, { mode: 0o755 });
  for (const agent of ["vibe", "codex", "pi"]) {
    fs.writeFileSync(path.join(bin, agent), `#!/bin/sh\n${HOLD}\n`, { mode: 0o755 });
  }
  const src = path.join(root, "src");
  fs.mkdirSync(path.join(src, "svc", ".duck"), { recursive: true });
  git(src, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(src, "svc", ".duck", "pipeline.yaml"), FRAGMENT);
  fs.writeFileSync(path.join(src, "a.txt"), "a");
  git(src, "add", ".");
  git(src, "commit", "-qm", "init");
  fs.writeFileSync(verdictFile, "FAIL");
  // Lines load at boot: make the line with a first router, seed it, then start the router for the cases.
  await start(home, bin);
  for (const name of ["failing", "passing"]) {
    const created = await call("POST", "/api/lines", { name, pipelineName: "fragint", repos: [{ name: "app", url: src }] });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    lines[name] = { id: created.body.id, dir: path.join(linesDir, created.body.id) };
  }
  await stopRouter(router);
  for (const current of Object.values(lines)) seedSource(current);
  await start(home, bin);
}, { timeout: 300_000 });

// The source implementor has a real worktree and one commit in the scope of the fragment.
function seedSource(current) {
  line = current;
  const clone = path.join(line.dir, "repos", "app");
  const worktree = path.join(linesDir, "worktrees", line.id, "app", "impl");
  fs.mkdirSync(path.dirname(worktree), { recursive: true });
  const baseCommit = git(clone, "rev-parse", "HEAD");
  git(clone, "worktree", "add", "-q", "-b", `b/impl-${line.id}`, worktree);
  fs.writeFileSync(path.join(worktree, "svc", "a.txt"), "changed\n");
  git(worktree, "add", ".");
  git(worktree, "commit", "-qm", "change");
  const meta = readLine();
  meta.started = true;
  meta.planApproved = true;
  const harness = { harness: "claude", model: "fake-model", effort: "medium" };
  meta.nodeSettings = { "repo-checks": harness, integration: harness };
  meta.workers = [{ id: "i1", name: "impl", node: "backend-impl", role: "implementor", persona: "backend",
    status: "completed", repo: "app", branch: `b/impl-${line.id}`, runGeneration: 1,
    lastCompletedInvocationId: "inv-1", lastRunText: "report of impl", baseCommit, worktreePath: worktree }];
  fs.writeFileSync(path.join(line.dir, "line.json"), JSON.stringify(meta));
}

test.after(async () => {
  if (router) await stopRouter(router);
  fs.rmSync(root, { recursive: true, force: true });
});

test("the integration, the accept and the slot PASS follow the fragment gate", { timeout: 150_000 }, async () => {
  line = lines.failing;
  // 1. The slot gives FAIL. The accept answer has the slot warning.
  assert.equal((await startSlot()).status, 201);
  await until(() => runsOf().some((r) => r.status === "completed"), "the slot run completes", TURN_TRIES);
  assert.equal(runsOf()[0].verdict, "fail");
  const accepted = await interact("accept", { instance: "i1", reason: "Looks fine." });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.equal(accepted.body.warning,
    "fragment node 'repo-checks' has no PASS on the latest run (fragments: root); integration stays blocked");

  // 2. The accepted work does not open the gate: the integration answers 409.
  const blocked = await interact("start", INTEGRATION);
  assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
  assert.deepEqual(blocked.body.blockers.map((b) => [b.workerId, b.reason]), [["i1", "fragment-check-fail"]]);

  // 3. The slot passes on the other line: the integration starts.
  line = lines.passing;
  fs.writeFileSync(verdictFile, "PASS");
  assert.equal((await startSlot()).status, 201);
  await until(() => runsOf().some((r) => r.status === "completed" && r.verdict === "pass"), "the slot run passes", TURN_TRIES);
  assert.equal((await interact("accept", { instance: "i1", reason: "Looks fine." })).body.warning, undefined);
  const started = await interact("start", INTEGRATION);
  assert.equal(started.status, 201, JSON.stringify(started.body));
});
