"use strict";

// Code mode: the protocol calls as tsbox functions (code-mode.js).
// The prompt tests need nothing; the router tests need the tsbox package and
// its engine (TSBOX_ENGINE_PATH and TSBOX_ENGINE_SHA256) and are skipped without them.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { loadBuiltinPipeline } = require("../line-graph");
const { protocolSection } = require("../prompt-builder");
const { callerApi, codeSection, functionName } = require("../code-mode");
const { startRouter, stopRouter } = require("./fixtures/router-process");

const root = path.join(__dirname, "..");
const graph = loadBuiltinPipeline("default", fs, root);

let tsboxInstalled = true;
try { require.resolve("@bbaga/tsbox"); } catch { tsboxInstalled = false; }
const engineSet = Boolean(process.env.TSBOX_ENGINE_PATH && process.env.TSBOX_ENGINE_SHA256);
const skipRouter = tsboxInstalled && engineSet ? false : "needs @bbaga/tsbox and TSBOX_ENGINE_PATH/TSBOX_ENGINE_SHA256";

// ---- Prompts ----

test("without tsbox installed, code mode falls back to the curl calls", { skip: tsboxInstalled ? "tsbox is installed" : false }, () => {
  assert.equal(protocolSection(graph, "planner", "http://x", "l", { codeMode: true }),
    protocolSection(graph, "planner", "http://x", "l", { codeMode: false }));
});

test("function names join the interaction and the target node", () => {
  assert.equal(functionName("start", "backend-impl"), "start_backend_impl");
  assert.equal(functionName("conclude", null), "conclude");
});

test("the planner's api lists the same calls as the curl section", { skip: tsboxInstalled ? false : "needs @bbaga/tsbox" }, () => {
  const calls = callerApi(graph, "planner");
  assert.deepEqual(calls.map((c) => c.fn), [
    "start_backend_impl", "start_frontend_impl", "start_backend_val", "start_frontend_val", "start_integration",
    "feedback_backend_impl", "feedback_frontend_impl", "accept_backend_impl", "accept_frontend_impl",
  ]);
  const curl = protocolSection(graph, "planner", "http://localhost:7788", "line-1", { codeMode: false });
  for (const c of calls) {
    assert.ok(curl.includes(`### ${c.interaction}: node '${c.node}'`), c.fn);
  }
  const start = calls.find((c) => c.fn === "start_backend_impl");
  assert.deepEqual(start.fields.map((f) => [f.name, f.optional]),
    [["trackerTicket", true], ["task", false], ["repo", false], ["base", true], ["name", true]]);
});

test("in code mode the calls section holds the declarations and one execute command", { skip: tsboxInstalled ? false : "needs @bbaga/tsbox" }, () => {
  const s = protocolSection(graph, "planner", "http://localhost:7788", "line-1", { codeMode: true });
  assert.ok(s.startsWith("## Calls\n\nMake calls by running a short TypeScript script on the router."));
  assert.ok(s.includes("curl -s -X POST http://localhost:7788/api/protocol/lines/line-1/code/execute"));
  assert.ok(s.includes('{"code":"return await api.start_backend_impl({ task: input.task, repo: input.repo })","input":{"task":"<task>","repo":"<repo>"}}'));
  assert.ok(s.includes("  start_backend_impl(input: {\n"));
  assert.ok(s.includes("  /** Ticket id that every branch name must start with. (string ^[A-Z]+-[0-9]+$) */\n  trackerTicket?: string;"));
  assert.ok(s.includes("  feedback_frontend_impl(input: {"));
  assert.ok(s.includes('If a call fails with 409 "plan not approved"'));
  assert.ok(!s.includes("/interactions/"), "no curl calls left");
  assert.equal(s, codeSection(graph, "planner", "http://localhost:7788/api/protocol/lines/line-1/code"));
});

