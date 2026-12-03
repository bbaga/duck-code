"use strict";

// Repositories of a factory line. A line has no implicit repository: its
// workdir holds only the planner state (line.json, plan.md). Every code
// repository is registered by name; every implementor and validator works
// on exactly one of them. Only the integration validator spans repositories.

const { scopedGraph } = require("./graph-scope");
const { applicableFragments } = require("./repo-fragments");

const REPO_NAME = /^[a-z0-9-]{1,64}$/;

function sanitizeRepoName(name) {
  return String(name || "").toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 64);
}

// "https://github.com/o/my-repo.git" -> "my-repo". Returns "" when nothing usable remains.
function repoNameFromUrl(url) {
  const trimmed = String(url || "").trim().replace(/[\\/]+$/, "").replace(/\.git$/i, "");
  const last = trimmed.split(/[\\/:]/).filter(Boolean).pop() || "";
  return sanitizeRepoName(last);
}

// A name that is not in `taken`: base, base-2, base-3, ...
function uniqueRepoName(base, taken) {
  const used = taken instanceof Set ? taken : new Set(taken || []);
  const root = sanitizeRepoName(base) || "repo";
  if (!used.has(root)) return root;
  for (let n = 2; ; n++) {
    const candidate = `${root}-${n}`;
    if (!used.has(candidate)) return candidate;
  }
}

// A repository identity that is the same for every line: the normalized
// remote URL. GitHub SSH and HTTPS forms map to one value. A repository
// without a remote has no identity outside its line and returns null.
function repoIdentity(url) {
  if (typeof url !== "string" || !url.trim()) return null;
  let value = url.trim();
  const scp = value.match(/^([A-Za-z0-9_.-]+@)?([A-Za-z0-9.-]+):(?!\/\/)(.+)$/);
  if (scp) value = `https://${scp[2]}/${scp[3]}`;
  let parsed;
  try { parsed = new URL(value); } catch { return null; }
  if (!["https:", "http:", "ssh:", "git:"].includes(parsed.protocol)) return null;
  const parts = parsed.pathname.replace(/\.git$/i, "").split("/").filter(Boolean);
  if (!parsed.hostname || !parts.length) return null;
  return `https://${parsed.hostname.toLowerCase()}/${parts.join("/")}`;
}

// Migration of a line saved before repositories were explicit. Such a line
// used its workdir as the implicit "primary" repository. Adopt that clone
// in place as a named repository when the line used it: it was cloned from
// a URL, or a worker worked in it. Returns { adopted, repos, workerRepo }.
function adoptLegacyWorkdir(meta, workdir) {
  const repos = (meta && Array.isArray(meta.repos) ? meta.repos : [])
    .filter((r) => r && typeof r.name === "string")
    .map((r) => ({ name: r.name, url: r.url || null, path: r.path }));
  if (meta && meta.layout === 2) return { adopted: null, repos, workerRepo: null };
  const workers = meta && Array.isArray(meta.workers) ? meta.workers : [];
  const usedPrimary = workers.some((w) => w && w.kind !== "integration" && (!w.repo || w.repo === "primary"));
  if (!(meta && meta.repoUrl) && !usedPrimary) return { adopted: null, repos, workerRepo: null };
  const name = uniqueRepoName(repoNameFromUrl(meta && meta.repoUrl) || "workdir", repos.map((r) => r.name));
  const adopted = { name, url: (meta && meta.repoUrl) || null, path: workdir };
  return { adopted, repos: [adopted, ...repos], workerRepo: name };
}

