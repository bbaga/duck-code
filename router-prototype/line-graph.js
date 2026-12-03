"use strict";

// Store the pipeline graph on a line, and migrate lines saved without one.
// migrateLine is pure. loadBuiltinPipeline reads files with the fs it is given.

const path = require("node:path");
const { resolvePipelineDefinition } = require("./resolve-pipeline");
const { graphRelations } = require("./graph-relations");
const { scopedGraph, scopeOfNode } = require("./graph-scope");
const crypto = require("node:crypto");
const { ID_RE } = require("./pipelines");

const PHASE_TYPES = {
  planner: "planner",
  implementor: "implementor",
  validator: "validator",
  integration: "integration-validator",
};

function has(obj, key) {
  return obj !== null && typeof obj === "object" && Object.prototype.hasOwnProperty.call(obj, key);
}

// The phase of a node type: follow `extends` to the root type, then map the root.
function phaseOfType(resolved, typeName) {
  const types = (resolved && resolved.types) || {};
  const seen = new Set();
  let name = typeName;
  while (has(types, name) && types[name].extends !== undefined && !seen.has(name)) {
    seen.add(name);
    name = types[name].extends;
  }
  if (name === "script-check" || name === "repo-fragment") return "validator";
  if (name === "wait") return "wait";
  for (const [phase, root] of Object.entries(PHASE_TYPES)) if (root === name) return phase;
  return null;
}

function nodeForWorker(resolved, w) {
  const nodes = (resolved && resolved.nodes) || {};
  const pick = (phase, preferred) => {
    if (has(nodes, preferred) && phaseOfType(resolved, nodes[preferred].type) === phase) return preferred;
    return Object.keys(nodes).find((id) => phaseOfType(resolved, nodes[id].type) === phase) || null;
  };
  const frontend = w.persona === "frontend";
  if (w.role === "validator") {
    if (w.kind === "integration") return pick("integration", "integration");
    return pick("validator", frontend ? "frontend-val" : "backend-val");
  }
  return pick("implementor", frontend ? "frontend-impl" : "backend-impl");
}

// Copy the old per-phase overrides to every node whose type maps to the phase.
function nodeSettingsFromPipeline(fullGraph, pipeline, scope = null) {
  const graph = scopedGraph(fullGraph, scope);
  const out = {};
  const old = pipeline && typeof pipeline === "object" ? pipeline : {};
  for (const [phase, settings] of Object.entries(old)) {
    if (!settings || typeof settings !== "object") continue;
    for (const [id, node] of Object.entries(graph.nodes)) {
      if (phaseOfType(graph, node.type) === phase) out[id] = { ...settings };
    }
  }
  return out;
}

// What a pipeline offers. Pure. wait: a node has a type with runner wait.
// chains: an edge starts the next checkers, sends a report back, or arrives at a wait node.
function pipelineCapabilities(fullGraph, scope = null) {
  const graph = scopedGraph(fullGraph, scope);
  const nodes = (graph && graph.nodes) || {};
  const types = (graph && graph.types) || {};
  const workspaces = Object.values(nodes).map((n) => (has(types, n.type) ? types[n.type].workspace : undefined));
  const interactions = (graph && graph.interactions) || {};
  const chains = ((graph && graph.edges) || []).some((edge) => (edge.interactions || []).some((name) => {
    const it = has(interactions, name) ? interactions[name] : null;
    if (!it) return false;
    return it.effect === "arrive"
      || (it.trigger === "complete" && (it.effect === "create" || (it.effect === "deliver" && it.target === "source")));
  }));
  const wait = Object.values(nodes).some((n) => has(types, n.type) && types[n.type].runner === "wait");
  return {
    implementor: workspaces.includes("own-worktree"),
    checker: workspaces.includes("source"),
    integration: workspaces.includes("integration"),
    wait,
    chains,
  };
}

