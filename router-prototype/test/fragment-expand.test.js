"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { loadNodeType, resolveTypes } = require("../node-types");
const { loadInteraction } = require("../interactions");
const { parseFragment } = require("../repo-fragments");
const { ID_RE } = require("../pipelines");
const {
  loadBuiltinPipeline, builtinPipelineNames, expandFragmentSlots, scopeOf, graphView, pipelineCapabilities,
  implementorNodeFor, validatorNodeFor, integrationNodeFor, nodeSettingsFromPipeline,
} = require("../line-graph");
const { graphRelations } = require("../graph-relations");
const { introspect } = require("../call-fields");
const { gateLines, chainLines, startedNodes } = require("../prompt-builder");
const { requiredChecksOf } = require("../line-repos");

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
  docs-style: { type: backend-validator, checks: [docs] }
  docs-check: { type: backend-validator, checks: [docs], after: [docs-style] }
  lint:
    type: script-check
    checks: [parent]
    required: true
    scripts:
      - { name: plain, run: npm run lint }
      - { name: dot, run: npm test, cwd: . }
edges:
  - docs -> docs-style: handoff
  - docs-style -> docs-check: handoff
  - docs-check -> docs: rework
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

// A fragment with a chain: the planner starts impl, and impl hands off to val.
const CHAIN = `
name: chain
entry: [lead]
nodes:
  lead: { type: planner, inputs: { task: "Plan the work." } }
  impl: { type: backend-implementor }
  val: { type: backend-validator, checks: [impl], maxRounds: 2 }
edges:
  - lead -> impl: start, feedback, accept
  - impl -> val: handoff
  - impl -> lead: report
  - val -> impl: rework
  - val -> lead: report
  - lead -> parent: conclude
`;

// A fragment with a nested slot node.
const nesting = (name) => `
name: ${name}
entry: [sub]
nodes:
  sub: { type: repo-fragment, checks: [parent] }
edges:
  - sub -> parent: report
`;

const parsed = (text, file) => {
  const { fragment, errors } = parseFragment(text, file, catalog, () => { throw new Error("no file"); });
  assert.deepEqual(errors, []);
  return fragment;
};
const snapshot = (...fragments) => ({ commit: "abc", detectedAt: "now", fragments, problems: [] });

const web = parsed(WEB, "apps/web/.duck/pipeline.yaml");
const lead = parsed(LEAD, ".duck/pipeline.yaml");
const builtin = (name) => loadBuiltinPipeline(name, fs, ROOT);
const withSlot = (name = "default") => {
  const graph = clone(builtin(name));
  graph.nodes.slot = { type: "repo-fragment", checks: ["backend-impl"] }; graph.types["repo-fragment"] = clone(catalog.types["repo-fragment"]);
  return graph;
};
const expand = (fragments, graph = withSlot()) => expandFragmentSlots(graph, fragments, catalog);
const expandedIds = (graph) => Object.keys(graph.nodes).filter((id) => graph.nodes[id].fragment);

test("a graph without a slot stays equal, and the arguments stay as they are", () => {
  const graph = builtin("default");
  const before = clone(graph);
  assert.deepEqual(expandFragmentSlots(graph, { app: snapshot(web) }, catalog), graph);
  assert.deepEqual(graph, before);
  const slotted = withSlot();
  const slottedBefore = clone(slotted);
  const frags = { app: snapshot(web) };
  const fragsBefore = clone(frags);
  expandFragmentSlots(slotted, frags, catalog);
  assert.deepEqual(slotted, slottedBefore);
  assert.deepEqual(frags, fragsBefore);
});

