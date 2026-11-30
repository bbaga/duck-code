"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { parsePipeline } = require("../pipelines");
const { checkPipeline } = require("../pipeline-rules");

const mk = (session, workspace, outcome, extra = {}) => ({
  session, workspace, outcome, coordinator: false, requires: [], fields: {}, body: "", chain: [], ...extra,
});
const types = {
  planner: mk("resume", "coordinator", "none", { coordinator: true }),
  implementor: mk("resume", "own-worktree", "none"),
  "backend-implementor": mk("resume", "own-worktree", "none"),
  "frontend-implementor": mk("resume", "own-worktree", "none"),
  validator: mk("fresh", "source", "verdict"),
  "backend-validator": mk("fresh", "source", "verdict"),
  "frontend-validator": mk("fresh", "source", "verdict"),
  "integration-validator": mk("fresh", "integration", "verdict", { requires: ["accepted-work"] }),
  "security-reviewer": mk("fresh", "source", "verdict", {
    fields: {
      criteria: { description: "Security checks.", type: "text" },
      ticket: { description: "Ticket id.", type: "string", optional: true },
    },
  }),
};
const interactions = {
  start: { name: "start", effect: "create", trigger: "request", target: "new", fields: {}, body: "" },
  feedback: { name: "feedback", effect: "deliver", trigger: "request", target: "chosen", fields: {}, body: "" },
  report: { name: "report", effect: "deliver", trigger: "complete", target: "starter", fields: {}, body: "" },
  accept: { name: "accept", effect: "accept", trigger: "request", target: "chosen", fields: {}, body: "" },
  "spawn-done": { name: "spawn-done", effect: "create", trigger: "complete", target: "new", fields: {}, body: "" },
};

const readFile = () => { throw new Error("no files"); };
const parse = (text) => parsePipeline(text, "/p/pipelines/p.yaml", readFile);
const check = (p) => checkPipeline(p, types, interactions);
const rules = (p) => [...new Set(check(p).map((e) => e.rule))].sort();

const DEFAULT = `
name: default
start: planner
nodes:
  planner:       { type: planner }
  backend-impl:  { type: backend-implementor }
  frontend-impl: { type: frontend-implementor }
  backend-val:   { type: backend-validator, checks: [backend-impl] }
  frontend-val:  { type: frontend-validator, checks: [frontend-impl] }
  integration:   { type: integration-validator }
edges:
  - planner -> [backend-impl, frontend-impl]: start, feedback, accept
  - "[backend-impl, frontend-impl] -> planner: report"
  - planner -> [backend-val, frontend-val]: start
  - "[backend-val, frontend-val] -> planner: report"
  - planner -> integration: start
  - integration -> planner: report
`;
const REVIEW_GATE = `
name: review-gate
start: planner
nodes:
  planner: { type: planner }
  A:       { type: implementor, harness: vibe, model: glm-5-3-flash }
  B:       { type: security-reviewer }
edges:
  - planner -> A: start, feedback
  - A -> planner: report
  - planner -> B: start
  - B -> planner: report
`;

test("good pipelines have no errors", () => {
  assert.deepEqual(check(parse(DEFAULT)), []);
  assert.deepEqual(check(parse(REVIEW_GATE)), []);
});

test("R1: start node must exist", () => {
  const p = parse(REVIEW_GATE);
  p.start = "ghost";
  const errors = check(p);
  assert.deepEqual(rules(p), ["R1"]);
  assert.match(errors[0].message, /ghost/);
});

test("R2: every node is reachable through create edges", () => {
  const p = parse(REVIEW_GATE);
  p.nodes.C = { type: "implementor" };
  p.edges.push({ from: "C", to: "planner", interactions: ["report"] });
  const errors = check(p);
  assert.deepEqual(rules(p), ["R2"]);
  assert.match(errors[0].message, /'C'/);
});