const BLOCKER_TEXT = {
  running: "is still running",
  "not-completed": "did not complete (failed or stopped); continue it or remove it",
  "validation-running": "has a validator that is still running",
  "awaiting-criteria": "has no validation decision for its latest run",
  "verdict-fail": "has VERDICT: FAIL for its latest run",
  "verdict-missing": "has a validation without a VERDICT line for its latest run",
  "fragment-member-not-passed": "belongs to a fragment run that has no PASS on the latest run of its source",
};
const requiredCheckText = (reason, node) => ({
  "required-check-missing": `has no PASS from required check '${node}' on its latest run`,
  "required-check-running": `has required check '${node}' still running on its latest run`,
  "required-check-fail": `has required check '${node}' without a PASS on its latest run`,
})[reason];
// The fragment texts need the slot node and the fragment names.
const fragmentCheckText = (reason, node, names) => ({
  "fragment-check-missing": `has no PASS from fragment node '${node}' on its latest run (fragments: ${names})`,
  "fragment-check-running": `has fragment node '${node}' still running on its latest run (fragments: ${names})`,
  "fragment-check-fail": `has no PASS from fragment node '${node}' on its latest run (fragments: ${names})`,
})[reason];
for (const reason of ["fragment-check-missing", "fragment-check-running", "fragment-check-fail"]) {
  BLOCKER_TEXT[reason] = fragmentCheckText(reason, "<node>", "<names>");
}
for (const reason of ["required-check-missing", "required-check-running", "required-check-fail"]) {
  BLOCKER_TEXT[reason] = requiredCheckText(reason, "<node>");
}

// The latest worker of a checker node for an implementor run, or null.
function latestCheckRun(workers, nodeId, source) {
  const current = (src) => src && src.runId === source.runGeneration
    && src.invocationId === source.lastCompletedInvocationId;
  return workers.filter((v) => v.node === nodeId && v.validates === source.id
    && current(v.validationSource)).pop() || null;
}

// State of a check run: "missing", "running", "fail" or "pass".
function checkState(run) {
  if (!run) return "missing";
  if (run.status === "running") return "running";
  return run.status === "completed" && run.verdict === "pass" ? "pass" : "fail";
}

// The script nodes with required true that check the node of an implementor.
function requiredChecksOf(fullGraph, impl, scope = null) {
  const graph = scopedGraph(fullGraph, scope);
  if (!graph || !graph.nodes || typeof impl.node !== "string") return [];
  return Object.entries(graph.nodes)
    .filter(([id, n]) => graph.types && graph.types[n.type] && graph.types[n.type].runner === "script"
      && n.required === true && (n.checks || []).includes(impl.node))
    .map(([id]) => id);
}

// Gate for starting a checker: each node in 'after' needs a PASS on the latest run of the source.
// Returns { ok, pending: [{ node, state }], passed: [worker id] }.
function afterGate(workers, graph, targetNodeId, sourceWorker) {
  const all = [...workers];
  const node = graph && graph.nodes ? graph.nodes[targetNodeId] : null;
  const pending = [];
  const passed = [];
  for (const nodeId of (node && node.after) || []) {
    const run = latestCheckRun(all, nodeId, sourceWorker);
    const state = checkState(run);
    if (state === "pass") passed.push(run.id);
    else pending.push({ node: nodeId, state });
  }
  return { ok: pending.length === 0, pending, passed };
}

// The fragment slot nodes of the line graph: type runner "fragment", not a node inside a fragment.
function slotNodesOf(graph, impl) {
  if (!graph || !graph.nodes || !graph.types || typeof impl.node !== "string") return [];
  return Object.entries(graph.nodes)
    .filter(([, n]) => !n.fragment && graph.types[n.type] && graph.types[n.type].runner === "fragment"
      && (n.checks || []).includes(impl.node))
    .map(([id]) => id);
}