test("one slot and two fragments in one repo", () => {
  const graph = expand({ app: snapshot(web, lead) });
  assert.deepEqual(graph.fragmentGroups.map((g) => g.scope), ["slot--app--web", "slot--app--lead"]);
  const [g1, g2] = graph.fragmentGroups;
  assert.deepEqual(g1, {
    scope: "slot--app--web", slot: "slot", repo: "app", name: "web", file: "apps/web/.duck/pipeline.yaml",
    scopePath: "apps/web/", depth: 1, parentScope: null,
    nodes: ["slot--app--web--docs", "slot--app--web--docs-style", "slot--app--web--docs-check", "slot--app--web--lint"],
    entry: ["slot--app--web--docs", "slot--app--web--lint"], planner: null,
  });
  assert.equal(g2.planner, "slot--app--lead--lead");
  assert.deepEqual(g2.entry, ["slot--app--lead--lead"]);
  const node = graph.nodes["slot--app--web--docs"];
  assert.deepEqual(node.fragment, { scope: "slot--app--web", slot: "slot", repo: "app", name: "web", node: "docs", depth: 1, entry: true });
  assert.equal(graph.nodes["slot--app--web--docs-check"].fragment.entry, false);
  assert.equal(node.inputs.task, "Update the docs.");
  for (const id of expandedIds(graph)) assert.match(id, ID_RE);
  assert.ok(graph.types["frontend-implementor"]);
  assert.ok(graph.interactions.conclude);
});

test("two repos give two scopes with sanitized parts", () => {
  const graph = expand({ "app": snapshot(web), "lib.core": snapshot(web) });
  assert.deepEqual(graph.fragmentGroups.map((g) => g.scope), ["slot--app--web", "slot--lib-core--web"]);
  assert.equal(graph.fragmentGroups[1].repo, "lib.core");
});

test("checks 'parent' becomes the checks of the slot, other ids get the prefix", () => {
  const graph = expand({ app: snapshot(web) });
  assert.deepEqual(graph.nodes["slot--app--web--lint"].checks, ["backend-impl"]);
  assert.deepEqual(graph.nodes["slot--app--web--docs-check"].checks, ["slot--app--web--docs"]);
  const lead2 = expand({ app: snapshot(lead) });
  assert.deepEqual(lead2.nodes["slot--app--lead--impl"].checks, undefined);
  assert.deepEqual(graph.nodes["slot--app--web--docs-check"].after, ["slot--app--web--docs-style"]);
});

test("edges to 'parent' go to the slot; every expanded edge has fragmentScope", () => {
  const graph = expand({ app: snapshot(web) });
  const added = graph.edges.filter((e) => e.fragmentScope !== undefined);
  assert.equal(added.length, 5);
  assert.ok(added.every((e) => e.fragmentScope === "slot--app--web"));
  assert.deepEqual(added.find((e) => e.from === "slot--app--web--lint"),
    { from: "slot--app--web--lint", to: "slot", interactions: ["report"], fragmentScope: "slot--app--web" });
  assert.equal(added.find((e) => e.from === "slot--app--web--docs").to, "slot--app--web--docs-style");
  assert.equal(graph.edges.filter((e) => e.fragmentScope === undefined).length, builtin("default").edges.length);
});

test("a script without cwd gets the scope; an existing cwd stays", () => {
  const graph = expand({ app: snapshot(web) });
  const scripts = graph.nodes["slot--app--web--lint"].scripts;
  assert.equal(scripts[0].cwd, "apps/web");
  assert.equal(scripts[1].cwd, "apps/web");
  const rootFragment = parsed(WEB.replace("name: web", "name: root"), ".duck/pipeline.yaml");
  const rootGraph = expand({ app: snapshot(rootFragment) });
  const rootScripts = rootGraph.nodes["slot--app--root--lint"].scripts;
  assert.equal("cwd" in rootScripts[0], false);
  assert.equal(rootScripts[1].cwd, ".");
});