test("R2: a feedback edge does not make a node reachable", () => {
  const p = parse(REVIEW_GATE);
  p.edges = p.edges.filter((e) => !(e.from === "planner" && e.to === "B"));
  p.edges.push({ from: "planner", to: "B", interactions: ["feedback"] });
  assert.ok(check(p).some((e) => e.rule === "R2" && /'B'/.test(e.message)));
});

test("R3: create edges have no cycle", () => {
  const p = parse(REVIEW_GATE);
  p.edges.push({ from: "planner", to: "planner", interactions: ["start"] });
  const errors = check(p);
  // A create cycle is also an ordering loop, so R13 reports it too.
  assert.deepEqual(rules(p), ["R13", "R3"]);
  assert.match(errors.find((e) => e.rule === "R3").message, /planner -> planner/);
});

test("R3: the message names every node of a longer cycle", () => {
  const p = parse(REVIEW_GATE);
  p.edges.push({ from: "A", to: "B", interactions: ["start"] }, { from: "B", to: "A", interactions: ["start"] });
  const r3 = check(p).filter((e) => e.rule === "R3");
  assert.equal(r3.length, 1);
  assert.match(r3[0].message, /A/);
  assert.match(r3[0].message, /B/);
});

test("R4: a node without a complete-triggered edge loses its result", () => {
  const p = parse(REVIEW_GATE);
  p.edges = p.edges.filter((e) => e.from !== "A");
  const errors = check(p);
  assert.deepEqual(rules(p), ["R4"]);
  assert.match(errors[0].message, /'A'/);
});

test("R4: a complete path must end at the start node", () => {
  const p = parse(REVIEW_GATE);
  // B reports to A (source), but A has no way back to the planner.
  p.edges = p.edges.filter((e) => e.from !== "A" && e.from !== "B");
  p.edges.push({ from: "B", to: "A", interactions: ["report"] });
  const errors = check(p).filter((e) => e.rule === "R4");
  assert.ok(errors.length >= 1);
});

test("R4: target starter follows create edges back to the starter", () => {
  const p = parse(DEFAULT);
  assert.deepEqual(check(p), []);
  // integration is started by the planner only, so its report ends at the planner.
  p.edges = p.edges.filter((e) => !(e.from === "integration"));
  assert.deepEqual(rules(p), ["R4"]);
});

test("R5: only the start node uses request-triggered interactions", () => {
  const q = parse(REVIEW_GATE);
  q.edges = q.edges.map((e) => (e.from === "A" ? { ...e, interactions: ["report", "feedback"] } : e));
  const errors = check(q);
  assert.deepEqual(rules(q), ["R5"]);
  assert.match(errors[0].message, /A -> planner/);
});

test("R6: deliver needs a target with session resume", () => {
  const p = parse(REVIEW_GATE);
  p.edges = p.edges.map((e) => (e.to === "B" ? { ...e, interactions: ["start", "feedback"] } : e));
  const errors = check(p);
  assert.deepEqual(rules(p), ["R6"]);
  assert.match(errors[0].message, /'B'/);
});

test("R6: for target starter, check the starter node type", () => {
  const p = parse(REVIEW_GATE);
  p.nodes.planner.type = "validator"; // session fresh
  const errors = check(p).filter((e) => e.rule === "R6");
  assert.ok(errors.length >= 1);
  assert.match(errors[0].message, /session: fresh/);
});

test("R7: a bad node field declaration", () => {
  const p = parse(REVIEW_GATE);
  p.nodes.A.fields = { risk: { description: "Risk.", type: "enum" } };
  const errors = check(p);
  assert.deepEqual(rules(p), ["R7"]);
  assert.match(errors[0].message, /risk/);
});

test("R7: an undeclared caller variable in a node prompt", () => {
  const p = parse(REVIEW_GATE);
  p.nodes.A.prompt = "Level {{riskLevel}} and {{node.id}}.";
  const errors = check(p);
  assert.deepEqual(rules(p), ["R7"]);
  assert.match(errors[0].message, /riskLevel/);
});