// The graph as the API shows it: name, start, nodes with type and phase, edges.
// Each edge also carries `kinds`: for every interaction name its { effect,
// trigger } from the resolved interactions, so a client can lay the graph out.
// `freshNodes` lists the nodes whose type starts a fresh session on every turn.
function graphView(graph) {
  if (!graph) return null;
  const nodes = {};
  const freshNodes = [];
  for (const [id, node] of Object.entries(graph.nodes || {})) {
    const type = graph.types && graph.types[node.type];
    const runner = (type && type.runner) || "agent";
    nodes[id] = {
      type: node.type, phase: phaseOfType(graph, node.type), runner,
      checks: [...(node.checks || [])], after: [...(node.after || [])],
      workspace: type ? type.workspace : null, requires: [...((type && type.requires) || [])],
    };
    if (node.fragment) nodes[id].fragment = JSON.parse(JSON.stringify(node.fragment));
    if (runner === "script") {
      nodes[id].scripts = JSON.parse(JSON.stringify(node.scripts || []));
      nodes[id].failFast = node.failFast !== false;
      nodes[id].required = node.required === true;
      nodes[id].checkout = node.checkout || "worktree";
    }
    if (type && type.session === "fresh") freshNodes.push(id);
  }
  const edges = (graph.edges || []).map((edge) => {
    const kinds = {};
    for (const name of edge.interactions || []) {
      const it = graph.interactions && graph.interactions[name];
      kinds[name] = { effect: it ? it.effect || null : null, trigger: it ? it.trigger || null : null };
    }
    return { ...JSON.parse(JSON.stringify(edge)), kinds };
  });
  const { relations, columns, rows } = graphRelations(graph);
  const fragmentGroups = JSON.parse(JSON.stringify(graph.fragmentGroups || []));
  return { name: graph.name, start: graph.start, nodes, edges, freshNodes, relations, columns, rows, fragmentGroups };
}

// Limits and names of the fragment expansion.
const MAX_FRAGMENT_DEPTH = 3;
const FRAGMENT_PARENT = "parent";
const scopePart = (text) => String(text).replace(/[^A-Za-z0-9-]/g, "-");
const copyOf = (value) => JSON.parse(JSON.stringify(value));

function scopeOf(graph, nodeId) {
  const node = graph && graph.nodes && has(graph.nodes, nodeId) ? graph.nodes[nodeId] : null;
  return node ? scopeOfNode(node) : null;
}

// The id prefix of the nodes of one scope. A long scope id becomes a short hash form.
function idPrefix(slotId, scopeId, nodeIds) {
  const longest = Math.max(0, ...nodeIds.map((id) => id.length));
  if (scopeId.length + 2 + longest <= 64) return scopeId;
  const hash = crypto.createHash("sha1").update(scopeId).digest("hex").slice(0, 8);
  return `${scopePart(slotId)}--f${hash}`;
}

