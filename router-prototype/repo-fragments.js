"use strict";

// Repository pipeline fragments: find, parse and check the files
// "**/.duck/pipeline.yaml". No server state. The caller gives the git runner,
// the catalog and the clock.
//
// A fragment is a pipeline file with an "entry" list instead of "start". The
// pseudo node "parent" is its boundary: "x -> parent: report" sends a result
// out of the fragment, and "checks: [parent]" checks the work that came in.
//
// catalog = { types, interactions }: the resolved node types (see resolveTypes
// in node-types.js) and the loaded interactions (see loadInteraction).

const { FormatError, parseYamlFile } = require("./frontmatter");
const { parseNode, parseEdge, edgeToText, ID_RE } = require("./pipelines");
const { checkPipeline } = require("./pipeline-rules");

const FRAGMENT_FILE_RE = /(^|\/)\.duck\/pipeline\.yaml$/;
const MAX_FILES = 50;
const MAX_BYTES = 65536;
const MAX_NODES = 30;
const MAX_ID_LENGTH = 20;
const MAX_INPUT_LENGTH = 8000;
const TOP_KEYS = ["name", "description", "defaults", "entry", "nodes", "edges"];
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const PARENT = "parent";
const PARENT_SOURCE = "parent-source";
const EFFECT_FIELDS = ["source", "repo", "name", "base", "members"];

const isMapping = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const has = (obj, key) => obj !== null && typeof obj === "object" && Object.prototype.hasOwnProperty.call(obj, key);
const hasDotDot = (p) => p.split("/").includes("..");

function fragmentScope(file) {
  if (file === ".duck/pipeline.yaml") return "";
  return file.slice(0, file.length - ".duck/pipeline.yaml".length);
}

const rootOf = (type, name) => (type && type.chain && type.chain.length ? type.chain[0] : name);

// A node cwd becomes a path from the repository root: "<scope><cwd>".
function scopedCwd(scope, cwd) {
  if (cwd === ".") return scope === "" ? "." : scope.slice(0, -1);
  return scope + cwd;
}

// Read the node keys through parseNode. parseNode reads a prompt file next to
// the fragment file, so the virtual file name is "/<file>" and the reader
// removes the first "/".
function parseFragmentNode(file, id, raw, readPromptFile, scope, errors) {
  const add = (rule, message) => errors.push({ rule, file, message });
  const { inputs, ...rest } = isMapping(raw) ? raw : {};
  const where = `node '${id}'`;
  for (const [i, script] of (Array.isArray(rest.scripts) ? rest.scripts : []).entries()) {
    const cwd = isMapping(script) ? script.cwd : undefined;
    if (typeof cwd === "string" && (cwd.startsWith("/") || hasDotDot(cwd))) {
      add("F9", `${where}: scripts[${i}]: cwd '${cwd}' must be a relative path without a '..' segment`);
      return null;
    }
  }
  if (isMapping(rest.prompt) && typeof rest.prompt.file === "string" && (rest.prompt.file.startsWith("/") || hasDotDot(rest.prompt.file))) {
    add("F4", `${where}: prompt file '${rest.prompt.file}' must be a relative path without a '..' segment`);
    return null;
  }
  const virtual = `/${file}`;
  let node;
  try {
    node = parseNode(virtual, id, isMapping(raw) ? rest : raw, (p) => readPromptFile(p.slice(1)));
  } catch (err) {
    if (!(err instanceof FormatError)) throw err;
    add("F4", err.message.replace(`${virtual}: `, ""));
    return null;
  }
  if (node.scripts) {
    node.scripts = node.scripts.map((s) => (s.cwd === undefined ? s : { ...s, cwd: scopedCwd(scope, s.cwd) }));
  }
  if (inputs !== undefined) node.inputs = inputs;
  return node;
}

function parseDefaults(file, raw, readPromptFile, errors) {
  if (raw === undefined) return {};
  const add = (message) => errors.push({ rule: "F4", file, message });
  if (!isMapping(raw)) { add("defaults must be a mapping"); return {}; }
  for (const key of Object.keys(raw)) {
    if (key !== "prompt") add(`unknown key '${key}' in defaults (allowed: prompt)`);
  }
  if (!("prompt" in raw)) return {};
  // A pseudo node carries the prompt through the same checks as a node prompt.
  const probe = parseFragmentNode(file, "defaults", { type: "implementor", prompt: raw.prompt }, readPromptFile, "", errors);
  return probe ? { prompt: probe.prompt } : {};
}