test("the planner template follows the mode of the calls", { skip: tsboxInstalled ? false : "needs @bbaga/tsbox" }, () => {
  const { buildPrompt, plannerRouterValues } = require("../prompt-builder");
  const line = { id: "line-1", name: "Alpha" };
  const prompt = (codeMode) => buildPrompt(graph, graph.start,
    plannerRouterValues({ line, nodeId: graph.start, port: 7788, workerCap: 8, graph, codeMode }), { task: "Build it." });
  const code = prompt(true);
  assert.ok(code.includes("start independent tasks in parallel (several calls in one script, with Promise.all);"));
  assert.ok(code.includes('each start function in the section "Calls"'));
  assert.ok(code.includes('The section "Calls" gives the address of\n   the declarations of the allowed calls and their fields.'));
  assert.ok(code.includes("/api/protocol/lines/line-1/code/execute"));
  for (const old of ["several curl calls", "each start block", "/api/protocol/lines/line-1/interactions"]) {
    assert.ok(!code.includes(old), `code mode still says: ${old}`);
  }
  const curl = prompt(false);
  assert.ok(curl.includes("start independent tasks in parallel (several curl calls);"));
  assert.ok(curl.includes('each start block in the section "Calls"'));
  assert.ok(curl.includes("GET http://localhost:7788/api/protocol/lines/line-1/interactions to\n   see the allowed calls and their fields."));
  assert.ok(!curl.includes("/code/"));
});

test("a node that is not a coordinator gets no calls section in either mode", () => {
  for (const mode of [true, false]) {
    assert.equal(protocolSection(graph, "backend-impl", "http://x", "l", { codeMode: mode }), "");
  }
});

// ---- The router ----

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args],
  { encoding: "utf8" }).trim();

async function call(base, method, pathname, body) {
  const res = await fetch(base + pathname, { method, headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, type: res.headers.get("content-type"), text, body: json };
}

let tmp, router, src;
const lineId = "code-line";

function seedLine(linesDir, id) {
  const lineDir = path.join(linesDir, id);
  fs.mkdirSync(lineDir);
  const clone = path.join(lineDir, "repos", "api");
  execFileSync("git", ["clone", "-q", src, clone]);
  git(clone, "branch", "b/impl", "origin/b/impl");
  const meta = { id, name: id, layout: 2, started: true, planApproved: true,
    repos: [{ name: "api", url: src, path: clone }],
    workers: [{ id: `${id}-i1`, name: "impl", node: "backend-impl", persona: "backend", role: "implementor",
      status: "completed", repo: "api", branch: "b/impl", runGeneration: 1,
      lastCompletedInvocationId: "inv-1", lastRunText: "report", sessionId: "sess-1", harness: "claude", overrides: { harness: "claude" },
      worktreePath: clone }],
    graph: JSON.parse(JSON.stringify(graph)) };
  fs.writeFileSync(path.join(lineDir, "line.json"), JSON.stringify(meta));
}

test.before(async () => {
  if (skipRouter) return;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "code-mode-"));
  const linesDir = path.join(tmp, "lines");
  fs.mkdirSync(linesDir);
  src = path.join(tmp, "src", "api");
  fs.mkdirSync(src, { recursive: true });
  git(src, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(src, "a.txt"), "a");
  git(src, "add", ".");
  git(src, "commit", "-qm", "init");
  git(src, "branch", "b/impl");
  seedLine(linesDir, lineId);
  router = await startRouter(linesDir);
});

test.after(async () => {
  if (router) await stopRouter(router);
});

const code = (p) => `/api/protocol/lines/${lineId}/code${p}`;
const exec = (codeText, input) => call(router.base, "POST", code("/execute"), input === undefined ? { code: codeText } : { code: codeText, input });

test("the router serves the planner's declarations", { skip: skipRouter }, async () => {
  const r = await call(router.base, "GET", code("/api.d.ts"));
  assert.equal(r.status, 200);
  assert.equal(r.type, "application/typescript; charset=utf-8");
  assert.ok(r.text.includes("  start_backend_impl(input: {"));
  assert.ok(r.text.endsWith("declare const input: any;\n"));
});