test("a nested slot expands at depth 2 and the expansion stops at depth 3", () => {
  const frags = [nesting("n1"), nesting("n2"), nesting("n3")].map((t, i) => parsed(t, `n${i + 1}/.duck/pipeline.yaml`));
  const graph = expand({ app: snapshot(...frags, web) });
  const group = (scope) => graph.fragmentGroups.find((g) => g.scope === scope);
  const depth1 = graph.fragmentGroups.filter((g) => g.depth === 1).map((g) => g.name);
  assert.deepEqual(depth1, ["n1", "n2", "n3", "web"]);
  const nested = group("slot--app--n1--sub--app--web");
  assert.equal(nested.depth, 2);
  assert.equal(nested.parentScope, "slot--app--n1");
  assert.equal(nested.slot, "slot--app--n1--sub");
  assert.equal(graph.nodes["slot--app--n1--sub--app--web--docs"].fragment.depth, 2);
  // The nested lint node checks what the nested slot checks: the slot of the line.
  assert.deepEqual(graph.nodes["slot--app--n1--sub--app--web--lint"].checks, ["backend-impl"]);
  assert.ok(group("slot--app--n1--sub--app--n2--sub--app--web"));
  assert.equal(Math.max(...graph.fragmentGroups.map((g) => g.depth)), 3);
  // The slot inside a depth 3 fragment has no group.
  assert.equal(graph.fragmentGroups.filter((g) => g.slot.split("--sub").length > 3).length, 0);
  for (const id of expandedIds(graph)) assert.match(id, ID_RE);
});

test("a nested slot never expands the fragment of an ancestor", () => {
  const n1 = parsed(nesting("n1"), "n1/.duck/pipeline.yaml");
  const graph = expand({ app: snapshot(n1, web) });
  assert.deepEqual(graph.fragmentGroups.map((g) => g.scope).sort(),
    ["slot--app--n1", "slot--app--n1--sub--app--web", "slot--app--web"]);
});

test("a long scope id gives hashed node ids", () => {
  const long = parsed(WEB.replace("name: web", `name: ${"x".repeat(39)}`), "apps/web/.duck/pipeline.yaml");
  const repo = "r".repeat(30);
  const graph = expand({ [repo]: snapshot(long) });
  const [group] = graph.fragmentGroups;
  assert.equal(group.scope, `slot--${repo}--${"x".repeat(39)}`);
  assert.match(group.nodes[0], /^slot--f[0-9a-f]{8}--docs$/);
  for (const id of group.nodes) assert.match(id, ID_RE);
  assert.equal(graph.nodes[group.nodes[0]].fragment.scope, group.scope);
  assert.equal(scopeOf(graph, group.nodes[0]), group.scope);
});

test("a second run gives the same graph; an empty snapshot removes the expansion", () => {
  const frags = { app: snapshot(web, lead) };
  const once = expand(frags);
  assert.deepEqual(expandFragmentSlots(once, frags, catalog), once);
  const cleared = expandFragmentSlots(once, { app: snapshot() }, catalog);
  assert.deepEqual(expandedIds(cleared), []);
  assert.equal(cleared.edges.some((e) => e.fragmentScope !== undefined), false);
  assert.equal("fragmentGroups" in cleared, false);
  assert.deepEqual(cleared.nodes, withSlot().nodes);
  assert.deepEqual(cleared.edges, withSlot().edges);
});

test("scopeOf: null for a line node, the scope id for an expanded node", () => {
  const graph = expand({ app: snapshot(web) });
  assert.equal(scopeOf(graph, "slot"), null);
  assert.equal(scopeOf(graph, "backend-impl"), null);
  assert.equal(scopeOf(graph, "nothing"), null);
  assert.equal(scopeOf(graph, "slot--app--web--docs"), "slot--app--web");
});

test("graphView copies fragment, fragmentScope and the groups", () => {
  const graph = expand({ app: snapshot(web) });
  const view = graphView(graph);
  assert.deepEqual(view.nodes["slot--app--web--docs"].fragment, graph.nodes["slot--app--web--docs"].fragment);
  assert.equal(view.nodes.slot.fragment, undefined);
  assert.equal(view.edges.filter((e) => e.fragmentScope === "slot--app--web").length, 5);
  assert.deepEqual(view.fragmentGroups, graph.fragmentGroups);
  assert.deepEqual(graphView(withSlot()).fragmentGroups, []);
});

