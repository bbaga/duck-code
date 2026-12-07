"use strict";

// Build the prompt of one node from a resolved pipeline (task B4).
// Pure: no file reads. Router values come from the router, caller values
// from the request that starts the node.

const { render, TASK_MARKER, TASK_MARKER_LINE } = require("./template");
const { isRouterVariable } = require("./fields");
const { introspect } = require("./call-fields");
const { CHANGESET_LIMIT } = require("./changeset");
const { pipelineCapabilities, scopeOf } = require("./line-graph");
const { stageOf, maxRoundsOf } = require("./choreography");
const { fragmentSummary } = require("./repo-fragments");
const { scopedGraph, defaultsPromptOf } = require("./graph-scope");
const { codeModeEnabled, tsboxInstalled, codeSection } = require("./code-mode");

function has(obj, key) {
  return obj !== null && typeof obj === "object" && Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

// The protocol markers of a type body are for later tasks. They are not part of the text.
const PROTOCOL_MARKER = /<!-- protocol:(?:start|end) -->\n?/g;

// The task marker (see template.js) splits a type body into the role part
// (before) and the task part (after). A prompt has at most one marker.

// Render the pieces of the prompt: the parts in order, each rendered and
// cleaned. The marker stays in the rendered text.
function renderParts(resolved, nodeId, routerValues, callerValues) {
  if (!resolved || !has(resolved.nodes, nodeId)) throw new Error(`unknown node '${nodeId}'`);
  const node = resolved.nodes[nodeId];
  const type = has(resolved.types, node.type) ? resolved.types[node.type] : undefined;
  if (!type) throw new Error(`node '${nodeId}': unknown node type '${node.type}'`);

  const caller = callerValues === undefined || callerValues === null ? {} : callerValues;
  if (!isPlainObject(caller)) throw new Error("caller values must be an object");
  const router = routerValues === undefined || routerValues === null ? {} : routerValues;
  const declared = { ...(type.fields || {}), ...(node.fields || {}) };
  for (const name of Object.keys(caller)) {
    if (isRouterVariable(name) || has(router, name)) {
      throw new Error(`caller value '${name}' names a router variable: the router sets it`);
    }
    if (!has(declared, name)) throw new Error(`caller value '${name}' is not a declared field of node '${nodeId}'`);
  }

  const values = { ...caller, ...router };
  const rendered = [type.body, defaultsPromptOf(resolved, node), node.prompt]
    .map((p, i) => ({ p, i }))
    .filter(({ p }) => typeof p === "string" && p.trim() !== "")
    .map(({ p, i }) => ({ i, text: render(p, values, { keepTaskMarker: true }).replace(PROTOCOL_MARKER, "").replace(/\n+$/, "") }))
    .filter(({ text }) => text !== "");
  // The marker may only sit in the type body (parent and child bodies are
  // already joined). Exactly one marker overall is allowed; zero is allowed.
  let count = 0;
  for (const { text } of rendered) count += text.split(TASK_MARKER).length - 1;
  if (count > 1) throw new Error(`node '${nodeId}': the prompt has ${count} '${TASK_MARKER}' markers: use at most one`);
  return rendered;
}

// The full prompt text, with the task marker removed.
function buildPrompt(resolved, nodeId, routerValues, callerValues) {
  return renderParts(resolved, nodeId, routerValues, callerValues)
    .map(({ text }) => text).join("\n\n").replace(TASK_MARKER_LINE, "");
}

// The prompt in two parts: { role, task }. The role part is the text before
// the task marker plus the pipeline and node prompt extensions. The task part
// is the text after the marker. A type without a marker has role "" and the
// whole prompt as task. role + task is NOT the full prompt (the extensions
// sit between them); a harness without a trusted system channel must send the
// full prompt from buildPrompt.
function buildPromptParts(resolved, nodeId, routerValues, callerValues) {
  const rendered = renderParts(resolved, nodeId, routerValues, callerValues);
  const typeText = rendered.length > 0 && rendered[0].i === 0 ? rendered[0].text : "";
  const at = typeText.indexOf(TASK_MARKER);
  if (at < 0) {
    return { role: "", task: rendered.map(({ text }) => text).join("\n\n") };
  }
  const before = typeText.slice(0, at).replace(/\n+$/, "");
  const after = typeText.slice(at + TASK_MARKER.length).replace(/^\n+/, "");
  const extensions = rendered.filter(({ i }) => i !== 0).map(({ text }) => text.replace(TASK_MARKER_LINE, ""));
  return { role: [before, ...extensions].filter((t) => t !== "").join("\n\n"), task: after };
}

// Router value builders. Each takes plain data from the router state.

function lineValues(line) {
  return { id: line.id, name: line.name };
}

function routerUrl(port) {
  return { url: `http://localhost:${port}` };
}

function workerRouterValues({ line, nodeId, workerId, workerName, repo, baseCommit, baseNote, port, changesetLimit }) {
  const r = { name: repo.name };
  if (repo.url) r.url = repo.url;
  return {
    line: { ...lineValues(line), changesetLimit: String(changesetLimit) },
    node: { id: nodeId },
    instance: { id: workerId, name: workerName, baseCommit: baseCommit || "unknown", baseNote: baseNote || "" },
    repo: r,
    router: routerUrl(port),
  };
}

function validatorRouterValues({ line, nodeId, workerId, workerName, implementor, report,
  repoName, repoUrl, port, changesetWarning }) {
  const repo = {};
  if (repoName) repo.name = repoName;
  if (repoUrl) repo.url = repoUrl;
  const source = { name: implementor.name, id: implementor.id || "", report };
  // Present only when the implementor change set is over the review-size
  // target: the validator judges reviewability with the warning in view.
  if (changesetWarning) source.changesetWarning = changesetWarning;
  return {
    line: { ...lineValues(line), changesetLimit: String(CHANGESET_LIMIT) },
    node: { id: nodeId },
    instance: { id: workerId, name: workerName },
    source,
    repo,
    router: routerUrl(port),
  };
}

function integrationRouterValues({ line, nodeId, workerId, workerName, manifest, branch, port }) {
  return {
    line: lineValues(line),
    node: { id: nodeId },
    instance: { id: workerId, name: workerName },
    router: routerUrl(port),
    integration: {
      branch,
      repos: manifest.map((r) => ({
        name: r.name, url: r.url, worktreePath: r.worktreePath, baseBranch: r.baseBranch || "HEAD",
        baseSha: r.baseSha, branches: r.branches,
      })),
    },
  };
}

// The generated protocol section of a node (task C8). Only a coordinator gets text: the prompts of
// the other nodes stay as they are. The text follows ASD-STE100. It comes from the same data as
// GET /api/protocol/lines/:id/interactions, so it lists the fields the router enforces.
// With options.instanceId the section is for a fragment planner: the calls go to the instance path, the
// plan approval rule does not apply, and only the nodes of the fragment of the caller show.
// In code mode (see code-mode.js) the calls are TypeScript functions run in a
// script on the router instead of curl commands; options.codeMode overrides
// the default, which is on when tsbox and its engine are available.
function protocolSection(resolved, nodeId, routerUrl, lineId, { instanceId, codeMode = codeModeEnabled() } = {}) {
  if (!resolved || !has(resolved.nodes, nodeId)) throw new Error(`unknown node '${nodeId}'`);
  const node = resolved.nodes[nodeId];
  const type = has(resolved.types, node.type) ? resolved.types[node.type] : undefined;
  if (!type) throw new Error(`node '${nodeId}': unknown node type '${node.type}'`);
  if (type.coordinator !== true) return "";
  if (typeof routerUrl !== "string" || routerUrl === "") throw new Error("protocolSection needs the router URL");
  if (typeof lineId !== "string" || lineId === "") throw new Error("protocolSection needs the line id");

  const scope = instanceId ? scopeOf(resolved, nodeId) : null;
  const callBase = instanceId
    ? `${routerUrl}/api/protocol/lines/${lineId}/instances/${instanceId}/interactions`
    : `${routerUrl}/api/protocol/lines/${lineId}/interactions`;
  const { interactions } = introspect(resolved, nodeId, scope);
  const out = ["## Calls"];
  if (interactions.length === 0) {
    out.push("No call is allowed for this node. Do not start or change other nodes.");
    return out.join("\n");
  }
  if (codeMode && tsboxInstalled()) {
    const codeBase = instanceId
      ? `${routerUrl}/api/protocol/lines/${lineId}/instances/${instanceId}/code`
      : `${routerUrl}/api/protocol/lines/${lineId}/code`;
    out.splice(0, out.length, codeSection(resolved, nodeId, codeBase, { instanceId }));
  } else {
    out.push([
      "Use only the calls in this list.",
      "Each call is a curl command. Replace each <value> with a real value.",
      "Fill every required field. Add an optional field only when you need it. Do not add other fields.",
      "If the router answers 400, read the lists \"missing\", \"invalid\" and \"unexpected\". Fix the call. Send it again.",
      ...(instanceId ? [] : ["If the router answers 409 \"plan not approved\", stop and wait for PLAN APPROVED."]),
    ].join("\n"));
    for (const interaction of interactions) {
      for (const target of interaction.to) {
        const targetType = resolved.types[resolved.nodes[target.node].type];
        const toStarter = instanceId && interaction.target === "starter";
        const lines = [toStarter ? `### ${interaction.name}` : `### ${interaction.name}: node '${target.node}'`];
        if (!toStarter && targetType && targetType.description) {
          lines.push(`Node '${target.node}': ${targetType.description}`);
        }
        lines.push(interaction.description);
        if (interaction.target === "chosen") {
          lines.push(`Use this call only for an instance of node '${target.node}'. Put its id in the field "instance".`);
        }
        lines.push("Run this call:");
        const payload = [];
        if (interaction.target !== "chosen" && !toStarter) payload.push(`"to":"${target.node}"`);
        for (const [field, info] of Object.entries(target.fields)) {
          if (/optional$/.test(info.expected)) continue;
          payload.push(`${JSON.stringify(field)}:"<${field}>"`);
        }
        lines.push(`curl -s -X POST ${callBase}/${interaction.name} \\`);
        lines.push("  -H 'Content-Type: application/json' \\");
        lines.push(`  -d '{${payload.join(",")}}'`);
        lines.push("Fields:");
        for (const [field, info] of Object.entries(target.fields)) {
          lines.push(`- ${field} (${info.expected}): ${info.description}`);
        }
        out.push(lines.join("\n"));
      }
    }
  }
  const gates = gateLines(resolved, scope);
  if (gates.length) out.push(["## Gates", ...gates].join("\n"));
  if (pipelineCapabilities(resolved, scope).chains) {
    out.push(["## Chains", ...chainLines(resolved, nodeId, scope)].join("\n"));
  }
  return out.join("\n\n");
}

const quoted = (ids) => {
  const list = ids.map((id) => `'${id}'`);
  return list.length < 2 ? list.join("") : `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
};

// The nodes that `caller` starts with a request call that creates an instance.
function startedNodes(graph, caller, scope = null) {
  const resolved = scopedGraph(graph, scope);
  const out = [];
  for (const edge of resolved.edges || []) {
    if (edge.from !== caller || out.includes(edge.to)) continue;
    const starts = (edge.interactions || []).some((name) => {
      const it = has(resolved.interactions, name) ? resolved.interactions[name] : null;
      return it && it.trigger === "request" && it.effect === "create";
    });
    if (starts) out.push(edge.to);
  }
  return out;
}

// The lines of the Chains section: one line for each chain head, one for each wait node.
function chainLines(graph, caller, scope = null) {
  const resolved = scopedGraph(graph, scope);
  const isWait = (id) => resolved.types[resolved.nodes[id].type].runner === "wait";
  const lines = [];
  for (const head of startedNodes(graph, caller, scope)) {
    const stage = stageOf(resolved, head);
    if (stage.length === 0 || isWait(head)) continue;
    const together = stage.length > 1 ? " at the same time" : "";
    const parts = [`After '${head}' finishes, the router starts ${quoted(stage)}${together} with the fields of your start call.`];
    if (stage.length > 1) parts.push("The chain goes on when all of them pass.");
    const limits = stage.filter((id) => (resolved.edges || []).some((e) => e.from === id && (e.interactions || [])
      .some((name) => resolved.interactions[name] && resolved.interactions[name].target === "source"
        && resolved.interactions[name].trigger === "complete")));
    if (limits.length > 0) {
      parts.push(`On FAIL the router sends the report back to the implementor, up to ${Math.min(...limits.map((id) => maxRoundsOf(resolved, id)))} rounds.`);
    }
    parts.push("You get a report only when the chain ends: a PASS at the last node, the rework limit, a failure, a stop, or a handoff error.");
    lines.push(parts.join(" "));
  }
  for (const id of Object.keys(resolved.nodes)) {
    if (!isWait(id)) continue;
    const next = stageOf(resolved, id);
    const tail = next.length > 0
      ? `the router starts ${quoted(next)} with the fields of the '${id}' start call.`
      : `you get one ${id} report.`;
    lines.push(`Start '${id}' with the instance names of the tasks in 'members'. When every member passes its chain, ${tail}`);
  }
  return lines;
}

// The gate rules of 'required' script nodes and of nodes with 'after'. Empty when no node has one.
function gateLines(graph, scope = null) {
  const resolved = scopedGraph(graph, scope);
  const lines = [];
  for (const [id, node] of Object.entries(resolved.nodes)) {
    const type = has(resolved.types, node.type) ? resolved.types[node.type] : undefined;
    if (type && type.runner === "script" && node.required === true) {
      lines.push(`Before integration, node '${id}' must PASS on the latest run of every instance of: ${(node.checks || []).join(", ")}.`);
    }
    if (type && type.runner === "fragment" && !node.fragment) {
      lines.push(`Before integration, node '${id}' must PASS on the latest run of every instance of ${(node.checks || []).join(", ")} whose change set touches a detected fragment.`);
    }
  }
  for (const [id, node] of Object.entries(resolved.nodes)) {
    if (Array.isArray(node.after) && node.after.length) {
      lines.push(`Start '${id}' on an instance only after ${node.after.join(", ")} passed on its latest run.`);
    }
  }
  return lines;
}

// The "Repository fragments" part of the planner prompt. "" when no repository
// has a fragment or a problem. repoFragments: { <repo>: snapshot }.
function repoFragmentsSection(graph, repoFragments) {
  const snapshots = Object.entries(repoFragments || {})
    .filter(([, s]) => s && ((s.fragments || []).length || (s.problems || []).length));
  if (!snapshots.length) return "";
  const out = ["## Repository fragments"];
  const nodes = (graph && graph.nodes) || {};
  const types = (graph && graph.types) || {};
  const slots = Object.entries(nodes)
    .filter(([, n]) => has(types, n.type) && types[n.type].runner === "fragment").map(([id]) => id);
  if (slots.length) {
    for (const id of slots) {
      out.push(`Node '${id}' runs these fragments on each change set that touches their scope:`);
    }
  } else {
    out.push("Detected, not used (the pipeline has no repo-fragment node):");
  }
  for (const [name, snapshot] of snapshots) {
    out.push(`Repository '${name}' at commit ${String(snapshot.commit || "").slice(0, 12)}:`);
    out.push(fragmentSummary(snapshot));
  }
  return out.join("\n");
}

// router.codeMode tells the template whether the calls are curl commands or
// functions in a script (code-mode.js); protocolSection gets the same value.
function plannerRouterValues({ line, nodeId, port, workerCap, graph, codeMode = codeModeEnabled() }) {
  if (!graph) throw new Error("plannerRouterValues needs the graph of the line");
  const router = routerUrl(port);
  const code = Boolean(codeMode && tsboxInstalled());
  return {
    line: lineValues(line),
    node: { id: nodeId },
    router: { ...router, workerCap, codeMode: code },
    protocol: [protocolSection(graph, nodeId, router.url, line.id, { codeMode: code }), repoFragmentsSection(graph, line.repoFragments)]
      .filter(Boolean).join("\n\n"),
    pipeline: { has: pipelineCapabilities(graph) },
  };
}

// The router values of a fragment planner: like the line planner, but its calls go to its own instance
// path, and it gets no list of repository fragments.
function fragmentPlannerRouterValues({ line, nodeId, port, workerCap, graph, instanceId, codeMode = codeModeEnabled() }) {
  if (!graph) throw new Error("fragmentPlannerRouterValues needs the graph of the line");
  if (!instanceId) throw new Error("fragmentPlannerRouterValues needs the instance id");
  const router = routerUrl(port);
  const code = Boolean(codeMode && tsboxInstalled());
  return {
    line: lineValues(line),
    node: { id: nodeId },
    router: { ...router, workerCap, codeMode: code },
    protocol: protocolSection(graph, nodeId, router.url, line.id, { instanceId, codeMode: code }),
    pipeline: { has: pipelineCapabilities(graph, scopeOf(graph, nodeId)) },
  };
}

module.exports = { buildPrompt, buildPromptParts, workerRouterValues, validatorRouterValues, integrationRouterValues,
  plannerRouterValues, fragmentPlannerRouterValues, protocolSection, repoFragmentsSection, gateLines, chainLines, startedNodes };