// The slots that block an implementor: [{ node, state, names }]. A slot is open when no fragment
// applies to the changed files of the latest run. Missing file lists close the gate when the
// repository has fragments. state is "missing", "running" or "fail".
function closedFragmentGates(workers, graph, repoFragments, impl) {
  const slots = slotNodesOf(graph, impl);
  const snapshot = (repoFragments || {})[impl.repo];
  if (!slots.length || !snapshot || !Array.isArray(snapshot.fragments) || !snapshot.fragments.length) return [];
  const files = impl.changeset && Array.isArray(impl.changeset.files) ? impl.changeset.files : null;
  const applicable = files ? applicableFragments(snapshot, files) : snapshot.fragments;
  if (!applicable.length) return [];
  const names = applicable.map((f) => f.name).join(", ");
  const all = [...workers];
  const gates = [];
  for (const node of slots) {
    const state = files ? checkState(latestCheckRun(all, node, impl)) : "missing";
    if (state !== "pass") gates.push({ node, state, names });
  }
  return gates;
}

// The run worker of a member and the chain of runs up to the top run, or null when a run is missing.
function runChainOf(byId, member) {
  const chain = [];
  let id = member.fragmentRun;
  while (id) {
    const run = byId.get(id);
    if (!run || chain.length > 32) return null;
    chain.push(run);
    id = run.fragmentRun;
  }
  return chain;
}

// Order: a member goes after its source and after every included member it builds on.
// The other workers keep their order.
function orderIncluded(included, byId) {
  const members = included.filter((w) => w.fragmentRun);
  const ordered = included.filter((w) => !w.fragmentRun);
  const dependsOn = (m) => (runChainOf(byId, m) || []).map((r) => r.validates).filter((id) => id && id !== m.id);
  let pending = members;
  while (pending.length) {
    const ready = pending.filter((m) => dependsOn(m).every((id) =>
      ordered.some((w) => w.id === id) || !included.some((w) => w.id === id)));
    if (!ready.length) { ordered.push(...pending); break; }
    ordered.push(...ready);
    pending = pending.filter((m) => !ready.includes(m));
  }
  return ordered;
}