// Build the graph of a line with the fragments of its repositories expanded
// below each slot node (a node with a type with runner "fragment"). Pure:
// the arguments stay as they are. The old expansion goes first, so a second
// run gives the same graph. repoFragments: { <repo>: snapshot }.
// catalog: { types, interactions }. A fragment whose ids are not valid, or
// whose ids exist already, is skipped.
function expandFragmentSlots(graph, repoFragments, catalog) {
  const out = copyOf(graph);
  for (const [id, node] of Object.entries(out.nodes || {})) if (node.fragment) delete out.nodes[id];
  out.edges = (out.edges || []).filter((e) => e.fragmentScope === undefined);
  delete out.fragmentGroups;
  const cat = catalog || {};
  const typeOf = (name) => (has(out.types, name) ? out.types[name] : has(cat.types, name) ? cat.types[name] : undefined);
  const isSlot = (node) => !!typeOf(node.type) && typeOf(node.type).runner === "fragment";
  if (!Object.values(out.nodes || {}).some(isSlot)) return out;

  const groups = [];
  out.types = out.types || {};
  out.interactions = out.interactions || {};

  const expandOne = (slotId, slotNode, repo, fragment, depth, parentScope, ancestors) => {
    const scopeId = [slotId, repo, fragment.name].map(scopePart).join("--");
    const ids = Object.keys(fragment.nodes);
    const prefix = idPrefix(slotId, scopeId, ids);
    const newId = (id) => `${prefix}--${id}`;
    if (ids.some((id) => !ID_RE.test(newId(id)) || has(out.nodes, newId(id)))) return;
    const checksOfSlot = slotNode.checks || [];
    const entry = new Set(fragment.entry);
    const expanded = [];
    let planner = null;
    for (const [id, source] of Object.entries(fragment.nodes)) {
      const node = copyOf(source);
      const checks = [];
      for (const c of source.checks || []) {
        for (const x of c === FRAGMENT_PARENT ? checksOfSlot : [newId(c)]) if (!checks.includes(x)) checks.push(x);
      }
      if (source.checks) node.checks = checks;
      if (source.after) node.after = source.after.map(newId);
      if (node.scripts && fragment.scope !== "") {
        node.scripts = node.scripts.map((s) => (s.cwd === undefined ? { ...s, cwd: fragment.scope.replace(/\/$/, "") } : s));
      }
      node.fragment = { scope: scopeId, slot: slotId, repo, name: fragment.name, node: id, depth, entry: entry.has(id) };
      out.nodes[newId(id)] = node;
      expanded.push(newId(id));
      const type = typeOf(source.type);
      if (type && !has(out.types, source.type)) out.types[source.type] = copyOf(type);
      if (phaseOfType({ types: { ...cat.types, ...out.types } }, source.type) === "planner") planner = newId(id);
    }
    for (const edge of fragment.edges) {
      const copy = copyOf(edge);
      copy.from = newId(edge.from);
      copy.to = edge.to === FRAGMENT_PARENT ? slotId : newId(edge.to);
      copy.fragmentScope = scopeId;
      out.edges.push(copy);
      for (const name of edge.interactions || []) {
        if (!has(out.interactions, name) && has(cat.interactions, name)) out.interactions[name] = copyOf(cat.interactions[name]);
      }
    }
    groups.push({ scope: scopeId, slot: slotId, repo, name: fragment.name, file: fragment.file, scopePath: fragment.scope,
      depth, parentScope, nodes: expanded, entry: fragment.entry.map(newId), planner });
    // The fragment is a self-contained pipeline: its nodes use its own defaults prompt (see prompt-builder.js).
    const defaultsPrompt = fragment.defaults && fragment.defaults.prompt;
    if (typeof defaultsPrompt === "string") groups[groups.length - 1].defaultsPrompt = defaultsPrompt;
    // A slot inside the fragment is a nested slot. It never expands the fragments of its ancestors.
    for (const id of ids) {
      if (isSlot(out.nodes[newId(id)])) {
        expandSlot(newId(id), out.nodes[newId(id)], depth + 1, scopeId, [...ancestors, `${repo}\n${fragment.name}`]);
      }
    }
  };

  const expandSlot = (slotId, slotNode, depth, parentScope, ancestors) => {
    if (depth > MAX_FRAGMENT_DEPTH) return;
    for (const [repo, snapshot] of Object.entries(repoFragments || {})) {
      for (const fragment of (snapshot && snapshot.fragments) || []) {
        if (ancestors.includes(`${repo}\n${fragment.name}`)) continue;
        expandOne(slotId, slotNode, repo, fragment, depth, parentScope, ancestors);
      }
    }
  };

  for (const [id, node] of Object.entries(out.nodes)) if (isSlot(node)) expandSlot(id, node, 1, null, []);
  if (groups.length) out.fragmentGroups = groups;
  return out;
}

// The node fields of an API response: graph, stored node settings and the
// effective settings per node.
function nodeSettingsFields(line, env) {
  const { resolveNodeSettingsWithSources, defaultNodeSettingsFor } = require("./pipeline-config");
  if (!line.graph) return {};
  const effective = {};
  for (const id of Object.keys(line.graph.nodes)) {
    const { settings, inherited } = resolveNodeSettingsWithSources(line, id, env);
    effective[id] = line.graph.nodes[id].fragment ? { ...settings, inherited } : settings;
  }
  return { graph: graphView(line.graph), nodeSettings: line.nodeSettings || {},
    effectiveNodeSettings: effective, defaultNodeSettings: defaultNodeSettingsFor(line.graph, env, line.nodeSettings || {}) };
}

// Names of the built-in pipeline files.
function builtinPipelineNames(fs, root) {
  return fs.readdirSync(path.join(root, "pipelines"), { withFileTypes: true })
    .map((e) => /^(.+)\.yaml$/.exec(e.name)).filter(Boolean).map((m) => m[1]).sort();
}

// The node an implementor of this persona runs on: backend-impl or
// frontend-impl, if the graph has that node with an implementor type.
function implementorNodeFor(fullGraph, persona, scope = null) {
  const graph = scopedGraph(fullGraph, scope);
  const id = persona === "frontend" ? "frontend-impl" : "backend-impl";
  const node = graph && graph.nodes && has(graph.nodes, id) ? graph.nodes[id] : null;
  return node && phaseOfType(graph, node.type) === "implementor" ? id : null;
}