test("R7: a caller variable in defaults.prompt must be declared", () => {
  const p = parse(REVIEW_GATE);
  p.defaults = { prompt: "Ticket {{other}}." };
  assert.deepEqual(rules(p), ["R7"]);
  assert.equal(check(p).length, 3); // one per node
});

test("R7: declared in the node fields or the type fields is accepted", () => {
  const p = parse(REVIEW_GATE);
  p.nodes.A.fields = { risk: { description: "Risk.", type: "string" } };
  p.nodes.A.prompt = "Risk {{risk}}.";
  p.nodes.B.prompt = "Checks {{criteria}}.";
  assert.deepEqual(check(p), []);
});

test("R7: an optional field only inside its own section", () => {
  const p = parse(REVIEW_GATE);
  p.nodes.B.prompt = "Ticket {{ticket}}.";
  assert.deepEqual(rules(p), ["R7"]);
  p.nodes.B.prompt = "{{#if ticket}}Ticket {{ticket}}.{{/if}}";
  assert.deepEqual(check(p), []);
});

test("R8: unknown node type", () => {
  const p = parse(REVIEW_GATE);
  p.nodes.A.type = "nope";
  const errors = check(p);
  assert.deepEqual(rules(p), ["R8"]);
  assert.match(errors[0].message, /nope/);
});

test("R8: unknown interaction", () => {
  const p = parse(REVIEW_GATE);
  p.edges = p.edges.map((e) => (e.from === "planner" && e.to === "A" ? { ...e, interactions: ["start", "shout"] } : e));
  const errors = check(p);
  assert.deepEqual(rules(p), ["R8"]);
  assert.match(errors[0].message, /shout/);
});

test("R8: unknown node in an edge", () => {
  const p = parse(REVIEW_GATE);
  p.edges.push({ from: "planner", to: "ghost", interactions: ["start"] });
  const errors = check(p);
  assert.deepEqual(rules(p), ["R8"]);
  assert.match(errors[0].message, /ghost/);
});

test("R8: unknown node in checks", () => {
  const p = parse(DEFAULT);
  p.nodes["backend-val"].checks = ["backend-impl", "ghost"];
  const errors = check(p);
  assert.deepEqual(rules(p), ["R8"]);
  assert.match(errors[0].message, /ghost/);
});

test("R8: duplicate edge", () => {
  const p = parse(REVIEW_GATE);
  p.edges.push({ from: "planner", to: "B", interactions: ["start"] });
  const errors = check(p);
  assert.deepEqual(rules(p), ["R8"]);
  assert.match(errors[0].message, /duplicate/);
});

test("R9: a node with checks needs workspace source", () => {
  const p = parse(DEFAULT);
  p.nodes["backend-impl"].checks = ["frontend-impl"];
  const errors = check(p);
  assert.deepEqual(rules(p), ["R9"]);
  assert.match(errors[0].message, /backend-impl/);
});

test("R9: a checked node needs workspace own-worktree", () => {
  const p = parse(DEFAULT);
  p.nodes["backend-val"].checks = ["planner"];
  const errors = check(p);
  assert.deepEqual(rules(p), ["R9"]);
  assert.match(errors[0].message, /'planner'/);
});

test("R10: a complete-triggered interaction cannot create an own-worktree instance", () => {
  const p = parse(REVIEW_GATE);
  p.edges = p.edges.filter((e) => !(e.from === "planner" && e.to === "A"));
  p.edges.push({ from: "planner", to: "A", interactions: ["start", "feedback", "spawn-done"] });
  const errors = check(p);
  assert.deepEqual(rules(p), ["R10"]);
  assert.match(errors[0].message, /needs a type with workspace source or integration/);
});

test("all rules run: errors from several rules come together", () => {
  const p = parse(REVIEW_GATE);
  p.start = "ghost";
  p.nodes.A.type = "nope";
  p.nodes.B.prompt = "{{undeclared}}";
  assert.deepEqual(rules(p), ["R1", "R7", "R8"]);
});