// Decide which implementors enter an integration. The planner's call to
// start an integration is its acceptance of the validated work. Every
// implementor must have accepted work for its latest completed run: a
// validator with VERDICT: PASS for that run, or an accept record for that
// run. Anything else blocks the integration.
// Returns { included: [worker], blockers: [{ workerId, name, reason, text }] }.
// An instance needs acceptance when its node has workspace "own-worktree"
// (graph = line.graph). A worker without a node falls back to the role test.
// A run is accepted by: an acceptedRuns entry, or a PASS from a checker.
// A fragment slot that checks the node must also PASS on the latest run when a fragment applies.
// A fragment member enters from a passed, current run after its source (see the line scope below).
// scope = the id of a fragment run: select the source of the run and the members of the run
// and its nested runs, without the line gates.
function integrationSelection(workers, graph = null, { repoFragments = {}, scope = null } = {}) {
  const all = [...workers];
  const byId = new Map(all.map((w) => [w.id, w]));
  const needsAcceptance = (w) => {
    if (w.kind === "integration") return false;
    const node = graph && graph.nodes && typeof w.node === "string"
      && Object.prototype.hasOwnProperty.call(graph.nodes, w.node) ? graph.nodes[w.node] : null;
    const type = node && graph.types ? graph.types[node.type] : null;
    if (type && type.workspace) return type.workspace === "own-worktree";
    return w.role === "implementor";
  };
  const implementors = all.filter(needsAcceptance);
  const included = [];
  const blockers = [];
  const block = (w, reason, checkNode = null, names = "") => blockers.push({ workerId: w.id, name: w.name, reason,
    ...(checkNode ? { checkNode } : {}),
    text: `implementor '${w.name}' (${w.id}) ${checkNode
      ? (reason.startsWith("fragment-") ? fragmentCheckText(reason, checkNode, names) : requiredCheckText(reason, checkNode))
      : BLOCKER_TEXT[reason]}` });

  if (scope) {
    const run = byId.get(scope);
    const belongs = (w) => { const chain = runChainOf(byId, w); return !!chain && chain.some((r) => r.id === scope); };
    const source = run ? byId.get(run.validates) : null;
    for (const w of [source, ...implementors.filter((x) => x.fragmentRun && x !== source && belongs(x))]) {
      if (!w) continue;
      if (w.status === "running" || w.child) block(w, "running");
      else if (w.status !== "completed") block(w, "not-completed");
      else included.push(w);
    }
    return { included: orderIncluded(included, byId), blockers };
  }

  // A required script check needs a PASS on the latest run. Accept and other validators do not bypass it.
  // A fragment slot gate does the same. Returns true when the implementor is included.
  const include = (impl) => {
    for (const nodeId of requiredChecksOf(graph, impl)) {
      const state = checkState(latestCheckRun(all, nodeId, impl));
      if (state !== "pass") { block(impl, `required-check-${state}`, nodeId); return; }
    }
    const gate = closedFragmentGates(all, graph, repoFragments, impl)[0];
    if (gate) { block(impl, `fragment-check-${gate.state}`, gate.node, gate.names); return; }
    included.push(impl);
  };
  for (const impl of implementors.filter((w) => !w.fragmentRun)) {
    if (impl.status === "running" || impl.child) { block(impl, "running"); continue; }
    if (impl.status !== "completed") { block(impl, "not-completed"); continue; }
    // A slot run is no acceptance and no validation: only the fragment gate reads it.
    const slots = slotNodesOf(graph, impl);
    const validators = all.filter((v) => v.role === "validator" && v.validates === impl.id
      && !slots.includes(v.node));
    if (validators.some((v) => v.status === "running")) { block(impl, "validation-running"); continue; }
    const current = (src) => src && src.runId === impl.runGeneration
      && src.invocationId === impl.lastCompletedInvocationId;
    if ((impl.acceptedRuns || []).some(current)) { include(impl); continue; }
    const latest = validators.filter((v) => current(v.validationSource)).pop();
    if (!latest) { block(impl, "awaiting-criteria"); continue; }
    if (latest.status === "completed" && latest.verdict === "pass") { include(impl); continue; }
    block(impl, latest.status === "completed" && latest.verdict === "fail" ? "verdict-fail" : "verdict-missing");
  }

  // Fragment members: only from a passed, current run, and only when the source is included.
  const decided = new Map();
  const decide = (m) => {
    if (decided.has(m.id)) return decided.get(m.id);
    decided.set(m.id, "skip");
    const chain = runChainOf(byId, m);
    let result = "skip";
    if (chain && !chain.some((r) => r.superseded === true)) {
      const top = chain[chain.length - 1];
      const src = byId.get(chain[0].validates);
      if (src && src.fragmentRun && decide(src) !== "include") return "skip";
      if (src && !src.fragmentRun && !included.includes(src)) return "skip";
      const source = byId.get(top.validates);
      const vs = top.validationSource;
      const current = source && vs && vs.runId === source.runGeneration
        && vs.invocationId === source.lastCompletedInvocationId;
      // A run of an older source run is stale: skip it. The slot gate guards the source.
      const passed = top.status === "completed" && top.verdict === "pass" && m.status === "completed";
      result = !current ? "skip" : passed ? "include" : "block";
    } else if (!chain) result = "block";
    decided.set(m.id, result);
    if (result === "include") included.push(m);
    if (result === "block") {
      const top = chain ? chain[chain.length - 1] : null;
      const sourceWorker = top ? byId.get(top.validates) : null;
      blockers.push({ workerId: m.id, name: m.name, reason: "fragment-member-not-passed",
        text: `fragment implementor '${m.name}' (${m.id}) belongs to fragment run '${top ? top.name : m.fragmentRun}' `
          + `that has no PASS on the latest run of '${sourceWorker ? sourceWorker.name : (top && top.validates) || "?"}'` });
    }
    return result;
  };
  for (const m of implementors.filter((w) => w.fragmentRun)) decide(m);
  return { included: orderIncluded(included, byId), blockers };
}