// The validator node that checks the given implementor node.
function validatorNodeFor(fullGraph, implementorNode, scope = null) {
  const graph = scopedGraph(fullGraph, scope);
  const nodes = (graph && graph.nodes) || {};
  return Object.keys(nodes).find((id) => phaseOfType(graph, nodes[id].type) === "validator"
    && Array.isArray(nodes[id].checks) && nodes[id].checks.includes(implementorNode)) || null;
}

// The node whose type has the integration phase (root type integration-validator).
function integrationNodeFor(fullGraph, scope = null) {
  const graph = scopedGraph(fullGraph, scope);
  const nodes = (graph && graph.nodes) || {};
  return Object.keys(nodes).find((id) => phaseOfType(graph, nodes[id].type) === "integration") || null;
}

function stableJson(v) {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  if (v !== null && typeof v === "object") {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableJson(v[k])}`).join(",")}}`;
  }
  return JSON.stringify(v === undefined ? null : v);
}

// The phase a worker's old node had: from the old graph, else from the role of the worker.
function workerPhase(graph, w, node) {
  const nodes = (graph && graph.nodes) || {};
  if (has(nodes, node)) return phaseOfType(graph, nodes[node].type);
  if (w.role === "validator") return w.kind === "integration" ? "integration" : "validator";
  if (w.role === "implementor") return "implementor";
  return null;
}

// Plan the switch of a line to another resolved pipeline. Pure: nothing is changed.
// line: { workers (array or Map), nodeSettings, graph }. remap: { oldNodeId: newNodeId }.
// Result: { ok: true, unchanged, moves: [{ workerId, name, from, to }], nodeSettings, droppedSettings,
//   orphans, unassigned } or { ok: false, code: "GRAPH_REMAP_REQUIRED", orphans }
// or { ok: false, code: "GRAPH_REMAP_INVALID", errors: [string] }.
function planGraphChange({ line, newGraph, remap }) {
  const oldGraph = line.graph || { nodes: {}, edges: [] };
  const workers = line.workers instanceof Map ? [...line.workers.values()] : (line.workers || []);
  const oldSettings = line.nodeSettings && typeof line.nodeSettings === "object" ? line.nodeSettings : {};
  const newNodes = newGraph.nodes || {};
  const phaseNew = (id) => phaseOfType(newGraph, newNodes[id].type);
  const settingsFor = (id, settings) => {
    const copy = { ...settings };
    const type = newGraph.types && newGraph.types[newNodes[id].type];
    if (type && type.session === "fresh") delete copy.maxContext;
    return copy;
  };

  if (oldGraph.name === newGraph.name && oldGraph.start === newGraph.start
    && stableJson(oldGraph.nodes) === stableJson(newGraph.nodes)
    && stableJson(oldGraph.edges) === stableJson(newGraph.edges)) {
    return { ok: true, unchanged: true, moves: [], nodeSettings: { ...oldSettings }, droppedSettings: [],
      orphans: [], unassigned: 0 };
  }

  const entries = remap === undefined || remap === null ? {} : remap;
  if (typeof entries !== "object" || Array.isArray(entries)) {
    return { ok: false, code: "GRAPH_REMAP_INVALID", errors: ["remap must be an object"] };
  }

  // Group the workers by node; the nodes that cannot stay are the orphans.
  const byNode = new Map();
  let unassigned = 0;
  for (const w of workers) {
    if (typeof w.node !== "string" || !w.node) { unassigned++; continue; }
    if (!byNode.has(w.node)) byNode.set(w.node, []);
    byNode.get(w.node).push(w);
  }
  const orphans = [];
  for (const [node, list] of byNode) {
    const phase = workerPhase(oldGraph, list[0], node);
    if (has(newNodes, node) && phase !== null && phaseNew(node) === phase) continue;
    const candidates = Object.keys(newNodes).filter((id) => phase !== null && phaseNew(id) === phase);
    orphans.push({ node, phase, workers: list.length, workerNames: list.map((w) => w.name), candidates });
  }

  const errors = [];
  const orphanById = new Map(orphans.map((o) => [o.node, o]));
  for (const [from, to] of Object.entries(entries)) {
    if (!byNode.has(from) && !has(oldGraph.nodes, from)) { errors.push(`remap: unknown source node '${from}'`); continue; }
    const orphan = orphanById.get(from);
    if (!orphan) { errors.push(`remap: node '${from}' is not an orphan: it exists in the new pipeline with the same phase`); continue; }
    if (typeof to !== "string" || !has(newNodes, to)) { errors.push(`remap: '${from}' -> '${to}': the new pipeline has no such node`); continue; }
    if (phaseNew(to) !== orphan.phase) {
      errors.push(`remap: '${from}' -> '${to}': phase '${phaseNew(to)}' differs from phase '${orphan.phase}'`);
    }
  }
  if (errors.length) return { ok: false, code: "GRAPH_REMAP_INVALID", errors };
  const missing = orphans.filter((o) => !has(entries, o.node));
  if (missing.length) {
    // An orphan without a candidate cannot be remapped: its workers must go first.
    const removeFirst = missing.filter((o) => o.candidates.length === 0).flatMap((o) => o.workerNames);
    const result = { ok: false, code: "GRAPH_REMAP_REQUIRED", orphans: missing, removeFirst };
    if (removeFirst.length) {
      result.error = `the new pipeline has no node for some workers: remove these workers first: ${removeFirst.join(", ")}`;
    }
    return result;
  }

  const moves = [];
  for (const w of workers) {
    if (typeof w.node !== "string" || !w.node || !orphanById.has(w.node)) continue;
    moves.push({ workerId: w.id, name: w.name, from: w.node, to: entries[w.node] });
  }

  // Settings: an entry of a node with the same id stays. The settings of a remapped node go to its
  // target when the target has no entry. The settings of the old start node go to the new start node
  // when the ids differ and the phases match (the planner keeps its settings).
  const carry = Object.fromEntries(orphans.map((o) => [o.node, entries[o.node]]));
  const oldStart = oldGraph.start;
  if (oldStart && oldStart !== newGraph.start && has(newNodes, newGraph.start) && !has(carry, oldStart)
    && has(oldGraph.nodes, oldStart)
    && phaseOfType(oldGraph, oldGraph.nodes[oldStart].type) === phaseNew(newGraph.start)) {
    carry[oldStart] = newGraph.start;
  }
  const nodeSettings = {};
  for (const [id, settings] of Object.entries(oldSettings)) {
    if (has(newNodes, id)) nodeSettings[id] = settingsFor(id, settings);
  }
  const droppedSettings = [];
  for (const [id, settings] of Object.entries(oldSettings)) {
    if (has(newNodes, id)) continue;
    const to = has(carry, id) ? carry[id] : null;
    if (to && !has(nodeSettings, to)) nodeSettings[to] = settingsFor(to, settings);
    else droppedSettings.push(id);
  }
  return { ok: true, unchanged: false, moves, nodeSettings, droppedSettings, orphans, unassigned };
}

