"use strict";

// Settings inheritance for the nodes of repository fragments: line entry,
// then the fragment node, then the slot (parent), then the defaults.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { loadNodeType, resolveTypes } = require("../node-types");
const { loadInteraction } = require("../interactions");
const { parseFragment } = require("../repo-fragments");
const { loadBuiltinPipeline, builtinPipelineNames, expandFragmentSlots, nodeSettingsFields } = require("../line-graph");
const { resolveNodeSettings, resolveNodeSettingsWithSources, slotExplicitSettings, defaultNodeSettingsFor,
  validateNodeSettingsForNode } = require("../pipeline-config");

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

// impl sets effort and a harness; val sets nothing; ci is a script node; sub is a nested slot.
const OUTER = `
name: outer
entry: [impl, ci, sub]
nodes:
  impl: { type: backend-implementor, effort: high, inputs: { task: "Do it." } }
  val: { type: backend-validator, checks: [impl] }
  vib: { type: backend-validator, checks: [impl], harness: vibe }
  ci:
    type: script-check
    checks: [parent]
    scripts:
      - { name: lint, run: npm run lint }
  sub: { type: repo-fragment, checks: [parent], model: sub-m }
edges:
  - impl -> val: handoff
  - val -> impl: rework
  - impl -> vib: handoff
  - vib -> parent: report
  - val -> parent: report
  - ci -> parent: report
  - sub -> parent: report
`;
const INNER = `
name: inner
entry: [work]
nodes:
  work: { type: backend-implementor, inputs: { task: "Inner." } }
  check: { type: backend-validator, checks: [work], timeLimit: 77 }
edges:
  - work -> check: handoff
  - check -> work: rework
  - check -> parent: report
`;
const parsed = (text, file) => {
  const { fragment, errors } = parseFragment(text, file, catalog, () => { throw new Error("no file"); });
  assert.deepEqual(errors, []);
  return fragment;
};
const snapshot = (...fragments) => ({ commit: "abc", detectedAt: "now", fragments, problems: [] });
const FRAGMENTS = { app: snapshot(parsed(OUTER, ".duck/outer.yaml"), parsed(INNER, ".duck/inner.yaml")) };

// A default pipeline with a slot node that checks backend-impl.
function lineWith(slotNode = {}, nodeSettings = {}) {
  const graph = clone(loadBuiltinPipeline("default", fs, ROOT));
  graph.nodes.slot = { type: "repo-fragment", checks: ["backend-impl"], ...slotNode };
  graph.types["repo-fragment"] = clone(catalog.types["repo-fragment"]);
  return { graph: expandFragmentSlots(graph, FRAGMENTS, catalog), nodeSettings };
}
const ids = (line, scope, node) => Object.keys(line.graph.nodes)
  .find((id) => line.graph.nodes[id].fragment && line.graph.nodes[id].fragment.scope === scope
    && line.graph.nodes[id].fragment.node === node);
const OUTER_SCOPE = "slot--app--outer";
const NESTED_SCOPE = `${OUTER_SCOPE}--sub--app--inner`;
const R = (line, id, env = {}) => resolveNodeSettingsWithSources(line, id, env);

test("the keys of a fragment node are on the expanded node", () => {
  const line = lineWith();
  assert.equal(line.graph.nodes[ids(line, OUTER_SCOPE, "impl")].effort, "high");
  assert.equal(R(line, ids(line, OUTER_SCOPE, "impl")).settings.effort, "high");
});

test("each level wins over the levels below it", () => {
  const slot = { settings: { effort: "low", timeLimit: 500 } };
  const line = lineWith(slot);
  const impl = ids(line, OUTER_SCOPE, "impl");
  const val = ids(line, OUTER_SCOPE, "val");
  // fragment over parent; parent over default
  let r = R(line, impl);
  assert.equal(r.settings.effort, "high");
  assert.equal(r.inherited.effort, "fragment");
  r = R(line, val);
  assert.equal(r.settings.effort, "low");
  assert.equal(r.settings.timeLimit, 500);
  assert.deepEqual(r.inherited, { harness: "default", model: "default", effort: "parent", timeLimit: "parent" });
  // line over fragment
  line.nodeSettings = { [impl]: { effort: "medium" } };
  r = R(line, impl);
  assert.equal(r.settings.effort, "medium");
  assert.equal("effort" in r.inherited, false);
  // default
  assert.equal(R(lineWith(), val).settings.effort, "medium");
});