// Parse `git ls-remote --symref origin HEAD` output into a branch name.
function defaultBranchFrom(lsRemote) {
  const m = String(lsRemote || "").match(/^ref:\s+refs\/heads\/(\S+)\s+HEAD$/m);
  return m ? m[1] : null;
}

// Prepare the integration workspace: one worktree per repository that has
// included branches, each on a fresh integration branch from that
// repository's current default branch. Records the exact commits.
// run(cwd, args) -> { status, stdout, stderr } runs git. Never throws.
// Returns { ok: true, repos: [manifest] } or { ok: false, error, stderr }.
function prepareIntegrationWorkspace({ repos, entries, root, branch, run, path }) {
  const created = [];
  const rollback = () => {
    for (const c of created.reverse()) {
      run(c.repoPath, ["worktree", "remove", "--force", c.worktreePath]);
      run(c.repoPath, ["branch", "-D", branch]);
    }
  };
  const fail = (error, stderr = "") => { rollback(); return { ok: false, error, stderr: String(stderr || "").slice(0, 2000) }; };
  const out = [];
  const byRepo = new Map();
  for (const e of entries) {
    if (!byRepo.has(e.repo)) byRepo.set(e.repo, []);
    byRepo.get(e.repo).push(e);
  }
  for (const [name, list] of byRepo) {
    const repo = repos.find((r) => r.name === name);
    if (!repo) return fail(`repo '${name}' is not registered on this line`);
    const ok = (args) => run(repo.path, args);
    let baseBranch = null;
    let baseRef;
    const remote = ok(["remote", "get-url", "origin"]);
    if (remote.status === 0 && String(remote.stdout).trim()) {
      const fetch = ok(["fetch", "--prune", "origin"]);
      if (fetch.status !== 0) return fail(`git fetch failed in repo '${name}'`, fetch.stderr);
      baseBranch = defaultBranchFrom(ok(["ls-remote", "--symref", "origin", "HEAD"]).stdout);
      if (!baseBranch) return fail(`cannot resolve the default branch of repo '${name}'`);
      baseRef = `refs/remotes/origin/${baseBranch}`;
    } else {
      const head = ok(["symbolic-ref", "--short", "HEAD"]);
      baseBranch = head.status === 0 ? String(head.stdout).trim() : null;
      baseRef = "HEAD";
    }
    const base = ok(["rev-parse", "--verify", `${baseRef}^{commit}`]);
    if (base.status !== 0) return fail(`cannot resolve the base commit of repo '${name}'`, base.stderr);
    const baseSha = String(base.stdout).trim();
    const branches = [];
    for (const e of list) {
      const head = ok(["rev-parse", "--verify", `refs/heads/${e.branch}^{commit}`]);
      if (head.status !== 0) return fail(`branch '${e.branch}' is missing in repo '${name}'`, head.stderr);
      branches.push({ workerId: e.workerId, name: e.name, branch: e.branch, sha: String(head.stdout).trim() });
    }
    const worktreePath = path.join(root, name);
    const wt = ok(["worktree", "add", "-b", branch, worktreePath, baseSha]);
    if (wt.status !== 0) return fail(`git worktree add failed in repo '${name}'`, wt.stderr);
    created.push({ repoPath: repo.path, worktreePath });
    out.push({ name, url: repo.url || null, repoPath: repo.path, worktreePath,
      baseBranch, baseSha, branches, validatedCommit: null });
  }
  return { ok: true, repos: out, rollback };
}

module.exports = {
  REPO_NAME,
  sanitizeRepoName,
  repoNameFromUrl,
  uniqueRepoName,
  repoIdentity,
  adoptLegacyWorkdir,
  integrationSelection, closedFragmentGates, afterGate, requiredChecksOf, latestCheckRun, checkState,
  defaultBranchFrom,
  prepareIntegrationWorkspace,
};