function migrateLine(meta, resolvedDefault) {
  if (meta && meta.graph) return meta;
  const graph = JSON.parse(JSON.stringify(resolvedDefault));
  const nodeSettings = nodeSettingsFromPipeline(graph, meta && meta.pipeline);
  const workers = (meta.workers || []).map((w) => {
    const out = { ...w, node: nodeForWorker(graph, w) };
    if (w.role !== "validator" && w.validationSkipped) {
      out.acceptedRuns = [{ runId: w.validationSkipped.runId,
        invocationId: w.validationSkipped.invocationId, by: "migration" }];
    }
    return out;
  });
  return { ...meta, graph, nodeSettings, workers };
}

const FLOW_INTERACTIONS = "interactions";

function isOldStyleRequest(r) {
  return !!r && typeof r === "object" && !!r.source && r.flow !== FLOW_INTERACTIONS;
}

// The text that replaces an old validation request that cannot be restored.
function unrestorableRequestNotice(name, requestId) {
  return `An older validation request for implementor '${name}' (${requestId || "no id"}) could not be restored. `
    + "The planner must check the instance and call start on a validator node, or call accept.";
}

// The text that tells the planner a deferred validation did not start.
function deferredValidationNotice(item, impl, validatorNode) {
  const target = validatorNode ? `the validator node '${validatorNode}'` : "the validator node of this implementor";
  return `VALIDATION NOT STARTED - the validation of implementor '${impl.name}' (workerId ${impl.id}) `
    + "was waiting for a free worker slot when the router restarted, and did not start.\n\n"
    + `ACCEPTANCE CRITERIA (as given earlier):\n${typeof item.criteria === "string" ? item.criteria : ""}\n\n`
    + `Call start on ${target} with these criteria and implementor ${impl.id} as source, `
    + "or call accept to accept the work without validation.";
}