test("the line helpers ignore expanded nodes and edges", () => {
  const plain = withSlot();
  const graph = expand({ app: snapshot(web, lead) });
  assert.deepEqual(pipelineCapabilities(graph), pipelineCapabilities(plain));
  assert.deepEqual(graphRelations(graph), graphRelations(plain));
  assert.deepEqual(gateLines(graph), gateLines(plain));
  assert.deepEqual(chainLines(graph, "planner"), chainLines(plain, "planner"));
  assert.deepEqual(introspect(graph), introspect(plain));
  assert.equal(implementorNodeFor(graph, "backend"), "backend-impl");
  assert.equal(validatorNodeFor(graph, "backend-impl"), "backend-val");
  assert.equal(integrationNodeFor(graph), "integration");
  assert.deepEqual(nodeSettingsFromPipeline(graph, { validator: { model: "x" } }),
    nodeSettingsFromPipeline(plain, { validator: { model: "x" } }));
  assert.deepEqual(requiredChecksOf(graph, { node: "backend-impl" }), []);
  const rel = graphRelations(graph);
  assert.equal(Object.keys(rel.columns).some((id) => id.includes("--app--")), false);
  assert.equal(Object.keys(rel.rows).some((id) => id.includes("--app--")), false);
});

test("the helpers with a scope id use only the nodes of that scope", () => {
  const graph = expand({ app: snapshot(web, lead) });
  const webScope = "slot--app--web";
  const leadScope = "slot--app--lead";
  assert.deepEqual(pipelineCapabilities(graph, webScope).implementor, true);
  assert.equal(pipelineCapabilities(graph, webScope).checker, true);
  assert.equal(pipelineCapabilities(graph, leadScope).integration, false);
  assert.equal(implementorNodeFor(graph, "backend", webScope), null);
  assert.equal(implementorNodeFor(graph, "backend", null), "backend-impl");
  assert.equal(validatorNodeFor(graph, "slot--app--web--docs", webScope), "slot--app--web--docs-style");
  assert.equal(validatorNodeFor(graph, "slot--app--web--docs"), null);
  assert.equal(validatorNodeFor(graph, "backend-impl"), "backend-val");
  assert.equal(integrationNodeFor(graph, webScope), null);
  assert.deepEqual(Object.keys(nodeSettingsFromPipeline(graph, { validator: { model: "x" } }, webScope)).sort(),
    ["slot--app--web--docs-check", "slot--app--web--docs-style", "slot--app--web--lint"]);
  assert.deepEqual(requiredChecksOf(graph, { node: "backend-impl" }, webScope), ["slot--app--web--lint"]);
  assert.deepEqual(gateLines(graph, webScope), [
    "Before integration, node 'slot--app--web--lint' must PASS on the latest run of every instance of: backend-impl.",
    "Start 'slot--app--web--docs-check' on an instance only after slot--app--web--docs-style passed on its latest run.",
  ]);
  const rel = graphRelations(graph, webScope);
  assert.deepEqual(Object.keys(rel.columns).sort(), graph.fragmentGroups[0].nodes.slice().sort());
  assert.equal(rel.relations.some((r) => r.from === "backend-val" || r.to === "backend-val"), false);
  const call = introspect(graph, "slot--app--lead--lead", leadScope);
  assert.deepEqual(call.interactions.map((i) => i.name).sort(), ["accept", "conclude", "feedback", "start"]);
  assert.deepEqual(introspect(graph, "slot--app--lead--lead").interactions, []);
});

for (const name of builtinPipelineNames(fs, ROOT)) {
  test(`built-in pipeline '${name}' is unchanged by the scope rule`, () => {
    const graph = builtin(name);
    const expanded = expandFragmentSlots(graph, { app: snapshot(web) }, catalog);
    assert.deepEqual(graphView(expanded), { ...graphView(graph) });
    assert.deepEqual(graphView(graph).fragmentGroups, []);
    assert.deepEqual(graphRelations(expanded), graphRelations(graph));
    assert.deepEqual(pipelineCapabilities(expanded), pipelineCapabilities(graph));
    assert.deepEqual(gateLines(expanded), gateLines(graph));
    assert.deepEqual(chainLines(expanded, graph.start), chainLines(graph, graph.start));
  });
}

