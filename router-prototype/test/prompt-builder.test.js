"use strict";

// These tests check the curl calls of the prompts; code mode (code-mode.js) has its own tests.
process.env.ROUTER_CODE_MODE = "0";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { loadBuiltinPipeline } = require("../line-graph");
const { buildPrompt, workerRouterValues, validatorRouterValues, integrationRouterValues,
  plannerRouterValues } = require("../prompt-builder");

const { golden, slug } = require("./fixtures/golden-file");

const root = path.join(__dirname, "..");

// The golden files in test/fixtures/golden/prompt-builder-* hold the output of the old
// workerBrief(), validatorBrief() and integrationValidatorBrief() for the inputs below.
// A one-off script produced them before D9 removed the functions.
const PORT = 7788;
const WORKER_CAP = 8;
const CHANGESET_LIMIT = 500;

const graph = loadBuiltinPipeline("default", fs, root);
const line = { id: "line-9", name: "Line One" };

// The planner prompt is generated (task C8); test/builtin-prompts-planner.test.js checks its text.
test("planner prompt holds the task, the router values and the generated calls", () => {
  const rv = plannerRouterValues({ line, nodeId: graph.start, port: PORT, workerCap: WORKER_CAP, graph });
  const task = "Build the thing.\nSecond line.";
  const text = buildPrompt(graph, graph.start, rv, { task });
  assert.ok(text.includes(`You are the PLANNER of factory line 'Line One' (id line-9).\n${task}`));
  assert.ok(text.includes(`http://localhost:${PORT}/api/protocol/lines/line-9/interactions/start`));
  assert.ok(text.includes(`A maximum of ${WORKER_CAP} workers`));
  assert.ok(!text.includes("{{"));
});

test("a worker prompt has no generated protocol text", () => {
  assert.equal(rvProtocol("backend-impl"), "");
  assert.equal(rvProtocol("integration"), "");
});
function rvProtocol(nodeId) {
  return require("../prompt-builder").protocolSection(graph, nodeId, "http://localhost:7788", "line-9");
}

for (const persona of ["backend", "frontend"]) {
  const repos = [
    ["no remote", { name: "app" }, undefined, "", "abc123"],
    ["remote", { name: "app", url: "git@example.com:org/app.git" }, undefined, "Base note.\n", "abc123"],
    ["ticket, no base commit", { name: "web", url: "https://example.com/org/web.git" }, "ABC-42", "", null],
  ];
  for (const [label, repo, ticket, note, commit] of repos) {
    test(`${persona} worker prompt equals the golden workerBrief text (${label})`, () => {
      const nodeId = `${persona}-impl`;
      const rv = workerRouterValues({ line, nodeId, workerId: "w-7", workerName: "impl-1", repo,
        baseCommit: commit, baseNote: note, port: PORT, changesetLimit: CHANGESET_LIMIT });
      const cv = { task: "Do the task.\nSecond line." };
      if (ticket) cv.trackerTicket = ticket;
      assert.equal(buildPrompt(graph, nodeId, rv, cv),
        golden(`prompt-builder-worker-${persona}-${slug(label)}`));
    });
  }

  const vcases = [
    ["no remote", "web", null, undefined, "w-3"],
    ["remote and ticket", "web", "https://github.com/o/web.git", "ABC-12", "w-3"],
    ["no repo name, no implementor id", "", "https://github.com/o/web.git", undefined, ""],
  ];
  for (const [label, repoName, repoUrl, ticket, implId] of vcases) {
    test(`${persona} validator prompt equals the golden validatorBrief text (${label})`, () => {
      const nodeId = `${persona}-val`;
      const report = "Done.\nTests pass.";
      const criteria = "1. It works.\n2. It is tidy.";
      const rv = validatorRouterValues({ line, nodeId, workerId: "v-1", workerName: "validator-impl",
        implementor: { name: "impl-a", id: implId }, report, repoName, repoUrl, port: PORT });
      const cv = { criteria };
      if (ticket) cv.trackerTicket = ticket;
      assert.equal(buildPrompt(graph, nodeId, rv, cv),
        golden(`prompt-builder-validator-${persona}-${slug(label)}`));
    });
  }
}