// Normalize a loaded line. Pure and idempotent: every step skips what an
// earlier run already converted, and no data is dropped except a queued
// request or a deferred validation whose worker no longer exists (logged).
// opts: { renderReport(worker, line) -> string|null, log(level, event, fields), now() }.
function normalizeLine(meta, resolvedDefault, opts = {}) {
  const log = typeof opts.log === "function" ? opts.log : () => {};
  const now = typeof opts.now === "function" ? opts.now : () => Date.now();
  const note = (level, fields) => log(level, "boot.migrate", { lineId: meta && meta.id, at: now(), ...fields });
  const out = JSON.parse(JSON.stringify(meta || {}));
  const hadGraph = !!out.graph;
  if (!hadGraph) {
    out.graph = JSON.parse(JSON.stringify(resolvedDefault));
    out.nodeSettings = {};
  }
  if (!out.nodeSettings || typeof out.nodeSettings !== "object") out.nodeSettings = {};
  const stored = out.repoFragments;
  out.repoFragments = stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {};
  const graph = out.graph;
  const nodes = (graph && graph.nodes) || {};
  if (!Array.isArray(out.workers)) out.workers = [];

  // 1. Legacy per-phase pipeline -> per-node settings. An existing entry wins.
  const legacy = out.pipeline && typeof out.pipeline === "object" ? out.pipeline : {};
  for (const [phase, settings] of Object.entries(legacy)) {
    if (!settings || typeof settings !== "object") continue;
    for (const [id, node] of Object.entries(nodes)) {
      if (phaseOfType(graph, node.type) !== phase || has(out.nodeSettings, id)) continue;
      const copy = { ...settings };
      const type = graph.types && graph.types[node.type];
      if (type && type.session === "fresh") delete copy.maxContext;
      out.nodeSettings[id] = copy;
      note("info", { step: "pipeline-to-node-settings", phase, node: id });
    }
  }

  // 3. Every worker gets a node; a node that is not in the graph is kept and reported.
  for (const w of out.workers) {
    if (!hadGraph || !w.node) w.node = nodeForWorker(graph, w);
    if (!w.node || !has(nodes, w.node)) {
      note("warn", { step: "worker-node-unknown", workerId: w.id, node: w.node || null });
    }
  }

  // 2. validationSkipped -> acceptedRuns.
  for (const w of out.workers) {
    if (w.role === "validator" || !w.validationSkipped) continue;
    const skipped = w.validationSkipped;
    if (!Array.isArray(w.acceptedRuns)) w.acceptedRuns = [];
    if (w.acceptedRuns.some((a) => a && a.runId === skipped.runId)) continue;
    w.acceptedRuns.push({ runId: skipped.runId, invocationId: skipped.invocationId, by: "migration" });
    note("info", { step: "validation-skipped-to-accepted-run", workerId: w.id, runId: skipped.runId });
  }

  // 4. Old-style planner requests (criteria source, no flow) -> report requests.
  const convertRequest = (r, where) => {
    if (!isOldStyleRequest(r)) return r;
    const worker = out.workers.find((w) => w.id === r.source.workerId);
    if (!worker) {
      note("warn", { step: "planner-request-dropped", where, requestId: r.id || null,
        workerId: r.source.workerId, reason: "worker is gone" });
      return null;
    }
    let text = null;
    try {
      if (worker.status === "completed" && typeof opts.renderReport === "function") text = opts.renderReport(worker, out);
    } catch (error) {
      note("warn", { step: "planner-request-render-failed", where, requestId: r.id || null,
        workerId: worker.id, error: String(error && error.message || error) });
    }
    if (typeof text !== "string" || !text) {
      text = unrestorableRequestNotice(worker.name, r.id);
      note("warn", { step: "planner-request-to-notice", where, requestId: r.id || null,
        workerId: worker.id, reason: "no completed run to report" });
    }
    const next = { text, flow: FLOW_INTERACTIONS };
    for (const key of ["id", "noticeId", "recorded"]) if (r[key] !== undefined) next[key] = r[key];
    note("info", { step: "planner-request-to-report", where, requestId: r.id || null, workerId: worker.id });
    return next;
  };
  if (Array.isArray(out.plannerQueue)) {
    out.plannerQueue = out.plannerQueue.map((r) => convertRequest(r, "queue")).filter((r) => r !== null);
  }
  if (out.activePlannerRequest) {
    const active = convertRequest(out.activePlannerRequest, "active");
    if (active === null) delete out.activePlannerRequest; else out.activePlannerRequest = active;
  }

  // 5. Deferred validations -> one planner request each, then clear the list.
  if (Array.isArray(out.pendingValidations) && out.pendingValidations.length) {
    if (!Array.isArray(out.plannerQueue)) out.plannerQueue = [];
    for (const item of out.pendingValidations) {
      const impl = item && out.workers.find((w) => w.id === item.implWorkerId);
      if (!impl) {
        note("warn", { step: "pending-validation-dropped", workerId: item && item.implWorkerId || null,
          reason: "implementor is gone" });
        continue;
      }
      out.plannerQueue.push({ id: `migrated-validation-${impl.id}-${item.invocationId || item.runId}`,
        text: deferredValidationNotice(item, impl, validatorNodeFor(graph, impl.node)),
        flow: FLOW_INTERACTIONS });
      note("info", { step: "pending-validation-to-request", workerId: impl.id, runId: item.runId });
    }
  }
  out.pendingValidations = [];
  return out;
}

