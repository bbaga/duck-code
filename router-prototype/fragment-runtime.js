"use strict";

// The runtime of the repository fragment slot: one run worker for each slot and source head.
// The run starts the entry nodes of every applicable fragment, collects the results that members
// deliver to the slot, and completes with one report and one verdict.
// The server gives its helpers as parameters, so this module holds no server state.

const crypto = require("node:crypto");
const { applicableFragments } = require("./repo-fragments");
const { reportForValidation } = require("./handoff");
const { implementorBranchName } = require("./spawn-plan");
const { routeCompletion } = require("./choreography");
const { outcomeOf } = require("./report-interaction");

const RESULT_TAIL = 4000;
const FRAGMENT_STATUSES = ["running", "pass", "fail"];
const RUN_STATUSES = ["running", "completed", "failed", "stopped"];
const ENDED = ["failed", "timeout", "stopped"];
const PASSING = ["done", "pass"];

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const strings = (value) => (Array.isArray(value) ? value.filter((x) => typeof x === "string") : []);
const sanitizeName = (name) => String(name).toLowerCase().replace(/[^a-z0-9-]/g, "");

// A worker name that is free in the line: the base name, else "<base>-2", "<base>-3" and so on (the rule
// of the validator names). A name is not free when a worker has it, or when a worker has the branch that
// branchFor gives for it. The workers of an older run stay in the line, so a new run needs new names.
function uniqueWorkerName(line, base, branchFor) {
  const workers = [...line.workers.values()];
  const taken = (name) => workers.some((w) => w.name === name || (branchFor && w.branch && w.branch === branchFor(name)));
  let name = base;
  for (let n = 2; taken(name); n++) name = `${base}-${n}`;
  return name;
}

// The run as saved in line.json, and its restore. Bad values get safe defaults.
function serializeFragmentRun(run) {
  return { id: run.id, name: run.name, node: run.node, validates: run.validates,
    validationSource: run.validationSource, sourceHead: run.sourceHead, superseded: run.superseded,
    fragments: run.fragments, pendingMembers: run.pendingMembers, status: run.status, verdict: run.verdict,
    lastRunText: run.lastRunText, startedAt: run.startedAt };
}

function restoreFragment(saved, key) {
  const text = (value) => (typeof value === "string" ? value : "");
  return { name: text(saved.name) || key, file: text(saved.file), scope: text(saved.scope),
    scopePath: text(saved.scopePath),
    status: FRAGMENT_STATUSES.includes(saved.status) ? saved.status : "fail",
    entries: strings(saved.entries), members: strings(saved.members),
    results: (Array.isArray(saved.results) ? saved.results : []).filter(isObject).map((r) => ({
      entry: text(r.entry), from: text(r.from), outcome: text(r.outcome), text: text(r.text),
      final: r.final !== false })),
    planner: typeof saved.planner === "string" ? saved.planner : null,
    reason: typeof saved.reason === "string" ? saved.reason : null };
}

function restoreFragmentRun(saved, lineId) {
  const fragments = {};
  for (const [key, value] of Object.entries(isObject(saved.fragments) ? saved.fragments : {})) {
    if (isObject(value)) fragments[key] = restoreFragment(value, key);
  }
  return { id: saved.id, lineId, name: saved.name, node: saved.node, runner: "fragment", role: "validator",
    kind: "fragment", validates: typeof saved.validates === "string" ? saved.validates : null,
    validationSource: isObject(saved.validationSource) ? saved.validationSource : null,
    sourceHead: typeof saved.sourceHead === "string" ? saved.sourceHead : null,
    branch: isObject(saved.validationSource) && typeof saved.validationSource.branch === "string"
      ? saved.validationSource.branch : "",
    superseded: saved.superseded === true, fragments,
    pendingMembers: (Array.isArray(saved.pendingMembers) ? saved.pendingMembers : [])
      .filter((p) => isObject(p) && typeof p.fragment === "string" && typeof p.nodeId === "string")
      .map((p) => ({ fragment: p.fragment, nodeId: p.nodeId })),
    status: RUN_STATUSES.includes(saved.status) ? saved.status : "stopped",
    verdict: saved.verdict === "pass" || saved.verdict === "fail" ? saved.verdict : null,
    lastRunText: typeof saved.lastRunText === "string" ? saved.lastRunText : "",
    startedAt: typeof saved.startedAt === "string" ? saved.startedAt : new Date().toISOString(),
    stopRequested: false, child: null, transcript: [] };
}