test("a key of the top slot reaches a nested member; a key of the nested slot wins", () => {
  const line = lineWith({ settings: { effort: "low", model: "top-m", harness: "claude" } });
  const nestedSlot = ids(line, OUTER_SCOPE, "sub");
  const work = ids(line, NESTED_SCOPE, "work");
  assert.ok(work);
  assert.deepEqual(slotExplicitSettings(line, "slot"), { harness: "claude", model: "top-m", effort: "low" });
  // sub sets model sub-m: it is above the harness of the top slot, so it stays
  assert.deepEqual(slotExplicitSettings(line, nestedSlot), { harness: "claude", model: "sub-m", effort: "low" });
  const r = R(line, work);
  assert.equal(r.settings.effort, "low");
  assert.equal(r.settings.harness, "claude");
  assert.equal(r.settings.model, "sub-m");
  assert.equal(r.inherited.effort, "parent");
  // the nested slot sets a harness itself: its model wins over the top slot
  const line2 = lineWith({ settings: { model: "top-m" } }, {});
  line2.nodeSettings = { [ids(line2, OUTER_SCOPE, "sub")]: { harness: "pi", model: "nested-m" } };
  const w2 = R(line2, ids(line2, NESTED_SCOPE, "work")).settings;
  assert.deepEqual([w2.harness, w2.model], ["pi", "nested-m"]);
  // the check node of the inner fragment: its own timeLimit
  assert.equal(R(line, ids(line, NESTED_SCOPE, "check")).settings.timeLimit, 77);
});

test("a model from a layer below the harness layer is ignored", () => {
  const line = lineWith({ settings: { model: "sonnet" } });
  const vib = ids(line, OUTER_SCOPE, "vib");
  const r = R(line, vib, {});
  assert.equal(r.settings.harness, "vibe");
  assert.equal(r.settings.model, "glm-5-3");
  assert.equal(r.inherited.model, "default");
  // a model without a harness at any level uses the effective harness
  assert.equal(R(line, ids(line, OUTER_SCOPE, "val")).settings.model, "sonnet");
});

test("maxContext is dropped for a fresh type and kept for a resume type", () => {
  const line = lineWith({ settings: { maxContext: 90000 } });
  const impl = R(line, ids(line, OUTER_SCOPE, "impl"));
  assert.equal(impl.settings.maxContext, 90000);
  assert.equal(impl.inherited.maxContext, "parent");
  const val = R(line, ids(line, OUTER_SCOPE, "val"));
  assert.equal("maxContext" in val.settings, false);
  assert.equal("maxContext" in val.inherited, false);
});

test("a Line tab change of the model on the slot reaches a member that sets no model", () => {
  const line = lineWith();
  const val = ids(line, OUTER_SCOPE, "val");
  line.nodeSettings = { slot: { model: "tab-m" } };
  assert.equal(R(line, val).settings.model, "tab-m");
  assert.equal(R(line, val).inherited.model, "parent");
  // the defaults of a member include the entry of its slot, not its own entry
  line.nodeSettings.slot.harness = "claude";
  line.nodeSettings[val] = { effort: "low" };
  const d = defaultNodeSettingsFor(line.graph, {}, line.nodeSettings)[val];
  assert.equal(d.model, "tab-m");
  assert.equal(d.effort, "medium");
  assert.equal("slot" in defaultNodeSettingsFor(line.graph, {}, line.nodeSettings), false);
});

test("script and wait members inherit only the time limit; the slot default is not inherited", () => {
  const ci = (line) => ids(line, OUTER_SCOPE, "ci");
  let line = lineWith({ settings: { effort: "low" } });
  assert.deepEqual(R(line, ci(line)), { settings: { runner: "script", timeLimit: 1800 }, inherited: { timeLimit: "default" } });
  line = lineWith({ settings: { timeLimit: 600 } });
  assert.deepEqual(R(line, ci(line)), { settings: { runner: "script", timeLimit: 600 }, inherited: { timeLimit: "parent" } });
  const id = ci(line);
  line.graph.nodes[id].type = "wait";
  line.graph.types.wait = clone(catalog.types.wait);
  assert.deepEqual(R(line, id).settings, { runner: "wait", timeLimit: 600 });
  line.graph.nodes[id].timeLimit = 30;
  assert.deepEqual(R(line, id).settings, { runner: "wait", timeLimit: 30 });
});