// Build a catalog from the three built-in folders and resolve one pipeline.
function loadBuiltinPipeline(name, fs, root) {
  const list = (dir) => fs.readdirSync(path.join(root, dir), { withFileTypes: true });
  const types = {};
  for (const e of list("node-types")) {
    if (e.isDirectory()) types[e.name] = { folder: path.join(root, "node-types", e.name), layer: "built-in" };
  }
  const interactions = {};
  for (const e of list("interactions")) {
    if (e.isDirectory()) {
      interactions[e.name] = { folder: path.join(root, "interactions", e.name), layer: "built-in", builtIn: true };
    }
  }
  const pipelines = {};
  for (const e of list("pipelines")) {
    const m = /^(.+)\.yaml$/.exec(e.name);
    if (e.isFile() && m) pipelines[m[1]] = { file: path.join(root, "pipelines", e.name), layer: "built-in" };
  }
  const readFile = (p) => fs.readFileSync(p, "utf8");
  return resolvePipelineDefinition(name, { readFile, types, interactions, pipelines });
}

// Folders inside the lines directory that are not lines: git worktrees of the workers, the managed
// plugin files (pipelines the UI saved, converted presets) and hidden folders (system prompts, tombstones).
const RESERVED_LINES_SUBDIRS = new Set(["worktrees", "plugins"]);

// True for a directory entry of the lines directory that can hold a line (`<id>/line.json`).
function isLineDirectory(entry) {
  return !!entry && typeof entry.isDirectory === "function" && entry.isDirectory()
    && typeof entry.name === "string" && !entry.name.startsWith(".") && !RESERVED_LINES_SUBDIRS.has(entry.name);
}

// The implementor worker ids an integration validator merged, from the manifest
// the router wrote when it started (integration.repos[].branches[].workerId).
// Unique ids in manifest order. Empty for any other worker or an old integration
// without a manifest. The manifest itself is never sent to the browser.
function integrationMerged(worker) {
  if (!worker || worker.kind !== "integration") return [];
  const repos = worker.integration && Array.isArray(worker.integration.repos) ? worker.integration.repos : [];
  const ids = [];
  for (const repo of repos) {
    const branches = repo && Array.isArray(repo.branches) ? repo.branches : [];
    for (const b of branches) {
      if (b && typeof b.workerId === "string" && b.workerId && !ids.includes(b.workerId)) ids.push(b.workerId);
    }
  }
  return ids;
}

module.exports = {
  integrationMerged, RESERVED_LINES_SUBDIRS, isLineDirectory, PHASE_TYPES, phaseOfType, migrateLine, normalizeLine, nodeSettingsFromPipeline,
  graphView, expandFragmentSlots, scopeOf, pipelineCapabilities, nodeSettingsFields, builtinPipelineNames, planGraphChange,
  implementorNodeFor, validatorNodeFor, integrationNodeFor, loadBuiltinPipeline };