// F5: the inputs of a node.
function checkInputs(file, id, node, type, isEntry, errors) {
  const add = (message) => errors.push({ rule: "F5", file, message });
  const declared = { ...(type ? type.fields : {}), ...(node.fields || {}) };
  if (node.inputs !== undefined && !isMapping(node.inputs)) {
    add(`node '${id}': inputs must be a mapping`);
    return;
  }
  const inputs = node.inputs || {};
  for (const [name, value] of Object.entries(inputs)) {
    if (EFFECT_FIELDS.includes(name)) add(`node '${id}': '${name}' is set by the router and not allowed in inputs`);
    else if (type && !has(declared, name)) add(`node '${id}': inputs '${name}' is not a caller field of type '${node.type}'`);
    if (typeof value !== "string") add(`node '${id}': inputs '${name}' must be a string`);
    else if (value.length > MAX_INPUT_LENGTH) add(`node '${id}': inputs '${name}' is longer than ${MAX_INPUT_LENGTH} characters`);
  }
  if (!isEntry || !type) return;
  for (const [name, decl] of Object.entries(declared)) {
    if (EFFECT_FIELDS.includes(name) || (decl && decl.optional === true)) continue;
    if (!has(inputs, name)) add(`entry node '${id}': inputs needs the required field '${name}'`);
  }
}

// The edges of the file as { from, port?, to, interactions }.
function parseEdges(file, rawEdges, errors) {
  const edges = [];
  if (rawEdges === undefined) return edges;
  if (!Array.isArray(rawEdges)) {
    errors.push({ rule: "F7", file, message: "edges must be a list of strings" });
    return edges;
  }
  rawEdges.forEach((item, index) => {
    let parsed;
    try {
      parsed = parseEdge(file, index, edgeToText(item));
    } catch (err) {
      if (!(err instanceof FormatError)) throw err;
      errors.push({ rule: "F7", file, message: err.message.replace(`${file}: `, "") });
      return;
    }
    parsed.from.forEach((from, i) => {
      for (const to of parsed.to) {
        const edge = { from };
        if (parsed.ports[i] !== undefined) edge.port = parsed.ports[i];
        edges.push({ ...edge, to, interactions: parsed.names.slice() });
      }
    });
  });
  return edges;
}

// F6, F7 and F8: the entry list and the edges against the types.
function checkShape(file, { entry, nodes, edges }, catalog, errors) {
  const add = (rule, message) => errors.push({ rule, file, message });
  const types = catalog.types || {};
  const inter = (name) => (has(catalog.interactions, name) ? catalog.interactions[name] : undefined);
  const typeOf = (id) => (has(types, nodes[id].type) ? types[nodes[id].type] : undefined);
  const planners = Object.keys(nodes).filter((id) => rootOf(typeOf(id), nodes[id].type) === "planner");
  const planner = planners.length === 1 ? planners[0] : undefined; // two planners: rule R17

  if (!Array.isArray(entry) || entry.length === 0) {
    add("F6", "entry is required: a non-empty list of node ids");
  } else {
    for (const id of entry) {
      if (typeof id !== "string" || !has(nodes, id)) add("F6", `entry '${id}' is not a node of the fragment`);
      else if ((typeOf(id) || {}).runner === "wait") add("F6", `entry '${id}' has a type with runner: wait; a wait node cannot be an entry`);
    }
    if (planner && !(entry.length === 1 && entry[0] === planner)) {
      add("F6", `the fragment has the planner '${planner}', so entry must be exactly [${planner}]`);
    }
  }

  for (const e of edges) {
    const label = `edge ${e.from} -> ${e.to}`;
    if (e.from === PARENT) add("F7", `${label}: '${PARENT}' cannot be the source of an edge`);
    for (const name of e.interactions) {
      const i = inter(name);
      if (!i) continue; // unknown interaction: rule R8
      if (name === "conclude" && !(e.to === PARENT && planners.includes(e.from))) {
        add("F7", `${label}: 'conclude' is allowed only on an edge from the planner to '${PARENT}'`);
      }
      if (e.to === PARENT && !(i.effect === "deliver" && i.target === "starter")) {
        add("F7", `${label}: an edge to '${PARENT}' allows only interactions with effect deliver and target starter ('${name}' does not)`);
      }
    }
  }

  if (planner) {
    const count = edges.filter((e) => e.from === planner && e.to === PARENT && e.interactions.includes("conclude")).length;
    if (count !== 1) add("F8", `the planner '${planner}' needs exactly one edge '${planner} -> ${PARENT}: conclude' (found ${count})`);
  }
}

