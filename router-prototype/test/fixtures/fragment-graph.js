"use strict";
// A line graph of the default pipeline with one repository-fragment slot, expanded with the
// fragments of one repository: "lead" (it has a planner) and "nest" (it holds a nested slot,
// so "lead" shows again as a nested group). The slot has a pass edge and a fail edge.
const fs = require("node:fs");
const path = require("node:path");
const { loadNodeType, resolveTypes } = require("../../node-types");
const { loadInteraction } = require("../../interactions");
const { parseFragment } = require("../../repo-fragments");
const { loadBuiltinPipeline, expandFragmentSlots, graphView } = require("../../line-graph");

const ROOT = path.join(__dirname, "..", "..");
const read = (p) => fs.readFileSync(p, "utf8");
const clone = (v) => JSON.parse(JSON.stringify(v));

const LEAD = `
name: lead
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
const NEST = `
name: nest
entry: [sub]
nodes:
  sub: { type: repo-fragment, checks: [parent] }
edges:
  - sub -> parent: report
`;

function catalog() {
  const loaded = {};
  for (const name of fs.readdirSync(path.join(ROOT, "node-types"))) loaded[name] = loadNodeType(path.join(ROOT, "node-types", name), read);
  const interactions = {};
  for (const name of fs.readdirSync(path.join(ROOT, "interactions"))) {
    interactions[name] = loadInteraction(path.join(ROOT, "interactions", name), read, { builtIn: true });
  }
  return { types: resolveTypes(loaded), interactions };
}

// The expanded line graph, and its graph view (what the API sends).
function fragmentLineGraph() {
  const cat = catalog();
  const parse = (text, file) => {
    const { fragment, errors } = parseFragment(text, file, cat, () => { throw new Error("no file"); });
    if (errors.length) throw new Error(JSON.stringify(errors));
    return fragment;
  };
  const graph = clone(loadBuiltinPipeline("default", fs, ROOT));
  graph.nodes.slot = { type: "repo-fragment", checks: ["backend-impl"] };
  // The router of this branch does not know the slot yet: the slot type extends a validator
  // type, so the node settings of the line API resolve. The runner stays "fragment".
  graph.types["repo-fragment"] = { ...clone(cat.types["repo-fragment"]), extends: "backend-validator" };
  graph.edges.push({ from: "slot", port: "pass", to: "integration", interactions: [] },
    { from: "slot", port: "fail", to: "backend-impl", interactions: ["rework"] });
  const repoFragments = { app: { commit: "abc", detectedAt: "now", problems: [],
    fragments: [parse(LEAD, ".duck/pipeline.yaml"), parse(NEST, "tools/.duck/pipeline.yaml")] } };
  const expanded = expandFragmentSlots(graph, repoFragments, cat);
  return { graph: expanded, view: graphView(expanded) };
}

module.exports = { fragmentLineGraph };