for (const persona of ["backend", "frontend"]) {
  test(`${persona} validator prompt carries the runtime size warning and keeps the report`, () => {
    const nodeId = `${persona}-val`;
    const report = "Did the work.\nRationale: the parser and its tests belong together.";
    const rv = validatorRouterValues({ line, nodeId, workerId: "v-1", workerName: "validator-impl",
      implementor: { name: "impl-a", id: "w-3" }, report, repoName: "web",
      repoUrl: "https://github.com/o/web.git", port: PORT,
      changesetWarning: "The change set of the implementor is over the review-size target: "
        + "total 501 > target 500. Judge reviewability, not the count alone." });
    const text = buildPrompt(graph, nodeId, rv, { criteria: "1. It works." });
    assert.ok(text.includes("Size warning from the router:"));
    assert.ok(text.includes("total 501 > target 500"));
    assert.ok(text.includes("Rationale: the parser and its tests belong together."));
    assert.ok(text.includes("The review-size target is 500 changed lines."));
  });

  test(`${persona} validator prompt has no warning text without one`, () => {
    const nodeId = `${persona}-val`;
    const rv = validatorRouterValues({ line, nodeId, workerId: "v-1", workerName: "validator-impl",
      implementor: { name: "impl-a", id: "w-3" }, report: "Done.", repoName: "web",
      repoUrl: null, port: PORT });
    const text = buildPrompt(graph, nodeId, rv, { criteria: "1. It works." });
    assert.ok(!text.includes("Size warning from the router"));
    assert.ok(text.includes("The review-size target is 500 changed lines."));
  });
}

test("integration validator prompt equals the golden integrationValidatorBrief text", () => {
  const manifest = [
    { name: "web", url: "https://github.com/o/web.git", worktreePath: "/wt/int/web", baseBranch: "main",
      baseSha: "a".repeat(40), branches: [{ name: "impl-a", branch: "feat/a", sha: "b".repeat(40) }] },
    { name: "api", url: null, worktreePath: "/wt/int/api", baseBranch: null, baseSha: "d".repeat(40),
      branches: [{ name: "impl-c", branch: "feat/c", sha: "e".repeat(40) },
        { name: "impl-d", branch: "feat/d", sha: "f".repeat(40) }] },
  ];
  const rv = integrationRouterValues({ line, nodeId: "integration", workerId: "g-1",
    workerName: "integration-validator", manifest, branch: "integration/x-1", port: PORT });
  const instructions = "Merge it\nthen test it";
  assert.equal(buildPrompt(graph, "integration", rv, { instructions }),
    golden("prompt-builder-integration"));
  assert.match(buildPrompt(graph, "integration", rv, { instructions }), /created from HEAD at d{40}/);
});

// A tiny resolved pipeline in memory.
function tiny(extra = {}) {
  return {
    start: "a",
    defaults: { prompt: "Default rule for {{line.name}}." },
    nodes: { a: { type: "t", fields: {}, prompt: "Node rule: {{riskLevel}}.", ...extra } },
    types: { t: { body: "Hello {{task}} on {{line.name}}.\n", fields: { task: { type: "text", description: "d" } } } },
  };
}

test("buildPrompt joins body, defaults.prompt and node prompt with one empty line", () => {
  const r = tiny({ fields: { riskLevel: { type: "string", description: "d" } } });
  const out = buildPrompt(r, "a", { line: { name: "L" } }, { task: "T", riskLevel: "high" });
  assert.equal(out, "Hello T on L.\n\nDefault rule for L.\n\nNode rule: high.");
});

test("buildPrompt leaves out empty parts", () => {
  const r = { ...tiny(), defaults: {} };
  delete r.nodes.a.prompt;
  assert.equal(buildPrompt(r, "a", { line: { name: "L" } }, { task: "T" }), "Hello T on L.");
  const r2 = tiny();
  r2.defaults = { prompt: "   \n" };
  delete r2.nodes.a.prompt;
  assert.equal(buildPrompt(r2, "a", { line: { name: "L" } }, { task: "T" }), "Hello T on L.");
});

test("a missing value throws", () => {
  const r = tiny({ fields: { riskLevel: { type: "string", description: "d" } } });
  assert.throws(() => buildPrompt(r, "a", { line: { name: "L" } }, { task: "T" }), /Missing value "riskLevel"/);
  assert.throws(() => buildPrompt(r, "a", {}, { task: "T", riskLevel: "x" }), /Missing value/);
});

test("a caller value that names a router variable is rejected", () => {
  const r = tiny({ fields: { riskLevel: { type: "string", description: "d" } } });
  assert.throws(() => buildPrompt(r, "a", { line: { name: "L" } },
    { task: "T", riskLevel: "x", line: { name: "evil" } }), /router variable/);
  assert.throws(() => buildPrompt(r, "a", { line: { name: "L" }, hidden: "1" },
    { task: "T", riskLevel: "x", hidden: "2" }), /router variable/);
});

test("a caller value that is not a declared field is rejected", () => {
  const r = tiny({ fields: { riskLevel: { type: "string", description: "d" } } });
  assert.throws(() => buildPrompt(r, "a", { line: { name: "L" } },
    { task: "T", riskLevel: "x", extra: "y" }), /not a declared field/);
});