// The pipeline that the rules R1-R21 check. "parent" is the start node. A
// node that checks "parent" checks the synthetic node "parent-source".
function buildCheckPipeline(fragment) {
  const nodes = { [PARENT]: { type: "fragment-parent" } };
  let usesSource = false;
  for (const [id, node] of Object.entries(fragment.nodes)) {
    nodes[id] = node;
    if ((node.checks || []).includes(PARENT)) {
      usesSource = true;
      nodes[id] = { ...node, checks: node.checks.map((c) => (c === PARENT ? PARENT_SOURCE : c)) };
    }
  }
  const edges = fragment.entry.map((to) => ({ from: PARENT, to, interactions: ["start"] }));
  if (usesSource) {
    nodes[PARENT_SOURCE] = { type: "implementor" };
    edges.push({ from: PARENT, to: PARENT_SOURCE, interactions: ["start", "feedback", "accept"] });
    edges.push({ from: PARENT_SOURCE, to: PARENT, interactions: ["report"] });
  }
  return { name: fragment.name, start: PARENT, defaults: fragment.defaults, nodes, edges: [...edges, ...fragment.edges] };
}

// A message about the synthetic node names the node that the author wrote.
const authorMessage = (message) => message.split(PARENT_SOURCE).join(`${PARENT} (the source)`);

function parseFragment(text, file, catalog, readPromptFile) {
  const errors = [];
  const add = (rule, message) => errors.push({ rule, file, message });
  const done = () => ({ fragment: null, errors });

  // F1
  if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > MAX_BYTES) {
    add("F1", `the file must be text of at most ${MAX_BYTES} bytes`);
    return done();
  }
  let raw;
  try {
    raw = parseYamlFile(text, file);
  } catch (err) {
    if (!(err instanceof FormatError)) throw err;
    add("F1", err.message);
    return done();
  }
  if (!isMapping(raw)) { add("F1", "the file must be a YAML mapping"); return done(); }
  for (const key of Object.keys(raw)) {
    if (!TOP_KEYS.includes(key)) add("F1", `unknown key '${key}' (allowed: ${TOP_KEYS.join(", ")})`);
  }
  // F2
  if (typeof raw.name !== "string" || !NAME_RE.test(raw.name)) add("F2", `name is required and must match ${NAME_RE}`);
  if ("description" in raw && typeof raw.description !== "string") add("F1", "description must be a string");
  // F3
  const rawNodes = raw.nodes;
  if (!isMapping(rawNodes) || Object.keys(rawNodes).length < 1 || Object.keys(rawNodes).length > MAX_NODES) {
    add("F3", `nodes is required: a mapping with 1 to ${MAX_NODES} nodes`);
  } else {
    for (const id of Object.keys(rawNodes)) {
      if (!ID_RE.test(id) || id.length > MAX_ID_LENGTH || id === PARENT || id === PARENT_SOURCE) {
        add("F3", `node id '${id}' must match ${ID_RE}, have at most ${MAX_ID_LENGTH} characters and not be '${PARENT}' or '${PARENT_SOURCE}'`);
      }
    }
  }
  if (errors.length) return done();

  const scope = fragmentScope(file);
  const defaults = parseDefaults(file, raw.defaults, readPromptFile, errors);
  // F4, F5 and F9
  const nodes = {};
  const entrySet = new Set(Array.isArray(raw.entry) ? raw.entry : []);
  const types = (catalog && catalog.types) || {};
  for (const [id, rawNode] of Object.entries(rawNodes)) {
    const node = parseFragmentNode(file, id, rawNode, readPromptFile, scope, errors);
    if (!node) continue;
    nodes[id] = node;
    checkInputs(file, id, node, has(types, node.type) ? types[node.type] : undefined, entrySet.has(id), errors);
  }
  const edges = parseEdges(file, raw.edges, errors);
  if (errors.length) return done();
  // F6, F7 and F8
  const cat = { types, interactions: (catalog && catalog.interactions) || {} };
  checkShape(file, { entry: raw.entry, nodes, edges }, cat, errors);
  if (errors.length) return done();

  const fragment = {
    name: raw.name, description: "description" in raw ? raw.description : null, file, scope,
    entry: raw.entry.slice(), nodes, edges, defaults,
  };
  const ruleErrors = checkPipeline(buildCheckPipeline(fragment), cat.types, cat.interactions, { fragment: true });
  for (const e of ruleErrors) add(e.rule, authorMessage(e.message));
  return errors.length ? done() : { fragment, errors };
}