// ---- R11 and R12 ----

types["script-check"] = mk("fresh", "source", "verdict", { runner: "script", chain: ["script-check"] });
types["my-ci"] = mk("fresh", "source", "verdict", { runner: "script", chain: ["validator", "my-ci"] });
for (const t of Object.values(types)) if (t.runner === undefined) t.runner = "agent";

const SCRIPTS = "    scripts:\n      - { name: unit, run: npm test }\n";
const pipelineWith = (nodes) => parse(`name: x
start: planner
nodes:
  planner: { type: planner }
  impl: { type: backend-implementor }
  other: { type: backend-implementor }
${nodes}edges:
  - planner -> [impl, other]: start
  - planner -> ci: start
  - "[ci] -> planner: report"
`);
const messages = (p, rule) => check(p).filter((e) => e.rule === rule).map((e) => e.message);

test("R11: a good script node passes", () => {
  assert.deepEqual(messages(pipelineWith(`  ci:\n    type: script-check\n    checks: [impl]\n    timeLimit: 60\n${SCRIPTS}`), "R11"), []);
});

test("R11: a script node needs scripts and checks", () => {
  const out = messages(pipelineWith("  ci: { type: script-check }\n"), "R11");
  assert.equal(out.length, 2);
  assert.match(out.join("\n"), /needs scripts/);
  assert.match(out.join("\n"), /non-empty checks/);
});

test("R11: a script node sets no agent key", () => {
  for (const key of ["harness: vibe", "model: m", "effort: low", "maxContext: 2000", "prompt: hi",
    "fields: { a: { description: d, type: string } }"]) {
    const out = messages(pipelineWith(`  ci:\n    type: script-check\n    checks: [impl]\n    ${key}\n${SCRIPTS}`), "R11");
    assert.equal(out.length, 1, key);
    assert.match(out[0], /cannot set/);
  }
});

test("R11: the root of the type chain must be script-check", () => {
  const out = messages(pipelineWith(`  ci:\n    type: my-ci\n    checks: [impl]\n${SCRIPTS}`), "R11");
  assert.equal(out.length, 1);
  assert.match(out[0], /must be script-check/);
});

test("R11: an agent node sets no script key", () => {
  const out = messages(pipelineWith(`  ci:\n    type: validator\n    checks: [impl]\n    failFast: false\n    required: true\n    checkout: clean\n${SCRIPTS}`), "R11");
  assert.equal(out.length, 4);
  assert.match(out.join("\n"), /scripts needs a node type with runner: script/);
});

test("R12: after needs checks, known ids, a shared target, and no self", () => {
  const ci = (extra) => pipelineWith(`  ci:\n    type: script-check\n    checks: [impl]\n${SCRIPTS}${extra}  val: { type: validator, checks: [impl], after: [ci] }\n`);
  assert.deepEqual(messages(ci(""), "R12"), []);
  const noChecks = pipelineWith(`  ci:\n    type: script-check\n    checks: [impl]\n${SCRIPTS}  val: { type: validator, after: [ci] }\n`);
  assert.match(messages(noChecks, "R12")[0], /after needs a non-empty checks/);
  const unknown = pipelineWith(`  ci:\n    type: script-check\n    checks: [impl]\n${SCRIPTS}  val: { type: validator, checks: [impl], after: [ghost] }\n`);
  assert.match(messages(unknown, "R12")[0], /unknown node 'ghost'/);
  const noShare = pipelineWith(`  ci:\n    type: script-check\n    checks: [other]\n${SCRIPTS}  val: { type: validator, checks: [impl], after: [ci] }\n`);
  assert.match(messages(noShare, "R12")[0], /checks no target/);
  const self = pipelineWith(`  ci:\n    type: script-check\n    checks: [impl]\n${SCRIPTS}  val: { type: validator, checks: [impl], after: [val] }\n`);
  assert.match(messages(self, "R12")[0], /the node itself/);
});