// What the dashboard shows of a run: each fragment without the full text of its results.
function fragmentRunView(run) {
  return Object.values(run.fragments || {}).map((f) => ({ name: f.name, file: f.file, scopePath: f.scopePath,
    status: f.status, members: f.members, planner: f.planner || null, reason: f.reason,
    results: f.results.map(({ entry, from, outcome, final }) => ({ entry, from, outcome, final })) }));
}

// The queue of texts for a fragment planner that runs: it is saved and restored with the worker.
const serializePendingWakes = (worker) => (Array.isArray(worker.pendingWakes) && worker.pendingWakes.length
  ? { pendingWakes: worker.pendingWakes.filter((t) => typeof t === "string") } : {});
const restorePendingWakes = (saved) => (Array.isArray(saved.pendingWakes)
  ? { pendingWakes: saved.pendingWakes.filter((t) => typeof t === "string") } : {});

function createFragmentRuntime(deps) {
  const { saveLine, slog, broadcast, runningCount, workerCap, gitHead, createOwnWorktree, createSourceChecker,
    createIntegration, startFragmentPlanner, resumeFragmentPlanner, stopWorker, completeRun } = deps;

  const runsOf = (line) => [...line.workers.values()].filter((w) => w.runner === "fragment");
  // A run that has no fragment state is not ours to drive.
  const runningRuns = (line) => runsOf(line)
    .filter((r) => r.status === "running" && isObject(r.fragments) && Array.isArray(r.pendingMembers));
  const groupOf = (line, run, fragment) => (line.graph.fragmentGroups || [])
    .find((g) => g.scope === fragment.scope && g.slot === run.node);

  // The text of the report. The member state comes from line.workers.
  function reportText(line, run) {
    const source = run.validationSource && run.validationSource.name ? run.validationSource.name : run.name;
    const fragments = Object.values(run.fragments);
    if (!fragments.length) {
      return `FRAGMENT REPORT - slot '${run.node}' for '${source}': no fragment applies to this change set\n\n`
        + "VERDICT: PASS";
    }
    const lines = [`FRAGMENT REPORT - slot '${run.node}' for '${source}' (head ${run.sourceHead})`];
    for (const fragment of fragments) {
      lines.push("", `Fragment '${fragment.name}' (${fragment.file}, scope '${fragment.scopePath || "whole repo"}'): `
        + fragment.status.toUpperCase());
      for (const id of fragment.members) {
        const member = line.workers.get(id);
        if (!member) continue;
        const rounds = Object.values(member.reworkRounds || {}).reduce((sum, n) => sum + n, 0);
        const where = member.branch ? `, branch ${member.branch} head ${gitHead(member.worktreePath) || "-"}` : "";
        lines.push(`- ${member.fragmentNode || member.node} ${member.name}: ${member.status} `
          + `${member.verdict || "-"}, rework ${rounds}${where}`);
      }
      for (const result of fragment.results) lines.push(result.text.slice(-RESULT_TAIL));
      if (fragment.reason) lines.push(`Reason: ${fragment.reason}`);
    }
    lines.push("", `VERDICT: ${run.verdict === "pass" ? "PASS" : "FAIL"}`);
    return lines.join("\n");
  }

  // Ends the run when every fragment ended. It happens one time only; a superseded run never completes.
  function finishIfDone(line, run) {
    if (run.status !== "running" || run.superseded) return;
    const fragments = Object.values(run.fragments);
    if (fragments.some((f) => f.status === "running") || run.pendingMembers.length) return;
    run.verdict = fragments.every((f) => f.status === "pass") ? "pass" : "fail";
    run.status = "completed";
    run.lastRunText = reportText(line, run);
    saveLine(line);
    broadcast(line, "worker_status", { workerId: run.id, status: run.status, verdict: run.verdict,
      runner: "fragment" });
    slog("info", "fragment.run.completed", { lineId: line.id, workerId: run.id, verdict: run.verdict });
    completeRun(line, run);
  }

  function failFragment(line, run, fragment, reason) {
    if (fragment.status !== "running") return;
    fragment.status = "fail";
    fragment.reason = reason;
    run.pendingMembers = run.pendingMembers.filter((p) => p.fragment !== fragment.name);
    slog("warn", "fragment.failed", { lineId: line.id, workerId: run.id, fragment: fragment.name, reason });
    saveLine(line);
  }

  // Starts one member. Returns nothing; a failure ends the fragment.
  function startMember(line, run, fragment, nodeId) {
    const node = line.graph.nodes[nodeId];
    const type = line.graph.types[node.type];
    const workspace = type ? type.workspace : undefined;
    if (workspace !== "integration" && runningCount(line) >= workerCap) {
      run.pendingMembers.push({ fragment: fragment.name, nodeId });
      return saveLine(line);
    }
    const source = line.workers.get(run.validates);
    const inputs = { ...(node.inputs || {}) };
    const memberFields = { fragmentRun: run.id, fragmentScope: fragment.scope, fragmentEntry: nodeId,
      fragmentNode: node.fragment.node, startedBy: run.id };
    const memberBase = sanitizeName(`${run.validationSource.name}-${fragment.name}-${node.fragment.node}`);
    // Only a member with its own worktree has a name that must be free: it gives the branch.
    const memberName = workspace === "own-worktree"
      ? uniqueWorkerName(line, memberBase, (name) => implementorBranchName(line.id, name, source.trackerTicket))
      : memberBase;
    let out;
    try {
      if (workspace === "own-worktree") {
        const header = `You build on the work of '${run.validationSource.name}' (branch ${run.validationSource.branch}, `
          + `head ${run.sourceHead}). This task comes from the repository fragment '${fragment.name}' in `
          + `${fragment.file}. Work only in your own worktree.`;
        const { task, ...others } = inputs;
        out = createOwnWorktree(line, nodeId, { ...others, repo: source.repo, base: run.sourceHead,
          name: memberName, task: task ? `${header}\n\n${task}` : header, trackerTicket: source.trackerTicket });
      } else if (workspace === "source") {
        const target = sourceTarget(line, run, fragment, node);
        if (!target) {
          return failFragment(line, run, fragment,
            `no instance of the checked node for '${node.fragment.node}' exists in this run`);
        }
        // A nested slot node starts a nested run here. The member fields go in before the run can end,
        // so that its completion reaches this run. The source has no "auto": an entry is not a stage member,
        // so the chain runtime must route its result as a normal run (the report goes to the starter).
        // A validator entry needs the report of the work that it checks: the source, or a member of this run.
        const { auto, ...entrySource } = run.validationSource;
        out = createSourceChecker(line, nodeId, target, { ...inputs, source: entrySource,
          report: reportForValidation(null, target.lastRunText), memberFields });
      } else if (workspace === "coordinator") {
        out = startFragmentPlanner(line, run, fragment, nodeId);
      } else if (workspace === "integration") {
        out = createIntegration(line, nodeId, { ...inputs, fragmentRun: run.id });
      } else {
        return failFragment(line, run, fragment, `the node '${node.fragment.node}' has no workspace that can start`);
      }
    } catch (error) {
      out = { ok: false, error: error.message };
    }
    if (!out || !out.ok) return failFragment(line, run, fragment, (out && out.error) || "the member did not start");
    const member = out.worker;
    if (member) {
      Object.assign(member, memberFields);
      fragment.members.push(member.id);
      if (workspace === "coordinator") fragment.planner = member.id;
    }
    saveLine(line);
  }

  // A checker checks a line node (the source), or the instance of a fragment node of this run.
  function sourceTarget(line, run, fragment, node) {
    const names = node.checks || [];
    if (names.some((id) => !line.graph.nodes[id] || !line.graph.nodes[id].fragment)) {
      return line.workers.get(run.validates);
    }
    for (const id of names) {
      const member = fragment.members.map((m) => line.workers.get(m)).find((w) => w && w.node === id);
      if (member) return member;
    }
    return null;
  }

  function startEntries(line, run, fragment, entries) {
    for (const nodeId of entries) {
      if (fragment.status !== "running") return;
      startMember(line, run, fragment, nodeId);
    }
  }

  // Starts the pending members of every running run while the cap allows. The order stays.
  function drainPending(line) {
    for (const run of runningRuns(line)) {
      while (run.pendingMembers.length && runningCount(line) < workerCap) {
        const { fragment: name, nodeId } = run.pendingMembers.shift();
        const fragment = run.fragments[name];
        if (fragment && fragment.status === "running") startMember(line, run, fragment, nodeId);
      }
      saveLine(line);
      finishIfDone(line, run);
    }
  }

  // Stops every running member. A nested run stops with its own members.
  function stop(line, run, reason) {
    run.pendingMembers = [];
    for (const fragment of Object.values(run.fragments)) {
      for (const id of fragment.members) {
        const member = line.workers.get(id);
        if (!member || member.status !== "running") continue;
        if (member.runner === "fragment") stop(line, member, reason);
        else stopWorker(line, member);
      }
    }
    if (run.status === "running") run.status = "stopped";
    saveLine(line);
    slog("info", "fragment.run.stopped", { lineId: line.id, workerId: run.id, reason });
  }

  // Creates a run. A running run of the same slot and source is superseded first.
  // fields.source is the identity of the source run that a chain handoff gives (with "auto"); a planner start
  // gives none. fields.memberFields are the member fields of a nested run: they are set before the run can end.
  function createFragmentRun(line, slotId, source, fields = {}) {
    for (const old of runningRuns(line)) {
      if (old.node === slotId && old.validates === source.id) {
        old.superseded = true;
        stop(line, old, "superseded");
      }
    }
    const id = crypto.randomUUID();
    const sourceHead = gitHead(source.worktreePath);
    const identity = fields.source || {};
    // The branch is the branch of the source: the report template of a checker shows it.
    const run = { id, lineId: line.id, name: `${source.name}-${slotId}`, node: slotId, runner: "fragment",
      branch: source.branch || "",
      role: "validator", kind: "fragment", validates: source.id,
      validationSource: { workerId: source.id, name: source.name, branch: source.branch || null,
        head: sourceHead, repo: source.repo || null,
        ...(identity.invocationId ? { invocationId: identity.invocationId, runId: identity.runId } : {}),
        auto: identity.auto === true },
      sourceHead, superseded: false, fragments: {}, pendingMembers: [], status: "running", verdict: null,
      lastRunText: "", startedAt: new Date().toISOString(), stopRequested: false, child: null, transcript: [] };
    Object.assign(run, fields.memberFields || {});
    line.workers.set(id, run);
    broadcast(line, "worker_spawned", { worker: { id, name: run.name, status: run.status, role: run.role,
      node: slotId, validates: source.id, runner: "fragment" } });
    const groups = line.graph.fragmentGroups || [];
    const snapshot = (line.repoFragments || {})[source.repo];
    const files = source.changeset && Array.isArray(source.changeset.files) ? source.changeset.files : [];
    const applicable = snapshot ? applicableFragments(snapshot, files)
      .filter((f) => groups.some((g) => g.slot === slotId && g.name === f.name && g.repo === source.repo)) : [];
    for (const fragment of applicable) {
      const group = groups.find((g) => g.slot === slotId && g.name === fragment.name && g.repo === source.repo);
      run.fragments[fragment.name] = { name: fragment.name, file: fragment.file, scope: group.scope,
        scopePath: group.scopePath, status: "running", entries: group.entry || [], members: [], results: [],
        planner: null, reason: null };
      if (!(group.entry && group.entry.length)) {
        failFragment(line, run, run.fragments[fragment.name], "the fragment has no entry nodes");
      }
    }
    saveLine(line);
    slog("info", "fragment.run.created", { lineId: line.id, workerId: id, fragments: Object.keys(run.fragments) });
    for (const fragment of Object.values(run.fragments)) startEntries(line, run, fragment, fragment.entries);
    finishIfDone(line, run);
    return { ok: true, worker: run };
  }

  const hasPlanner = (line, run, fragment) => {
    const group = groupOf(line, run, fragment);
    return !!(fragment.planner || (group && group.planner));
  };
  const fragmentOf = (run, member) => Object.values(run.fragments).find((f) => f.scope === member.fragmentScope);

  // The member fields of a worker that the planner of `fragment` starts on the node `nodeId`.
  function memberFieldsFor(line, fragment, planner, nodeId) {
    const node = line.graph.nodes[nodeId];
    return { fragmentRun: planner.fragmentRun, fragmentScope: fragment.scope, fragmentEntry: planner.node,
      fragmentNode: node && node.fragment ? node.fragment.node : nodeId, startedBy: planner.id };
  }

  // A worker that the planner of `fragment` started becomes a member: it reports to the planner, and its end
  // is known to the fragment. The server calls this in the tick of the start, before any process can end.
  function adoptMember(line, run, fragmentName, worker, startedBy) {
    const fragment = run.fragments[fragmentName];
    const planner = line.workers.get(startedBy);
    if (!fragment || !planner) return false;
    Object.assign(worker, memberFieldsFor(line, fragment, planner, worker.node));
    if (!fragment.members.includes(worker.id)) fragment.members.push(worker.id);
    saveLine(line);
    return true;
  }

  // A member delivered to the slot. A fragment without a planner ends when every entry has a final result.
  function receive(line, run, { from, outcome, text, final }) {
    const fragment = fragmentOf(run, from);
    if (!fragment || fragment.status !== "running" || run.status !== "running") return;
    fragment.results.push({ entry: from.fragmentEntry, from: from.id, outcome, text: text || "",
      final: final !== false });
    // A fragment with a planner ends with the "conclude" of the planner only.
    if (!hasPlanner(line, run, fragment)) {
      const finals = fragment.results.filter((r) => r.final);
      if (fragment.entries.every((e) => finals.some((r) => r.entry === e))) {
        fragment.status = finals.every((r) => PASSING.includes(r.outcome)) ? "pass" : "fail";
      }
    }
    saveLine(line);
    finishIfDone(line, run);
  }

  // The planner of a fragment gave its verdict.
  function concludeFragment(line, run, fragmentName, { verdict, summary }) {
    const fragment = run.fragments[fragmentName];
    if (!fragment || fragment.status !== "running") return;
    fragment.status = verdict === "pass" ? "pass" : "fail";
    if (summary) fragment.results.push({ entry: "", from: "", outcome: verdict, text: String(summary) });
    saveLine(line);
    finishIfDone(line, run);
  }

  // A member ended without a result: its fragment fails.
  function memberEnded(line, member) {
    const run = line.workers.get(member.fragmentRun);
    if (!run || run.runner !== "fragment" || run.status !== "running" || !ENDED.includes(member.status)) return;
    const fragment = fragmentOf(run, member);
    if (!fragment || fragment.status !== "running") return;
    if (hasPlanner(line, run, fragment)) {
      // The planner coordinates the other members: it handles their end. Its own end fails the fragment.
      // A planner that failed while it started is not recorded yet.
      if (member.id !== fragment.planner && !(fragment.planner === null && member.role === "coordinator")) return;
      failFragment(line, run, fragment, `the fragment planner ended ${member.status} without conclude`);
      return finishIfDone(line, run);
    }
    const hasResult = fragment.results.some((r) => r.from === member.id && r.final);
    if (hasResult) return;
    failFragment(line, run, fragment, `${member.fragmentNode || member.node} ended ${member.status} without a result`);
    finishIfDone(line, run);
  }

  // A member completed and the router routed its result. A result that went nowhere fails the fragment,
  // so that a lost result shows as FAIL and not as a run that never ends. A stage checker reports to its
  // stage, and a handoff or an arrive carries the result on: their ends are not final.
  function memberSettled(line, member) {
    const run = line.workers.get(member.fragmentRun);
    if (!run || run.runner !== "fragment" || run.status !== "running" || member.status !== "completed") return;
    const fragment = fragmentOf(run, member);
    if (!fragment || fragment.status !== "running" || hasPlanner(line, run, fragment)) return;
    if (member.validationSource && member.validationSource.auto === true) return;
    if (fragment.results.some((r) => r.from === member.id && r.final)) return;
    if (line.graph && line.graph.nodes && line.graph.nodes[member.node]) {
      const { actions } = routeCompletion({ graph: line.graph, worker: member, outcome: outcomeOf(line.graph, member, false) });
      if (actions.some((a) => a.kind === "handoff" || a.kind === "arrive")) return;
    }
    failFragment(line, run, fragment, `${member.fragmentNode || member.node} completed without a result`);
    finishIfDone(line, run);
  }

  // After a restart no member has a process. The load already set its running status to stopped.
  // A running fragment with a member that has no final result cannot end: it fails.
  function recoverAfterLoad(line) {
    for (const run of runningRuns(line)) {
      for (const fragment of Object.values(run.fragments)) {
        if (fragment.status === "running" && fragment.planner) {
          resumePlanner(line, run, fragment);
          continue;
        }
        const lost = fragment.members.some((id) => !fragment.results.some((r) => r.from === id && r.final));
        if (lost) failFragment(line, run, fragment, "the router restarted while the member ran");
      }
      finishIfDone(line, run);
    }
    drainPending(line);
  }

  // A planner fragment goes on: the planner learns which members stopped and decides what to do.
  function resumePlanner(line, run, fragment) {
    const planner = line.workers.get(fragment.planner);
    if (!planner) return failFragment(line, run, fragment, "the fragment planner is missing after the router restart");
    const stopped = fragment.members.filter((id) => id !== planner.id)
      .map((id) => line.workers.get(id)).filter((w) => w && w.status === "stopped");
    let out;
    try {
      out = resumeFragmentPlanner(line, run, fragment, stopped);
    } catch (error) {
      out = { ok: false, error: error.message };
    }
    if (!out || !out.ok) failFragment(line, run, fragment, (out && out.error) || "the fragment planner did not resume");
  }

  return { createFragmentRun, drainPending, receive, concludeFragment, memberEnded, memberSettled, stop, reportText, recoverAfterLoad,
    memberFieldsFor, adoptMember };
}

module.exports = { createFragmentRuntime, uniqueWorkerName, serializeFragmentRun, restoreFragmentRun, fragmentRunView,
  serializePendingWakes, restorePendingWakes };