// The fragment files of a commit: { files, problems }. run(args) runs git.
function listFragmentFiles(repoPath, commit, run) {
  const result = run(["-C", repoPath, "ls-tree", "-r", "--name-only", commit]);
  if (!result || result.status !== 0) {
    const detail = result && result.stderr ? String(result.stderr).trim() : "git did not run";
    return { files: [], problems: [{ rule: "F0", file: null, message: `cannot list the files of commit ${commit}: ${detail}` }] };
  }
  const all = String(result.stdout).split("\n").filter((p) => FRAGMENT_FILE_RE.test(p)).sort();
  const problems = [];
  if (all.length > MAX_FILES) {
    problems.push({ rule: "F0", file: null, message: `more than ${MAX_FILES} fragment files; only the first ${MAX_FILES} are read` });
  }
  return { files: all.slice(0, MAX_FILES), problems };
}

// The snapshot of the fragments of a commit. Never throws for repository content.
function detectRepoFragments({ repoPath, commit, run, catalog, now }) {
  const { files, problems } = listFragmentFiles(repoPath, commit, run);
  const fragments = [];
  const names = new Map(); // fragment name -> file of the first fragment
  const show = (p) => {
    const result = run(["-C", repoPath, "show", `${commit}:${p}`]);
    if (!result || result.status !== 0) throw new Error(`cannot read '${p}' at commit ${commit}`);
    return String(result.stdout);
  };
  for (const file of files) {
    let text;
    try {
      text = show(file);
    } catch (err) {
      problems.push({ rule: "F1", file, message: err.message });
      continue;
    }
    let parsed;
    try {
      parsed = parseFragment(text, file, catalog, show);
    } catch (err) {
      problems.push({ rule: "F1", file, message: `cannot check the file: ${err.message}` });
      continue;
    }
    if (!parsed.fragment) { problems.push(...parsed.errors); continue; }
    const { name } = parsed.fragment;
    if (names.has(name)) {
      problems.push({ rule: "F2", file, message: `name '${name}' is already used by ${names.get(name)}` });
      continue;
    }
    names.set(name, file);
    fragments.push(parsed.fragment);
  }
  return { commit, detectedAt: now().toISOString(), fragments, problems };
}

// The fragments with at least one of the files in their scope. files: [{ path }].
function applicableFragments(snapshot, files) {
  return snapshot.fragments.filter((f) => (files || []).some((x) => x.path.startsWith(f.scope)));
}

function fragmentSummary(snapshot) {
  const lines = snapshot.fragments.map((f) => {
    const nodes = Object.entries(f.nodes).map(([id, n]) => `${id}:${n.type}`).join(", ");
    return `- ${f.name} (${f.file}, scope '${f.scope === "" ? "whole repo" : f.scope}'): entry ${f.entry.join(", ")}; nodes ${nodes}`;
  });
  for (const p of snapshot.problems) lines.push(`Ignored (invalid): ${p.file}: ${p.rule} ${p.message}`);
  return lines.join("\n");
}

module.exports = {
  FRAGMENT_FILE_RE, fragmentScope, parseFragment, listFragmentFiles, detectRepoFragments,
  applicableFragments, fragmentSummary,
};