test("R13: a loop through after is an error with the nodes and the declarations", () => {
  const loop = parse(`
name: loop
start: planner
nodes:
  planner: { type: planner }
  impl:    { type: implementor }
  ci:      { type: validator, checks: [impl], after: [lint] }
  lint:    { type: validator, checks: [impl], after: [ci] }
edges:
  - planner -> [impl, ci, lint]: start
  - "[impl, ci, lint] -> planner: report"
`);
  const found = check(loop).filter((e) => e.rule === "R13");
  assert.deepEqual(found, [{ rule: "R13",
    message: "ordering relations form a loop: ci -> lint -> ci (lint: after [ci]; ci: after [lint])" }]);
  assert.deepEqual(check(parse(DEFAULT)).filter((e) => e.rule === "R13"), []);
});

const PLANNER_ONLY = `
name: planner-only
start: planner
nodes:
  planner: { type: planner }
edges: []
`;

test("R17: a planner-only pipeline is good", () => {
  assert.deepEqual(check(parse(PLANNER_ONLY)), []);
});

test("R17: the start node must have a type that extends planner", () => {
  const p = parse(REVIEW_GATE);
  p.start = "A";
  const messages = check(p).filter((e) => e.rule === "R17").map((e) => e.message);
  assert.deepEqual(messages.slice(0, 1),
    ["start node 'A' must have a type that extends planner (has 'implementor')"]);
});

test("R17: no second node has a planner type", () => {
  const p = parse(REVIEW_GATE);
  p.nodes.second = { type: "planner" };
  const messages = check(p).filter((e) => e.rule === "R17").map((e) => e.message);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /node 'second'.*extends planner/);
  // a type that extends planner counts through its chain
  const q = parse(REVIEW_GATE);
  q.nodes.second = { type: "my-planner" };
  const inChain = checkPipeline(q, { ...types, "my-planner": mk("resume", "coordinator", "none", { chain: ["planner", "my-planner"] }) }, interactions);
  assert.ok(inChain.some((e) => e.rule === "R17" && /node 'second'/.test(e.message)));
});

// ---- Choreographed pipelines: R4, R10, R14, R15, R16, R18 ----

const choreo = require("./choreo-fixtures");

// The reference pipeline text with one line changed.
const swap = (text, from, to) => {
  assert.ok(text.includes(from), `fixture has no "${from}"`);
  return text.replace(from, to);
};

test("choreographed pipelines 1 and 2 have no rule errors", () => {
  assert.deepEqual(choreo.rulesOf(choreo.CHAIN), []);
  assert.deepEqual(choreo.rulesOf(choreo.STAGE), []);
  assert.equal(choreo.resolve(choreo.CHAIN).nodes.val.maxRounds, 3);
  assert.equal(choreo.resolve(choreo.CHAIN).nodes.impl.maxRounds, undefined);
});

test("R4: a fallback report to the start node keeps the result", () => {
  // The report is the fallback of every node, so the nodes need no other path to the start node.
  assert.deepEqual(choreo.rulesOf(choreo.CHAIN), []);
});

test("R4: without a fallback and without a path to the start node, the result can get lost", () => {
  // Remove every report edge: no node has a path to the start node any more.
  let text = choreo.CHAIN;
  for (const from of ["impl", "val", "batch", "integration"]) text = swap(text, `  - ${from} -> planner: report\n`, "");
  assert.ok(choreo.rulesOf(text).includes("R4"));
});

test("R4: the rework edge is not a path to the start node", () => {
  // val -> impl is a rework edge. Without the report of val, only the arrive edge leaves val.
  let text = swap(choreo.CHAIN, "  - val -> planner: report\n", "");
  for (const from of ["batch", "integration"]) text = swap(text, `  - ${from} -> planner: report\n`, "");
  assert.ok(choreo.rulesOf(text).includes("R4"));
});