test("a slot node gives its runner, its time limit and its explicit settings", () => {
  const line = lineWith({ settings: { effort: "low", maxContext: 70000 } });
  assert.deepEqual(resolveNodeSettings(line, "slot", {}), { runner: "fragment", timeLimit: 1800, effort: "low", maxContext: 70000 });
  assert.deepEqual(R(line, "slot").inherited, {});
  line.nodeSettings = { slot: { timeLimit: 90, effort: "high" } };
  assert.deepEqual(resolveNodeSettings(line, "slot", {}), { runner: "fragment", timeLimit: 90, effort: "high", maxContext: 70000 });
  // a nested slot inherits from the top slot
  const nested = ids(line, OUTER_SCOPE, "sub");
  const n = R(line, nested);
  assert.deepEqual(n.settings, { runner: "fragment", timeLimit: 90, effort: "high", maxContext: 70000, model: "sub-m" });
  assert.deepEqual(n.inherited, { timeLimit: "parent", effort: "parent", maxContext: "parent", model: "fragment" });
});

test("the slot and expanded nodes are valid targets of node settings", () => {
  const { graph } = lineWith();
  assert.equal(validateNodeSettingsForNode(graph, "slot", { harness: "vibe", model: "m", effort: "low", timeLimit: 5, maxContext: 2000 }), null);
  assert.match(validateNodeSettingsForNode(graph, "slot", { bogus: 1 }), /unknown field/);
  const val = ids({ graph }, OUTER_SCOPE, "val");
  assert.match(validateNodeSettingsForNode(graph, val, { maxContext: 5000 }), /maxContext is not supported/);
  assert.equal(validateNodeSettingsForNode(graph, ids({ graph }, OUTER_SCOPE, "impl"), { maxContext: 5000 }), null);
  assert.match(validateNodeSettingsForNode(graph, ids({ graph }, OUTER_SCOPE, "ci"), { effort: "low" }), /only timeLimit/);
});

test("nodeSettingsFields shows inherited for fragment nodes only", () => {
  const line = lineWith({ settings: { effort: "low" } });
  const fields = nodeSettingsFields(line, {});
  const val = fields.effectiveNodeSettings[ids(line, OUTER_SCOPE, "val")];
  assert.equal(val.inherited.effort, "parent");
  assert.equal("inherited" in fields.effectiveNodeSettings["backend-impl"], false);
  assert.equal("inherited" in fields.effectiveNodeSettings.slot, false);
  assert.equal("slot" in fields.defaultNodeSettings, false);
});

// The expected values come from the code of the base commit.
test("each built-in pipeline gives the same settings as before", () => {
  const expected = JSON.parse(read(path.join(__dirname, "fixtures", "builtin-settings.json")));
  assert.deepEqual(Object.keys(expected).sort(), builtinPipelineNames(fs, ROOT));
  for (const name of builtinPipelineNames(fs, ROOT)) {
    const graph = loadBuiltinPipeline(name, fs, ROOT);
    const envs = [{}, { IMPLEMENTOR_HARNESS: "pi", IMPLEMENTOR_MODEL: "env-m", COMPACT_AUTO_TOKENS: "80000" }];
    const got = envs.map((env) => {
      const line = { graph, nodeSettings: { [graph.start]: { effort: "high" } } };
      const fields = nodeSettingsFields(line, env);
      const resolved = Object.fromEntries(Object.keys(graph.nodes).map((id) => [id, resolveNodeSettings(line, id, env)]));
      return { resolved, effective: fields.effectiveNodeSettings, defaults: defaultNodeSettingsFor(graph, env) };
    });
    // The fixture is JSON: it has no undefined values.
    assert.deepEqual(JSON.parse(JSON.stringify(got)), expected[name], name);
  }
});