test("chainLines and startedNodes: scope id, line scope and expanded nodes", () => {
  const chain = parsed(CHAIN, "apps/chain/.duck/pipeline.yaml");
  const graph = expand({ app: snapshot(chain, web) }, withSlot("choreographed"));
  const plain = withSlot("choreographed");
  const caller = "slot--app--chain--lead";
  const scope = "slot--app--chain";
  const inScope = new Set(graph.fragmentGroups.find((g) => g.scope === scope).nodes);

  assert.deepEqual(startedNodes(graph, caller, scope), ["slot--app--chain--impl"]);
  const lines = chainLines(graph, caller, scope);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /After 'slot--app--chain--impl' finishes, the router starts 'slot--app--chain--val'/);
  const named = lines.join(" ").match(/'[^']+'/g).map((q) => q.slice(1, -1));
  assert.ok(named.every((id) => inScope.has(id)), `only nodes of the scope: ${named}`);

  // Without a scope the expanded nodes do not appear, and the caller of the scope is unknown.
  assert.deepEqual(startedNodes(graph, caller), []);
  assert.deepEqual(chainLines(graph, caller), chainLines(plain, caller));
  assert.deepEqual(startedNodes(graph, "planner"), startedNodes(plain, "planner"));
  assert.deepEqual(chainLines(graph, "planner"), chainLines(plain, "planner"));
  assert.equal(startedNodes(graph, "planner").some((id) => id.includes("--app--")), false);
  assert.equal(chainLines(graph, "planner").join(" ").includes("--app--"), false);
  // The line caller sees nothing of the scope.
  assert.deepEqual(startedNodes(graph, "planner", scope), []);
});

test("a fragment whose node id exists in the graph is skipped without node, edge or group", () => {
  // The id of the first node of the fragment 'web' is the id of a line node.
  const graph = withSlot();
  graph.nodes["slot--app--web--docs"] = { type: "backend-implementor" };
  const before = clone(graph);
  const result = expand({ app: snapshot(web, lead) }, graph);
  assert.deepEqual(graph, before);
  assert.deepEqual(result.fragmentGroups.map((g) => g.name), ["lead"]);
  assert.equal(result.nodes["slot--app--web--docs"].fragment, undefined);
  assert.equal(expandedIds(result).some((id) => id.startsWith("slot--app--web--")), false);
  assert.equal(Object.keys(result.nodes).some((id) => id.startsWith("slot--app--web--") && id !== "slot--app--web--docs"), false);
  assert.equal(result.edges.some((e) => e.fragmentScope === "slot--app--web"), false);
  assert.equal(result.edges.some((e) => String(e.from).startsWith("slot--app--web--")), false);
  assert.equal(scopeOf(result, "slot--app--web--docs"), null);
  // The other fragment is expanded as usual.
  assert.ok(result.nodes["slot--app--lead--lead"].fragment);
});

const DEFAULTS_WEB = WEB.replace("name: web\n", 'name: web\ndefaults: { prompt: "Work only inside apps/web/." }\n');

test("the defaults prompt of a fragment reaches its group; a fragment without defaults has none", () => {
  const withDefaults = parsed(DEFAULTS_WEB, "apps/web/.duck/pipeline.yaml");
  const graph = expand({ app: snapshot(withDefaults, lead) });
  const group = (name) => graph.fragmentGroups.find((g) => g.name === name);
  assert.equal(group("web").defaultsPrompt, "Work only inside apps/web/.");
  assert.equal("defaultsPrompt" in group("lead"), false);
});

test("the defaults prompt survives the graph copy, the view and a save and load round trip", () => {
  const withDefaults = parsed(DEFAULTS_WEB, "apps/web/.duck/pipeline.yaml");
  const graph = expand({ app: snapshot(withDefaults) });
  const saved = JSON.parse(JSON.stringify(graph));
  assert.deepEqual(saved.fragmentGroups, graph.fragmentGroups);
  assert.equal(saved.fragmentGroups[0].defaultsPrompt, "Work only inside apps/web/.");
  assert.equal(graphView(saved).fragmentGroups[0].defaultsPrompt, "Work only inside apps/web/.");
  // A second expansion on the loaded graph gives the same group.
  assert.deepEqual(expandFragmentSlots(saved, { app: snapshot(withDefaults) }, catalog).fragmentGroups, graph.fragmentGroups);
});
