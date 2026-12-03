"use strict";

// The scope rule. A line graph can hold nodes and edges that came from a
// repository fragment (see expandFragmentSlots in line-graph.js). A node of
// a fragment has the key "fragment"; an edge has the key "fragmentScope".
// A helper that works on the pipeline of the line ignores them. A helper that
// gets a scope id uses only the nodes and edges of that scope.
// Pure. When nothing is filtered, the same graph object comes back.

function scopeOfNode(node) {
  return node && node.fragment && typeof node.fragment.scope === "string" ? node.fragment.scope : null;
}

// The graph with only the nodes and edges of the scope. scope null = the line.
function scopedGraph(graph, scope = null) {
  if (!graph || typeof graph !== "object") return graph;
  const nodes = graph.nodes || {};
  const edges = Array.isArray(graph.edges) ? graph.edges : [];
  const scopeOfEdge = (edge) => (typeof edge.fragmentScope === "string" ? edge.fragmentScope : null);
  const mixed = Object.values(nodes).some((n) => scopeOfNode(n) !== null) || edges.some((e) => scopeOfEdge(e) !== null);
  if (!mixed && scope === null) return graph;
  const keptNodes = {};
  for (const [id, node] of Object.entries(nodes)) {
    if (scopeOfNode(node) === scope) keptNodes[id] = node;
  }
  return { ...graph, nodes: keptNodes, edges: edges.filter((e) => scopeOfEdge(e) === scope) };
}

// The defaults prompt of a node of a graph. A node of a fragment uses the defaults prompt of its own
// fragment group (none when the fragment has none), never the one of the line. Any other node uses
// the defaults prompt of the line pipeline.
function defaultsPromptOf(graph, node) {
  if (!node || !node.fragment) return graph.defaults && graph.defaults.prompt;
  const group = (graph.fragmentGroups || []).find((g) => g.scope === node.fragment.scope);
  return group ? group.defaultsPrompt : undefined;
}

module.exports = { scopedGraph, scopeOfNode, defaultsPromptOf };