test("R10: complete plus create needs a target with workspace source or integration", () => {
  assert.deepEqual(choreo.rulesOf(choreo.CHAIN), []);
  // impl has workspace own-worktree: val -> impl with handoff breaks R10 (and R3: a create cycle).
  const text = swap(choreo.CHAIN, "  - val -> impl: rework\n", "  - val -> impl: handoff\n");
  assert.ok(choreo.rulesOf(text).includes("R10"));
});

test("R14: a handoff to a checker needs the checks link", () => {
  const bad = swap(choreo.CHAIN, "checks: [impl], maxRounds: 3", "checks: [planner], maxRounds: 3");
  assert.ok(choreo.rulesOf(bad).includes("R14"));
});

test("R14: only a wait node starts integration with a handoff", () => {
  const bad = swap(choreo.CHAIN, "  - val -> batch: arrive\n", "  - val -> integration: handoff\n");
  assert.ok(choreo.rulesOf(bad).includes("R14"));
});

test("R14: an arrive node has no handoff, and a wait node has one handoff at most", () => {
  const both = swap(choreo.CHAIN, "  - val -> batch: arrive\n", "  - val -> batch: arrive\n  - val -> integration: handoff\n");
  assert.ok(choreo.rulesOf(both).includes("R14"));
  const two = swap(choreo.CHAIN, "  - batch -> integration: handoff\n",
    "  - batch -> integration: handoff\n  - batch -> second: handoff\n")
    .replace("  integration: {", "  second:      { type: integration-validator }\n  integration: {");
  assert.ok(choreo.rulesOf(two).includes("R14"));
});

test("R15: rework needs the target in checks; maxRounds needs a rework edge", () => {
  const noLink = swap(choreo.CHAIN, "  - val -> planner: report\n", "  - val -> planner: report, rework\n");
  assert.ok(choreo.rulesOf(noLink).includes("R15"));
  const noRework = swap(choreo.CHAIN, "  - val -> impl: rework\n", "");
  assert.deepEqual(choreo.rulesOf(noRework), ["R15"]);
});

test("R16: an arrive edge needs a wait node target and a checker or implementor source", () => {
  const notWait = swap(choreo.CHAIN, "  - val -> batch: arrive\n", "  - val -> integration: arrive\n");
  assert.ok(choreo.rulesOf(notWait).includes("R16"));
  const badSource = swap(choreo.CHAIN, "  - planner -> batch: start\n", "  - planner -> batch: start, arrive\n");
  assert.ok(choreo.rulesOf(badSource).includes("R16"));
});

test("R16: a wait node sets no agent keys and starts only integration nodes", () => {
  const withModel = swap(choreo.CHAIN, "batch:       { type: wait }", "batch:       { type: wait, model: m1, checks: [impl] }");
  assert.ok(choreo.rulesOf(withModel).includes("R16"));
  const timeLimit = swap(choreo.CHAIN, "batch:       { type: wait }", "batch:       { type: wait, timeLimit: 600 }");
  assert.deepEqual(choreo.rulesOf(timeLimit), []);
  const toChecker = swap(choreo.CHAIN, "  - batch -> integration: handoff\n", "  - batch -> val: handoff\n");
  assert.ok(choreo.rulesOf(toChecker).includes("R16"));
});

test("R16: a wait node with maxRounds gives an R16 error", () => {
  const bad = swap(choreo.CHAIN, "batch:       { type: wait }", "batch:       { type: wait, maxRounds: 3 }");
  assert.ok(choreo.rulesOf(bad).includes("R16"));
});

test("R18: stage members have the same next targets", () => {
  const bad = swap(choreo.STAGE, '"[val, lint] -> batch: arrive"', "val -> batch: arrive");
  assert.ok(choreo.rulesOf(bad).includes("R18"));
});