test("unknown node throws", () => {
  assert.throws(() => buildPrompt(tiny(), "zz", {}, {}), /unknown node/);
});

const { repoFragmentsSection } = require("../prompt-builder");

test("repoFragmentsSection: text with a slot node, a problem line and a short commit", () => {
  const graph = { nodes: { slot: { type: "repo-fragment" }, lead: { type: "planner" } },
    types: { "repo-fragment": { runner: "fragment" }, planner: {} } };
  const repoFragments = { app: { commit: "0123456789abcdef", detectedAt: "now", problems: [
    { rule: "F1", file: "tools/.duck/pipeline.yaml", message: "bad" }],
  fragments: [{ name: "web", file: ".duck/pipeline.yaml", scope: "", entry: ["a"], nodes: { a: { type: "backend-implementor" } } }] } };
  const text = repoFragmentsSection(graph, repoFragments);
  assert.equal(text, [
    "## Repository fragments",
    "Node 'slot' runs these fragments on each change set that touches their scope:",
    "Repository 'app' at commit 0123456789ab:",
    "- web (.duck/pipeline.yaml, scope 'whole repo'): entry a; nodes a:backend-implementor",
    "Ignored (invalid): tools/.duck/pipeline.yaml: F1 bad"].join("\n"));
});

test("repoFragmentsSection: text without a slot node, and one line for each slot", () => {
  const snap = { commit: "abc", detectedAt: "now", fragments: [], problems: [{ rule: "F1", file: "x", message: "m" }] };
  const none = repoFragmentsSection({ nodes: { lead: { type: "planner" } }, types: { planner: {} } }, { app: snap });
  assert.match(none, /^## Repository fragments\nDetected, not used \(the pipeline has no repo-fragment node\):\nRepository 'app' at commit abc:\n/);
  const two = repoFragmentsSection({ nodes: { s1: { type: "slot" }, s2: { type: "slot" } },
    types: { slot: { runner: "fragment" } } }, { app: snap });
  assert.equal(two.split("\n").filter((l) => l.startsWith("Node '")).length, 2);
});

test("repoFragmentsSection: empty text when nothing is detected", () => {
  const graph = { nodes: {}, types: {} };
  assert.equal(repoFragmentsSection(graph, {}), "");
  assert.equal(repoFragmentsSection(graph, undefined), "");
  assert.equal(repoFragmentsSection(graph, { app: { commit: "abc", detectedAt: "now", fragments: [], problems: [] } }), "");
});

test("the planner prompt of a line without fragments does not change", () => {
  const graph = loadBuiltinPipeline("default", fs, root);
  const build = (line) => buildPrompt(graph, graph.start,
    plannerRouterValues({ line, nodeId: graph.start, port: PORT, workerCap: WORKER_CAP, graph }), { task: "Build it." });
  const line = { id: "l1", name: "Line", workdir: "/tmp/l1", repos: new Map() };
  const base = build(line);
  assert.equal(build({ ...line, repoFragments: {} }), base);
  const snap = { commit: "abc", detectedAt: "now", fragments: [], problems: [{ rule: "F1", file: "x", message: "m" }] };
  assert.ok(build({ ...line, repoFragments: { app: snap } }).includes("## Repository fragments"));
});

// The protocol section of a fragment planner (instance path, scope of the caller).
const { protocolSection, fragmentPlannerRouterValues } = require("../prompt-builder");
const fragmentGraph = () => {
  const cat = loadBuiltinPipeline("default", fs, root);
  const types = cat.types;
  const edge = (from, to, interactions, fragmentScope) => ({ from, to, interactions,
    ...(fragmentScope ? { fragmentScope } : {}) });
  const { loadInteraction } = require("../interactions");
  const conclude = loadInteraction(path.join(root, "interactions", "conclude"), (f) => fs.readFileSync(f, "utf8"),
    { builtIn: true });
  return { ...cat, interactions: { ...cat.interactions, conclude },
    nodes: { ...cat.nodes,
      "f--lead": { type: "planner", fragment: { scope: "f", slot: "slot", node: "lead" } },
      "f--impl": { type: "backend-implementor", fragment: { scope: "f", slot: "slot", node: "impl" } } },
    types,
    edges: [...cat.edges,
      edge("f--lead", "f--impl", ["start", "feedback"], "f"),
      edge("f--lead", "slot", ["conclude"], "f")] };
};

test("protocolSection without instanceId keeps the line text for the planner", () => {
  const text = protocolSection(graph, graph.start, "http://localhost:7788", "line-9");
  assert.ok(text.includes("If the router answers 409 \"plan not approved\", stop and wait for PLAN APPROVED."));
  assert.ok(text.includes("curl -s -X POST http://localhost:7788/api/protocol/lines/line-9/interactions/start \\"));
  assert.ok(!text.includes("/instances/"));
  assert.equal(text, protocolSection(graph, graph.start, "http://localhost:7788", "line-9", {}));
});

test("protocolSection with instanceId: instance path, no plan approval, conclude without 'to', own scope only", () => {
  const g = fragmentGraph();
  g.nodes.slot = { type: "backend-implementor" };
  const text = protocolSection(g, "f--lead", "http://localhost:7788", "line-9", { instanceId: "inst-1" });
  const base = "http://localhost:7788/api/protocol/lines/line-9/instances/inst-1/interactions";
  assert.ok(text.includes(`curl -s -X POST ${base}/conclude \\`));
  assert.ok(text.includes(`${base}/start`));
  assert.ok(!text.includes("plan not approved"));
  const conclude = text.split("\n\n").find((part) => part.startsWith("### conclude"));
  assert.ok(conclude, "conclude has the heading without a node");
  assert.ok(!conclude.includes('"to"'));
  assert.ok(conclude.includes('"verdict":"<verdict>"'));
  assert.ok(!text.includes("node 'backend-impl'"), "no node of the line");
  assert.ok(text.includes("node 'f--impl'"));
});

test("fragmentPlannerRouterValues gives the protocol of the instance and no fragment list", () => {
  const g = fragmentGraph();
  g.nodes.slot = { type: "backend-implementor" };
  const rv = fragmentPlannerRouterValues({ line, nodeId: "f--lead", port: PORT, workerCap: WORKER_CAP, graph: g,
    instanceId: "inst-1" });
  assert.deepEqual(Object.keys(rv).sort(), ["line", "node", "pipeline", "protocol", "router"]);
  assert.ok(rv.protocol.includes("/instances/inst-1/interactions/"));
  assert.ok(!rv.protocol.includes("## Repository fragments"));
  assert.throws(() => fragmentPlannerRouterValues({ line, nodeId: "f--lead", port: PORT, workerCap: 1, graph: g }), /instance id/);
});

test("gateLines names the fragment slot and keeps the output of a graph without a slot", () => {
  const { gateLines } = require("../prompt-builder");
  const base = { types: { impl: {}, slot: { runner: "fragment" } }, nodes: { api: { type: "impl" } } };
  const before = gateLines(base, null);
  const withSlot = { ...base, nodes: { ...base.nodes, a: { type: "impl" }, checks: { type: "slot", checks: ["api", "a"] } } };
  assert.deepEqual(gateLines(withSlot, null), [
    "Before integration, node 'checks' must PASS on the latest run of every instance of api, a whose change set touches a detected fragment.",
  ]);
  assert.deepEqual(before, []);
  assert.deepEqual(gateLines(graph, null), gateLines(JSON.parse(JSON.stringify(graph)), null));
});

// A line graph with a fragment node. The line defaults prompt differs from the fragment one.
function withFragments(groups) {
  const r = tiny();
  r.nodes.f = { type: "t", prompt: "Node rule.", fragment: { scope: "s1", slot: "slot", repo: "app", name: "web", node: "f", depth: 1, entry: true } };
  r.fragmentGroups = groups;
  return r;
}

test("a node of a fragment uses the defaults prompt of its fragment, not the line one", () => {
  const r = withFragments([{ scope: "s1", defaultsPrompt: "Fragment rule for {{line.name}}." }]);
  assert.equal(buildPrompt(r, "f", { line: { name: "L" } }, { task: "T" }),
    "Hello T on L.\n\nFragment rule for L.\n\nNode rule.");
});

test("a node of a fragment without defaults gets no defaults prompt, not the line one", () => {
  const r = withFragments([{ scope: "s1" }]);
  assert.equal(buildPrompt(r, "f", { line: { name: "L" } }, { task: "T" }), "Hello T on L.\n\nNode rule.");
  r.fragmentGroups = [];
  assert.equal(buildPrompt(r, "f", { line: { name: "L" } }, { task: "T" }), "Hello T on L.\n\nNode rule.");
});

test("a node of a nested fragment uses the defaults of its own fragment", () => {
  const r = withFragments([{ scope: "s0", defaultsPrompt: "Outer." }, { scope: "s1", defaultsPrompt: "Inner." }]);
  assert.equal(buildPrompt(r, "f", { line: { name: "L" } }, { task: "T" }), "Hello T on L.\n\nInner.\n\nNode rule.");
});

test("a line node keeps the line defaults prompt when the graph has fragments", () => {
  const r = withFragments([{ scope: "s1", defaultsPrompt: "Fragment rule." }]);
  r.nodes.a.prompt = "Node rule.";
  assert.equal(buildPrompt(r, "a", { line: { name: "L" } }, { task: "T" }),
    "Hello T on L.\n\nDefault rule for L.\n\nNode rule.");
});
