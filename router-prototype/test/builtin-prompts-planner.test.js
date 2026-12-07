"use strict";

// These tests check the curl calls of the prompts; code mode (code-mode.js) has its own tests.
process.env.ROUTER_CODE_MODE = "0";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { loadBuiltinPipeline } = require("../line-graph");
const { buildPrompt, buildPromptParts, plannerRouterValues, protocolSection } = require("../prompt-builder");

const root = path.join(__dirname, "..");
const line = { id: "line-1", name: "Alpha" };
const plannerPrompt = (graph, task = "Build the thing.", extra = {}) => buildPrompt(graph, graph.start,
  plannerRouterValues({ line, nodeId: graph.start, port: 7788, workerCap: 8, graph }), { task, ...extra });

const graph = loadBuiltinPipeline("default", fs, root);
const type = graph.types.planner;

test("planner header", () => {
  assert.equal(type.session, "resume");
  assert.equal(type.workspace, "coordinator");
  assert.equal(type.outcome, "none");
  assert.equal(type.coordinator, true);
  assert.deepEqual(Object.keys(type.fields).sort(), ["task", "trackerTicket"]);
  assert.equal(type.fields.trackerTicket.optional, true);
});

test("the planner prompt keeps the role, task and tracker ticket sentences", () => {
  const text = plannerPrompt(graph, "Build the thing.", { trackerTicket: "ABC-123" });
  assert.ok(text.startsWith("PLANNER-ONLY RULES\n"));
  assert.ok(text.includes("You are the PLANNER of factory line 'Alpha' (id line-1).\nBuild the thing."));
  assert.ok(text.includes("Tracker ticket: ABC-123. Require each related implementor branch to begin with exactly ABC-123."));
  assert.ok(!plannerPrompt(graph).includes("Tracker ticket:"));
  assert.ok(text.includes("Never infer approval from continue."));
  assert.ok(text.includes("## Harness readiness"));
});

test("the planner prompt carries the review-size policy", () => {
  const text = plannerPrompt(graph);
  assert.ok(text.includes("The review-size target counts from it."));
  assert.ok(!text.includes("500-line limit"));
  assert.ok(text.includes("Plan small, independently testable PRs."));
  assert.ok(text.includes("Separate commits on one branch are still one measured change set"));
  assert.ok(text.includes("never reset a base to hide unreviewed work"));
  assert.ok(text.includes("CHANGESET OVERSIZE WARNING"));
  assert.ok(text.includes("Respond with real decomposition"));
  assert.ok(text.includes("give a stacked child the\n   validated parent SHA as \"base\""));
  assert.ok(text.includes("Never split solely to pass the count"));
  assert.ok(text.includes("never ask an\n   implementor to compress or minify readable work"));
  assert.ok(text.includes("record the task and its rationale in plan.md and in the\n   validator criteria"));
});

test("the protocol markers wrap the factory protocol and the generated section", () => {
  const b = type.body;
  const s = b.indexOf("<!-- protocol:start -->\n## Factory protocol");
  const e = b.indexOf("<!-- protocol:end -->");
  assert.ok(s >= 0 && e > s);
  assert.ok(b.slice(s, e).includes("{{protocol}}"));
  assert.ok(b.slice(s, e).includes("6. Integration:"));
  assert.ok(b.slice(e).startsWith("<!-- protocol:end -->\n\n## Work registry"));
});

test("the generic steps stay and the old reply and route text is gone", () => {
  const text = plannerPrompt(graph);
  for (const sentence of [
    "After writing plan.md, reply with a short summary and STOP.",
    "When you receive PLAN APPROVED",
    "A maximum of 8 workers AND validators runs at the same",
    "http://localhost:7788/api/protocol/workers/<workerId>/remove",
    "NEVER commit to or push the main/master branch yourself.",
    "Removing DISCARDS the worker's local work",
    "http://localhost:7788/api/protocol/lines/line-1/repos",
  ]) assert.ok(text.includes(sentence), `missing: ${sentence}`);
  for (const old of ["SKIP VALIDATION", "/workers \\", "/continue", "/integration "]) {
    assert.ok(!text.includes(old), `old text left: ${old}`);
  }
});