test("R18: a script member of a stage needs checkout clean", () => {
  const bad = swap(choreo.STAGE, "checkout: clean, ", "");
  assert.deepEqual(choreo.rulesOf(bad), ["R18"]);
});

test("R18: a stage member does not list a sibling in after", () => {
  const bad = swap(choreo.STAGE, "checks: [impl], maxRounds: 3 }", "checks: [impl], maxRounds: 3, after: [lint] }");
  assert.ok(choreo.rulesOf(bad).includes("R18"));
});

// ---- R19 and R20 ----

types["repo-fragment"] = mk("fresh", "source", "verdict", { runner: "fragment", chain: ["repo-fragment"] });

const EXAMPLE = `
name: frag-example
start: planner
nodes:
  planner:      { type: planner }
  backend-impl: { type: backend-implementor }
  backend-val:  { type: backend-validator, checks: [backend-impl] }
  repo-checks:  { type: repo-fragment, checks: [backend-impl], model: sonnet }
  integration:  { type: integration-validator }
edges:
  - planner -> backend-impl: start, feedback, accept
  - backend-impl -> planner: report
  - planner -> [backend-val, repo-checks]: start
  - backend-val -> planner: report
  - repo-checks.pass -> planner: report
  - repo-checks.fail -> planner: report
  - planner -> integration: start
  - integration -> planner: report
`;

test("the fragment example pipeline has no errors", () => {
  assert.deepEqual(check(parse(EXAMPLE)), []);
});

test("R8: two port edges with different ports to the same target are allowed", () => {
  assert.deepEqual(messages(parse(EXAMPLE), "R8"), []);
});

test("R19: a fragment node needs a non-empty checks list", () => {
  const p = parse(EXAMPLE);
  delete p.nodes["repo-checks"].checks;
  assert.match(messages(p, "R19").join("\n"), /needs a non-empty checks/);
  p.nodes["repo-checks"].checks = [];
  assert.match(messages(p, "R19").join("\n"), /needs a non-empty checks/);
});

test("R19: a checked node needs workspace own-worktree", () => {
  const p = parse(EXAMPLE);
  p.nodes["repo-checks"].checks = ["backend-val"];
  assert.match(messages(p, "R19").join("\n"), /checks 'backend-val'.*own-worktree/);
});

test("R19: a fragment node cannot set the keys of an agent or a script node", () => {
  for (const [key, value] of [["prompt", "x"], ["fields", {}], ["scripts", [{ name: "u", run: "t" }]], ["after", ["backend-val"]],
    ["failFast", true], ["required", true], ["checkout", "clean"], ["maxRounds", 2]]) {
    const p = parse(EXAMPLE);
    p.nodes["repo-checks"][key] = value;
    assert.match(messages(p, "R19").join("\n"), new RegExp(`cannot set ${key}`), key);
  }
});

test("R19: timeLimit, harness, effort and maxContext are allowed", () => {
  const p = parse(EXAMPLE);
  Object.assign(p.nodes["repo-checks"], { timeLimit: 60, harness: "vibe", effort: "low", maxContext: 1000 });
  assert.deepEqual(messages(p, "R19"), []);
});

test("R20: a port is allowed only on a fragment node", () => {
  const p = parse(EXAMPLE.replace("backend-val -> planner: report", "backend-val.pass -> planner: report"));
  assert.match(messages(p, "R20").join("\n"), /backend-val\.pass -> planner: a port is allowed only on a node whose type has runner: fragment/);
});

test("R20: a port edge uses complete-triggered interactions only", () => {
  const p = parse(EXAMPLE.replace("repo-checks.pass -> planner: report", "repo-checks.pass -> planner: report, accept"));
  assert.match(messages(p, "R20").join("\n"), /'accept' has trigger: request/);
});

test("R20: a plain edge and a port edge cannot carry the same interaction to one target", () => {
  const p = parse(`${EXAMPLE}  - repo-checks -> planner: report\n`);
  assert.match(messages(p, "R20").join("\n"), /interaction 'report' is also on the edge repo-checks -> planner without a port/);
});