test("a script starts an instance like POST .../interactions/start does", { skip: skipRouter }, async () => {
  const viaCode = await exec("return await api.start_frontend_impl({ task: input.task, repo: 'api', name: 'cm-code', trackerTicket: 'ABC-1' })",
    { task: "build it" });
  assert.equal(viaCode.status, 200, viaCode.text);
  assert.equal(viaCode.body.error, undefined, viaCode.body.error);
  assert.equal(viaCode.body.hostCalls, 1);
  const viaHttp = await call(router.base, "POST", `/api/protocol/lines/${lineId}/interactions/start`,
    { to: "frontend-impl", task: "build it", repo: "api", name: "cm-http", trackerTicket: "ABC-1" });
  assert.equal(viaHttp.status, 201, viaHttp.text);
  const a = viaCode.body.result;
  const b = viaHttp.body;
  assert.deepEqual(Object.keys(a).sort(), Object.keys(b).sort());
  assert.equal(a.instance.branch.replace("cm-code", "N"), b.instance.branch.replace("cm-http", "N"));
});

test("optional fields left empty keep the router's defaults", { skip: skipRouter }, async () => {
  const r = await exec("const i = await api.start_backend_impl({ task: 'x', repo: 'api', name: 'cm-empty', trackerTicket: '', base: '' }); return i.instance.branch");
  assert.equal(r.body.error, undefined, r.body.error);
  assert.match(r.body.result, /cm-empty/);
});

test("several calls in one script", { skip: skipRouter }, async () => {
  const r = await exec(`const [a, b] = await Promise.all([
    api.start_backend_impl({ task: 't1', repo: 'api', name: 'cm-p1' }),
    api.start_backend_impl({ task: 't2', repo: 'api', name: 'cm-p2' }),
  ]);
  return [typeof a.instance.workerId, typeof b.instance.workerId];`);
  assert.equal(r.body.error, undefined, r.body.error);
  assert.deepEqual(r.body.result, ["string", "string"]);
  assert.equal(r.body.hostCalls, 2);
});

test("a refused call throws with the router's answer", { skip: skipRouter }, async () => {
  const r = await exec("return await api.start_backend_impl({ task: 'x' })");
  assert.match(r.body.error, /the router answered 400: .*"missing":\[\{"field":"repo"/);
  const caught = await exec("try { await api.start_backend_impl({ task: 'x' }) } catch (e) { return 'caught' }");
  assert.equal(caught.body.result, "caught");
});

test("unknown fields and functions are refused before the router sees them", { skip: skipRouter }, async () => {
  const extra = await exec("return await api.start_backend_impl({ task: 'x', repo: 'api', persona: 'evil' })");
  assert.match(extra.body.error, /invalid input for start_backend_impl: json: unknown field "persona"/);
  const missing = await exec("return await api.conclude({})");
  assert.match(missing.body.error, /not a function/);
});

test("register once, run many times", { skip: skipRouter }, async () => {
  const reg = await call(router.base, "POST", code("/scripts"), { code: "return Object.keys(api).length" });
  assert.equal(reg.status, 200);
  const run = await call(router.base, "POST", code(`/scripts/${reg.body.scriptId}/run`), {});
  assert.equal(run.body.result, 9);
});

test("unknown lines and instances are refused", { skip: skipRouter }, async () => {
  const line = await call(router.base, "POST", "/api/protocol/lines/ghost/code/execute", { code: "return 1" });
  assert.equal(line.status, 404);
  const inst = await call(router.base, "POST", `/api/protocol/lines/${lineId}/instances/ghost/code/execute`, { code: "return 1" });
  assert.equal(inst.status, 404);
  const notPlanner = await call(router.base, "POST", `/api/protocol/lines/${lineId}/instances/${lineId}-i1/code/execute`, { code: "return 1" });
  assert.equal(notPlanner.status, 403);
  assert.equal(notPlanner.body.error, "the caller is not a running fragment planner of this line");
});

test("code mode switched off answers 503", { skip: skipRouter }, async () => {
  const linesDir = fs.mkdtempSync(path.join(os.tmpdir(), "code-mode-off-"));
  seedLine(linesDir, "off-line");
  const off = await startRouter(linesDir, { ROUTER_CODE_MODE: "0" });
  try {
    const r = await call(off.base, "POST", "/api/protocol/lines/off-line/code/execute", { code: "return 1" });
    assert.equal(r.status, 503);
    assert.match(r.body.error, /code mode is off/);
  } finally {
    await stopRouter(off);
  }
});