test("the generated section lists every allowed call of the default graph", () => {
  const section = protocolSection(graph, "planner", "http://localhost:7788", "line-1");
  assert.ok(plannerPrompt(graph).includes(section));
  const heads = section.split("\n").filter((l) => l.startsWith("### "));
  assert.deepEqual(heads, [
    "### start: node 'backend-impl'", "### start: node 'frontend-impl'",
    "### start: node 'backend-val'", "### start: node 'frontend-val'", "### start: node 'integration'",
    "### feedback: node 'backend-impl'", "### feedback: node 'frontend-impl'",
    "### accept: node 'backend-impl'", "### accept: node 'frontend-impl'",
  ]);
  assert.ok(section.includes(
    "curl -s -X POST http://localhost:7788/api/protocol/lines/line-1/interactions/start \\\n" +
    "  -H 'Content-Type: application/json' \\\n" +
    "  -d '{\"to\":\"backend-val\",\"criteria\":\"<criteria>\",\"source\":\"<source>\"}'"));
  assert.ok(section.includes("- source (instance of backend-val-source".replace("backend-val-source", "backend-impl") + ", required):"));
  assert.ok(section.includes("- instructions (text, required): The corrected or additional instructions"));
  assert.ok(section.includes("- reason (string, required): Why the work needs no check."));
  assert.ok(section.includes("-d '{\"instructions\":\"<instructions>\",\"instance\":\"<instance>\"}'"));
});

test("a small custom graph lists only the calls that have an edge", () => {
  const small = JSON.parse(JSON.stringify(graph));
  small.edges = small.edges.filter((e) => e.from !== "planner" || e.to === "backend-impl" || e.to === "backend-val");
  for (const e of small.edges) if (e.from === "planner" && e.to === "backend-impl") e.interactions = ["start", "feedback"];
  const section = protocolSection(small, "planner", "http://localhost:7788", "line-1");
  const heads = section.split("\n").filter((l) => l.startsWith("### "));
  assert.deepEqual(heads, ["### start: node 'backend-impl'", "### start: node 'backend-val'",
    "### feedback: node 'backend-impl'"]);
  assert.ok(!section.includes("interactions/accept"));
  assert.ok(!section.includes("frontend"));
  assert.ok(!section.includes("integration"));
});

test("only a coordinator gets a protocol section", () => {
  for (const id of ["backend-impl", "frontend-impl", "backend-val", "frontend-val", "integration"]) {
    assert.equal(protocolSection(graph, id, "http://localhost:7788", "line-1"), "");
  }
  assert.throws(() => protocolSection(graph, "ghost", "u", "l"), /unknown node/);
});

test("the role part of the planner holds the rules and the task part the request", () => {
  const rv = plannerRouterValues({ line, nodeId: graph.start, port: 7788, workerCap: 8, graph });
  const p = buildPromptParts(graph, graph.start, rv, { task: "Build X." });
  assert.ok(p.role.startsWith("PLANNER-ONLY RULES"));
  assert.ok(p.task.startsWith("Build X."));
  assert.ok(p.task.includes("## Calls"));
});

test("the protocol has gate lines only for required and after nodes", () => {
  const { resolvePipelineDefinition } = require("../resolve-pipeline");
  const { buildCatalog } = require("../plugin-catalog");
  const text = `name: duck-ci
start: planner
nodes:
  planner: { type: planner }
  backend-impl: { type: backend-implementor }
  backend-val: { type: backend-validator, checks: [backend-impl], after: [ci] }
  ci: { type: script-check, checks: [backend-impl], required: true, scripts: [{ name: unit, run: "true" }] }
edges:
  - planner -> backend-impl: start, feedback, accept
  - backend-impl -> planner: report
  - planner -> [backend-val, ci]: start
  - "[backend-val, ci] -> planner: report"
`;
  const catalog = buildCatalog({ builtInDir: root });
  catalog.pipelines["duck-ci"] = { layer: "managed", text };
  const ci = resolvePipelineDefinition("duck-ci", catalog);
  const withGates = protocolSection(ci, "planner", "http://r", "l1");
  assert.ok(withGates.includes("Before integration, node 'ci' must PASS on the latest run of every instance of: backend-impl."));
  assert.ok(withGates.includes("Start 'backend-val' on an instance only after ci passed on its latest run."));
  const plain = protocolSection(graph, graph.start, "http://r", "l1");
  assert.ok(!plain.includes("## Gates"));
  assert.ok(!plain.includes("Before integration, node"));
});