test("R20: a plain edge with another interaction next to a port edge is allowed", () => {
  const p = parse(`${EXAMPLE}  - repo-checks -> planner: spawn-done\n`);
  assert.deepEqual(messages(p, "R20"), []);
});

test("R20: an unknown port in a model object is reported", () => {
  const p = parse(EXAMPLE);
  p.edges[4].port = "maybe";
  assert.match(messages(p, "R20").join("\n"), /the port must be one of: pass, fail/);
});

// ---- R21 and opts.fragment ----

types["fragment-parent"] = mk("resume", "coordinator", "none", { coordinator: true, chain: ["planner", "fragment-parent"] });
types.planner.chain = ["planner"];
interactions.conclude = { name: "conclude", effect: "deliver", trigger: "request", target: "starter", fields: {}, body: "" };
const checkFragment = (p) => checkPipeline(p, types, interactions, { fragment: true });

const FRAGMENT = `
name: frag
start: parent
nodes:
  parent: { type: fragment-parent }
  lead:   { type: planner }
  impl:   { type: backend-implementor }
edges:
  - parent -> lead: start
  - lead -> impl: start, feedback, accept
  - impl -> lead: report
  - lead -> parent: conclude
`;

test("opts.fragment: a fragment with the node parent and one planner has no errors", () => {
  assert.deepEqual(checkFragment(parse(FRAGMENT)), []);
});

test("opts.fragment: R17 allows the node parent and one other planner, not two", () => {
  const two = parse(FRAGMENT.replace("  impl:", "  lead2:  { type: planner }\n  impl:"));
  assert.match(checkFragment(two).filter((e) => e.rule === "R17").map((e) => e.message).join("\n"), /node 'lead2'/);
});

test("opts.fragment: R5 allows a request from the planner; without the option it does not", () => {
  const p = parse(FRAGMENT);
  assert.deepEqual(checkFragment(p).filter((e) => e.rule === "R5"), []);
  assert.match(check(p).filter((e) => e.rule === "R5").map((e) => e.message).join("\n"), /edge lead -> impl/);
});

test("opts.fragment: R5 refuses a request from a node that is not the planner or parent", () => {
  const p = parse(FRAGMENT.replace("  - lead -> parent: conclude", "  - lead -> parent: conclude\n  - impl -> parent: feedback"));
  assert.match(checkFragment(p).filter((e) => e.rule === "R5").map((e) => e.message).join("\n"), /edge impl -> parent/);
});

test("R21: a normal pipeline cannot use the type, the id or an edge of parent", () => {
  const p = parse(DEFAULT.replace("  integration:   { type: integration-validator }", "  integration:   { type: integration-validator }\n  gate:          { type: fragment-parent }"));
  assert.match(messages(p, "R21").join("\n"), /node 'gate': the type 'fragment-parent' is internal/);
  const named = parse(DEFAULT.replace("  integration:   { type: integration-validator }", "  integration:   { type: integration-validator }\n  parent:        { type: backend-implementor }"));
  assert.match(messages(named, "R21").join("\n"), /the id 'parent' is reserved/);
  assert.match(messages(parse(FRAGMENT), "R21").join("\n"), /edge parent -> lead/);
});

test("R21: the built-in pipelines have no R21 error", () => {
  assert.deepEqual(messages(parse(DEFAULT), "R21"), []);
});

test("R21: a normal pipeline cannot use the interaction conclude", () => {
  const p = parse(DEFAULT.replace("- planner -> integration: start", "- planner -> integration: start, conclude"));
  assert.match(messages(p, "R21").join("\n"), /edge 'planner -> integration': the interaction 'conclude' is allowed only in a repository fragment/);
  assert.deepEqual(checkFragment(parse(FRAGMENT)).filter((e) => e.rule === "R21"), []);
});