const crypto = require("node:crypto");
const { wrapPlannerTurn } = require("../planner-turn");
const sha = (text) => crypto.createHash("sha256").update(text).digest("hex");
const prompt = (name) => {
  const g = loadBuiltinPipeline(name, fs, root);
  return plannerPrompt(g, "Build.", { trackerTicket: "AB-1" });
};

test("the default and minimal prompts are byte-equal to the prompts before optional nodes", () => {
  // The hashes come from the prompts rendered at commit 5f0a3b7.
  assert.equal(sha(prompt("default")), "085a3776bf1060090ca95a136ddd312b3ff7c6494d1677e31dbf08d2fadd8045");
  assert.equal(sha(prompt("minimal")), "51dec23351fe842910c82a8b3311d0cdac85ae4c60e9a81b683fc7e0cb354627");
});

test("planner-only: the plan-only text and no validator or integration step", () => {
  const text = prompt("planner-only");
  assert.ok(text.includes("This pipeline has no worker node. Plan only: write plan.md, commit it, and report the plan to the user."));
  assert.ok(!/validat/i.test(text), "no validator text");
  assert.ok(!/integration/i.test(text), "no integration text");
  assert.ok(!text.includes("5. Validation loop"));
  assert.ok(!text.includes("6. Integration"));
  assert.ok(!text.includes("After approval, spawn implementors"));
});

test("implement-only: the no-checker and no-integration text", () => {
  const text = prompt("implement-only");
  assert.ok(text.includes('This pipeline has no checker node. Read each IMPLEMENTOR REPORT. Then call "accept" or "feedback".'));
  assert.ok(text.includes("This pipeline has no integration node. When you accept all work, report the accepted branches and commits to the user. Do not merge them."));
  assert.ok(text.includes("Require an accepted result for each task before completion claims."));
  assert.ok(!text.includes("Reserve merges, acceptance tests"));
  assert.ok(!text.includes("5. Validation loop"));
  assert.ok(text.includes("After approval, spawn implementors"));
});

test("wrapPlannerTurn: the claim rule changes only without checker and integration", () => {
  const args = { lineId: "l", approved: true, workdir: "/w" };
  const strip = (t) => t.replace(/planner-turn\/[0-9a-f]+/, "");
  assert.equal(sha(strip(wrapPlannerTurn("x", args))), "7b7d3f80c663bb81bd52107113e783598f08e326ac638f0c348ac90f797645c7");
  const full = { implementor: true, checker: true, integration: true };
  assert.equal(strip(wrapPlannerTurn("x", { ...args, capabilities: full })), strip(wrapPlannerTurn("x", args)));
  const none = wrapPlannerTurn("x", { ...args, capabilities: { implementor: true, checker: false, integration: false } });
  assert.ok(none.includes("Do not claim acceptance without an accept call or a validator verdict."));
  assert.ok(!none.includes("without the required validator verdict"));
});

test("the Chains section appears only in pipelines with chains", () => {
  const { CHAIN, STAGE, resolve } = require("./choreo-fixtures");
  const section = (g) => protocolSection(g, g.start, "http://r", "l1").split("## Chains\n")[1];
  const fail = "On FAIL the router sends the report back to the implementor, up to 3 rounds. " +
    "You get a report only when the chain ends: a PASS at the last node, the rework limit, a failure, a stop, or a handoff error.";
  const wait = "Start 'batch' with the instance names of the tasks in 'members'. When every member passes its chain, " +
    "the router starts 'integration' with the fields of the 'batch' start call.";
  assert.equal(section(resolve(CHAIN)),
    `After 'impl' finishes, the router starts 'val' with the fields of your start call. ${fail}\n${wait}`);
  assert.equal(section(resolve(STAGE)),
    "After 'impl' finishes, the router starts 'val' and 'lint' at the same time with the fields of your start call. " +
    `The chain goes on when all of them pass. ${fail}\n${wait}`);
  for (const name of ["default", "minimal", "planner-only", "implement-only"]) {
    const g = loadBuiltinPipeline(name, fs, root);
    assert.ok(!protocolSection(g, g.start, "http://r", "l1").includes("## Chains"), name);
  }
});
