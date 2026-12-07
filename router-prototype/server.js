const http = require("node:http");
const http2 = require("node:http2");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
// The router and its workers run unattended. Keep existing credentials usable,
// but fail on missing credentials instead of prompting on the server's TTY.
// Set this before loading modules or starting children so background Git checks
// and Git commands launched by planner/worker processes inherit the same policy.
process.env.GIT_TERMINAL_PROMPT = "0";
process.env.GCM_INTERACTIVE = "Never";
let spawnProcess = spawn;
let lifecycleTestHooks = null;
let timerApi = { setTimeout, clearTimeout };
const { bootHarnesses } = require("./harness-boot");
const { isHarness, harnessIds, registerHarness, unregisterPluginHarnesses } = require("./harness-registry");
// Built-in harnesses boot first: preset migration validates harness ids.
// The wrappers read spawnProcess at call time, so setSpawnForTest keeps working.
const HARNESS_SDK = bootHarnesses({
  spawn: (...args) => spawnProcess(...args),
  runCommand: (argv, options) => runProbe(argv, options && options.timeoutMs),
});
const { EFFORT_LEVELS, validateNodeSettingsForNode, defaultNodeSettingsFor,
  probeResultFor, resolveNodeSettings } = require("./pipeline-config");
const { spawnScriptWorker, checkDir, removeTree } = require("./script-worker");
const { discoverHarnesses, probeHarness, providerDetail, DISCOVERY_TIMEOUT_MS } = require("./harness-discovery");
const { ID_RE } = require("./harness-interface");
const { getHarness } = require("./harness-registry");
const { startRun, buildCtx } = require("./harness-runner");
const { planHarnessRun, phaseForWorker, resolveWorkerOverrides,
  plannerSettings, workerSettings,
  validateWorkerSpawnBody, implementorBranchName, lineSummary,
  systemPromptOptions, briefForHarness, usesSystemChannel } = require("./spawn-plan");
const { buildCatalog, defaultReadDir, defaultReadFile } = require("./plugin-catalog");
const { resolvePipelineDefinition, PipelineError } = require("./resolve-pipeline");
const { loadBuiltinPipeline, migrateLine, normalizeLine, nodeSettingsFields, builtinPipelineNames, planGraphChange,
  implementorNodeFor, validatorNodeFor, integrationNodeFor, isLineDirectory, integrationMerged, pipelineCapabilities, expandFragmentSlots, scopeOf } = require("./line-graph");
const { detectRepoFragments } = require("./repo-fragments");
const { checkCall, checkLineValues, requiredFields, introspect } = require("./call-fields");
const { renderReports, kindOfNode } = require("./report-interaction");
const { createChainRuntime, pickChainFields, serializeChain, restoreChain, restorePendingHandoffs,
  chainDashboardFields } = require("./chain-runtime");
const { starterOf, memberFieldsOf } = require("./starter-routing");
const { createFragmentRuntime, serializeFragmentRun, restoreFragmentRun, fragmentRunView,
  serializePendingWakes, restorePendingWakes, uniqueWorkerName } = require("./fragment-runtime");
const { createWaitRuntime, findWorker: findLineWorker, serializeWait, restoreWait } = require("./wait-runtime");
const { memberStates } = require("./wait-node");
const { describeFailure } = require("./run-failure");
const { messageText, InvocationCapture, appendTranscript, reportForValidation,
  applyCompletion, completionFields, runOutputNote,
  buildUnroutedNotification } = require("./handoff");
const { CHANGESET_LIMIT, collectChangeset, changesetWakeMessage,
  changesetOversizeMessage, changesetValidatorWarning, changesetFields } = require("./changeset");
const { BaseError, resolveSpawnBase, baseFields, baseNote } = require("./spawn-base");
const { recordRequestEntry, userEntry, isPromptEcho } = require("./transcript-echo");
const { recordedPlannerRequest, sourceIdentity, plannerRequest, interactionReportRequest, restorePlannerRequest,
  retryPlannerRequest, serializePlannerRequests,
  restorePlannerRequests, serializePlannerRequest, restoreKnownNoticeIds,
  queuedUserPromptProjection, writeFileDurable, enqueuePlannerRequest, submitPrompt,
  cancelQueuedUserPrompt, promoteQueuedUserPrompt } = require("./planner-request");
const { scopeFields, scopeSummary } = require("./scope-fields");
const { render: renderTemplate } = require("./template");
const { REPO_NAME, sanitizeRepoName, repoNameFromUrl, repoIdentity, adoptLegacyWorkdir,
  integrationSelection, closedFragmentGates, afterGate, requiredChecksOf, latestCheckRun, checkState, prepareIntegrationWorkspace } = require("./line-repos");
const { loadTranscript } = require("./transcript-history");
const { previewForLine } = require("./preview-instructions");
const { validateShowcase, checkedFile, publicEvidence, evidenceRole } = require("./evidence");
const { createDashboardLive } = require("./dashboard-live");
const { migratePresets } = require("./preset-migration");
const { textToModel, modelToText, paletteFromCatalog } = require("./pipeline-model");
const { edgeOptions, catalogInputs } = require("./edge-options");
const { parsePipeline } = require("./pipelines");
const { nameError, textError, validateText, graphPreview, buildListing, readCatalogItem, resolveSafe, readManagedText,
  renameInText, applyNodeSettingsToText, writeManagedPipeline, deleteManagedPipeline, MAX_BODY_BYTES } = require("./pipelines-api");
const { isSignalablePid } = require("./process-ref");
const { newContextStats, restoreContextStats, recordTurn, resetForFreshSession,
  contextView, shouldAutoCompact, parseAutoThreshold, compactionPrompt, acceptSummary,
  handoffBlock, workerReseedPrompt } = require("./compaction");

const { allowedHosts, guardRequest } = require("./http-guard");
const { withJsonBody } = require("./http-body");
// Loopback by default. A remote bind is an explicit opt-in: the router has
// no authentication.
const ROUTER_HOST = process.env.ROUTER_HOST || "127.0.0.1";
const ALLOWED_HOSTS = allowedHosts(process.env.ROUTER_ALLOWED_HOSTS);
const PORT = Number(process.env.PORT || 7788);
const HTTPS_PORT = Number(process.env.HTTPS_PORT || 0);
const TLS_KEY = process.env.TLS_KEY;
const TLS_CERT = process.env.TLS_CERT;
const LINES_DIR = path.resolve(process.env.LINES_DIR || "./lines");
// Router-owned directory for the role prompts that go through a harness file
// channel (claude, pi). writeSystemPromptFile creates it with owner-only
// permissions (directory 0700, files 0600); file names are content hashes.
// The dot prefix keeps loadLines from reading it as a line.
const SYSTEM_PROMPT_DIR = path.join(LINES_DIR, ".system-prompts");
const AUTO_APPROVE = process.env.LINE_AUTO_APPROVE !== "0";
const INDEX_HTML = path.join(__dirname, "web", "index.html");
const WORKER_CAP = 8;
// Default context size (tokens) at which a planner or implementor session
// is compacted before its next run; a line's pipeline maxContext overrides
// it per phase. 0 turns automatic compaction off. Parsed here so a bad
// value stops the router at startup.
parseAutoThreshold(process.env.COMPACT_AUTO_TOKENS);
const UI_PORT_BASE = Number(process.env.UI_PORT_BASE || 4100);
const UI_TEST_SLOTS = Number(process.env.UI_TEST_SLOTS || 1);

// ---- structured logging with size-based rotation ----
const LOG_DIR = path.join(__dirname, "logs");
const LOG_FILE = path.join(LOG_DIR, "router.log");
const LOG_MAX_BYTES = Number(process.env.LOG_MAX_BYTES || 1024 * 1024);
const LOG_KEEP = Number(process.env.LOG_KEEP || 5);
let logStream = null;
let logBytes = 0;

function preview(text, n) {
  const s = String(text == null ? "" : text);
  return s.length <= n ? s : s.slice(0, n) + "…";
}

function slog(level, event, fields) {
  const entry = { t: new Date().toISOString(), level, event, ...fields };
  const line = JSON.stringify(entry) + "\n";
  const bytes = Buffer.byteLength(line);
  if (logBytes + bytes > LOG_MAX_BYTES) {
    try { if (logStream) logStream.end(); } catch {}
    for (let i = LOG_KEEP - 1; i >= 1; i--) {
      try { fs.renameSync(`${LOG_FILE}.${i}`, `${LOG_FILE}.${i + 1}`); } catch {}
    }
    try { fs.renameSync(LOG_FILE, `${LOG_FILE}.1`); } catch {}
    logStream = null;
    logBytes = 0;
  }
  if (!logStream) {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    try { logBytes = fs.statSync(LOG_FILE).size; } catch { logBytes = 0; }
    logStream = fs.createWriteStream(LOG_FILE, { flags: "a" });
  }
  logStream.write(line);
  logBytes += bytes;
  if (level === "error" || level === "warn") console.log(line.trim());
  return entry;
}

const portByWorker = new Map();
const uiSlots = { held: new Set(), waiters: [] };

function portFor(workerId) {
  if (!portByWorker.has(workerId)) {
    let p = UI_PORT_BASE + portByWorker.size;
    while ([...portByWorker.values()].includes(p)) p += 1;
    portByWorker.set(workerId, p);
    slog("info", "port.assigned", { workerId, port: p });
  }
  return portByWorker.get(workerId);
}

function releaseUiSlot(workerId) {
  const wasHeld = uiSlots.held.has(workerId);
  uiSlots.held.delete(workerId);
  if (wasHeld) slog("info", "slot.released", { workerId });
  for (let i = uiSlots.waiters.length - 1; i >= 0; i--) {
    if (uiSlots.waiters[i].workerId === workerId) {
      clearTimeout(uiSlots.waiters[i].timer);
      const w = uiSlots.waiters.splice(i, 1)[0];
      json(w.res, 409, { error: "worker stopped while waiting for a UI test slot" });
    }
  }
  while (uiSlots.held.size < UI_TEST_SLOTS && uiSlots.waiters.length) {
    const w = uiSlots.waiters.shift();
    clearTimeout(w.timer);
    uiSlots.held.add(w.workerId);
    json(w.res, 200, { acquired: true });
  }
}

function dockerRun(args, cb) {
  let child;
  try { child = spawn("docker", args, { stdio: ["ignore", "pipe", "ignore"] }); }
  catch { return cb && cb(null); }
  let out = "";
  let settled = false;
  const done = (value) => { if (settled) return; settled = true; if (cb) cb(value); };
  child.stdout.on("data", (c) => { out += c; });
  child.on("error", () => done(null));
  child.on("close", (code) => done(code === 0 ? out.trim() : null));
}

function removeContainers(filter, cb) {
  dockerRun(["ps", "-aq", "--filter", filter], (ids) => {
    if (!ids) return cb && cb(false);
    const list = ids.split(/\s+/).filter(Boolean);
    if (!list.length) return cb && cb(false);
    slog("info", "docker.cleanup", { filter, count: list.length });
    dockerRun(["rm", "-fv", ...list], () => cb && cb(true));
  });
}

// ---- line inventory: processes and containers started by stages ----

function reconcileInventory(line, cb) {
  dockerRun(["ps", "-a", "--filter", `label=duck.line=${line.id}`,
    "--format", "{{.ID}}\t{{.Names}}\t{{.Label \"duck.worker\"}}"], (out) => {
    if (out != null) {
      const seen = new Set();
      for (const row of out.split("\n").filter(Boolean)) {
        const [cid, cname, cworker] = row.split("\t");
        seen.add(cid);
        const existing = [...line.inventory.values()]
          .find((i) => i.kind === "container" && i.ref === cid);
        if (!existing) {
          const id = crypto.randomUUID();
          line.inventory.set(id, { id, kind: "container", name: cname || cid.slice(0, 12),
            by: cworker || "planner", ref: cid, keep: false, status: "running",
            startedAt: Date.now() });
          saveLine(line);
          slog("info", "inventory.discovered", { lineId: line.id, itemId: id,
            container: cname || cid.slice(0, 12), by: cworker || "planner" });
        }
      }
      for (const item of line.inventory.values()) {
        if (item.kind === "container" && !seen.has(item.ref)) item.status = "stopped";
      }
    }
    for (const item of line.inventory.values()) {
      if (item.kind === "process" && item.status === "running") {
        if (!isSignalablePid(item.ref)) { item.status = "stopped"; continue; }
        try { process.kill(item.ref, 0); } catch { item.status = "stopped"; }
      }
    }
    cb && cb();
  });
}

function killItem(item) {
  if (item.status !== "running") return false;
  slog("info", "inventory.killed", { kind: item.kind, name: item.name,
    ref: item.ref, by: item.by, keep: item.keep });
  if (item.kind === "container") {
    dockerRun(["rm", "-fv", item.ref]);
  } else if (isSignalablePid(item.ref)) {
    try { process.kill(item.ref, "SIGTERM"); } catch {}
  } else {
    slog("error", "inventory.kill_refused", { kind: item.kind, name: item.name, ref: item.ref });
  }
  item.status = "stopped";
  item.keep = false;
  return true;
}

function cleanupStage(line, by) {
  // Remove only containers that carry the EXACT owner label. A container
  // with the line label but NO worker label has unknown ownership - it
  // belongs to nobody in particular and must not be reaped here (that
  // misattribution killed worker dind containers after every planner
  // turn). Unowned containers die with the line delete instead.
  dockerRun(["ps", "-aq", "--filter", `label=duck.line=${line.id}`,
    "--format", "{{.ID}}\t{{.Label \"duck.worker\"}}"], (out) => {
    if (!out) return;
    const kept = new Set([...line.inventory.values()]
      .filter((i) => i.keep && i.kind === "container").map((i) => i.ref));
    for (const row of out.split("\n").filter(Boolean)) {
      const [cid, cworker] = row.split("\t");
      if ((cworker || "") !== by) continue;
      if (kept.has(cid)) continue;
      slog("info", "docker.reap", { lineId: line.id, by, container: cid.slice(0, 12) });
      dockerRun(["rm", "-fv", cid]);
    }
  });
  for (const item of line.inventory.values()) {
    if (item.kind === "process" && item.by === by && item.status === "running" && !item.keep) {
      if (isSignalablePid(item.ref)) { try { process.kill(item.ref, "SIGTERM"); } catch {} }
      item.status = "stopped";
    }
  }
  saveLine(line);
}

const { wrapPlannerTurn } = require("./planner-turn");

const lines = new Map();
const { buildPrompt, buildPromptParts, workerRouterValues, validatorRouterValues, integrationRouterValues,
  plannerRouterValues, fragmentPlannerRouterValues, protocolSection, repoFragmentsSection } = require("./prompt-builder");

// The planner prompt. A line with a graph builds it from the template of the
// start node (task B4). A line without a graph is an error.
function plannerPromptFor(line, task) {
  if (!line.graph) throw new Error(`line '${line.id}' has no pipeline graph: cannot build the planner prompt`);
  return buildPrompt(line.graph, line.graph.start,
    plannerRouterValues({ line, nodeId: line.graph.start, port: PORT, workerCap: WORKER_CAP, graph: line.graph }),
    { task });
}

// The text for the planner after the pipeline of the line changed (plain technical English).
function graphChangeNotice(line, from, moves) {
  const graph = line.graph;
  const out = [`PIPELINE CHANGED - the pipeline of this line changed from '${from}' to '${graph.name}'.`];
  if (moves.length) {
    out.push("These workers moved to a new node:\n" + moves.map((m) => `- ${m.name}: ${m.from} -> ${m.to}`).join("\n"));
  } else {
    out.push("No worker moved to another node.");
  }
  out.push("Calls for nodes that no longer exist are not valid. Earlier calls in your history may name old nodes. "
    + "Do not repeat them.");
  out.push("Use only the calls in this list from now on.");
  out.push(protocolSection(graph, graph.start, `http://localhost:${PORT}`, line.id));
  const fragments = repoFragmentsSection(graph, line.repoFragments);
  if (fragments) out.push(fragments);
  out.push("Existing workers keep the prompt they were created with.");
  return out.join("\n\n");
}

// The planner prompt in parts for a trusted system channel: { full, role, task }.
// Null for a line without a graph.
function plannerPartsFor(line, task) {
  if (!line.graph) return null;
  const routerValues = plannerRouterValues({ line, nodeId: line.graph.start, port: PORT,
    workerCap: WORKER_CAP, graph: line.graph });
  const { role, task: taskPart } = buildPromptParts(line.graph, line.graph.start, routerValues, { task });
  return { full: buildPrompt(line.graph, line.graph.start, routerValues, { task }), role, task: taskPart };
}

// The stored split of a worker brief: the role part for the system channel
// and the task part for the user turn. Nothing when the type has no task
// marker (role ""), so such a worker keeps the full brief in the user turn.
function splitFields(split) {
  return split && split.role ? { rolePrompt: split.role, taskPrompt: split.task } : {};
}

const PERSONAS = ["backend", "frontend"];

// A factory line can work across several repositories. Every repository
// is registered by name (cloned under lines/<lineId>/repos/<name>); the
// line workdir holds only the planner state and is never a code repo
// (lines saved before this rule keep their adopted workdir clone). A
// repo's remote may exist even when it was never recorded (the planner
// can add an origin during its run), so remotes are detected at spawn
// time instead of being trusted.

// Detect the real remote of a repo path instead of trusting stored values.
function effectiveRepoUrl(repoPath) {
  try {
    const r = spawnSync("git", ["-C", repoPath, "remote", "get-url", "origin"],
      { encoding: "utf8" });
    if (r.status === 0 && r.stdout && r.stdout.trim()) return r.stdout.trim();
  } catch {}
  return null;
}

// Resolve a registered repo by name. Returns {name, path, url} or null.
function resolveRepo(line, name) {
  if (typeof name !== "string" || !name) return null;
  const repo = (line.repos || new Map()).get(name);
  if (!repo) return null;
  return { name: repo.name, path: repo.path, url: repo.url || effectiveRepoUrl(repo.path) };
}

function repoList(line) {
  return [...(line.repos || new Map()).values()].map((r) => resolveRepo(line, r.name));
}

// Clone a repository into the line and register it. Returns
// { repo } or { status, error, stderr? }. The caller saves the line.
function registerRepo(line, rawName, rawUrl) {
  const url = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!url) return { status: 400, error: "expected {name, url}" };
  const name = rawName === undefined || rawName === null || rawName === ""
    ? repoNameFromUrl(url) : sanitizeRepoName(rawName);
  if (!REPO_NAME.test(name)) return { status: 400, error: "repo name must contain [a-zA-Z0-9-]" };
  if (!line.repos) line.repos = new Map();
  if (line.repos.has(name)) return { status: 409, error: `repo '${name}' is already registered` };
  const sourceError = cloneSourceError(url, { allowLocal: ALLOW_LOCAL_REPOS });
  if (sourceError) return { status: 400, error: sourceError };
  const dest = path.join(LINES_DIR, line.id, "repos", name);
  const clone = spawnSync("git", ["clone", "--", url, dest], { encoding: "utf8" });
  if (clone.error) return { status: 500, error: `git is not available: ${clone.error.message}` };
  if (clone.status !== 0) return { status: 500, error: "git clone failed", stderr: clone.stderr };
  const repo = { name, url, path: dest };
  line.repos.set(name, repo);
  detectFragmentsFor(line, repo);
  expandLineGraph(line);
  return { repo };
}

// Detect the fragments of a repository one time and store the snapshot on the
// line. A repository with a snapshot is never detected again. Never throws:
// a failure gives the F0 snapshot.
function detectFragmentsFor(line, repo) {
  if (!line.repoFragments) line.repoFragments = {};
  if (line.repoFragments[repo.name]) return line.repoFragments[repo.name];
  let snapshot;
  try {
    const head = spawnSync("git", ["-C", repo.path, "rev-parse", "HEAD"], { encoding: "utf8" });
    if (head.error) throw head.error;
    if (head.status !== 0) throw new Error(`git rev-parse HEAD failed: ${String(head.stderr).trim()}`);
    snapshot = detectRepoFragments({ repoPath: repo.path, commit: head.stdout.trim(), run: (args) => spawnSync("git", args, { encoding: "utf8" }),
      catalog: catalogInputs(CATALOG), now: () => new Date() });
  } catch (e) {
    slog("warn", "repo.fragments-failed", { lineId: line.id, repo: repo.name, error: String(e.message || e) });
    snapshot = { commit: null, detectedAt: new Date().toISOString(), fragments: [],
      problems: [{ rule: "F0", file: "", message: `fragment detection failed: ${String(e.message || e)}` }] };
  }
  line.repoFragments[repo.name] = snapshot;
  return snapshot;
}

// Build the graph of the line again with the fragments expanded below the slots.
function expandLineGraph(line) {
  if (!line.graph) return;
  line.graph = expandFragmentSlots(line.graph, line.repoFragments || {}, catalogInputs(CATALOG));
}

// The repo item of the API: the frozen snapshot in the shape of the data contract.
function fragmentsView(line, name) {
  const s = (line.repoFragments || {})[name];
  if (!s) return { commit: null, fragments: [], problems: [] };
  return { commit: s.commit, fragments: s.fragments.map((f) => ({ name: f.name, file: f.file, scope: f.scope, entry: f.entry })),
    problems: s.problems };
}

function sanitizeName(name) {
  return String(name).toLowerCase().replace(/[^a-z0-9-]/g, "");
}

function json(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
}

function sseSend(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

// Context state of a planner (line) or worker session for the dashboard.
// Only sessions that are resumed can be compacted: the planner and
// implementors. Validators start fresh on every run.
// The compaction threshold for a planner (line) or implementor session.
function maxContextFor(line, owner) {
  return (owner === line ? plannerSettings(line) : workerSettings(line, owner)).maxContext;
}

function newRunActivity() {
  const now = Date.now();
  return { startedAt: now, lastAt: now, toolCalls: 0 };
}

function recordRunActivity(owner, entry) {
  if (!owner.activity) owner.activity = newRunActivity();
  owner.activity.lastAt = entry.at;
  if (entry.type === "tool") owner.activity.toolCalls += 1;
}

function compactionFields(owner, line = owner) {
  const compactable = owner.role === undefined || owner.role === "implementor";
  if (!compactable) return {};
  if (!owner.context) owner.context = newContextStats();
  return { context: contextView(owner.context, maxContextFor(line, owner)),
    compacting: !!owner.compacting, hasSession: !!owner.sessionId,
    compacted: !!owner.handoff };
}

function broadcastContext(line, target, owner) {
  broadcast(line, "context", { target, ...compactionFields(owner, line) });
}

// Run one summary turn on an existing session and return its assistant
// text. The turn uses the session's own harness config. It neither streams
// to the transcript nor changes router state; callers decide what to do with
// the summary. setChild receives the run handle (null when it ends) so stop
// and delete can kill it. startRun enforces the time limit. The callback gets
// (error, summary, { sessionId, contextTokens }); the last is null when the
// run could not start.
function runSummaryTurn({ entry, request }, setChild, cb) {
  const output = new InvocationCapture();
  let handle;
  try {
    handle = startRun({ entry,
      ctx: buildCtx({ entry, env: process.env, log: slog, sdk: HARNESS_SDK }),
      request, hooks: { onEntry: (e) => output.add(e) } });
  } catch (err) {
    return cb(err.message, null, null);
  }
  setChild(handle);
  handle.done.then((result) => {
    setChild(null);
    const info = { sessionId: result.sessionId, contextTokens: result.contextTokens };
    if (result.outcome !== "ok") {
      return cb(describeFailure({ cmd: result.command, code: result.exitCode,
        signal: result.signal, outcome: result.outcome, spawnError: result.spawnError,
        streamError: result.errorText, stderr: result.stderr }), null, info);
    }
    const summary = acceptSummary(output.text());
    cb(summary ? null : "the session returned no usable summary", summary, info);
  });
}

// Compact the line's planner session: summary turn, then drop the session
// id. The next planner run starts a fresh session seeded with the planner
// brief and the summary. Calls pump afterwards so queued requests run.
// sessionCfg is the config the session was created with; a harness switch
// passes it so the summary turn runs on the harness that owns the session.
function compactPlanner(line, reason, sessionCfg = null) {
  if (line.deleted || line.compacting || line.status === "running" || !line.sessionId) return false;
  line.compacting = true;
  if (!line.context) line.context = newContextStats();
  const current = plannerSettings(line);
  const cfg = sessionCfg ? { ...current, ...sessionCfg } : current;
  const plan = planHarnessRun(cfg, { phase: "planner", prompt: compactionPrompt("planner"),
    workdir: line.workdir, sessionId: line.sessionId, autoApprove: AUTO_APPROVE,
    ...systemPromptOptions(cfg.harness, line.rolePrompt, SYSTEM_PROMPT_DIR) });
  const before = contextView(line.context, cfg.maxContext);
  slog("info", "planner.compact.start", { lineId: line.id, reason, tokens: before.tokens,
    estimated: before.estimated });
  broadcastContext(line, "planner", line);
  runSummaryTurn(plan, (child) => { line.child = child; }, (error, summary) => {
    line.compacting = false;
    if (line.deleted) return;
    if (error && reason === "harness-switch") {
      // The new harness cannot resume the old session, so the planner
      // starts fresh either way; plan.md and router state remain.
      slog("warn", "planner.compact.failed", { lineId: line.id, reason, error: preview(error, 500) });
      broadcast(line, "error", { message: `Context compaction before the harness switch failed; the planner starts a fresh session without a summary. ${error}` });
      line.sessionId = null;
      line.sessionCfg = null;
      line.handoff = "No summary is available: the previous session could not be summarized before the harness switch. Read plan.md and query the router API (workers, reports) to recover the current state.";
      line.context = resetForFreshSession(line.context);
    } else if (error) {
      if (reason === "auto") line.context.autoFailed = true;
      slog("warn", "planner.compact.failed", { lineId: line.id, reason, error: preview(error, 500) });
      broadcast(line, "error", { message: `Context compaction failed; the planner keeps its current session. ${error}` });
    } else {
      line.sessionId = null;
      line.sessionCfg = null;
      line.handoff = summary;
      line.context = resetForFreshSession(line.context);
      const entry = { type: "message", role: "system", at: Date.now(),
        text: `Context compacted (${reason}, ~${before.tokens} tokens). The next run starts a fresh session with this summary:\n\n${summary}` };
      appendTranscript(line.transcript, entry);
      broadcast(line, "entry", entry);
      slog("info", "planner.compact.done", { lineId: line.id, reason, summaryChars: summary.length });
    }
    saveLine(line);
    broadcastContext(line, "planner", line);
    pump(line);
  });
  return true;
}

// Compact an idle implementor session the same way. The next continuation
// starts a fresh session with the worker brief, the summary, and the new
// instructions. then(error) runs after the attempt, whether it worked or not.
// sessionCfg names the harness, model and effort that own the session. It
// defaults to the record of the last run (worker.harness, model, effort), so
// the summary turn never runs on newer pipeline settings.
function compactWorker(line, worker, reason, then = () => {}, sessionCfg = null) {
  // Without the original brief a fresh session could not be reseeded.
  if (worker.compacting || worker.child || !worker.sessionId || !worker.prompt) return false;
  worker.compacting = true;
  worker.stopRequested = false;
  if (!worker.context) worker.context = newContextStats();
  const phase = phaseForWorker(worker.role, worker.kind);
  const cfg = workerSettings(line, worker);
  const resolved = resolveWorkerOverrides(cfg, worker, phase);
  const owner = sessionCfg || (worker.harness
    ? { harness: worker.harness, model: worker.model, effort: worker.effort } : {});
  const effective = { harness: owner.harness || resolved.harness,
    model: owner.model || (owner.harness && owner.harness !== resolved.harness
      ? defaultModelFor(owner.harness, phase) : resolved.model),
    effort: owner.effort || resolved.effort };
  const plan = planHarnessRun({ ...cfg, ...effective }, { phase,
    prompt: compactionPrompt("implementor"), workdir: worker.worktreePath,
    sessionId: worker.sessionId, autoApprove: AUTO_APPROVE,
    ...systemPromptOptions(effective.harness, worker.rolePrompt, SYSTEM_PROMPT_DIR) });
  const before = contextView(worker.context, cfg.maxContext);
  slog("info", "worker.compact.start", { lineId: line.id, workerId: worker.id, reason,
    tokens: before.tokens, estimated: before.estimated });
  broadcastContext(line, worker.id, worker);
  runSummaryTurn(plan, (child) => { worker.compactChild = child; }, (error, summary) => {
    worker.compacting = false;
    if (line.deleted || !line.workers.has(worker.id)) return;
    if (error) {
      if (reason === "auto") worker.context.autoFailed = true;
      slog("warn", "worker.compact.failed", { lineId: line.id, workerId: worker.id, reason,
        error: preview(error, 500) });
      broadcast(line, "error", { message: `Context compaction of worker '${worker.name}' failed; it keeps its current session. ${error}` });
    } else {
      worker.sessionId = null;
      worker.handoff = summary;
      worker.context = resetForFreshSession(worker.context);
      const entry = { type: "message", role: "system", at: Date.now(),
        text: `Context compacted (${reason}, ~${before.tokens} tokens). The next continuation starts a fresh session with this summary:\n\n${summary}` };
      appendTranscript(worker.transcript, entry);
      broadcast(line, "worker_entry", { workerId: worker.id, entry });
      slog("info", "worker.compact.done", { lineId: line.id, workerId: worker.id, reason,
        summaryChars: summary.length });
    }
    saveLine(line);
    broadcastContext(line, worker.id, worker);
    then(error);
  });
  return true;
}

const dashboardLive = createDashboardLive({
  log: (event, fields) => slog("info", event, fields),
});

function normalizeWorkerTranscriptEntry(entry) {
  if (!entry || typeof entry !== "object") return null;
  const normalized = {};
  if (typeof entry.type === "string") normalized.type = entry.type;
  if (typeof entry.role === "string") normalized.role = entry.role;
  if (typeof entry.text === "string") normalized.text = entry.text;
  if (typeof entry.detail === "string") normalized.detail = entry.detail;
  else if (typeof entry.content === "string" || Array.isArray(entry.content)) normalized.content = entry.content;
  if (typeof entry.at === "number") normalized.at = entry.at;
  // History merge matches on entryId, or on role, text and sessionId.
  if (typeof entry.sessionId === "string") normalized.sessionId = entry.sessionId;
  if (typeof entry.entryId === "string") normalized.entryId = entry.entryId;
  return Object.keys(normalized).length ? normalized : null;
}

function restoreWorkerTranscript(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(-500).map(normalizeWorkerTranscriptEntry).filter(Boolean);
}

function serializeWorkerTranscript(worker, limit = 500) {
  const t = worker && worker.transcript;
  return restoreWorkerTranscript(Array.isArray(t) ? t.slice(-limit) : []);
}

// Revisions are in memory only; the epoch tells a browser when counters restarted.
const stateEpoch = crypto.randomUUID();
const stateRevisions = new Map();

function currentStateStamp(line) {
  return { stateEpoch, stateRevision: stateRevisions.get(line.id) || 0 };
}

function dashboardStateForLine(line) {
  const stateRevision = (stateRevisions.get(line.id) || 0) + 1;
  stateRevisions.set(line.id, stateRevision);
  return { stateEpoch, stateRevision, id: line.id, name: line.name, status: line.status,
    attention: line.attention === true, needsAttention: line.needsAttention === true,
    humanIntervention: line.humanIntervention === true,
    error: line.error === true, lastError: line.lastError || null,
    sessionId: line.sessionId, started: line.started,
    ...nodeSettingsFields(line),
    transcript: line.transcript.slice(-50),
    queuedUserPrompts: queuedUserPromptProjection(line.queue),
    activePlannerRunId: line.runId || null,
    activity: line.activity || null,
    planApproved: line.planApproved,
    ...compactionFields(line),
    workers: [...line.workers.values()].map((w) => ({
      id: w.id, name: w.name, ...completionFields(w), branch: w.branch, role: w.role,
      node: w.node || null,
      validates: w.validates, persona: w.persona || "backend", kind: w.kind || "standard",
      runner: w.runner || "agent", ...chainViewFields(line, w), checkResults: w.checkResults || [], afterChecks: w.afterChecks || [],
      ...changesetFields(w), lastError: w.lastError || null,
      attention: w.attention === true, needsAttention: w.needsAttention === true,
      humanIntervention: w.humanIntervention === true,
      error: w.error === true, ...compactionFields(w, line),
      ...scopeSummary(w, line.workers),
      ...(w.kind === "integration" ? { merged: integrationMerged(w) } : {}),
      ...scriptCheckFields(w), ...memberFieldsOf(w),
      ...(w.runner === "fragment" ? { fragments: fragmentRunView(w) } : {}),
      transcript: serializeWorkerTranscript(w, 50),
      activity: w.activity || null,
    })) };
}

// What the dashboard shows of the chain: the members of a wait worker, the rework state of a head.
function chainViewFields(line, w) {
  if (w.runner === "wait") return { members: memberStates(w, line.workers), outcome: w.outcome || null };
  return chainDashboardFields(line.graph, w);
}

// What the card of a script check shows: the node, the run mode and the checked commit.
function scriptCheckFields(w) {
  if (w.runner !== "script") return {};
  return { node: w.node || null, scriptSpec: w.scriptSpec || null,
    checkedCommit: w.checkedCommit || null, worktreePath: w.worktreePath || null };
}

function broadcast(line, event, data) {
  const entry = event === "entry" ? data : event === "worker_entry" ? data.entry : null;
  if (entry && !entry.entryId) entry.entryId = crypto.randomUUID();
  if (lifecycleTestHooks && lifecycleTestHooks.broadcast) lifecycleTestHooks.broadcast(line, event, data);
  dashboardLive.publish(event === "error" ? "line_error" : event, line.id, data);
  for (const res of line.clients) {
    try { sseSend(res, event, data); } catch {}
  }
}

// This is the only path that changes the visible planner status.
function transitionPlannerStatus(line, status, detail = null, { broadcastState = true } = {}) {
  const visible = ["standby", "idle", "running", "attention", "failed"];
  if (!visible.includes(status)) throw new Error(`invalid planner status: ${status}`);
  line.status = status;
  line.lastError = status === "failed" ? (detail || "Planner run failed") : null;
  line.error = status === "failed";
  line.attention = status === "attention";
  line.needsAttention = status === "attention";
  if (broadcastState) {
    broadcast(line, "state", dashboardStateForLine(line));
    broadcast(line, "status", { status });
  }
}

// The built-in default pipeline, resolved one time at boot. Built-in files only.
const DEFAULT_PIPELINE = loadBuiltinPipeline("default", fs, __dirname);

// The plugin catalog: managed, user and built-in layers. rebuildCatalog() runs at
// boot and after each write to the managed layer; it also clears the graph cache.
const MANAGED_PLUGINS_DIR = path.join(LINES_DIR, "plugins");
const USER_PLUGINS_DIR = process.env.DUCK_HOME || path.join(os.homedir(), ".duck");
let CATALOG = null;
const CATALOG_GRAPHS = new Map();
const HARNESS_CACHE_MS = 30000;
let harnessCache = null; // { atIso, harnesses }; declared before the first rebuildCatalog
// Register errors of the last rebuild: [{ layer, path, errors }].
let harnessRegisterProblems = [];
function rebuildCatalog() {
  CATALOG = buildCatalog({ managedDir: MANAGED_PLUGINS_DIR, userDir: USER_PLUGINS_DIR,
    builtInDir: __dirname, harnessSdk: HARNESS_SDK, readDir: defaultReadDir, readFile: defaultReadFile });
  unregisterPluginHarnesses();
  harnessRegisterProblems = [];
  for (const entry of Object.values(CATALOG.harnesses)) {
    try {
      registerHarness(entry.plugin, { layer: entry.layer, folder: entry.folder, builtIn: false });
    } catch (err) {
      const problem = { layer: entry.layer, path: path.join(entry.folder, "index.js"), errors: [err.message] };
      harnessRegisterProblems.push(problem);
      slog("warn", "catalog.problem", problem);
    }
  }
  harnessCache = null;
  CATALOG_GRAPHS.clear();
  return CATALOG;
}
// Old presets become managed pipelines before the first catalog build.
migratePresets({ presetsFile: path.join(LINES_DIR, "pipeline-presets.json"), managedDir: MANAGED_PLUGINS_DIR,
  defaultPipelineText: fs.readFileSync(path.join(__dirname, "pipelines", "default.yaml"), "utf8"),
  defaultGraph: DEFAULT_PIPELINE, fs, reservedNames: builtinPipelineNames(fs, __dirname),
  log: (message) => slog("info", "preset.migrate", { message }) });
rebuildCatalog();
for (const p of CATALOG.problems) slog("warn", "catalog.problem", { layer: p.layer, path: p.path, errors: p.errors });

const PHASE_SHAPE_REMOVED = "the per-phase 'pipeline' shape was removed: send 'nodeSettings' (a map from node id to run settings)";

// Node settings from a request body, for a graph. Returns { error } or
// { nodeSettings, harnesses }. The old per-phase 'pipeline' field is refused.
function settingsFromBody(graph, body) {
  if (body.pipeline !== undefined && body.pipeline !== null) return { error: PHASE_SHAPE_REMOVED };
  const raw = body.nodeSettings === undefined || body.nodeSettings === null ? {} : body.nodeSettings;
  if (typeof raw !== "object" || Array.isArray(raw)) return { error: "nodeSettings must be an object" };
  const nodeSettings = {};
  for (const [id, settings] of Object.entries(raw)) {
    if (!graph || !Object.prototype.hasOwnProperty.call(graph.nodes, id)) {
      return { error: `nodeSettings: no such node '${id}'` };
    }
    if (settings === null || typeof settings !== "object" || Array.isArray(settings)) {
      return { error: `nodeSettings.${id} must be an object` };
    }
    const message = validateNodeSettingsForNode(graph, id, settings);
    if (message) return { error: message };
    nodeSettings[id] = { ...settings };
  }
  return { nodeSettings, harnesses: Object.values(nodeSettings).map((s) => s.harness).filter(Boolean) };
}

// The resolved graph of a catalog pipeline (cached per name). Throws PipelineError.
function catalogPipeline(name) {
  if (!CATALOG_GRAPHS.has(name)) CATALOG_GRAPHS.set(name, resolvePipelineDefinition(name, CATALOG));
  return CATALOG_GRAPHS.get(name);
}

// The /api/pipelines routes. Writes go to <LINES_DIR>/plugins/pipelines/ only
// (pipelines-api.js builds the path from a checked name).
const BUILTIN_PIPELINE_NAMES = builtinPipelineNames(fs, __dirname);
function pipelineValidation(text, expectName) {
  return validateText({ text, expectName, catalog: CATALOG, managedDir: MANAGED_PLUGINS_DIR,
    builtInNames: BUILTIN_PIPELINE_NAMES });
}
function pipelinesApi(req, res, parts) {
  const own = (name) => Object.prototype.hasOwnProperty.call(CATALOG.pipelines, name);
  const sendErrors = (status, errors) => json(res, status, {
    error: errors.map((e) => `${e.rule}: ${e.message}`).join("; "), errors });
  const textOf = (name) => {
    if (own(name)) {
      try { return defaultReadFile(CATALOG.pipelines[name].file); } catch { return null; }
    }
    return readManagedText(fs, MANAGED_PLUGINS_DIR, name);
  };
  // Read { text } from the body; answers and returns null when the text is not usable.
  const withText = (handler) => readBody(req, res, (err, body) => {
    const bad = textError(body.text);
    if (bad) return json(res, bad.status, { error: bad.message });
    return handler(body.text);
  }, MAX_BODY_BYTES);

  if (parts.length === 2) {
    if (req.method !== "GET") return json(res, 405, { error: "method not allowed" });
    return json(res, 200, buildListing(CATALOG, catalogPipeline));
  }
  if (parts.length === 3 && parts[2] === "validate") {
    if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
    return withText((text) => {
      const v = pipelineValidation(text);
      json(res, 200, { errors: v.errors, graph: graphPreview(v.resolved) });
    });
  }
  if (parts.length === 3 && parts[2] === "model") {
    if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
    return withText((text) => json(res, 200, textToModel(text)));
  }
  if (parts.length === 3 && parts[2] === "text") {
    if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
    return readBody(req, res, (err, body) => {
      const bad = body.baseText === undefined ? null : textError(body.baseText);
      if (bad) return json(res, bad.status, { error: bad.message });
      try {
        json(res, 200, { text: modelToText(body.model, body.baseText) });
      } catch (e) {
        json(res, 400, { error: e.message });
      }
    }, MAX_BODY_BYTES);
  }
  if (parts.length === 3 && parts[2] === "palette") {
    if (req.method !== "GET") return json(res, 405, { error: "method not allowed" });
    return json(res, 200, paletteFromCatalog(CATALOG));
  }
  if (parts.length === 4 && (parts[2] === "node-types" || parts[2] === "interactions")) {
    if (req.method !== "GET") return json(res, 405, { error: "method not allowed" });
    let itemName;
    try { itemName = decodeURIComponent(parts[3]); } catch { itemName = null; }
    const item = readCatalogItem({ catalog: CATALOG, kind: parts[2], name: itemName, readFile: defaultReadFile });
    return item ? json(res, 200, item) : json(res, 404, { error: "not found" });
  }
  if (parts.length === 3 && parts[2] === "edge-options") {
    if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
    return readBody(req, res, (err, body) => {
      const bad = textError(body.text);
      if (bad) return json(res, bad.status, { error: bad.message });
      let pipeline;
      try {
        pipeline = parsePipeline(body.text, "pipelines/candidate.yaml", CATALOG.readFile);
      } catch (e) {
        return sendErrors(400, [{ rule: "LOAD", message: e.message }]);
      }
      const { types, interactions } = catalogInputs(CATALOG);
      const answer = edgeOptions({ pipeline, types, interactions, from: body.from, to: body.to,
        port: typeof body.port === "string" ? body.port : undefined });
      if (answer.error) return json(res, 400, { error: answer.error });
      return json(res, 200, answer);
    }, MAX_BODY_BYTES);
  }
  let name;
  try { name = decodeURIComponent(parts[2]); } catch { name = null; }
  const nameMessage = nameError(name);
  const action = parts.length === 4 ? parts[3] : null;
  if (parts.length > 4 || (parts.length === 4 && action !== "duplicate")) return json(res, 404, { error: "not found" });

  if (req.method === "GET" && parts.length === 3) {
    if (nameMessage) return json(res, 404, { error: "no such pipeline" });
    const text = textOf(name);
    if (text === null) return json(res, 404, { error: "no such pipeline" });
    if (own(name)) {
      const entry = CATALOG.pipelines[name];
      const { resolved, errors } = resolveSafe(catalogPipeline, name);
      return json(res, 200, { name, layer: entry.layer, editable: entry.layer === "managed", text, resolved, errors,
        defaultNodeSettings: resolved ? defaultNodeSettingsFor(resolved, process.env) : null });
    }
    const v = pipelineValidation(text, name);
    return json(res, 200, { name, layer: "managed", editable: true, text, resolved: null, defaultNodeSettings: null,
      errors: v.errors.length ? v.errors : [{ rule: "LOAD", message: "the pipeline file is not loaded by the catalog" }] });
  }

  if (nameMessage) return json(res, 400, { error: nameMessage });
  const entry = own(name) ? CATALOG.pipelines[name] : null;
  const locked = BUILTIN_PIPELINE_NAMES.includes(name) || (entry !== null && entry.layer !== "managed");

  if (req.method === "PUT" && parts.length === 3) {
    if (locked) return json(res, 403, { error: `'${name}' is not in the managed layer and cannot be changed; duplicate it first` });
    return withText((text) => {
      const v = pipelineValidation(text, name);
      if (v.errors.length) return sendErrors(400, v.errors);
      const out = writeManagedPipeline({ fs, managedDir: MANAGED_PLUGINS_DIR, name, text, write: writeFileDurable });
      rebuildCatalog();
      slog("info", "pipeline.save", { name, created: out.created });
      json(res, out.created ? 201 : 200, { name, layer: "managed", editable: true });
    });
  }

  if (req.method === "DELETE" && parts.length === 3) {
    if (locked) return json(res, 403, { error: `'${name}' is not in the managed layer and cannot be deleted` });
    if (!deleteManagedPipeline({ fs, managedDir: MANAGED_PLUGINS_DIR, name })) {
      return json(res, entry ? 403 : 404, { error: entry ? "pipeline is not in the managed layer" : "no such pipeline" });
    }
    rebuildCatalog();
    slog("info", "pipeline.delete", { name });
    return json(res, 200, { deleted: true });
  }

  if (req.method === "POST" && action === "duplicate") {
    return readBody(req, res, (err, body) => {
      const sourceText = textOf(name);
      if (sourceText === null) return json(res, 404, { error: "no such pipeline" });
      const newMessage = nameError(body.newName);
      if (newMessage) return json(res, 400, { error: `newName: ${newMessage}` });
      const newName = body.newName;
      if (own(newName) || BUILTIN_PIPELINE_NAMES.includes(newName)
        || readManagedText(fs, MANAGED_PLUGINS_DIR, newName) !== null) {
        return json(res, 409, { error: `a pipeline named '${newName}' exists` });
      }
      let text;
      try { text = renameInText(sourceText, newName); } catch (e) { return json(res, 400, { error: e.message }); }
      let v = pipelineValidation(text, newName);
      if (v.errors.length) return sendErrors(400, v.errors);
      if (body.nodeSettings !== undefined && body.nodeSettings !== null) {
        const raw = body.nodeSettings;
        if (typeof raw !== "object" || Array.isArray(raw)) return json(res, 400, { error: "nodeSettings must be an object" });
        const clean = {};
        for (const [id, settings] of Object.entries(raw)) {
          if (!Object.prototype.hasOwnProperty.call(v.resolved.nodes, id)) {
            return json(res, 400, { error: `nodeSettings: no such node '${id}'` });
          }
          if (settings === null || typeof settings !== "object" || Array.isArray(settings)) {
            return json(res, 400, { error: `nodeSettings.${id} must be an object` });
          }
          const message = validateNodeSettingsForNode(v.resolved, id, settings);
          if (message) return json(res, 400, { error: message });
          clean[id] = settings;
        }
        try { text = applyNodeSettingsToText(text, clean); } catch (e) { return json(res, 400, { error: e.message }); }
        v = pipelineValidation(text, newName);
        if (v.errors.length) return sendErrors(400, v.errors);
      }
      writeManagedPipeline({ fs, managedDir: MANAGED_PLUGINS_DIR, name: newName, text, write: writeFileDurable });
      rebuildCatalog();
      slog("info", "pipeline.duplicate", { from: name, name: newName });
      json(res, 201, { name: newName, layer: "managed", editable: true });
    });
  }
  return json(res, 405, { error: "method not allowed" });
}

// The explicit per-worker run settings. A legacy record without them (or a
// worker created without them) follows the pipeline settings: all null.
function overridesOf(w) {
  const o = w && w.overrides && typeof w.overrides === "object" ? w.overrides : {};
  const pick = (v) => (typeof v === "string" && v ? v : null);
  return { harness: pick(o.harness), model: pick(o.model), effort: pick(o.effort) };
}

const CHECK_LOG_TAIL_BYTES = 1024 * 1024;

// Removes what a script worker left on disk: a clean tree that is still
// registered, then its check folder. A failure is logged and does not stop the removal.
function removeCheckFiles(line, worker) {
  const source = line.workers.get(worker.validates);
  const dir = checkDir(line.workdir, worker.id);
  if (source && fs.existsSync(dir)) {
    for (const entry of safeReaddir(dir)) {
      if (!entry.startsWith("run-")) continue;
      const problem = removeTree(source.worktreePath, path.join(dir, entry, "tree"));
      if (problem) slog("warn", "worker.remove.check-tree", { lineId: line.id, workerId: worker.id,
        error: preview(problem, 200) });
    }
  }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (err) {
    slog("warn", "worker.remove.check-dir", { lineId: line.id, workerId: worker.id, error: String(err && err.message) });
  }
}

function safeReaddir(dir) {
  try { return fs.readdirSync(dir); } catch { return []; }
}

function saveLine(line) {
  if (lifecycleTestHooks && lifecycleTestHooks.save) lifecycleTestHooks.save(line);
  if (line.deleted) return false;
  try {
    writeFileDurable(path.join(line.workdir, "line.json"),
      JSON.stringify({ id: line.id, name: line.name, sessionId: line.sessionId,
        context: line.context || null, handoff: line.handoff || null,
        sessionCfg: line.sessionCfg || null,
        rolePrompt: line.rolePrompt || null,
        initialBrief: line.initialBrief || null,
        layout: 2,
        graph: line.graph || null,
        repoFragments: line.repoFragments || {},
        nodeSettings: line.nodeSettings || {},
        plannerQueue: serializePlannerRequests(line.queue),
        pendingHandoffs: line.pendingHandoffs || [],
        knownNoticeIds: restoreKnownNoticeIds(line.knownNoticeIds),
        activePlannerRequest: line.activePlannerRequest
          ? serializePlannerRequest(line.activePlannerRequest)
          : null,
        repos: [...(line.repos || new Map()).values()].map((r) => ({
          name: r.name, url: r.url, path: r.path })),
        started: line.started, planApproved: line.planApproved,
        status: line.status, error: line.error === true, lastError: line.lastError || null,
        inventory: [...(line.inventory || new Map()).values()].map((i) => ({
          id: i.id, kind: i.kind, name: i.name, by: i.by, ref: i.ref,
          keep: i.keep, status: i.status })),
        evidence: [...(line.evidence || new Map()).values()].map((e) => ({
          id: e.id, kind: e.kind || "video", version: e.version || null,
          useCase: e.useCase, path: e.path, name: e.name, by: e.by, byName: e.byName || null,
          byRole: e.byRole || null, at: e.at,
          attemptId: e.attemptId || null,
          steps: e.steps || [] })),
        workers: [...line.workers.values()].map((w) => ({
          id: w.id, name: w.name, sessionId: w.sessionId, branch: w.branch,
          context: w.context || null, handoff: w.handoff || null,
          // The brief is kept so a compacted session can be reseeded with it.
          prompt: w.role === "implementor" || w.role === "coordinator" || w.kind === "integration" ? w.prompt || null : null,
          rolePrompt: w.role === "implementor" || w.role === "coordinator" || w.kind === "integration" ? w.rolePrompt || null : null,
          taskPrompt: w.role === "implementor" || w.role === "coordinator" || w.kind === "integration" ? w.taskPrompt || null : null,
          ...completionFields(w), lastRunText: w.lastRunText || null,
          runGeneration: w.runGeneration || 0,
          activeInvocationId: w.activeInvocationId || null,
          lastCompletedInvocationId: w.lastCompletedInvocationId || null,
          validationSource: w.validationSource || null,
          validationCriteria: w.validationCriteria || null,
          role: w.role, validates: w.validates, persona: w.persona || "backend",
          repo: w.repo || null, worktreePath: w.worktreePath,
          node: w.node || null, acceptedRuns: w.acceptedRuns || [],
          integration: w.integration || null,
          ...changesetFields(w), ...baseFields(w), ...serializeChain(w),
          transcript: serializeWorkerTranscript(w),
          harness: w.harness || null, model: w.model || null, effort: w.effort || null,
          overrides: overridesOf(w),
          lastError: w.lastError || null,
          kind: w.kind || "standard", validatedCommit: w.validatedCommit || null,
          ...(w.runner === "wait" ? serializeWait(w) : {}),
          ...(w.runner === "fragment" ? serializeFragmentRun(w) : {}), ...memberFieldsOf(w), ...serializePendingWakes(w),
          runner: w.runner || null, scriptSpec: w.scriptSpec || null,
          checkedCommit: w.checkedCommit || null, checkResults: w.checkResults || null,
          afterChecks: w.afterChecks || [] })) }));
    return true;
  } catch (err) {
    console.error(`saveLine failed for line ${line.id}: ${err && err.message}`);
    return false;
  }
}

// Body errors get their own status. The handler runs one time. A handler
// error gets one 500 response and does not stop the router.
function readBody(req, res, handler, maxBytes) {
  withJsonBody(req, res, handler, { respond: json, onError: handlerFailed, maxBytes });
}

function handlerFailed(req, res, err) {
  slog("error", "http.handler_failed", { method: req.method, path: req.url,
    error: String((err && err.stack) || err) });
  if (res.writableEnded) return;
  if (res.headersSent) { res.destroy(); return; }
  json(res, 500, { error: "internal error" });
}

// Run a probe command with a timeout. Resolves { code, stdout }, or null
// when the command cannot start or times out.
// Time limits of the harness probes. The defaults are the product values.
// A test router sets both through env, so a slow machine cannot change a result.
function envMs(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}
const PROBE_TIMEOUT_MS = envMs("DUCK_PROBE_TIMEOUT_MS", 2000);

function runProbe(cmd, timeoutMs = PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd[0], cmd.slice(1), { stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      return resolve(null);
    }
    let stdout = "";
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      finish(null);
    }, timeoutMs);
    child.stdout.on("data", (c) => { stdout += c; });
    child.on("error", () => finish(null));
    child.on("close", (code) => finish({ code, stdout }));
  });
}

// Probe a single harness and report whether it is installed. The probe is
// fresh on each call (no cache). An unknown harness id counts as not installed.
async function harnessInstalled(harnessId) {
  const entry = getHarness(harnessId);
  if (!entry) return false;
  const result = await probeHarness(entry,
    { sdk: HARNESS_SDK, env: process.env, log: slog });
  return result.installed;
}

// Catalog problems under a harnesses folder, plus the register errors.
function harnessPluginProblems() {
  const marker = path.sep + "harnesses" + path.sep;
  return [...CATALOG.problems.filter((p) => p.path.includes(marker)), ...harnessRegisterProblems];
}

// Base harness probe with the 30-second cache. The cache holds only the
// base probe; per-provider detail results are computed per request and
// never cached, so one provider's result cannot become another's.
const DISCOVERY_TIMEOUT = envMs("DUCK_DISCOVERY_TIMEOUT_MS", DISCOVERY_TIMEOUT_MS);

async function harnessProbe(refresh) {
  if (!refresh && harnessCache
    && Date.now() - Date.parse(harnessCache.atIso) < HARNESS_CACHE_MS) {
    return harnessCache;
  }
  const harnesses = await discoverHarnesses({ sdk: HARNESS_SDK, env: process.env, log: slog, timeoutMs: DISCOVERY_TIMEOUT });
  harnessCache = { atIso: new Date().toISOString(), harnesses };
  return harnessCache;
}

// Reject the request when it configures a harness that is not installed.
async function gateHarnesses(harnessIds, res) {
  for (const id of harnessIds) {
    if (!(await harnessInstalled(id))) {
      json(res, 400, { error: `harness '${id}' is not installed on this system` });
      return false;
    }
  }
  return true;
}

function enqueueRequest(line, request) {
  const result = enqueuePlannerRequest(line, request, saveLine);
  if (result.ok && !result.duplicate) pump(line);
  else if (!result.ok) console.error(`enqueue failed for line ${line.id}: ${result.reason}`);
  return result;
}

function enqueue(line, text) {
  return enqueueRequest(line, plannerRequest(text));
}

const WAKE_PREFIXES = ["IMPLEMENTOR REPORT", "VALIDATION REPORT", "VALIDATOR FAILURE",
  "VALIDATOR STOPPED", "WORKER FAILURE", "WORKER STOPPED", "PLAN APPROVED",
  "CHANGESET BLOCKED", "CHANGESET OVERSIZE WARNING", "REWORK LIMIT REACHED", "REWORK BLOCKED",
  "HANDOFF FAILED", "STAGE REPORT", "BATCH REPORT"];

function isWake(text) {
  return typeof text === "string" && WAKE_PREFIXES.some((p) => text.startsWith(p));
}


function entryText(entry) {
  return messageText(entry);
}

function stopPlannerRun(line, runId, timers = {}) {
  const run = line.activePlannerRun;
  if (!run || run.runId !== runId || !line.child || line.status !== "running") {
    return { ok: false, reason: "stale-or-idle" };
  }
  if (run.intentionalStop) return { ok: false, reason: "already-stopping" };
  run.intentionalStop = true;
  const setTimer = timers.setTimeout || timerApi.setTimeout;
  const clearTimer = timers.clearTimeout || timerApi.clearTimeout;
  const signal = (name) => {
    let sent = false;
    try { sent = line.child === run.child && run.child.kill(name) === true; } catch (error) {
      broadcast(line, "error", { message: `Planner termination signal ${name} failed: ${error.message}` });
    }
    if (!sent) broadcast(line, "error", { message: `Planner termination signal ${name} was not accepted; the planner has not terminated.` });
  };
  signal("SIGTERM");
  run.stopTimer = setTimer(() => {
    if (line.activePlannerRun === run && line.child === run.child && line.status === "running") {
      signal("SIGKILL");
      run.errorTimer = setTimer(() => {
        if (line.activePlannerRun === run && line.child === run.child && line.status === "running") {
          broadcast(line, "error", { message: "Planner did not terminate after SIGTERM and SIGKILL. Stop it manually and retry." });
        }
      }, 2000);
    }
  }, 2000);
  run.clearTimers = () => { clearTimer(run.stopTimer); clearTimer(run.errorTimer); };
  return { ok: true, runId };
}

function pump(line) {
  if (lifecycleTestHooks && lifecycleTestHooks.pump) lifecycleTestHooks.pump(line);
  if (line.deleted || (line.status === "running"
    && (line.activePlannerRun || line.activePlannerRequest)) || line.compacting
    || line.queue.length === 0) return;
  if (!line.context) line.context = newContextStats();
  // A session belongs to the harness that created it. After a pipeline
  // edit switched the planner harness, compact on the old harness first;
  // the next run then starts a fresh session on the new one.
  if (line.sessionId && line.sessionCfg
    && line.sessionCfg.harness !== plannerSettings(line).harness
    && compactPlanner(line, "harness-switch", line.sessionCfg)) return;
  // A large session is compacted before the next request; compactPlanner
  // calls pump again when it is done.
  if (line.sessionId && shouldAutoCompact(line.context, maxContextFor(line, line))
    && compactPlanner(line, "auto")) return;
  let request = restorePlannerRequest(line.queue.shift());
  if (!request) return pump(line);
  if (!request.fromUser && !request.recorded) {
    recordRequestEntry(line, request, { append: appendTranscript, broadcast });
  }
  request = recordedPlannerRequest(request);
  const { text } = request;
  line.activePlannerRequest = request;
  // The first run after a compaction starts a fresh session: it needs the
  // planner brief (router API, rules) again, plus the handoff summary.
  const reseed = !line.sessionId && !!line.handoff;
  const cfg = plannerSettings(line);
  // A harness with a trusted system channel gets the role part there on every
  // run (the CLI keeps no system prompt in a resumed session). A line without
  // a stored role part (legacy) keeps the full brief in the user turn.
  const viaChannel = usesSystemChannel(cfg.harness, line.rolePrompt);
  let turnText = text;
  if (reseed) {
    const reseedTask = `${handoffBlock(line.handoff)}\n\n${text}`;
    try {
      const parts = viaChannel ? plannerPartsFor(line, reseedTask) : null;
      turnText = parts ? parts.task : plannerPromptFor(line, reseedTask);
    } catch (e) {
      slog("error", "planner.prompt.failed", { lineId: line.id, error: e.message });
      // No brief can be built (a line without a graph): send the handoff and the request only.
      turnText = reseedTask;
    }
  } else if (viaChannel && line.initialBrief && text === line.initialBrief.full) {
    // The first prompt: only its task part goes in the user turn.
    turnText = line.initialBrief.task;
  }
  const prompt = wrapPlannerTurn(turnText, { lineId: line.id, approved: line.planApproved,
    workdir: line.workdir, capabilities: pipelineCapabilities(line.graph) });
  line.lastRun = text;
  const t0 = Date.now();
  let plan, handle, closePlanner, prevSessionCfg = line.sessionCfg;
  const runOutput = new InvocationCapture();
try {
  transitionPlannerStatus(line, "running", null, { broadcastState: false });
  line.activity = newRunActivity();
  saveLine(line);
  slog("info", "planner.run.start", { lineId: line.id, resume: !!line.sessionId, reseed,
    chars: text.length, prompt: preview(text, 400) });

  line.plannerHarness = cfg.harness;
  prevSessionCfg = line.sessionCfg;
  line.sessionCfg = { harness: cfg.harness, model: cfg.model, effort: cfg.effort,
    timeLimit: cfg.timeLimit };
  plan = planHarnessRun(cfg, { phase: "planner", prompt, workdir: line.workdir,
    sessionId: line.sessionId, autoApprove: AUTO_APPROVE,
    ...systemPromptOptions(cfg.harness, line.rolePrompt, SYSTEM_PROMPT_DIR) });
  // The runner enforces the time limit (timers are read now, so tests can
  // swap the clock). A synchronous throw lands in the catch below.
  handle = startRun({ entry: plan.entry,
    ctx: buildCtx({ entry: plan.entry, env: process.env, log: slog, sdk: HARNESS_SDK }),
    request: plan.request, timers: timerApi,
    hooks: {
      // Runs inside the process close event when the run has a child.
      onDone: (runResult) => closePlanner(runResult),
      // The first session id ends the fresh-session seeding.
      onSession: (id) => {
        if (line.sessionId) return;
        line.sessionId = id;
        // The fresh session has received the handoff summary.
        line.handoff = null;
        line.initialBrief = null;
      },
      onEntry: (entry) => {
        if (typeof entry.at !== "number") entry.at = Date.now();
        runOutput.add(entry);
        if (isPromptEcho(entry)) return;
        recordRunActivity(line, entry);
        appendTranscript(line.transcript, entry);
        slog("debug", "planner.entry", { lineId: line.id, type: entry.type,
          role: entry.role || null, chars: entry.text.length, text: preview(entryText(entry), 200) });
        broadcast(line, "entry", entry);
      },
    } });
  } catch (error) {
    // The run never started: no child exists. Keep the request, show the
    // failure, and do not pump (a retry loop). The next prompt or settings
    // save calls pump.
    const message = error && error.message ? error.message : String(error);
    slog("error", "planner.spawn.failed", { lineId: line.id, error: preview(message, 500) });
    line.sessionCfg = prevSessionCfg;
    if (line.activePlannerRequest) line.queue.unshift(line.activePlannerRequest);
    line.activePlannerRequest = null;
    line.activePlannerRun = null;
    line.child = null;
    line.runId = null;
    transitionPlannerStatus(line, "failed", `Planner run could not start. ${message}`);
    broadcast(line, "error", { message: `Planner run could not start. ${message}` });
    saveLine(line);
    return;
  }
  const runId = crypto.randomUUID();
  // The raw child (when the run has one) is the stop target and the
  // stale-run key; a plugin run without a child uses the handle.
  const runChild = handle.child || handle;
  const run = { runId, child: runChild, intentionalStop: false, stopTimer: null, errorTimer: null };
  line.activePlannerRun = run;
  line.runId = runId;
  line.child = runChild;
  broadcast(line, "state", dashboardStateForLine(line));
  broadcast(line, "status", { status: line.status });

  closePlanner = (runResult) => {
    if (line.activePlannerRun !== run || line.child !== runChild) return;
    if (run.clearTimers) run.clearTimers();
    line.child = null;
    line.activePlannerRun = null;
    line.runId = null;
    if (line.deleted) return;
    let caught = null;
  try {
    const intentionalStop = run.intentionalStop;
    const result = runResult.outcome;
    const failure = result !== "ok"
      ? describeFailure({ cmd: runResult.command, code: runResult.exitCode,
        signal: runResult.signal, outcome: result, spawnError: runResult.spawnError,
        streamError: runResult.errorText, stderr: runResult.stderr })
      : null;
    slog("info", "planner.run.end", { lineId: line.id, code: runResult.exitCode, result,
      ms: Date.now() - t0,
      error: failure ? preview(failure, 500) : undefined });
    if (line.sessionId) {
      recordTurn(line.context, { promptChars: prompt.length,
        outputChars: runOutput.text().length,
        tokens: runResult.contextTokens });
      broadcastContext(line, "planner", line);
    }
    cleanupStage(line, "planner");
    saveLine(line);
    if (result !== "ok" && !intentionalStop) {
      transitionPlannerStatus(line, "failed", failure, { broadcastState: false });
      broadcast(line, "error", { message: `Planner run failed. ${failure}` });
      if (isWake(line.lastRun)) {
        line.wakeRetries = line.wakeRetries || {};
        const attempts = (line.wakeRetries[line.lastRun] || 0);
        if (attempts < 2) {
          line.wakeRetries[line.lastRun] = attempts + 1;
          retryPlannerRequest(line.queue,
            line.activePlannerRequest || plannerRequest(line.lastRun));
          line.activePlannerRequest = null;
          saveLine(line);
          slog("warn", "wake.retry", { lineId: line.id, attempt: attempts + 1,
            wake: preview(line.lastRun, 200) });
        } else {
          slog("error", "wake.dropped", { lineId: line.id, wake: preview(line.lastRun, 200) });
          broadcast(line, "error", {
            message: "dropped a wake message after repeated planner failures: "
              + line.lastRun.slice(0, 120) });
        }
      }
    }
    line.lastRun = null;
    line.activePlannerRequest = null;
    if (intentionalStop) {
      transitionPlannerStatus(line, "idle", null, { broadcastState: false });
    } else if (result === "ok") {
      transitionPlannerStatus(line, !line.planApproved && line.queue.length === 0 ? "attention" : "idle",
        null, { broadcastState: false });
    }
    } catch (error) {
      caught = error;
      slog("error", "planner.close.failed", { lineId: line.id, error: preview(String(error && error.message || error), 500) });
    } finally {
      // No path may leave the status "running" without a child process.
      if (line.status === "running") {
        const detail = caught ? `Planner close handling failed. ${caught.message || caught}` : "Planner run ended without a status.";
        line.lastRun = null;
        line.activePlannerRequest = null;
        transitionPlannerStatus(line, "failed", detail, { broadcastState: false });
        broadcast(line, "error", { message: detail });
      }
      try { saveLine(line); } catch {}
      broadcast(line, "state", dashboardStateForLine(line));
      broadcast(line, "status", { status: line.status });
      pump(line);
    }
  };
}

function runningCount(line) {
  // A wait worker and a fragment run have no process: they do not count against the worker cap.
  return [...line.workers.values()]
    .filter((w) => w.status === "running" && w.runner !== "wait" && w.runner !== "fragment").length;
}

function spawnWorker(line, worker, prompt, resume) {
  if (worker.runner === "fragment") {
    // A fragment run has no process: its runtime completes it.
    slog("warn", "fragment.run.spawn.refused", { lineId: line.id, workerId: worker.id });
    return;
  }
  if (worker.runner === "script") {
    return spawnScriptWorker(line, worker, { saveLine, broadcast, workerClosed, appendTranscript,
      resolveNodeSettings, slog, lineDir: (l) => l.workdir });
  }
  const invocationId = crypto.randomUUID();
  const runId = worker.runGeneration || 1;
  worker.runGeneration = runId;
  worker.activeInvocationId = invocationId;
  saveLine(line);
  let phase, cfg, effective, plan, handle, closeWorker;
  const workerRunOutput = new InvocationCapture();
  worker.activity = newRunActivity();
try {
  phase = phaseForWorker(worker.role, worker.kind);
  cfg = workerSettings(line, worker);
  effective = resolveWorkerOverrides(cfg, worker, phase);
  worker.lastError = null;
  worker.harness = effective.harness;
  worker.model = effective.model;
  worker.effort = effective.effort;
  if (!worker.context) worker.context = newContextStats();
  // A continuation after a compaction starts a fresh session: it gets the
  // original brief and the handoff summary before the new instructions.
  // A harness with a trusted system channel gets the role part of the brief
  // there on every run (a resumed CLI session keeps no system prompt), and
  // only the task part stays in the user turn. A worker without a stored role
  // part (legacy) or a harness without a channel (vibe) uses the full brief.
  const brief = briefForHarness(effective.harness, worker);
  if (resume && !worker.sessionId && worker.handoff && worker.prompt) {
    prompt = workerReseedPrompt(brief, worker.handoff, prompt);
  } else if (!resume && prompt === worker.prompt) {
    prompt = brief;
  }
  plan = planHarnessRun({ ...cfg, ...effective }, {
    phase, prompt, workdir: worker.worktreePath,
    sessionId: resume && worker.sessionId ? worker.sessionId : null,
    autoApprove: AUTO_APPROVE,
    ...systemPromptOptions(effective.harness, worker.rolePrompt, SYSTEM_PROMPT_DIR),
  });
  slog("info", "worker.run.start", { lineId: line.id, workerId: worker.id,
    name: worker.name, role: worker.role, phase, harness: worker.harness,
    model: worker.model, resume: !!(resume && worker.sessionId),
    chars: prompt.length });
  // The runner enforces the time limit with the global timers. A synchronous
  // throw lands in the catch below.
  handle = startRun({ entry: plan.entry,
    ctx: buildCtx({ entry: plan.entry, env: process.env, log: slog, sdk: HARNESS_SDK }),
    request: plan.request,
    hooks: {
      // Runs inside the process close event when the run has a child.
      onDone: (result) => closeWorker(result),
      // The first session id ends the fresh-session seeding.
      onSession: (id) => {
        if (worker.sessionId) return;
        worker.sessionId = id;
        worker.handoff = null;
        // A fragment planner runs for a long time: a restart must find its session to resume it.
        if (worker.role === "coordinator") saveLine(line);
      },
      onEntry: (entry) => {
        if (typeof entry.at !== "number") entry.at = Date.now();
        if (!entry.sessionId && worker.sessionId) entry.sessionId = worker.sessionId;
        workerRunOutput.add(entry);
        recordRunActivity(worker, entry);
        appendTranscript(worker.transcript, entry);
        slog("debug", "worker.entry", { lineId: line.id, workerId: worker.id,
          type: entry.type, role: entry.role || null, chars: entry.text.length,
          text: preview(entryText(entry), 200) });
        broadcast(line, "worker_entry", { workerId: worker.id, entry });
      },
    } });
  } catch (error) {
    // The run never started. Report it as a failed worker run.
    const message = error && error.message ? error.message : String(error);
    slog("error", "worker.spawn.failed", { lineId: line.id, workerId: worker.id, error: preview(message, 500) });
    worker.child = null;
    worker.lastError = `The worker run could not start. ${message}`;
    workerClosed(line, worker, null, null, new InvocationCapture(), { invocationId, runId, outcome: "fail" });
    return;
  }
  // The raw child (when the run has one) is the stop target; a plugin run
  // without a child uses the handle.
  const runChild = handle.child || handle;
  worker.child = runChild;

  closeWorker = (result) => {
    if (worker.sessionId && worker.role === "implementor") {
      recordTurn(worker.context, { promptChars: prompt.length,
        outputChars: workerRunOutput.text().length,
        tokens: result.contextTokens });
      broadcastContext(line, worker.id, worker);
    }
    // A stop request is not a failure: it needs no error detail.
    worker.lastError = result.outcome !== "ok" && !worker.stopRequested
      ? describeFailure({ cmd: result.command, code: result.exitCode,
        signal: result.signal, outcome: result.outcome, spawnError: result.spawnError,
        streamError: result.errorText, stderr: result.stderr })
      : null;
    workerClosed(line, worker, result.exitCode, result.signal, workerRunOutput,
      { invocationId, runId, outcome: result.outcome });
  };
}

// At the end of a planner turn: the queued texts go to the planner as one message, while its fragment runs.
function flushPlannerWakes(line, planner) {
  const queued = Array.isArray(planner.pendingWakes) ? planner.pendingWakes : [];
  if (!queued.length || !fragmentOfPlanner(line, planner)) return;
  const sent = deliverToInstance(line, planner, queued.join("\n\n"));
  if (!sent.ok) {
    slog("warn", "fragment.planner.wake_not_delivered", { lineId: line.id, workerId: planner.id, reason: sent.error });
    return;
  }
  planner.pendingWakes = [];
  saveLine(line);
}

const isFragmentPlanner = (worker) => worker.role === "coordinator" && !!worker.fragmentRun;

function workerClosed(line, worker, code, signal, workerRunOutput = new InvocationCapture(), invocation = {}) {
  worker.child = null;
  const outcome = invocation.outcome || (code === 0 ? "ok" : "fail");
  const report = workerRunOutput.text();
  const statusEvent = applyCompletion(worker, outcome, worker.stopRequested, report);
  if (worker.kind === "integration") {
    const verdict = report.match(/^\s*(?:[-*]\s*)?(?:\*\*)?VERDICT(?:\*\*)?\s*:\s*(PASS|FAIL)\s*$/im);
    const pass = worker.status === "completed" && verdict?.[1].toUpperCase() === "PASS";
    const headOf = (dir) => {
      const revision = spawnSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8", timeout: 3000 });
      return revision.status === 0 && /^[a-f0-9]{40}$/i.test(revision.stdout.trim()) ? revision.stdout.trim() : null;
    };
    const manifest = worker.integration && Array.isArray(worker.integration.repos) ? worker.integration.repos : null;
    if (manifest) {
      for (const r of manifest) r.validatedCommit = pass ? headOf(r.worktreePath) : null;
      // One repository: keep the single validated commit for consumers of one source.
      worker.validatedCommit = pass && manifest.length === 1 ? manifest[0].validatedCommit : null;
    } else worker.validatedCommit = pass ? headOf(worker.worktreePath) : null;
  }
  if (invocation.invocationId) worker.lastCompletedInvocationId = invocation.invocationId;
  worker.activeInvocationId = null;
  const timedOut = outcome === "timeout" && !worker.stopRequested;
  cleanupStage(line, worker.id);
  if (uiSlots.held.has(worker.id) || uiSlots.waiters.some((w) => w.workerId === worker.id)) {
    releaseUiSlot(worker.id);
  }
  if (line.deleted) return;
  saveLine(line);
  broadcast(line, "worker_status", { ...statusEvent, error: worker.lastError || null,
    worker: { id: worker.id, role: worker.role, persona: worker.persona,
      repo: worker.repo, branch: worker.branch, ...chainViewFields(line, worker),
      ...scopeSummary(worker, line.workers) } });
  const sid = worker.sessionId || "unknown";
  slog("info", "worker.closed", { lineId: line.id, workerId: worker.id, name: worker.name,
    role: worker.role, status: worker.status, verdict: worker.verdict || undefined,
    reportChars: report.length,
    report: preview(report, 300),
    error: worker.lastError ? preview(worker.lastError, 500) : undefined });
  // A member of a fragment that ended without a result fails its fragment.
  if (worker.fragmentRun) fragmentRuntime.memberEnded(line, worker);
  if (isFragmentPlanner(worker)) {
    // A fragment planner has no report to route: its failure ended the fragment in memberEnded, and its
    // verdict comes with the "conclude" call. Nobody else hears about the end of a turn.
    waitRuntime.checkAll(line);
    chain.drainPendingHandoffs(line);
    fragmentRuntime.drainPending(line);
    flushPlannerWakes(line, worker);
    return;
  }
  // The failure detail for the planner wake prompts; empty when the run
  // left none (completed or stopped runs).
  // Planner wakes about this worker go to its starter: a fragment run or instance, else the line planner.
  const wake = (text) => (worker.startedBy
    ? tellStarter(line, worker, text, { wake: true }) : enqueue(line, text));
  const failureWake = (text) => failureWakeOf(line, worker, text);
  const failureNote = worker.lastError ? `\n\nFAILURE DETAIL:\n${worker.lastError}` : "";
  if (line.graph && kindOfNode(line.graph, worker.node)) {
    // Reports as interactions: every complete-triggered interaction on an
    // edge that leaves the node delivers its rendered text (task C6).
    let overLimit = false;
    if (worker.status === "completed" && worker.role !== "validator") {
      // A safety-blocked or uncountable implementor result never reaches the
      // planner as a report: it gets a CHANGESET BLOCKED wake instead. An
      // oversized but valid result enters review with an oversize warning.
      const cs = collectChangeset(worker.worktreePath, worker.baseCommit);
      worker.changeset = cs;
      saveLine(line);
      if (worker.role === "implementor" && !cs.ok) {
        overLimit = true;
        slog("warn", "changeset.blocked", { lineId: line.id, workerId: worker.id,
          reason: cs.reason, total: cs.total, limit: cs.limit });
        wake(changesetWakeMessage(cs, worker));
      } else if (worker.role === "implementor" && cs.oversized) {
        slog("warn", "changeset.oversize", { lineId: line.id, workerId: worker.id,
          total: cs.total, limit: cs.limit });
        wake(changesetOversizeMessage(cs, worker));
      }
    }
    if (!overLimit) chain.routeCompleted(line, worker, { timedOut });
  } else if (worker.role === "validator" && worker.kind === "integration") {
    if (worker.status === "completed") {
      wake(buildUnroutedNotification(worker, null, report));
    } else if (timedOut) {
      failureWake(`INTEGRATION TIMEOUT - integration validator '${worker.name}' hit the run time limit. The merged work is on branch ${worker.branch}. Decide how to proceed.` + runOutputNote(report, "integration run output") + failureNote);
    } else {
      failureWake(`INTEGRATION STOPPED/FAILED - integration validator '${worker.name}' did not complete. Its worktree may be partially merged. Decide how to proceed.` + runOutputNote(report, "integration run output") + failureNote);
    }
  } else if (worker.role === "validator") {
    const impl = line.workers.get(worker.validates);
    const implName = impl ? impl.name : "unknown";
    const implId = worker.validates || "unknown";
    const implSession = impl ? (impl.sessionId || "unknown") : "unknown";
    if (worker.status === "completed") {
      wake(buildUnroutedNotification(worker, impl, report));
    } else if (timedOut) {
      failureWake(`VALIDATOR TIMEOUT - the validator hit the run time limit and was interrupted. Validators are fresh sessions each time: the implementor work is unchanged, decide how to proceed (usually nothing - validation repeats after the next implementor completion).` + runOutputNote(report, "validation run output") + failureNote);
    } else if (worker.status === "failed") {
      failureWake(`VALIDATOR FAILURE - validator '${worker.name}' (checking implementor '${implName}', workerId ${implId}) failed (see FAILURE DETAIL). Decide how to proceed.` + runOutputNote(report, "validation run output") + failureNote);
    } else {
      failureWake(`VALIDATOR STOPPED - validator '${worker.name}' (checking implementor '${implName}', workerId ${implId}) was stopped. Decide how to proceed.` + runOutputNote(report, "validation run output") + failureNote);
    }
  } else if (worker.status === "completed") {
    // Recalculate the change set after every successful implementor run.
    // A safety-blocked or uncountable result never reaches the validation
    // handoff: the planner gets a CHANGESET BLOCKED wake instead, and the
    // session and worktree stay intact for the feedback interaction. An
    // oversized but valid result enters review with an oversize warning.
    const cs = collectChangeset(worker.worktreePath, worker.baseCommit);
    worker.changeset = cs;
    saveLine(line);
    if (worker.role === "implementor" && !cs.ok) {
      slog("warn", "changeset.blocked", { lineId: line.id, workerId: worker.id,
        reason: cs.reason, total: cs.total, limit: cs.limit });
      wake(changesetWakeMessage(cs, worker));
    } else if (worker.role === "implementor" && cs.oversized) {
      slog("warn", "changeset.oversize", { lineId: line.id, workerId: worker.id,
        total: cs.total, limit: cs.limit });
      // The warning accompanies the report: the planner keeps the full
      // implementor report and its rationale, not the warning alone.
      wake(changesetOversizeMessage(cs, worker));
      wake(buildUnroutedNotification(worker, null, report));
    } else {
      wake(buildUnroutedNotification(worker, null, report));
    }
  } else if (timedOut) {
    failureWake(`WORKER TIMEOUT - worker hit the run time limit and was interrupted. Its session and its work are intact. Continue the ORIGINAL session with the feedback interaction: POST /api/protocol/lines/${line.id}/interactions/feedback with {"instance":"${worker.id}","instructions":"Finish the work from where the run was interrupted. Then report."}. After it completes, the validation loop runs as usual.` + runOutputNote(report, "implementor run output") + failureNote);
  } else if (worker.status === "failed") {
    failureWake(`WORKER FAILURE - '${worker.name}' (workerId ${worker.id}, session ${sid}): ${worker.harness || "vibe"} failed (see FAILURE DETAIL). Decide whether to restart it with a corrected prompt (new name, e.g. ${worker.name}-2) or to proceed without it.` + runOutputNote(report, "implementor run output") + failureNote);
  } else {
    failureWake(`WORKER STOPPED - '${worker.name}' (workerId ${worker.id}, session ${sid}) was stopped (user request or timeout). Decide whether to restart it with an updated prompt (new name) or to proceed.` + runOutputNote(report, "implementor run output") + failureNote);
  }
  // A completed member whose result reached no one fails its fragment.
  if (worker.fragmentRun) fragmentRuntime.memberSettled(line, worker);
  waitRuntime.checkAll(line);
  chain.drainPendingHandoffs(line);
  fragmentRuntime.drainPending(line);
}

// The delivery of fragment runs (fragment-runtime.js receive). T5c sets it. Null: the line planner gets the text.
let fragmentDelivery = null;
const setFragmentDelivery = (fn) => { fragmentDelivery = fn; };

// A failure, stop or timeout text of a worker. A member of a fragment run is handled by memberEnded: the line
// planner never hears about it. A member of a fragment planner reaches the planner through its starter.
function failureWakeOf(line, worker, text) {
  if (!worker.startedBy) return enqueue(line, text);
  if (starterOf(line, worker).kind === "run") {
    slog("info", "fragment.member.failure_wake_skipped", { lineId: line.id, workerId: worker.id,
      message: `the failure of member ${worker.name} goes to its fragment run, not to the line planner` });
    return undefined;
  }
  return tellStarter(line, worker, text, { wake: true });
}

// Sends `text` about `worker` to its starter. meta: { outcome, final, wake }. A wake is a planner
// wake text (enqueue); a report is an interaction report request.
function tellStarter(line, worker, text, meta = {}) {
  const toPlanner = () => (meta.wake ? enqueue(line, text)
    : enqueueRequest(line, interactionReportRequest(text)));
  const starter = starterOf(line, worker);
  if (starter.kind === "instance") {
    const planner = starter.instance;
    const sent = deliverToInstance(line, planner, text);
    // A planner that runs cannot take the text now: it waits in the queue until the turn ends.
    if (!sent.ok && fragmentOfPlanner(line, planner)) {
      planner.pendingWakes = [...(planner.pendingWakes || []), text];
      saveLine(line);
      slog("info", "fragment.planner.wake_queued", { lineId: line.id, workerId: planner.id,
        queued: planner.pendingWakes.length, reason: sent.error });
    }
    return sent;
  }
  if (starter.kind === "run") {
    if (typeof fragmentDelivery !== "function") {
      slog("warn", "starter.no_fragment_delivery", { lineId: line.id, workerId: worker.id, runId: starter.run.id });
      return toPlanner();
    }
    // A delivery that returns false did not take the message: the line planner gets it.
    const taken = fragmentDelivery(line, starter.run, { from: worker, text, outcome: meta.outcome, final: meta.final });
    if (taken !== false) return taken;
    slog("warn", "starter.fragment_delivery_refused", { lineId: line.id, workerId: worker.id, runId: starter.run.id,
      message: `line ${line.id}: run worker ${starter.run.id} did not take the message of worker ${worker.id}; the line planner gets it` });
    return toPlanner();
  }
  if (starter.orphan) {
    slog("warn", "starter.orphan", { lineId: line.id, workerId: worker.id, startedBy: worker.startedBy });
  }
  return toPlanner();
}

// The runtime of the wait node (wait-runtime.js) and of handoff, rework and stages (chain-runtime.js).
const waitRuntime = createWaitRuntime({ saveLine, slog, broadcast, runningCount, workerCap: WORKER_CAP,
  resolveNodeSettings, createIntegration,
  tell: (line, text, worker, meta) => tellStarter(line, worker, text, meta) });
const chain = createChainRuntime({ saveLine, slog, runningCount, workerCap: WORKER_CAP, afterGate,
  createSourceChecker, sourceIdentity, reportForValidation, deliverToInstance, enqueueRequest,
  interactionReportRequest, wait: waitRuntime, broadcast, tellStarter });

// Stops a worker: the wait worker, the process or the compaction. Returns false when nothing runs.
function stopWorker(line, worker) {
  if (worker.runner === "wait") waitRuntime.stop(line, worker);
  else if (worker.child) {
    worker.stopRequested = true;
    worker.child.kill("SIGTERM");
  } else if (worker.compactChild) {
    worker.stopRequested = true;
    worker.compactChild.kill("SIGTERM");
  } else return false;
  return true;
}

// Completes a fragment run on the normal path of a checker: the report text is the run text, so the port
// filter and the report, rework, handoff and arrive routing apply.
function completeRun(line, run) {
  workerClosed(line, run, 0, null, { text: () => run.lastRunText }, { outcome: "ok" });
}

const gitHead = (dir) => {
  const out = spawnSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8", timeout: 10000 });
  return !out.error && out.status === 0 && out.stdout.trim() ? out.stdout.trim() : null;
};

// A fragment member that has its own worktree: the runtime gives the task as "task" and the other inputs
// as plain fields. createOwnWorktree takes "prompt" and "extra".
function createFragmentMember(line, nodeId, fields) {
  const { task, repo, base, name, trackerTicket, ...others } = fields;
  return createOwnWorktree(line, nodeId, { name, prompt: task, repo, base, trackerTicket, extra: others,
    persona: line.graph.nodes[nodeId].type.startsWith("frontend") ? "frontend" : "backend",
    // The checkers after the member need the criteria: the task of the member is the default.
    chainFields: pickChainFields(line.graph, nodeId, { criteria: task, ...others }) });
}

const SOURCE_REPORT_TAIL = 4000;

// The first part of the prompt of a fragment planner: where the change set comes from.
const FRAGMENT_PLANNER_PREAMBLE = "FRAGMENT PLANNER. You coordinate one repository fragment. No plan approval applies to you: "
  + "start the work now. Write plan.md in your folder only as notes. Use only the calls in the section Calls. "
  + "End the fragment with the call conclude when all work is complete.";

function fragmentSourceContext(run, fragment, source) {
  const files = source.changeset && Array.isArray(source.changeset.files) ? source.changeset.files : [];
  const out = [`FRAGMENT: '${fragment.name}' in ${fragment.file}, scope ${fragment.scopePath || "whole repo"}.`,
    `SOURCE: '${source.name}' (instance ${source.id}), repository ${source.repo}, branch ${source.branch}, `
      + `head ${run.sourceHead}.`,
    "CHANGED FILES:", ...(files.length ? files.map((f) => (typeof f === "string" ? f : f.path)) : ["(none)"])];
  const report = String(source.lastRunText || "").slice(-SOURCE_REPORT_TAIL);
  if (report) out.push("", "SOURCE REPORT:", report);
  return out.join("\n");
}

// Starts the planner of a fragment in its own folder. The folder is a new git repository: the planner
// coordinates and does not change the code of the repository. Returns { ok, worker } or { ok: false, error }.
function startFragmentPlanner(line, run, fragment, nodeId) {
  const source = line.workers.get(run.validates);
  if (!source) return { ok: false, error: "the source of the fragment run does not exist" };
  const fragmentNode = line.graph.nodes[nodeId].fragment.node;
  const folder = path.join(line.workdir, "fragments", run.id, sanitizeName(fragmentNode));
  try {
    fs.mkdirSync(folder, { recursive: true });
  } catch (error) {
    return { ok: false, error: `the folder of the fragment planner cannot be made: ${error.message}` };
  }
  const init = spawnSync("git", ["init", "-q", folder], { encoding: "utf8", timeout: 10000 });
  if (init.error || init.status !== 0) {
    return { ok: false, error: `git init failed in the folder of the fragment planner: `
      + `${init.error ? init.error.message : preview(String(init.stderr || ""), 200)}` };
  }
  const name = uniqueWorkerName(line, sanitizeName(`${run.validationSource.name}-${fragment.name}-${fragmentNode}`));
  const id = crypto.randomUUID();
  let prompt;
  let split;
  try {
    const task = [fragmentSourceContext(run, fragment, source), (line.graph.nodes[nodeId].inputs || {}).task]
      .filter(Boolean).join("\n\n");
    const routerValues = fragmentPlannerRouterValues({ line, nodeId, port: PORT, workerCap: WORKER_CAP,
      graph: line.graph, instanceId: id });
    prompt = `${FRAGMENT_PLANNER_PREAMBLE}\n\n${buildPrompt(line.graph, nodeId, routerValues, { task })}`;
    // The role part is the first part of the prompt: the preamble goes in front of it.
    const parts = buildPromptParts(line.graph, nodeId, routerValues, { task });
    split = { ...parts, role: [FRAGMENT_PLANNER_PREAMBLE, parts.role].filter(Boolean).join("\n\n") };
  } catch (error) {
    return { ok: false, error: `the prompt of the fragment planner failed: ${error.message}` };
  }
  const worker = { id, lineId: line.id, name, node: nodeId, role: "coordinator", kind: "standard",
    persona: source.persona || "backend", repo: source.repo, prompt, ...splitFields(split), sessionId: null,
    worktreePath: folder, branch: null, status: "running", stopRequested: false, runGeneration: 1,
    child: null, transcript: [],
    // The member fields are set here too: a failure while the planner starts must still find them.
    fragmentRun: run.id, fragmentScope: fragment.scope, fragmentEntry: nodeId, fragmentNode, startedBy: run.id };
  line.workers.set(id, worker);
  saveLine(line);
  slog("info", "fragment.planner.spawned", { lineId: line.id, workerId: id, runId: run.id, fragment: fragment.name });
  broadcast(line, "worker_spawned", { worker: { id, name, status: worker.status, role: worker.role, node: nodeId,
    kind: worker.kind, ...scopeSummary(worker, line.workers) } });
  spawnWorker(line, worker, worker.prompt, false);
  return { ok: true, worker };
}

// After a router restart the planner gets one new turn in its session. A planner without a session
// and without a handoff cannot go on.
function resumeFragmentPlanner(line, run, fragment, stoppedMembers) {
  const planner = line.workers.get(fragment.planner);
  if (!planner.sessionId && !planner.handoff) {
    return { ok: false, error: "the router restarted before the fragment planner had a session" };
  }
  const list = stoppedMembers.length ? stoppedMembers.map((w) => `${w.name} (${w.id})`).join(", ") : "none";
  const queued = Array.isArray(planner.pendingWakes) ? planner.pendingWakes : [];
  const out = deliverToInstance(line, planner, ["ROUTER RESTARTED - the router restarted while this fragment ran. "
    + `These members stopped: ${list}. Continue them with feedback, start new members, or conclude.`, ...queued]
    .join("\n\n"));
  if (out && out.ok !== false) planner.pendingWakes = [];
  return out && out.ok === false ? { ok: false, error: `the fragment planner cannot go on: ${out.error}` } : { ok: true };
}

// The runtime of the repository fragment slot (fragment-runtime.js).
const fragmentRuntime = createFragmentRuntime({ saveLine, slog, broadcast, runningCount, workerCap: WORKER_CAP,
  gitHead, createOwnWorktree: createFragmentMember, createSourceChecker, createIntegration, stopWorker, completeRun,
  startFragmentPlanner, resumeFragmentPlanner });
setFragmentDelivery((line, run, result) => {
  // A starter that is no real run (no fragment state) cannot take the message.
  if (!run.fragments || typeof run.fragments !== "object") return false;
  fragmentRuntime.receive(line, run, result);
  return true;
});

// Deletes the folder of a fragment planner. Only a folder under <workdir>/fragments is deleted.
// A planner has no worktree of a repository: git worktree remove never runs for it.
function removeFragmentPlannerFolder(line, worker) {
  const base = path.resolve(line.workdir, "fragments") + path.sep;
  const folder = worker.worktreePath ? path.resolve(worker.worktreePath) : "";
  if (!folder.startsWith(base)) {
    return slog("warn", "worker.remove.folder_refused", { lineId: line.id, workerId: worker.id, folder });
  }
  try {
    fs.rmSync(folder, { recursive: true, force: true });
  } catch (error) {
    slog("warn", "worker.remove.folder", { lineId: line.id, workerId: worker.id, folder, error: error.message });
  }
}

function sendFailure(res, out) {
  const { ok, status, ...body } = out;
  return json(res, status, body);
}

// Creates an implementor with its own worktree and branch. Returns
// { ok: true, worker, response } or { ok: false, status, error, ...extra }.
// Deliver a message to an existing implementor-type instance: resume its
// session with the message as the next turn. Returns
// { ok: true, compacting } or { ok: false, status: 409, error }.
function deliverBlocker(line, worker) {
  if (worker.role === "validator") {
    return { ok: false, status: 409, error: "validators are fresh each run - spawn a new task instead" };
  }
  if (worker.child) return { ok: false, status: 409, error: "worker is currently running" };
  for (const w of line.workers.values()) {
    if (w.role === "validator" && w.validates === worker.id && w.status === "running") {
      return { ok: false, status: 409, error: "a validator is still checking this implementor" };
    }
  }
  if (worker.compacting) return { ok: false, status: 409, error: "worker is compacting its context" };
  if (!worker.sessionId && !worker.handoff) return { ok: false, status: 409, error: "worker has no session yet" };
  return null;
}

// Shared by the interaction endpoint and the deprecated alias routes.
function graphHasEdge(graph, from, to, interactionName) {
  return !!graph && (graph.edges || []).some((e) => e.from === from && e.to === to
    && (e.interactions || []).includes(interactionName));
}

// Renders the message of a deliver interaction.
function renderDeliverMessage(interaction, body, caller, targetId) {
  return renderTemplate(interaction.body, { ...body, from: { node: caller }, to: { node: targetId } });
}

// Performs a create-effect interaction on a node. `overrides` carries
// per-instance run settings (harness, model, effort) that the alias
// routes pass through. Returns { ok: true, worker, response } or
// { ok: false, status, error, ...extra }.
function startInstance(line, targetId, body, overrides = {}) {
  const graph = line.graph;
  const node = graph.nodes[targetId];
  const type = graph.types[node.type];
  // Fields the node declares itself (pipeline `fields`) reach the prompt templates.
  const extra = {};
  for (const key of Object.keys(node.fields || {})) if (body[key] !== undefined) extra[key] = body[key];
  if (type.workspace === "own-worktree") {
    let wname = body.name;
    if (!wname) {
      let n = 1;
      while ([...line.workers.values()].some((w) => w.name === `${targetId}-${n}`)) n++;
      wname = `${targetId}-${n}`;
    }
    return createOwnWorktree(line, targetId, { name: wname, prompt: body.task,
      persona: node.type.startsWith("frontend") ? "frontend" : "backend",
      repo: body.repo, base: body.base, trackerTicket: body.trackerTicket, extra,
      chainFields: pickChainFields(graph, targetId, body), ...overrides });
  }
  if (type.workspace === "source") {
    const impl = line.workers.get(body.source);
    if (!impl) return { ok: false, status: 404, error: `no such instance: '${body.source}'` };
    const source = sourceIdentity({ workerId: impl.id, invocationId: impl.lastCompletedInvocationId,
      runId: impl.runGeneration, report: impl.lastRunText });
    const gate = afterGate(line.workers.values(), graph, targetId, impl);
    if (!gate.ok) {
      return { ok: false, status: 409, code: "AFTER_NOT_PASSED", pending: gate.pending,
        error: `the nodes in 'after' have no PASS on the latest run of '${impl.name}'` };
    }
    return createSourceChecker(line, targetId, impl, { source, criteria: body.criteria,
      report: reportForValidation(null, impl.lastRunText), extra, afterChecks: gate.passed,
      memberFields: overrides.memberFields });
  }
  if (type.workspace === "integration") {
    return createIntegration(line, targetId, { instructions: body.instructions, extra });
  }
  if (type.runner === "wait" && type.workspace === "none") return waitRuntime.createWaitInstance(line, targetId, body);
  return { ok: false, status: 400, error: `the node '${targetId}' cannot be started: workspace '${type.workspace}'` };
}

// The running fragment of a fragment planner: { run, fragment }, or null when the worker is no planner of a
// fragment that still runs.
function fragmentOfPlanner(line, planner) {
  if (!isFragmentPlanner(planner)) return null;
  const run = line.workers.get(planner.fragmentRun);
  if (!run || run.runner !== "fragment" || run.status !== "running" || !run.fragments) return null;
  const fragment = Object.values(run.fragments).find((f) => f.planner === planner.id);
  return fragment && fragment.status === "running" ? { run, fragment } : null;
}

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const reply = (status, body) => ({ status, body });
const failureReply = ({ ok, status, ...rest }) => reply(status, rest);

// 403 NO_EDGE when no edge of the caller allows the call; else null. A fragment caller uses the edges of its scope.
function edgeRefusal(graph, caller, name, targetId, scope) {
  const edges = (graph.edges || []).filter((e) => e.from === caller && (scope === undefined || e.fragmentScope === scope));
  if (edges.some((e) => e.to === targetId && (e.interactions || []).includes(name))) return null;
  const allowed = [];
  for (const e of edges) {
    for (const i of e.interactions || []) {
      const def = graph.interactions[i];
      if (def && def.trigger === "request") allowed.push({ interaction: i, to: e.to });
    }
  }
  return reply(403, { error: `the node '${caller}' may not use '${name}' on node '${targetId}'`,
    code: "NO_EDGE", allowed });
}

// The call "conclude" of a fragment planner: the edge goes to the slot of the run. A member that still runs
// blocks it: the verdict would not cover its work.
function concludeCall(line, planner, name, body) {
  const { run, fragment } = fragmentOfPlanner(line, planner);
  const noEdge = edgeRefusal(line.graph, planner.node, name, run.node, planner.fragmentScope);
  if (noEdge) return noEdge;
  const checked = checkCall(line.graph, name, run.node, body);
  if (!checked.ok) {
    return reply(400, { error: `${name} of node '${run.node}' is incomplete: fill every listed field`,
      code: "INTERACTION_FIELDS", interaction: name, to: run.node, missing: checked.missing,
      invalid: checked.invalid, unexpected: checked.unexpected, expected: checked.expected });
  }
  const running = [...line.workers.values()].filter((w) => w.startedBy === planner.id && (w.status === "running" || w.child))
    .map((w) => ({ id: w.id, name: w.name, node: w.node }));
  if (running.length) return reply(409, { error: "members of the fragment still run", running });
  fragmentRuntime.concludeFragment(line, run, fragment.name, { verdict: body.verdict, summary: body.summary });
  return reply(200, { concluded: true, verdict: body.verdict });
}

// Runs one interaction call for the line planner (callerWorker null, callerNode = the start node) or for a
// fragment planner (its instance and its node). Returns { status, body }.
function runInteraction(line, { callerNode, callerWorker, name, rawBody }) {
  const graph = line.graph;
  const interaction = graph.interactions[name];
  const { to, ...body } = rawBody;
  const caller = callerNode;
  const fragmentRefusal = (id) => reply(400, { error: `node '${id}' is part of a repository fragment; use the slot node` });
  if (callerWorker) {
    // A fragment planner works inside its own fragment: the nodes and instances of the line are out of reach.
    const scope = callerWorker.fragmentScope;
    const instanceOutside = ["instance", "source"].some((key) => {
      const w = typeof body[key] === "string" ? line.workers.get(body[key]) : null;
      return w && (w.fragmentRun !== callerWorker.fragmentRun || w.fragmentScope !== scope);
    });
    const nodeOutside = typeof to === "string" && has(graph.nodes, to) && scopeOf(graph, to) !== scope;
    if (instanceOutside || nodeOutside) {
      return reply(403, { error: "the node or instance is outside the fragment of the caller" });
    }
    if (interaction.target === "starter") return concludeCall(line, callerWorker, name, body);
  } else {
    if (typeof to === "string" && has(graph.nodes, to) && graph.nodes[to].fragment) return fragmentRefusal(to);
    for (const key of ["instance", "source"]) {
      const w = typeof body[key] === "string" ? line.workers.get(body[key]) : null;
      if (w && typeof w.node === "string" && has(graph.nodes, w.node) && graph.nodes[w.node].fragment) {
        return fragmentRefusal(w.node);
      }
    }
  }
  let targetId;
  if (interaction.target === "chosen") {
    if (typeof body.instance !== "string" || body.instance.trim() === "") {
      return reply(400, { error: `${name} is incomplete: fill every listed field`,
        code: "INTERACTION_FIELDS", interaction: name, to: null,
        missing: [{ field: "instance", description: "The instance that receives the message.", requiredBy: "target: chosen" }],
        invalid: [], unexpected: Object.keys(body).filter((k) => k !== "instance"),
        expected: { instance: "instance, required" } });
    }
    const target = line.workers.get(body.instance);
    if (!target) return reply(404, { error: `no such instance: '${body.instance}'` });
    if (typeof target.node !== "string" || !has(graph.nodes, target.node)) {
      return reply(404, { error: `the instance '${body.instance}' belongs to no node of the pipeline` });
    }
    targetId = target.node;
  } else {
    if (typeof to !== "string" || !has(graph.nodes, to)) {
      return reply(404, { error: `no such node: ${JSON.stringify(to === undefined ? null : to)}` });
    }
    targetId = to;
  }
  const noEdge = edgeRefusal(graph, caller, name, targetId,
    callerWorker ? callerWorker.fragmentScope : undefined);
  if (noEdge) return noEdge;
  const fragmentOfCaller = callerWorker ? fragmentOfPlanner(line, callerWorker) : null;
  if (fragmentOfCaller && interaction.effect === "create") {
    // The fragment starts its work from the source of the run: its repository and its head are the defaults.
    const declared = requiredFields(graph, name, targetId);
    const source = line.workers.get(fragmentOfCaller.run.validates);
    if (declared.repo && body.repo === undefined && source) body.repo = source.repo;
    if (declared.base && body.base === undefined && fragmentOfCaller.run.sourceHead) {
      body.base = fragmentOfCaller.run.sourceHead;
    }
  }
  const checked = checkCall(graph, name, targetId, body);
  const lineProblems = checkLineValues({
    instance: (id) => {
      const w = findLineWorker(line.workers, id);
      return w ? { id: w.id, node: w.node, repo: w.repo, status: w.status === "running" || w.child ? "running" : w.status } : undefined;
    },
    hasRepo: (repoName) => !!resolveRepo(line, repoName),
    commitExists: (repoName, sha) => {
      const repo = resolveRepo(line, repoName);
      if (!repo) return false;
      return spawnSync("git", ["-C", repo.path, "cat-file", "-e", `${sha}^{commit}`]).status === 0;
    },
  }, requiredFields(graph, name, targetId), body);
  for (const p of lineProblems) {
    if (!checked.invalid.some((i) => i.field === p.field)) checked.invalid.push(p);
  }
  if (lineProblems.length) checked.ok = false;
  if (!checked.ok) {
    return reply(400, { error: `${name} of node '${targetId}' is incomplete: fill every listed field`,
      code: "INTERACTION_FIELDS", interaction: name, to: targetId,
      missing: checked.missing, invalid: checked.invalid, unexpected: checked.unexpected,
      expected: checked.expected });
  }
  if (!callerWorker && (interaction.effect === "create" || interaction.effect === "deliver") && !line.planApproved) {
    return reply(409, { error: "plan not approved" });
  }
  if (interaction.effect === "deliver") {
    const target = line.workers.get(body.instance);
    if (!target) return reply(404, { error: `no such instance: '${body.instance}'` });
    let message;
    try {
      message = renderDeliverMessage(interaction, body, caller, targetId);
    } catch (e) {
      return reply(500, { error: `the interaction '${name}' cannot be rendered: ${e.message}` });
    }
    const sent = deliverToInstance(line, target, message);
    if (!sent.ok) return reply(sent.status, { error: sent.error });
    if (name === "feedback") chain.clearChain(line, target);
    return reply(202, { queued: true, compacting: sent.compacting });
  }
  if (interaction.effect === "accept") {
    const target = line.workers.get(body.instance);
    if (!target) return reply(404, { error: `no such instance: '${body.instance}'` });
    if (target.status === "running" || target.child) {
      return reply(409, { error: "the instance is running - accept its run when it is idle" });
    }
    const runId = target.runGeneration || 0;
    if (!Array.isArray(target.acceptedRuns)) target.acceptedRuns = [];
    target.acceptedRuns.push({ runId, invocationId: target.lastCompletedInvocationId || null,
      by: "planner", reason: body.reason, at: new Date().toISOString() });
    saveLine(line);
    const unpassed = requiredChecksOf(line.graph, target).filter((nodeId) =>
      checkState(latestCheckRun([...line.workers.values()], nodeId, target)) !== "pass");
    const warnings = [];
    if (unpassed.length) {
      warnings.push(`required checks without a PASS on the latest run: ${unpassed.map((n) => `'${n}'`).join(", ")}; integration stays blocked`);
    }
    for (const gate of closedFragmentGates(line.workers.values(), line.graph, line.repoFragments, target)) {
      warnings.push(`fragment node '${gate.node}' has no PASS on the latest run (fragments: ${gate.names}); integration stays blocked`);
    }
    const warning = warnings.length ? warnings.join("; ") : undefined;
    return reply(200, { accepted: true, instance: target.id, runId, ...(warning ? { warning } : {}) });
  }
  if (interaction.effect !== "create") {
    return reply(501, { error: "not implemented", code: "NOT_IMPLEMENTED" });
  }
  const memberFields = fragmentOfCaller ? fragmentRuntime.memberFieldsFor(line, fragmentOfCaller.fragment,
    callerWorker, targetId) : undefined;
  const out = startInstance(line, targetId, body, memberFields ? { memberFields } : {});
  if (!out.ok) return failureReply(out);
  // The fields are set in the same tick as the start: no process can end before it.
  if (fragmentOfCaller && out.worker) {
    fragmentRuntime.adoptMember(line, fragmentOfCaller.run, fragmentOfCaller.fragment.name, out.worker, callerWorker.id);
  }
  return reply(201, { instance: out.response });
}

// Deprecated alias routes: the headers go on every response, and a
// pipeline that cannot serve the old call answers 409.
function markDeprecated(res, lineId) {
  res.setHeader("Deprecation", "true");
  res.setHeader("Link", `</api/protocol/lines/${lineId || ":id"}/interactions>; rel="successor-version"`);
}

function unsupportedAlias(res, route, name) {
  return json(res, 409, { error: `this pipeline does not support ${route}; use POST /api/protocol/lines/:id/interactions/${name}` });
}

function aliasSupportsStart(graph, nodeId) {
  return !!nodeId && !!graph && graphHasEdge(graph, graph.start, nodeId, "start");
}

function deliverToInstance(line, worker, message, { logText } = {}) {
  const blocked = deliverBlocker(line, worker);
  if (blocked) return blocked;
  const shown = typeof logText === "string" ? logText : message;
  worker.status = "running";
  worker.stopRequested = false;
  worker.runGeneration = (worker.runGeneration || 0) + 1;
  broadcast(line, "worker_status", { workerId: worker.id, status: "running" });
  waitRuntime.memberRunStarted(line, worker);
  saveLine(line);
  slog("info", "worker.continued", { lineId: line.id, workerId: worker.id,
    chars: shown.length, prompt: preview(shown, 400) });
  const run = () => spawnWorker(line, worker, message, true);
  // A session belongs to the harness that created it. When the pipeline
  // settings now name another harness, compact on the old harness first; the
  // run then starts a fresh session on the new one.
  const next = resolveWorkerOverrides(workerSettings(line, worker), worker,
    phaseForWorker(worker.role, worker.kind));
  if (worker.sessionId && worker.harness && worker.harness !== next.harness) {
    const afterSwitch = (error) => {
      if (line.deleted || !line.workers.has(worker.id)) return;
      if (error || worker.sessionId) {
        // The old session cannot be summarized: the run starts fresh.
        worker.sessionId = null;
        worker.handoff = "No summary is available: the previous session could not be summarized before the harness switch. Read the worktree and the git log to recover the current state.";
        worker.context = resetForFreshSession(worker.context || newContextStats());
        saveLine(line);
      }
      if (worker.stopRequested) {
        workerClosed(line, worker, null, "SIGTERM", new InvocationCapture(), { outcome: "fail" });
      } else run();
    };
    const owner = { harness: worker.harness, model: worker.model, effort: worker.effort };
    if (!compactWorker(line, worker, "harness-switch", afterSwitch, owner)) afterSwitch(new Error("no compaction possible"));
    return { ok: true, compacting: true };
  }
  const autoCompact = worker.sessionId
    && shouldAutoCompact(worker.context, maxContextFor(line, worker))
    && compactWorker(line, worker, "auto", () => {
      if (line.deleted || !line.workers.has(worker.id)) return;
      // Stopped during the compaction: finish as a stopped run.
      if (worker.stopRequested) {
        workerClosed(line, worker, null, "SIGTERM", new InvocationCapture(), { outcome: "fail" });
      } else run();
    });
  if (!autoCompact) run();
  return { ok: true, compacting: !!autoCompact };
}

function createOwnWorktree(line, nodeId, fields) {
  const fail = (status, error, extra) => ({ ok: false, status, error, ...extra });
  const persona = fields.persona;
  const repoName = fields.repo;
  const repo = resolveRepo(line, repoName);
  if (!repo) {
    return fail(404, `no such repo: '${repoName}'. Register it first with POST /api/protocol/lines/${line.id}/repos`);
  }
  for (const w of line.workers.values()) {
    if (w.name === fields.name) return fail(409, `worker '${fields.name}' already exists`);
  }
  const running = runningCount(line);
  if (running >= WORKER_CAP) {
    return fail(409, `cap reached: ${WORKER_CAP} workers/validators are running concurrently - wait for completions or stop workers`);
  }
  const sName = sanitizeName(fields.name);
  if (!sName) return fail(400, "worker name must contain [a-zA-Z0-9-]");
  const id = crypto.randomUUID();
  const branch = implementorBranchName(line.id, sName, fields.trackerTicket);
  const worktreePath = path.join(LINES_DIR, "worktrees", line.id, repo.name, sName);
  // Validate the base BEFORE any branch or worktree exists.
  let baseResolved = null;
  try {
    baseResolved = resolveSpawnBase(fields.base, { workers: line.workers.values(),
      repoName: repo.name,
      run: (args) => spawnSync("git", ["-C", repo.path, ...args], { encoding: "utf8" }) });
  } catch (e) {
    if (e instanceof BaseError) return fail(e.status, e.message);
    return fail(500, `base resolution failed: ${e.message}`);
  }
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  const wt = spawnSync("git", ["-C", repo.path, "worktree", "add", "-b", branch, worktreePath,
    ...(baseResolved ? [baseResolved.sha] : [])],
    { encoding: "utf8" });
  if (wt.error) return fail(500, `git is not available: ${wt.error.message}`);
  if (wt.status !== 0) return fail(500, "git worktree add failed", { stderr: wt.stderr });
  // The change-set baseline: the HEAD the worktree starts from. It
  // stays fixed for every continued run of this implementor.
  const baseHead = spawnSync("git", ["-C", worktreePath, "rev-parse", "HEAD"],
    { encoding: "utf8" });
  const baseCommit = baseHead.status === 0 ? baseHead.stdout.trim() : null;
  if (baseResolved && baseCommit !== baseResolved.sha) {
    spawnSync("git", ["-C", repo.path, "worktree", "remove", "--force", worktreePath]);
    spawnSync("git", ["-C", repo.path, "branch", "-D", branch]);
    return fail(500, "worktree HEAD does not match the resolved base", { expected: baseResolved.sha, actual: baseCommit });
  }
  const base = baseResolved ? fields.base : null;
  let workerPrompt;
  let split = null;
  try {
    const callerValues = { ...fields.extra, task: fields.prompt };
    if (fields.trackerTicket) callerValues.trackerTicket = fields.trackerTicket;
    const routerValues = workerRouterValues({ line, nodeId,
      workerId: id, workerName: fields.name, repo, baseCommit,
      baseNote: baseNote(base, baseResolved), port: PORT, changesetLimit: CHANGESET_LIMIT });
    workerPrompt = buildPrompt(line.graph, nodeId, routerValues, callerValues);
    split = buildPromptParts(line.graph, nodeId, routerValues, callerValues);
  } catch (e) {
    spawnSync("git", ["-C", repo.path, "worktree", "remove", "--force", worktreePath]);
    spawnSync("git", ["-C", repo.path, "branch", "-D", branch]);
    return fail(500, `could not build the worker prompt: ${e.message}`);
  }
  const worker = { id, lineId: line.id, name: fields.name, node: nodeId,
    role: "implementor", validates: null, persona, kind: "standard", repo: repo.name,
    trackerTicket: fields.trackerTicket || null,
    runGeneration: 1,
    overrides: { harness: fields.harness || null, model: fields.model || null,
      effort: fields.effort || null },
    prompt: workerPrompt, ...splitFields(split),
    sessionId: null, context: newContextStats(), handoff: null,
    worktreePath, branch, status: "running", stopRequested: false,
    baseCommit, changeset: null, base, baseResolved,
    chainFields: fields.chainFields || {}, reworkRounds: {}, stage: null,
    child: null, transcript: [], ...(fields.memberFields || {}) };
  line.workers.set(id, worker);
  if (!saveLine(line)) {
    line.workers.delete(id);
    spawnSync("git", ["-C", repo.path, "worktree", "remove", "--force", worktreePath]);
    spawnSync("git", ["-C", repo.path, "branch", "-D", branch]);
    return fail(500, "could not save the new worker");
  }
  slog("info", "worker.spawned", { lineId: line.id, workerId: id,
    name: fields.name, persona, branch, repo: repo.name, repoUrl: repo.url || undefined });
  spawnWorker(line, worker, worker.prompt);
  broadcast(line, "worker_spawned", { worker: { id, name: worker.name, branch, status: worker.status, role: worker.role, node: worker.node || null, validates: null, persona, repo: repo.name, ...chainViewFields(line, worker), ...scopeSummary(worker, line.workers) } });
  return { ok: true, worker, response: { workerId: id, branch, worktree: worktreePath, repo: repo.name,
    baseCommit, ...baseFields(worker) } };
}

// Creates the integration validator and its merge workspace. Returns
// { ok: true, worker, response } or { ok: false, status, error, ...extra }.
function createIntegration(line, nodeId, fields) {
  const fail = (status, error, extra) => ({ ok: false, status, error, ...extra });
  if (runningCount(line) >= WORKER_CAP) {
    return fail(409, `cap reached: ${WORKER_CAP} workers/validators are running concurrently - wait for completions first`);
  }
  // The call is the planner's acceptance: every implementor must have
  // accepted work for its latest run. Nothing may still be in flight.
  const selection = integrationSelection(line.workers.values(), line.graph,
    { repoFragments: line.repoFragments, scope: fields.fragmentRun || null });
  if (selection.blockers.length) {
    return fail(409, "not all implementor work is accepted: "
      + selection.blockers.map((b) => b.text).join("; "),
      { blockers: selection.blockers.map(({ workerId, name: n2, reason }) => ({ workerId, name: n2, reason })) });
  }
  if (!selection.included.length) return fail(409, "no feature branches to integrate");
  const entries = selection.included.map((w) => ({ workerId: w.id, name: w.name, repo: w.repo, branch: w.branch }));
  let name = "integration-validator";
  let n = 2;
  while ([...line.workers.values()].some((w) => w.name === name)) {
    name = `integration-validator-${n++}`;
  }
  const id = crypto.randomUUID();
  // The workdir holds one worktree per repository: <root>/<repo>.
  const root = path.join(LINES_DIR, "worktrees", line.id,
    sanitizeName(name) + "-" + id.slice(0, 8));
  const branch = fields.fragmentRun
    ? `integration/fragint-${String(fields.fragmentRun).slice(0, 8)}-${id.slice(0, 8)}`
    : `integration/${sanitizeName(name)}-${id.slice(0, 8)}`;
  fs.mkdirSync(root, { recursive: true });
  const prepared = prepareIntegrationWorkspace({ repos: repoList(line), entries, root, branch, path,
    run: (cwd, args) => {
      const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 60000 });
      return { status: r.error ? -1 : r.status, stdout: r.stdout || "", stderr: r.error ? r.error.message : r.stderr || "" };
    } });
  if (!prepared.ok) {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
    return fail(500, prepared.error, { stderr: prepared.stderr });
  }
  const manifest = prepared.repos;
  let integrationPrompt;
  let split = null;
  try {
    const routerValues = integrationRouterValues({ line,
      nodeId, workerId: id, workerName: name, manifest, branch, port: PORT });
    const callerValues = { ...fields.extra, instructions: fields.instructions };
    integrationPrompt = buildPrompt(line.graph, nodeId, routerValues, callerValues);
    split = buildPromptParts(line.graph, nodeId, routerValues, callerValues);
  } catch (e) {
    prepared.rollback();
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
    return fail(500, `could not build the integration prompt: ${e.message}`);
  }
  const worker = { id, lineId: line.id, name, kind: "integration", node: nodeId,
    role: "validator", validates: null, persona: "backend", repo: null,
    integration: { startedAt: new Date().toISOString(), repos: manifest },
    prompt: integrationPrompt, ...splitFields(split),
    sessionId: null, worktreePath: root, branch, status: "running", stopRequested: false,
    runGeneration: 1, child: null, transcript: [] };
  line.workers.set(id, worker);
  if (!saveLine(line)) {
    line.workers.delete(id);
    prepared.rollback();
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
    return fail(500, "could not save the integration validator");
  }
  slog("info", "integration.spawned", { lineId: line.id, validatorId: id,
    commits: manifest.flatMap((r) => r.branches.map((b) => `${r.name}:${b.branch}@${b.sha.slice(0, 12)}`)) });
  broadcast(line, "worker_spawned", { worker: { id, name, branch, status: worker.status,
    role: worker.role, node: worker.node || null, validates: null, persona: worker.persona, kind: "integration",
    merged: integrationMerged(worker), ...scopeSummary(worker, line.workers) } });
  spawnWorker(line, worker, worker.prompt);
  return { ok: true, worker, response: { validatorId: id, branch, worktree: root,
    branches: manifest.flatMap((r) => r.branches.map((b) => ({ repo: r.name, branch: b.branch, commit: b.sha }))),
    repos: manifest.map((r) => ({ name: r.name, worktree: r.worktreePath, baseBranch: r.baseBranch, baseCommit: r.baseSha })) } };
}

// Creates a script check worker. It has no prompt and no model. The script
// list is copied now: a later graph change does not change a running check.
function createScriptChecker(line, { id, name, nodeId, implWorker, source, repoName, afterChecks, memberFields }) {
  const head = spawnSync("git", ["-C", implWorker.worktreePath, "rev-parse", "HEAD"],
    { encoding: "utf8", timeout: 10000 });
  const checkedCommit = head.status === 0 ? head.stdout.trim() : "";
  if (!/^[a-f0-9]{40}$/i.test(checkedCommit)) {
    return { ok: false, status: 500, error: `could not read the commit of '${implWorker.name}': ${head.error ? head.error.message : head.stderr}` };
  }
  const node = line.graph.nodes[nodeId];
  const worker = { id, lineId: line.id, name, node: nodeId, runner: "script", harness: "script",
    model: null, prompt: "", role: "validator", kind: "standard", validates: implWorker.id,
    validationSource: source, persona: implWorker.persona || "backend", repo: repoName,
    scriptSpec: { steps: JSON.parse(JSON.stringify(node.scripts || [])),
      failFast: node.failFast !== false, checkout: node.checkout || "worktree" },
    checkedCommit, checkResults: [], afterChecks, sessionId: null, worktreePath: implWorker.worktreePath,
    branch: implWorker.branch, status: "running", stopRequested: false, runGeneration: 1,
    child: null, transcript: [] };
  // The member fields go in before the run starts: a script run can end at once, and its result must
  // reach the run of the fragment.
  Object.assign(worker, memberFields || {});
  line.workers.set(id, worker);
  saveLine(line);
  slog("info", "script-check.spawned", { lineId: line.id, workerId: id, implementorId: implWorker.id });
  broadcast(line, "worker_spawned", { worker: { id, name, branch: worker.branch,
    status: worker.status, role: worker.role, validates: worker.validates, persona: worker.persona,
    runner: "script", checkResults: [], afterChecks, ...scriptCheckFields(worker),
    ...scopeSummary(worker, line.workers) } });
  spawnWorker(line, worker, "");
  return { ok: true, worker, response: { validatorId: id, branch: worker.branch } };
}

// Creates a validator that checks the work of an implementor in the same
// worktree. Returns { ok: true, worker, response } or
// { ok: false, status, error, ...extra }. A prompt failure is status 500
// with code "PROMPT_BUILD": the caller reports it.
function createSourceChecker(line, nodeId, sourceInstance, fields) {
  const fail = (status, error, extra) => ({ ok: false, status, error, ...extra });
  const implWorker = sourceInstance;
  const { source, criteria, report, afterChecks = [] } = fields;
  // The cap counts running workers and validators together. A validator never waits in a queue:
  // the planner gets 409 and calls start again when a slot frees.
  // A fragment run has no process: the cap does not stop it.
  const isFragment = line.graph.types[line.graph.nodes[nodeId].type].runner === "fragment";
  if (!isFragment && runningCount(line) >= WORKER_CAP) {
    return fail(409, `cap reached: ${WORKER_CAP} workers/validators are running concurrently - wait for completions first`, { code: "WORKER_CAP" });
  }
  // Stale-state defense: measure the change set again immediately before the validator is created.
  // A safety blocker (binary, dirty, or untracked work) or an uncountable diff must not enter
  // validation. A total over the review-size target is only a warning: the work enters
  // independent review with the warning, and the validator judges reviewability.
  if (implWorker.role === "implementor") {
    const cs = collectChangeset(implWorker.worktreePath, implWorker.baseCommit);
    implWorker.changeset = cs;
    if (!cs.ok) {
      saveLine(line);
      slog("warn", "changeset.blocked-at-validation", { lineId: line.id,
        workerId: implWorker.id, reason: cs.reason, total: cs.total, limit: cs.limit });
      return fail(409, `the change set of implementor '${implWorker.name}' (${implWorker.id}) cannot enter validation `
        + `(reason: ${cs.reason}; additions ${cs.additions}, deletions ${cs.deletions}, total ${cs.total}, target ${cs.limit}`
        + `${cs.error ? `; error: ${cs.error}` : ""}). Send feedback to the implementor to resolve the blocker.`,
        { code: "CHANGESET_LIMIT", reason: cs.reason, total: cs.total, limit: cs.limit });
    }
    if (cs.oversized) {
      saveLine(line);
      slog("warn", "changeset.oversize-at-validation", { lineId: line.id,
        workerId: implWorker.id, total: cs.total, limit: cs.limit });
    }
  }
  if (isFragment) {
    const run = fragmentRuntime.createFragmentRun(line, nodeId, implWorker, fields);
    return run.ok ? { ...run, response: { validatorId: run.worker.id } } : run;
  }
  const isScript = line.graph.types[line.graph.nodes[nodeId].type].runner === "script";
  const prefix = isScript ? "check" : "validator";
  let name = `${prefix}-${implWorker.name}`;
  let n = 2;
  while ([...line.workers.values()].some((w) => w.name === name)) {
    name = `${prefix}-${implWorker.name}-${n++}`;
  }
  const valNode = nodeId;
  const id = crypto.randomUUID();
  const repo = resolveRepo(line, implWorker.repo);
  const repoName = repo ? repo.name : implWorker.repo || null;
  const repoUrl = repo ? repo.url : null;
  if (isScript) {
    return createScriptChecker(line, { id, name, nodeId, implWorker, source, repoName, afterChecks,
      memberFields: fields.memberFields });
  }
  let prompt;
  let split = null;
  try {
    const callerValues = { ...fields.extra, criteria };
    if (implWorker.trackerTicket) callerValues.trackerTicket = implWorker.trackerTicket;
    const routerValues = validatorRouterValues({ line, nodeId: valNode,
      workerId: id, workerName: name, implementor: implWorker, report, repoName, repoUrl,
      port: PORT, changesetWarning: changesetValidatorWarning(implWorker.changeset) });
    prompt = buildPrompt(line.graph, valNode, routerValues, callerValues);
    split = buildPromptParts(line.graph, valNode, routerValues, callerValues);
  } catch (e) {
    return fail(500, e.message, { code: "PROMPT_BUILD" });
  }
  const worker = { id, lineId: line.id, name,
    node: valNode,
    role: "validator", validates: implWorker.id, persona: implWorker.persona || "backend",
    validationSource: source, validationCriteria: criteria, afterChecks,
    kind: "standard", repo: repoName,
    prompt, ...splitFields(split),
    sessionId: null, worktreePath: implWorker.worktreePath, branch: implWorker.branch,
    status: "running", stopRequested: false, runGeneration: 1, child: null, transcript: [] };
  line.workers.set(id, worker);
  saveLine(line);
  slog("info", "validator.spawned", { lineId: line.id, validatorId: id,
    implementorId: implWorker.id, persona: worker.persona });
  broadcast(line, "worker_spawned", { worker: { id, name, branch: worker.branch,
    status: worker.status, role: worker.role, node: worker.node || null, validates: worker.validates, afterChecks,
    persona: worker.persona, ...scopeSummary(worker, line.workers) } });
  spawnWorker(line, worker, worker.prompt);
  return { ok: true, worker, response: { validatorId: id, branch: worker.branch } };
}

// Evidence contract for task B: GET returns {items, history,
// currentAttemptId, currentAttemptIds}. items contains only records for the
// current router attempt. history contains older records and never duplicates
// items. Every record has id, useCase, name, at, attemptId, video, and (for
// showcases) ordered steps with title, explanation, and screenshot URLs.
// Media values are public API URLs. currentAttemptIds gives the authoritative
// attempt per worker. History remains persisted and is exposed separately.
// A worker without any run state (for example a hand-seeded record) has no
// attempt identity. Return null so callers can reject instead of treating the
// empty string as a valid attempt.
function currentAttemptId(worker) {
  if (!worker) return null;
  if (worker.activeInvocationId) return worker.activeInvocationId;
  if (worker.lastCompletedInvocationId) return worker.lastCompletedInvocationId;
  if (Number.isInteger(worker.runGeneration) && worker.runGeneration > 0) {
    return String(worker.runGeneration);
  }
  return null;
}

function isCurrentEvidence(line, item) {
  // An empty or missing attempt identity is never a verified current
  // attempt, even when the worker is gone. A nonempty record from a removed
  // worker stays current, because byName/byRole survive removal.
  if (!item.attemptId) return false;
  const worker = line.workers.get(item.by);
  if (!worker) return true;
  const attemptId = currentAttemptId(worker);
  return attemptId !== null && item.attemptId === attemptId;
}

const { createRegistryRoutes } = require("./registry-routes");
const { createStore: createRegistryStore } = require("./work-registry");
const { createDelivery: createRegistryDelivery } = require("./registry-delivery");
const { createRefresh: createRegistryRefresh, matchRepo: matchRegistryRepo, ghCheckPullRequest } = require("./registry-refresh");
const { createStalenessSweep } = require("./registry-staleness");
const { cloneSourceError } = require("./repo-source");
const ALLOW_LOCAL_REPOS = process.env.ROUTER_ALLOW_LOCAL_REPOS === "1";
const REGISTRY_FILE = path.join(LINES_DIR, "work-coordination.json");
// A deleted line leaves a tombstone. The boot sweep removes containers only
// for tombstoned lines: an absent line is not proof of deletion, because
// other routers and damaged line.json files share the same Docker host.
const TOMBSTONE_DIR = path.join(LINES_DIR, ".deleted");
const registryLive = require("./registry-live").createRegistryLive({ log: (event, data) => slog("warn", event, data) });
const registryStore = createRegistryStore(REGISTRY_FILE, { onCommit: (state) => registryLive.notify(state) });
let registryUnavailable = null;
let registryDelivery = null;
const REGISTRY_DELIVERY_MS = 30000;
const REGISTRY_SWEEP_MS = 10 * 60 * 1000;
const REGISTRY_FIRST_SWEEP_MS = 60 * 1000;
// The owner line's repo for a claim. Claims written before repos were
// explicit may name "primary": that is the line's adopted workdir clone.
function claimRepoTarget(claim) {
  const line = lines.get(claim.ownerLineId);
  if (!line) return null;
  const repos = repoList(line);
  if (claim.repo === "primary") {
    const adopted = repos.find((r) => path.resolve(r.path) === path.resolve(line.workdir));
    return adopted ? matchRegistryRepo(repos, adopted.name) : null;
  }
  return matchRegistryRepo(repos, claim.repo);
}
// A claim names one of the owner's repos (by name or URL). The registry
// stores the remote identity, so every line can match it.
function claimRepoIdentity(lineId, value) {
  const line = lines.get(lineId);
  const repos = line ? repoList(line) : [];
  const wanted = repoIdentity(value);
  const repo = repos.find((r) => r.name === value)
    || (wanted ? repos.find((r) => repoIdentity(r.url) === wanted) : null);
  if (!repo) {
    return { ok: false, status: 400, code: "UNKNOWN_REPO",
      message: `repo '${value}' is not registered on this line (registered: ${repos.map((r) => r.name).join(", ") || "none"})` };
  }
  const local = repo.url && path.isAbsolute(repo.url) ? "file://" + path.resolve(repo.url) : null;
  return { ok: true, repoName: repo.name,
    repo: repoIdentity(repo.url) || local || `line:${lineId}/${repo.name}` };
}
const registryRefresh = createRegistryRefresh({
  store: registryStore,
  resolveRepo: claimRepoTarget,
  checkPullRequest: ghCheckPullRequest,
  deliver: () => registryDeliver(),
  log: (event, data) => slog("warn", event, data),
});
const registryStaleness = createStalenessSweep({
  store: registryStore,
  getLine: (id) => lines.get(id),
  resolveRepo: claimRepoTarget,
  log: (event, data) => slog("warn", event, data),
});
// Merge refresh first, then the staleness sweep. Each is caught on its own.
async function registrySweepAll() {
  await registryRefresh.sweep().catch((err) => slog("error", "registry.refresh.sweep_failed", { error: String(err && err.message) }));
  await registryStaleness.sweep().catch((err) => slog("error", "registry.staleness.sweep_failed", { error: String(err && err.message) }));
}
const registryRoutes = createRegistryRoutes({
  refresh: registryRefresh,
  staleness: registryStaleness,
  store: registryStore,
  lineExists: (id) => lines.has(id),
  lineName: (id) => (lines.get(id) ? lines.get(id).name : null),
  unavailable: () => registryUnavailable,
  live: registryLive,
  onOutbox: () => registryDeliver(),
  resolveRepo: claimRepoIdentity,
});
// Not awaited by callers. Safe to call at any time, also after a merge refresh.
const registryInFlight = new Set();
function registryDeliver() {
  if (!registryDelivery) return Promise.resolve(null);
  const run = registryDelivery.deliver().catch((err) => {
    slog("error", "registry.delivery.failed", { error: String(err && err.message) });
    return null;
  }).finally(() => registryInFlight.delete(run));
  registryInFlight.add(run);
  return run;
}
const registryLoaded = registryStore.load().then(() => {
  registryDelivery = createRegistryDelivery({
    store: registryStore,
    getLine: (id) => lines.get(id),
    enqueueNotice: (line, text, noticeId) => enqueueRequest(line, plannerRequest(text, noticeId)),
    // A line listens to the registry only after its first prompt: the planner
    // brief always comes first. Held notices are delivered after that.
    isListening: (line) => line.started === true,
    now: Date.now,
    log: (event, data) => slog("warn", event, data),
  });
}).catch((err) => {
  if (err && err.code === "REGISTRY_CORRUPT") {
    registryUnavailable = { error: "Work registry is corrupt: " + err.message, file: REGISTRY_FILE };
    slog("error", "registry.corrupt", { file: REGISTRY_FILE, error: err.message });
    console.error(`work registry corrupt, registry routes disabled: ${REGISTRY_FILE}: ${err.message}`);
  } else {
    slog("error", "registry.load.failed", { file: REGISTRY_FILE, error: String(err && err.message) });
    console.error(`work registry load failed: ${REGISTRY_FILE}: ${err && err.message}`);
  }
});

// Background registry work starts only in the main process, never at module
// load: tests that require this file must not see writes after they clean up.
let registryTimers = [];
async function startRegistryLoops() {
  await registryLoaded;
  await registryDeliver();
  // Info lines go to the log file only. The test fixture reads this one on stdout.
  console.log(JSON.stringify(slog("info", "registry.ready", {})));
  registryTimers = [
    setInterval(registryDeliver, REGISTRY_DELIVERY_MS),
    setInterval(registrySweepAll, REGISTRY_SWEEP_MS),
    setTimeout(registrySweepAll, REGISTRY_FIRST_SWEEP_MS),
  ];
  for (const timer of registryTimers) timer.unref();
}
function stopRegistryLoopsForTest() {
  for (const timer of registryTimers) { clearInterval(timer); clearTimeout(timer); }
  registryTimers = [];
}
// Resolves when the store load and every delivery in progress have settled.
async function registryIdle() {
  await registryLoaded;
  while (registryInFlight.size) await Promise.all([...registryInFlight]);
}

const routeRequest = (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const parts = url.pathname.split("/").filter(Boolean);
  const t0 = Date.now();
  res.on("finish", () => slog("info", "http", {
    method: req.method, path: url.pathname, status: res.statusCode,
    ms: Date.now() - t0,
  }));
  const denied = guardRequest(req, ALLOWED_HOSTS);
  if (denied) return json(res, denied.status, { error: denied.error });

  if (req.method === "GET" && url.pathname === "/api/harnesses") {
    const refresh = url.searchParams.get("refresh") === "1";
    harnessProbe(refresh).then((cached) => {
      json(res, 200, { harnesses: cached.harnesses, probedAt: cached.atIso, pluginProblems: harnessPluginProblems() });
    }).catch(() => json(res, 500, { error: "harness probe failed" }));
    return;
  }

  // Per-provider detail for any harness with providers: {id, authMode, auth,
  // loginHint, models}. The provider is validated against the cached provider
  // list; models and the auth check run per request (never cached). Only
  // auth and loginHint of the auth check leave, never raw output.
  const detailMatch = req.method === "GET"
    && /^\/api\/harnesses\/([^/]+)$/.exec(url.pathname);
  if (detailMatch) {
    const harnessId = detailMatch[1];
    const entry = ID_RE.test(harnessId) ? getHarness(harnessId) : null;
    if (!entry) return json(res, 404, { error: `unknown harness '${harnessId}'` });
    if (!(entry.plugin.capabilities && entry.plugin.capabilities.providers)) {
      return json(res, 400, { error: `harness '${harnessId}' has no providers` });
    }
    const provider = url.searchParams.get("provider");
    const refresh = url.searchParams.get("refresh") === "1";
    harnessProbe(refresh).then(async (cached) => {
      const result = await providerDetail({
        entry, provider, cached: probeResultFor(cached.harnesses, harnessId),
        sdk: HARNESS_SDK, env: process.env, log: slog, timeoutMs: DISCOVERY_TIMEOUT,
      });
      if (result.error) return json(res, 400, { error: result.error });
      return json(res, 200, result.detail);
    }).catch(() => json(res, 500, { error: "harness probe failed" }));
    return;
  }

  if (parts[0] === "api" && parts[1] === "pipelines") return pipelinesApi(req, res, parts);

  if (req.method === "POST" && parts[0] === "api" && parts[1] === "lines" && parts[3] === "graph"
    && parts.length === 4) {
    const line = lines.get(parts[2]);
    if (!line) return json(res, 404, { error: "no such line" });
    readBody(req, res, (err, body) => {
      if (err || !body || typeof body !== "object" || Array.isArray(body)) {
        return json(res, 400, { error: "invalid JSON" });
      }
      const known = Object.keys(CATALOG.pipelines).sort();
      const pipelineName = body.pipelineName;
      if (typeof pipelineName !== "string" || !known.includes(pipelineName)) {
        return json(res, 400, { error: `unknown pipeline '${pipelineName}' (known: ${known.join(", ")})` });
      }
      const remap = body.remap === undefined || body.remap === null ? {} : body.remap;
      if (typeof remap !== "object" || Array.isArray(remap)
        || Object.values(remap).some((v) => typeof v !== "string" || !v)) {
        return json(res, 400, { error: "remap must be an object from old node id to new node id" });
      }
      if (body.dryRun !== undefined && typeof body.dryRun !== "boolean") {
        return json(res, 400, { error: "dryRun must be true or false" });
      }
      const dryRun = body.dryRun === true;
      let newGraph;
      try { newGraph = catalogPipeline(pipelineName); }
      catch (e) {
        if (e instanceof PipelineError) return json(res, 400, { error: e.message, rules: e.errors });
        return json(res, 500, { error: `could not load pipeline '${pipelineName}': ${e.message}` });
      }
      if (line.deleted) return json(res, 404, { error: "no such line" });
      // Expand first: the plan then compares the expanded graph of the line with the new one.
      try { newGraph = expandFragmentSlots(newGraph, line.repoFragments || {}, catalogInputs(CATALOG)); }
      catch (e) { return json(res, 500, { error: `could not expand repository fragments: ${e.message}` }); }
      const running = [...line.workers.values()].filter((w) => w.status === "running" || w.child).map((w) => w.name);
      if (running.length) {
        return json(res, 409, { code: "INSTANCES_RUNNING", running,
          error: "instances of this line are running: stop them or wait, then try again" });
      }
      if (line.status === "running" || line.activePlannerRun || line.compacting) {
        return json(res, 409, { code: "PLANNER_BUSY",
          error: "the planner is running or compacting: wait until it is idle, then try again" });
      }
      const plan = planGraphChange({ line, newGraph, remap });
      if (!plan.ok) {
        if (plan.code === "GRAPH_REMAP_INVALID") {
          return json(res, 400, { ok: false, code: plan.code, errors: plan.errors, error: plan.errors.join("; ") });
        }
        const required = Object.fromEntries(plan.orphans.map((o) => [o.node, o.candidates]));
        if (dryRun) {
          return json(res, 200, { ok: false, code: plan.code, moves: [], orphans: plan.orphans,
            candidates: required, removeFirst: plan.removeFirst, droppedSettings: [], unchanged: false });
        }
        return json(res, 409, { code: plan.code, orphans: plan.orphans, candidates: required,
          removeFirst: plan.removeFirst,
          error: plan.error || "some nodes of this line do not exist in the new pipeline: send a remap" });
      }
      const candidates = Object.fromEntries(plan.orphans.map((o) => [o.node, o.candidates]));
      for (const [id, settings] of Object.entries(plan.unchanged ? {} : plan.nodeSettings)) {
        const message = validateNodeSettingsForNode(newGraph, id, settings);
        if (message) return json(res, 400, { error: message, code: "GRAPH_SETTINGS_INVALID" });
      }
      if (dryRun || plan.unchanged) {
        return json(res, 200, { ok: true, moves: plan.moves, orphans: plan.orphans, candidates,
          droppedSettings: plan.droppedSettings, unchanged: plan.unchanged, unassigned: plan.unassigned });
      }

      const previous = { graph: line.graph, nodeSettings: line.nodeSettings, rolePrompt: line.rolePrompt,
        nodes: new Map([...line.workers.values()].map((w) => [w.id, w.node])) };
      const restore = () => {
        line.graph = previous.graph;
        line.nodeSettings = previous.nodeSettings;
        line.rolePrompt = previous.rolePrompt;
        for (const [id, node] of previous.nodes) { const w = line.workers.get(id); if (w) w.node = node; }
      };
      const from = line.graph ? line.graph.name : null;
      // The line gets its own copy: the catalog cache is shared by name.
      line.graph = JSON.parse(JSON.stringify(newGraph));
      line.nodeSettings = plan.nodeSettings;
      for (const m of plan.moves) {
        const w = line.workers.get(m.workerId);
        if (w) w.node = m.to;
      }
      if (line.rolePrompt) {
        try {
          const rebuilt = plannerPartsFor(line, "");
          line.rolePrompt = rebuilt && rebuilt.role ? rebuilt.role : null;
        } catch (e) {
          restore();
          return json(res, 500, { error: `could not build the planner prompt: ${e.message}` });
        }
      }
      if (!saveLine(line)) {
        restore();
        return json(res, 500, { error: "could not save the pipeline" });
      }
      slog("info", "line.graph.changed", { lineId: line.id, from, to: pipelineName, moves: plan.moves,
        droppedSettings: plan.droppedSettings });
      const fields = nodeSettingsFields(line);
      broadcast(line, "pipeline", { ...fields });
      broadcast(line, "state", dashboardStateForLine(line));
      broadcastContext(line, "planner", line);
      for (const w of line.workers.values()) {
        if (w.role === "implementor") broadcastContext(line, w.id, w);
      }
      let noticeQueued = false;
      if (line.started) {
        const queued = enqueueRequest(line, interactionReportRequest(graphChangeNotice(line, from, plan.moves)));
        noticeQueued = queued.ok === true;
      }
      json(res, 200, { ...fields, moves: plan.moves, droppedSettings: plan.droppedSettings, noticeQueued });
    });
    return;
  }

  if (req.method === "PUT" && parts[0] === "api" && parts[1] === "lines" && parts[3] === "pipeline"
    && parts.length === 4) {
    const line = lines.get(parts[2]);
    if (!line) return json(res, 404, { error: "no such line" });
    readBody(req, res, async (err, body) => {
      if (err || !body) return json(res, 400, { error: "invalid JSON" });
      const parsed = settingsFromBody(line.graph, body);
      if (parsed.error) return json(res, 400, { error: parsed.error });
      const { nodeSettings } = parsed;
      if (!await gateHarnesses([...new Set(parsed.harnesses)], res)) return;
      if (line.deleted) return json(res, 404, { error: "no such line" });
      // Lines restored from before session config tracking: the current
      // session belongs to the harness configured until now.
      const previous = { sessionCfg: line.sessionCfg,
        nodeSettings: line.nodeSettings };
      if (line.sessionId && !line.sessionCfg) {
        const before = plannerSettings(line);
        line.sessionCfg = { harness: before.harness, model: before.model, effort: before.effort,
          timeLimit: before.timeLimit };
      }
      line.nodeSettings = nodeSettings;
      if (!saveLine(line)) {
        line.nodeSettings = previous.nodeSettings;
        line.sessionCfg = previous.sessionCfg;
        return json(res, 500, { error: "could not save the pipeline" });
      }
      slog("info", "line.pipeline.update", { lineId: line.id, nodeSettings });
      broadcast(line, "pipeline", { ...nodeSettingsFields(line) });
      broadcastContext(line, "planner", line);
      for (const w of line.workers.values()) {
        if (w.role === "implementor") broadcastContext(line, w.id, w);
      }
      // A harness switch is handled before the next planner run.
      pump(line);
      json(res, 200, { ...nodeSettingsFields(line) });
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/lines") {
    readBody(req, res, async (err, body) => {
      body = body || {};
      if (err) return json(res, 400, { error: "invalid JSON" });
      const pipelineName = body.pipelineName === undefined ? "default" : body.pipelineName;
      const known = Object.keys(CATALOG.pipelines).sort();
      if (typeof pipelineName !== "string" || !known.includes(pipelineName)) {
        return json(res, 400, { error: `unknown pipeline '${pipelineName}' (known: ${known.join(", ")})` });
      }
      let graph;
      try { graph = catalogPipeline(pipelineName); }
      catch (e) {
        if (e instanceof PipelineError) return json(res, 400, { error: e.message, rules: e.errors });
        return json(res, 500, { error: `could not load pipeline '${pipelineName}': ${e.message}` });
      }
      const parsed = settingsFromBody(graph, body);
      if (parsed.error) return json(res, 400, { error: parsed.error });
      if (!await gateHarnesses([...new Set(parsed.harnesses)], res)) return;
      const name = typeof body.name === "string" && body.name.trim()
        ? body.name.trim()
        : `Draft line ${[...lines.values()].filter((l) => /^Draft line/.test(l.name)).length + 1}`;
      // Repositories: {repos: [{name?, url}]}; {repoUrl} is a shorthand for one repo.
      const wanted = [];
      if (body.repos !== undefined) {
        if (!Array.isArray(body.repos) || body.repos.some((r) => !r || typeof r !== "object"
          || typeof r.url !== "string" || !r.url.trim() || (r.name !== undefined && typeof r.name !== "string"))) {
          return json(res, 400, { error: "repos must be an array of {name?, url}" });
        }
        wanted.push(...body.repos);
      }
      if (typeof body.repoUrl === "string" && body.repoUrl.trim()) wanted.push({ url: body.repoUrl });
      const id = crypto.randomUUID();
      const workdir = path.join(LINES_DIR, id);
      // The workdir is the planner workspace only (plan.md is committed here).
      fs.mkdirSync(workdir, { recursive: true });
      const abandon = (code, payload) => {
        try { fs.rmSync(workdir, { recursive: true, force: true }); } catch {}
        return json(res, code, payload);
      };
      const init = spawnSync("git", ["-C", workdir, "init"], { encoding: "utf8" });
      if (init.error) return abandon(500, { error: `git is not available: ${init.error.message}` });
      if (init.status !== 0) return abandon(500, { error: "git init failed", stderr: init.stderr });
      const commit = spawnSync("git", ["-C", workdir, "-c", "user.name=router", "-c", "user.email=router@localhost",
        "commit", "--allow-empty", "-m", "init"], { encoding: "utf8" });
      if (commit.status !== 0) return abandon(500, { error: "git commit failed", stderr: commit.stderr });
      const draft = { id, repos: new Map() };
      for (const r of wanted) {
        const out = registerRepo(draft, r.name, r.url);
        if (!out.repo) return abandon(out.status, { error: out.error, ...(out.stderr ? { stderr: out.stderr } : {}) });
      }
      const line = { id, name, sessionId: null, context: newContextStats(), handoff: null,
        workdir, status: "standby",
        started: false, planApproved: false, workers: new Map(),
        repos: draft.repos, repoFragments: draft.repoFragments || {},
        graph: JSON.parse(JSON.stringify(graph)), nodeSettings: parsed.nodeSettings,
        inventory: new Map(),
        queue: [], activePlannerRequest: null, activePlannerRun: null, runId: null,
        stopPlannerRun, clients: new Set(), transcript: [] };
      expandLineGraph(line);
      lines.set(id, line);
      if (!saveLine(line)) {
        lines.delete(id);
        try { fs.rmSync(workdir, { recursive: true, force: true }); } catch {}
        return json(res, 500, { error: "could not save the new line" });
      }
      dashboardLive.publish("line_created", id, lineSummary(line));
      dashboardLive.publish("state", id, dashboardStateForLine(line));
      slog("info", "line.created", { lineId: id, name, repos: [...draft.repos.keys()] });
      json(res, 201, { id, name });
    });
    return;
  }

  if (req.method === "DELETE" && parts[0] === "api" && parts[1] === "lines"
    && parts[3] === "prompts" && parts.length === 5) {
    const line = lines.get(parts[2]);
    if (!line) return json(res, 404, { error: "no such line" });
    const result = cancelQueuedUserPrompt(line, parts[4]);
    if (result.status === "unknown") return json(res, 404, { error: "unknown prompt request" });
    if (result.status !== "cancellable") return json(res, 409, { error: `prompt request is ${result.status}` });
    if (!saveLine(line)) {
      line.queue.splice(result.index, 0, result.request);
      return json(res, 500, { error: "could not save prompt cancellation" });
    }
    const state = dashboardStateForLine(line);
    broadcast(line, "state", state);
    return json(res, 200, { queuedUserPrompts: state.queuedUserPrompts,
      stateEpoch: state.stateEpoch, stateRevision: state.stateRevision });
  }

  if (req.method === "POST" && parts[0] === "api" && parts[1] === "lines"
    && parts[3] === "prompts" && parts[5] === "send-now" && parts.length === 6) {
    const line = lines.get(parts[2]);
    if (!line) return json(res, 404, { error: "no such line" });
    if (line.compacting) return json(res, 409, { error: "the planner is compacting - retry when it is idle" });
    const result = promoteQueuedUserPrompt(line, parts[4]);
    if (result.status === "unknown") return json(res, 404, { error: "unknown prompt request" });
    if (result.status === "internal") return json(res, 409, { error: "prompt request is internal" });
    if (result.status === "active") return json(res, 409, { error: "prompt request is active" });
    if (!saveLine(line)) {
      // Undo the promotion: out of index 0, back to the old index.
      line.queue.splice(result.index, 0, line.queue.shift());
      return json(res, 500, { error: "could not save the prompt promotion" });
    }
    // Stop the active run so the promoted prompt is delivered next. A run
    // that is already stopping needs no second signal; an idle line is
    // pumped so the promoted prompt starts at once.
    const run = line.activePlannerRun;
    let stopped = false;
    let runId = null;
    if (line.status === "running" && run) {
      runId = run.runId;
      if (!run.intentionalStop) stopped = stopPlannerRun(line, run.runId).ok === true;
    } else {
      pump(line);
    }
    const state = dashboardStateForLine(line);
    broadcast(line, "state", state);
    return json(res, 202, { stopped, runId, queuedUserPrompts: state.queuedUserPrompts,
      stateEpoch: state.stateEpoch, stateRevision: state.stateRevision });
  }

  if (req.method === "POST" && parts[0] === "api" && parts[1] === "lines" && parts[3] === "prompts") {
    const line = lines.get(parts[2]);
    if (!line) return json(res, 404, { error: "no such line" });
    readBody(req, res, (err, body) => {
      if (err || !body || typeof body.text !== "string" || !body.text.trim()) {
        return json(res, 400, { error: "expected {text}" });
      }
      if (body.sendNow !== undefined && typeof body.sendNow !== "boolean") {
        return json(res, 400, { error: "sendNow must be a boolean" });
      }
      // Send-now delivers the new prompt right after the active run stops,
      // so it only makes sense on a running line that is not already stopping.
      if (body.sendNow === true) {
        if (line.compacting) return json(res, 409, { error: "the planner is compacting - retry when it is idle" });
        if (line.status !== "running") {
          return json(res, 409, { error: "the planner is idle - send the prompt without sendNow" });
        }
        if (line.activePlannerRun && line.activePlannerRun.intentionalStop) {
          return json(res, 409, { error: "the planner run is already stopping" });
        }
      }
      let text = body.text;
      let kind = "plain";
      const wasStarted = line.started;
      if (!line.started) {
        try {
          const parts = plannerPartsFor(line, body.text);
          text = parts ? parts.full : plannerPromptFor(line, body.text);
          // Kept so the first run can send the role through a system channel.
          line.rolePrompt = parts && parts.role ? parts.role : null;
          line.initialBrief = parts && parts.role ? { full: parts.full, task: parts.task } : null;
        } catch (e) {
          return json(res, 500, { error: `could not build the planner prompt: ${e.message}` });
        }
        line.started = true;
        kind = "initial";
      } else if (!line.planApproved) {
        try {
          fs.accessSync(path.join(line.workdir, "plan.md"));
          kind = "feedback";
          text = `PLAN FEEDBACK from the user: ${body.text}. Revise plan.md accordingly. Do not spawn workers yet.`;
        } catch {}
      }
      const request = plannerRequest(text, null, body.text);
      const sendNow = body.sendNow === true;
      const out = submitPrompt(line, request, {
        wasStarted, save: saveLine, pump,
        front: sendNow,
        onQueued: () => {
          slog("info", "line.prompt", { lineId: line.id, kind, chars: text.length,
            prompt: preview(body.text, 2000) });
          // Publish the persisted queue projection before pumping. Consumers
          // therefore see the same authoritative state as the 202 response.
          broadcast(line, "state", dashboardStateForLine(line));
        } });
      if (out.status !== 202) {
        console.error(`prompt rejected for line ${line.id}: ${out.body.error}`);
      } else {
        const entry = userEntry(body.text);
        appendTranscript(line.transcript, entry);
        broadcast(line, "entry", entry);
      }
      if (out.status === 202) Object.assign(out.body, { requestId: request.id }, currentStateStamp(line));
      if (out.status === 202 && sendNow) {
        // The queued request sits at the front; stop the active run so the
        // close handler pumps it next.
        const stop = stopPlannerRun(line, line.activePlannerRun.runId);
        Object.assign(out.body, { stopped: stop.ok === true, runId: stop.ok ? stop.runId : null });
      }
      json(res, out.status, out.body);
      // The first prompt (with the brief) is queued: deliver held registry notices behind it.
      if (out.status === 202 && kind === "initial") registryDeliver();
    });
    return;
  }

  if (req.method === "GET" && parts[0] === "api" && parts[1] === "lines" && parts[3] === "plan") {
    const line = lines.get(parts[2]);
    if (!line) return json(res, 404, { error: "no such line" });
    let content = null;
    try { content = fs.readFileSync(path.join(line.workdir, "plan.md"), "utf8"); } catch {}
    return json(res, 200, { exists: content !== null, approved: line.planApproved, content });
  }

  if (req.method === "POST" && parts[0] === "api" && parts[1] === "lines" && parts[3] === "approve") {
    const line = lines.get(parts[2]);
    if (!line) return json(res, 404, { error: "no such line" });
    line.planApproved = true;
    if (!saveLine(line)) {
      line.planApproved = false;
      return json(res, 500, { error: "could not save the plan approval" });
    }
    enqueue(line, "PLAN APPROVED by the user. Spawn your implementor workers now per the plan and the protocol. After spawning, end your turn and wait for worker reports.");
    slog("info", "line.approved", { lineId: line.id });
    return json(res, 202, { approved: true });
  }

  if (req.method === "DELETE" && parts[0] === "api" && parts[1] === "lines" && parts.length === 3) {
    const line = lines.get(parts[2]);
    if (!line) return json(res, 404, { error: "no such line" });
    line.deleted = true;
    line.queue.length = 0;
    const runningWorkers = [...line.workers.values()].filter((w) => w.child).length;
    if (line.child) {
      if (line.activePlannerRun && line.activePlannerRun.clearTimers) line.activePlannerRun.clearTimers();
      if (!(line.activePlannerRun && line.activePlannerRun.intentionalStop)) line.child.kill("SIGTERM");
    }
    slog("info", "line.delete", { lineId: line.id, runningWorkers,
      plannerKilled: !!line.child });
    for (const w of line.workers.values()) {
      if (w.child) {
        w.stopRequested = true;
        w.child.kill("SIGTERM");
      }
      if (uiSlots.held.has(w.id) || uiSlots.waiters.some((x) => x.workerId === w.id)) {
        releaseUiSlot(w.id);
      }
    }
    try {
      fs.mkdirSync(TOMBSTONE_DIR, { recursive: true });
      fs.writeFileSync(path.join(TOMBSTONE_DIR, line.id), new Date().toISOString());
    } catch (err) {
      slog("error", "line.tombstone.failed", { lineId: line.id, error: String(err && err.message) });
    }
    const keptRefs = new Set([...line.inventory.values()]
      .filter((i) => i.keep && i.kind === "container").map((i) => i.ref));
    dockerRun(["ps", "-aq", "--filter", `label=duck.line=${line.id}`, "--format", "{{.ID}}"],
      (out) => {
        if (!out) return;
        const kill = out.split(/\s+/).filter((c) => c && !keptRefs.has(c));
        if (kill.length) dockerRun(["rm", "-fv", ...kill]);
      });
    for (const item of line.inventory.values()) {
      if (item.keep) continue;
      if (item.kind === "process" && item.status === "running") {
        if (isSignalablePid(item.ref)) { try { process.kill(item.ref, "SIGTERM"); } catch {} }
        item.status = "stopped";
      }
    }
    for (const res2 of line.clients) { try { res2.end(); } catch {} }
    line.clients.clear();
    lines.delete(line.id);
    stateRevisions.delete(line.id);
    dashboardLive.publish("line_deleted", line.id, { id: line.id });
    if (!registryUnavailable) {
      registryRoutes.onLineDeleted(line.id).catch((err) => {
        slog("error", "registry.line_deleted.failed", { lineId: line.id, error: String(err && err.message) });
      });
    }
    for (const p of [line.workdir, path.join(LINES_DIR, "worktrees", line.id)]) {
      try { fs.rmSync(p, { recursive: true, force: true }); } catch {}
    }
    return json(res, 202, { deleted: true });
  }

  if (req.method === "POST" && parts[0] === "api" && parts[1] === "protocol" && parts[2] === "lines"
    && parts[4] === "inventory") {
    const line = lines.get(parts[3]);
    if (!line) return json(res, 404, { error: "no such line" });
    readBody(req, res, (err, body) => {
      if (err || !body || body.kind !== "process" || !Number.isInteger(body.pid)
        || typeof body.name !== "string" || !body.name.trim()) {
        return json(res, 400, { error: "expected {kind: 'process', pid, name}" });
      }
      if (!isSignalablePid(body.pid)) {
        return json(res, 400, { error: "pid must be one positive process ID that is not the router" });
      }
      try { process.kill(body.pid, 0); } catch {
        return json(res, 400, { error: `no such process ${body.pid}; start it first and register the live PID` });
      }
      // Attribution must name a worker of this line, so cleanup reaches the
      // right owner. An unknown worker id would orphan the process.
      if (body.worker !== undefined
        && (typeof body.worker !== "string" || !line.workers.has(body.worker))) {
        return json(res, 400, { error: `unknown worker on this line; use a worker id from GET /api/protocol/lines/${line.id}/workers or omit worker` });
      }
      const id = crypto.randomUUID();
      line.inventory.set(id, { id, kind: "process", name: body.name.trim(),
        by: typeof body.worker === "string" ? body.worker : "planner",
        ref: body.pid, keep: false, status: "running", startedAt: Date.now() });
      if (!saveLine(line)) {
        line.inventory.delete(id);
        return json(res, 500, { error: "could not save the inventory item" });
      }
      slog("info", "inventory.registered", { lineId: line.id, itemId: id,
        kind: "process", pid: body.pid, name: body.name.trim() });
      json(res, 201, { itemId: id });
    });
    return;
  }

  if (req.method === "GET" && parts[0] === "api" && parts[1] === "lines" && parts[3] === "inventory") {
    const line = lines.get(parts[2]);
    if (!line) return json(res, 404, { error: "no such line" });
    return reconcileInventory(line, () =>
      json(res, 200, { items: [...line.inventory.values()] }));
  }

  if (req.method === "POST" && parts[0] === "api" && parts[1] === "lines" && parts[3] === "inventory"
    && parts[4] === "kill-all") {
    const line = lines.get(parts[2]);
    if (!line) return json(res, 404, { error: "no such line" });
    let n = 0;
    for (const item of line.inventory.values()) {
      if (!item.keep && killItem(item)) n += 1;
    }
    saveLine(line);
    slog("info", "inventory.killall", { lineId: line.id, killed: n });
    return json(res, 202, { killed: n });
  }

  if (req.method === "POST" && parts[0] === "api" && parts[1] === "lines" && parts[3] === "inventory"
    && (parts[5] === "kill" || parts[5] === "keep")) {
    const line = lines.get(parts[2]);
    if (!line) return json(res, 404, { error: "no such line" });
    const item = line.inventory.get(parts[4]);
    if (!item) return json(res, 404, { error: "no such item" });
    if (parts[5] === "keep") {
      return readBody(req, res, (err, body) => {
        if (err || !body) return json(res, 400, { error: "expected {keep}" });
        item.keep = !!body.keep;
        saveLine(line);
        slog("info", "inventory.keep", { lineId: line.id, itemId: item.id,
          name: item.name, keep: item.keep });
        json(res, 202, { keep: item.keep });
      });
    }
    killItem(item);
    saveLine(line);
    return json(res, 202, { killed: true });
  }

  if (parts[0] === "api" && parts[1] === "protocol" && parts[2] === "lines"
    && parts[4] === "repos" && (req.method === "GET" || req.method === "POST")) {
    const line = lines.get(parts[3]);
    if (!line) return json(res, 404, { error: "no such line" });
    if (req.method === "GET") {
      return json(res, 200, { repos: repoList(line).map((r) => ({
        name: r.name, url: r.url, path: r.path, fragments: fragmentsView(line, r.name) })) });
    }
    readBody(req, res, (err, body) => {
      if (err || !body || (body.name !== undefined && typeof body.name !== "string")
        || typeof body.url !== "string" || !body.url.trim()) {
        return json(res, 400, { error: "expected {name, url}" });
      }
      if (line.deleted || lines.get(line.id) !== line) return json(res, 404, { error: "no such line" });
      const out = registerRepo(line, body.name, body.url);
      if (!out.repo) return json(res, out.status, { error: out.error, ...(out.stderr ? { stderr: out.stderr } : {}) });
      if (!saveLine(line)) {
        line.repos.delete(out.repo.name);
        delete line.repoFragments[out.repo.name];
        expandLineGraph(line);
        try { fs.rmSync(out.repo.path, { recursive: true, force: true }); } catch {}
        return json(res, 500, { error: "could not save the repository" });
      }
      slog("info", "repo.registered", { lineId: line.id, name: out.repo.name, url: out.repo.url });
      json(res, 201, { name: out.repo.name, path: out.repo.path,
        fragments: fragmentsView(line, out.repo.name) });
    });
    return;
  }

  if (req.method === "GET" && parts[0] === "api" && parts[1] === "protocol" && parts[2] === "lines"
    && parts[4] === "fragments" && parts.length === 5) {
    const line = lines.get(parts[3]);
    if (!line) return json(res, 404, { error: "no such line" });
    const graph = line.graph;
    const used = !!graph && Object.values(graph.nodes || {}).some((n) =>
      graph.types && graph.types[n.type] && graph.types[n.type].runner === "fragment");
    return json(res, 200, { used, repos: line.repoFragments || {}, groups: (graph && graph.fragmentGroups) || [] });
  }

  if (parts[0] === "api" && parts[1] === "protocol" && parts[2] === "lines" && parts[4] === "workers"
    && (req.method === "GET" || req.method === "POST")) {
    const line = lines.get(parts[3]);
    if (req.method === "POST") markDeprecated(res, parts[3]);
    if (!line) return json(res, 404, { error: "no such line" });
    if (req.method === "GET") {
      return json(res, 200, { workers: [...line.workers.values()].map((w) => ({
        id: w.id, name: w.name, ...completionFields(w), sessionId: w.sessionId, branch: w.branch,
        role: w.role, node: w.node || null, validates: w.validates, persona: w.persona || "backend",
        kind: w.kind || "standard", humanIntervention: w.humanIntervention === true,
        ...changesetFields(w), ...baseFields(w),
        lastError: w.lastError || null,
        ...(w.kind === "integration" ? { merged: integrationMerged(w) } : {}),
      })) });
    }
    if (!line.planApproved) return json(res, 409, { error: "plan not approved" });
    readBody(req, res, async (err, body) => {
      if (err || !body || typeof body.name !== "string" || !body.name
        || typeof body.prompt !== "string") {
        return json(res, 400, { error: "expected {name, prompt}" });
      }
      if (body.harness !== undefined && body.harness !== null
        && (typeof body.harness !== "string" || !isHarness(body.harness))) {
        return json(res, 400, { error: `harness must be one of: ${harnessIds().join(", ")}` });
      }
      if (body.harness && !await gateHarnesses([body.harness], res)) return;
      if (line.deleted || lines.get(line.id) !== line) return json(res, 404, { error: "no such line" });
      const spawnBodyError = validateWorkerSpawnBody(body);
      if (spawnBodyError) return json(res, 400, { error: spawnBodyError });
      const persona = body.persona === undefined || body.persona === null
        ? "backend" : body.persona;
      if (!PERSONAS.includes(persona)) {
        return json(res, 400, { error: `persona must be one of: ${PERSONAS.join(", ")}` });
      }
      const implNode = implementorNodeFor(line.graph, persona);
      if (!aliasSupportsStart(line.graph, implNode)) {
        return unsupportedAlias(res, "POST /api/protocol/lines/:id/workers", "start");
      }
      if (typeof body.repo !== "string" || !body.repo) {
        const names = [...(line.repos || new Map()).keys()];
        return json(res, 400, { error: `repo is required: name one of the registered repos (${names.length ? names.join(", ") : "none - register one with POST /api/protocol/lines/" + line.id + "/repos"})` });
      }
      // Alias of the start interaction: prompt becomes task. The per-worker
      // run settings are not interaction fields; they pass through.
      const out = startInstance(line, implNode, { name: body.name, task: body.prompt,
        repo: body.repo, base: body.base, trackerTicket: body.trackerTicket },
      { harness: body.harness, model: body.model, effort: body.effort });
      if (!out.ok) return sendFailure(res, out);
      json(res, 201, out.response);
    });
    return;
  }

  // The last 1 MB of the log of one script of the latest run. The path comes
  // only from the stored result, never from the request.
  if (req.method === "GET" && parts[0] === "api" && parts[1] === "protocol" && parts[2] === "workers"
    && parts[4] === "check-log" && parts.length === 5) {
    const worker = findWorker(parts[3]);
    const stepText = url.searchParams.get("step");
    if (stepText === null || !/^\d+$/.test(stepText)) return json(res, 400, { error: "step must be a non-negative integer" });
    const result = worker && worker.runner === "script" && Array.isArray(worker.checkResults)
      ? worker.checkResults[Number(stepText)] : null;
    if (!result || !result.logFile) return json(res, 404, { error: "no log for this step" });
    let text;
    try {
      const size = fs.statSync(result.logFile).size;
      const length = Math.min(size, CHECK_LOG_TAIL_BYTES);
      const fd = fs.openSync(result.logFile, "r");
      try {
        const buffer = Buffer.alloc(length);
        fs.readSync(fd, buffer, 0, length, size - length);
        text = buffer.toString("utf8");
      } finally { fs.closeSync(fd); }
    } catch {
      return json(res, 404, { error: "no log for this step" });
    }
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end(text);
  }

  if (req.method === "POST" && parts[0] === "api" && parts[1] === "protocol" && parts[2] === "workers"
    && parts[4] === "stop") {
    let line = null, worker = null;
    for (const l of lines.values()) {
      const w = l.workers.get(parts[3]);
      if (w) { line = l; worker = w; break; }
    }
    if (!worker) return json(res, 404, { error: "no such worker" });
    slog("info", "worker.stop", { lineId: line.id, workerId: worker.id,
      name: worker.name, role: worker.role, wasRunning: !!worker.child });
    if (worker.runner === "fragment") {
      // The run stops its members. Its starter hears that the run did not complete.
      fragmentRuntime.stop(line, worker, "stopped by request");
      broadcast(line, "worker_status", { workerId: worker.id, status: worker.status, verdict: null,
        runner: "fragment" });
      tellStarter(line, worker, `FRAGMENT RUN STOPPED - the run '${worker.name}' of slot '${worker.node}' was stopped.`
        + " Its members are stopped.", { wake: true, final: true });
    } else if (stopWorker(line, worker)) {
      // The stop is under way: workerClosed reports it.
    } else {
      const sid = worker.sessionId || "unknown";
      failureWakeOf(line, worker, `WORKER STOPPED - '${worker.name}' (workerId ${worker.id}, session ${sid}) was stopped (user request or timeout). Decide whether to restart it with an updated prompt (new name) or to proceed.`);
    }
    return json(res, 202, { stopped: true });
  }

  if (req.method === "POST" && parts[0] === "api" && parts[1] === "protocol" && parts[2] === "workers"
    && parts[4] === "remove") {
    let line = null, worker = null;
    for (const l of lines.values()) {
      const w = l.workers.get(parts[3]);
      if (w) { line = l; worker = w; break; }
    }
    if (!worker) return json(res, 404, { error: "no such worker" });
    if (worker.status === "running" || worker.child) {
      return json(res, 409, { error: "worker is running - stop it first with POST /api/protocol/workers/" + worker.id + "/stop" });
    }
    if (worker.role === "implementor") {
      for (const w of line.workers.values()) {
        if (w.role === "validator" && w.validates === worker.id && w.status === "running") {
          return json(res, 409, { error: `a validator (${w.id}) is still checking this implementor - wait for its verdict first` });
        }
      }
    }
    const removed = [worker.id];
    if (worker.role === "implementor") {
      for (const w of [...line.workers.values()]) {
        if (w.role === "validator" && w.validates === worker.id
          && w.status !== "running" && !w.child) {
          line.workers.delete(w.id);
          removed.push(w.id);
          if (w.runner === "script") removeCheckFiles(line, w);
        }
      }
    }
    line.workers.delete(worker.id);
    if (worker.runner === "script") removeCheckFiles(line, worker);
    if (isFragmentPlanner(worker)) removeFragmentPlannerFolder(line, worker);
    // Discard the local work of a removed implementor or integration
    // validator: drop its worktree and branch so the name and branch can
    // be reused. Standard validators share the implementor's worktree -
    // never clean those. Pushed branches stay on the remote.
    if (worker.role === "implementor" || worker.kind === "integration") {
      const discard = (repoPath, worktreePath, branch) => {
        if (!repoPath) return;
        if (worktreePath) {
          const r1 = spawnSync("git", ["-C", repoPath, "worktree", "remove", "--force", worktreePath],
            { encoding: "utf8" });
          if (r1.status !== 0) slog("warn", "worker.remove.worktree", { lineId: line.id,
            workerId: worker.id, worktree: worktreePath, stderr: preview(String(r1.stderr || ""), 200) });
        }
        if (branch) {
          const r2 = spawnSync("git", ["-C", repoPath, "branch", "-D", branch], { encoding: "utf8" });
          if (r2.status !== 0) slog("warn", "worker.remove.branch", { lineId: line.id,
            workerId: worker.id, branch, stderr: preview(String(r2.stderr || ""), 200) });
        }
      };
      const manifest = worker.integration && Array.isArray(worker.integration.repos) ? worker.integration.repos : null;
      if (manifest) {
        for (const r of manifest) discard(r.repoPath, r.worktreePath, worker.branch);
        if (worker.worktreePath) { try { fs.rmSync(worker.worktreePath, { recursive: true, force: true }); } catch {} }
      } else {
        // Legacy integration validators had no manifest and used the adopted workdir clone.
        const repo = resolveRepo(line, worker.repo);
        discard(repo ? repo.path : (worker.kind === "integration" ? line.workdir : null),
          worker.worktreePath, worker.branch);
      }
    }
    saveLine(line);
    slog("info", "worker.removed", { lineId: line.id, removed });
    broadcast(line, "worker_removed", { workerIds: removed });
    return json(res, 200, { removed });
  }

  function findWorker(id) {
    for (const l of lines.values()) {
      const w = l.workers.get(id);
      if (w) return w;
    }
    return null;
  }

  if (req.method === "GET" && parts[0] === "api" && parts[1] === "protocol" && parts[2] === "workers"
    && parts[4] === "port") {
    const worker = findWorker(parts[3]);
    if (!worker) return json(res, 404, { error: "no such worker" });
    return json(res, 200, { port: portFor(worker.id) });
  }

  if (req.method === "POST" && parts[0] === "api" && parts[1] === "protocol" && parts[2] === "workers"
    && parts[4] === "uitest" && parts.length === 5) {
    const worker = findWorker(parts[3]);
    if (!worker) return json(res, 404, { error: "no such worker" });
    if (worker.status !== "running") {
      return json(res, 409, { error: "worker is not running" });
    }
    if (uiSlots.held.has(worker.id)) return json(res, 200, { acquired: true, already: true });
    if (uiSlots.held.size < UI_TEST_SLOTS) {
      uiSlots.held.add(worker.id);
      slog("info", "slot.acquired", { workerId: worker.id, waited: false });
      return json(res, 200, { acquired: true });
    }
    const waiter = { workerId: worker.id, res,
      timer: setTimeout(() => {
        const i = uiSlots.waiters.indexOf(waiter);
        if (i !== -1) uiSlots.waiters.splice(i, 1);
        json(res, 408, { error: "timeout acquiring UI test slot - wait and try again" });
      }, 120000) };
    uiSlots.waiters.push(waiter);
    slog("info", "slot.waiting", { workerId: worker.id, waiters: uiSlots.waiters.length });
    return;
  }

  if (req.method === "POST" && parts[0] === "api" && parts[1] === "protocol" && parts[2] === "workers"
    && parts[4] === "uitest" && parts[5] === "release") {
    const worker = findWorker(parts[3]);
    if (!worker) return json(res, 404, { error: "no such worker" });
    releaseUiSlot(worker.id);
    return json(res, 202, { released: true });
  }

  if (req.method === "GET" && parts[0] === "api" && parts[1] === "protocol" && parts[2] === "lines"
    && parts[4] === "interactions" && parts.length === 5) {
    const line = lines.get(parts[3]);
    if (!line) return json(res, 404, { error: "no such line" });
    if (!line.graph) return json(res, 404, { error: "this line has no pipeline" });
    return json(res, 200, introspect(line.graph));
  }

  if (req.method === "POST" && parts[0] === "api" && parts[1] === "protocol" && parts[2] === "lines"
    && parts[4] === "interactions" && parts.length === 6) {
    const line = lines.get(parts[3]);
    if (!line) return json(res, 404, { error: "no such line" });
    const graph = line.graph;
    const name = parts[5];
    if (!graph || !Object.prototype.hasOwnProperty.call(graph.interactions, name)) {
      return json(res, 404, { error: `no such interaction: '${name}'` });
    }
    const interaction = graph.interactions[name];
    if (interaction.trigger === "complete") {
      return json(res, 405, { error: "the router performs this interaction" });
    }
    readBody(req, res, (err, rawBody) => {
      if (err || rawBody === null || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        return json(res, 400, { error: "expected a JSON object {to?, ...fields}" });
      }
      if (line.deleted || lines.get(line.id) !== line) return json(res, 404, { error: "no such line" });
      const out = runInteraction(line, { callerNode: graph.start, callerWorker: null, name, rawBody });
      json(res, out.status, out.body);
    });
    return;
  }

  // The calls of a fragment planner: its own path, and only inside its own fragment.
  if (req.method === "POST" && parts[0] === "api" && parts[1] === "protocol" && parts[2] === "lines"
    && parts[4] === "instances" && parts[6] === "interactions" && parts.length === 8) {
    const line = lines.get(parts[3]);
    if (!line) return json(res, 404, { error: "no such line" });
    const planner = line.workers.get(parts[5]);
    if (!planner) return json(res, 404, { error: `no such instance: '${parts[5]}'` });
    const name = parts[7];
    const graph = line.graph;
    if (!graph || !has(graph.interactions, name)) return json(res, 404, { error: `no such interaction: '${name}'` });
    if (graph.interactions[name].trigger === "complete") {
      return json(res, 405, { error: "the router performs this interaction" });
    }
    readBody(req, res, (err, rawBody) => {
      if (err || rawBody === null || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        return json(res, 400, { error: "expected a JSON object {to?, ...fields}" });
      }
      if (line.deleted || lines.get(line.id) !== line) return json(res, 404, { error: "no such line" });
      // The state is read again here: the body arrives later than the first examination.
      if (!(planner.status === "running" || planner.child) || !fragmentOfPlanner(line, planner)
        || !has(graph.nodes, planner.node)) {
        return json(res, 403, { error: "the caller is not a running fragment planner of this line" });
      }
      const out = runInteraction(line, { callerNode: planner.node, callerWorker: planner, name, rawBody });
      json(res, out.status, out.body);
    });
    return;
  }

  if (req.method === "POST" && parts[0] === "api" && parts[1] === "protocol" && parts[2] === "lines"
    && parts[4] === "integration") {
    const line = lines.get(parts[3]);
    markDeprecated(res, parts[3]);
    if (!line) return json(res, 404, { error: "no such line" });
    if (!line.planApproved) return json(res, 409, { error: "plan not approved" });
    if (runningCount(line) >= WORKER_CAP) {
      return json(res, 409, { error: `cap reached: ${WORKER_CAP} workers/validators are running concurrently - wait for completions first` });
    }
    readBody(req, res, (err, body) => {
      if (err || !body || typeof body.prompt !== "string" || !body.prompt.trim()) {
        return json(res, 400, { error: "expected {prompt}" });
      }
      // The body arrives later than the first examination. Examine again
      // here: this callback is synchronous until line.workers.set.
      if (line.deleted || lines.get(line.id) !== line) return json(res, 404, { error: "no such line" });
      const integrationNode = integrationNodeFor(line.graph);
      if (!aliasSupportsStart(line.graph, integrationNode)) {
        return unsupportedAlias(res, "POST /api/protocol/lines/:id/integration", "start");
      }
      const out = startInstance(line, integrationNode, { instructions: body.prompt });
      if (!out.ok) return sendFailure(res, out);
      json(res, 201, out.response);
    });
    return;
  }

  if (req.method === "POST" && parts[0] === "api" && parts[1] === "protocol" && parts[2] === "workers"
    && parts[4] === "evidence") {
    let line = null, worker = null;
    for (const l of lines.values()) {
      const w = l.workers.get(parts[3]);
      if (w) { line = l; worker = w; break; }
    }
    if (!worker) return json(res, 404, { error: "no such worker" });
    readBody(req, res, (err, body) => {
      if (err || !body || typeof body.useCase !== "string" || !body.useCase.trim()
        || typeof body.file !== "string" || !body.file.trim()) {
        return json(res, 400, { error: "expected {useCase, file}" });
      }
      let record;
      try {
        if (Array.isArray(body.steps)) {
          record = validateShowcase(worker.worktreePath, body);
        } else {
          const video = checkedFile(worker.worktreePath, body.file, "video");
          if (video.size < 1024) throw new Error("video file is suspiciously small - register only finalized recordings");
          if (typeof body.useCase !== "string" || !body.useCase.trim()) throw new Error("expected {useCase, file}");
          record = { kind: "video", useCase: body.useCase.trim(), path: video.path,
            name: path.basename(video.path) };
        }
      } catch (error) {
        return json(res, 400, { error: error.message });
      }
      const id = crypto.randomUUID();
      // The router owns attempt identity. Do not accept a client-supplied
      // attemptId, because that could make old evidence current again. A
      // worker without run state has no attempt: reject instead of storing
      // evidence that can never count as a verified current attempt.
      const attemptId = currentAttemptId(worker);
      if (!attemptId) {
        return json(res, 409, { error: "worker has no current attempt; evidence must belong to a run started by the router" });
      }
      if (!line.evidence) line.evidence = new Map();
      line.evidence.set(id, { id, ...record, by: worker.id, byName: worker.name,
        byRole: evidenceRole(worker), at: Date.now(), attemptId });
      saveLine(line);
      slog("info", "evidence.registered", { lineId: line.id, evidenceId: id,
        useCase: preview(body.useCase, 120), file: body.file.trim(), by: worker.name });
      json(res, 201, { evidenceId: id, attemptId });
    });
    return;
  }

  if (req.method === "GET" && parts[0] === "api" && parts[1] === "lines" && parts[3] === "evidence"
    && parts.length === 4) {
    const line = lines.get(parts[2]);
    if (!line) return json(res, 404, { error: "no such line" });
    const all = [...(line.evidence || new Map()).values()];
    const current = all.filter((e) => isCurrentEvidence(line, e));
    const history = all.filter((e) => !isCurrentEvidence(line, e));
    const resolveAuthor = (workerId) => line.workers.get(workerId);
    const newestFirst = (a, b) => Number(b.at) - Number(a.at);
    const items = current.map((e) => publicEvidence(line.id, e, resolveAuthor)).sort(newestFirst);
    const historical = history.map((e) => publicEvidence(line.id, e, resolveAuthor)).sort(newestFirst);
    const currentAttemptIds = {};
    for (const worker of line.workers.values()) {
      const attemptId = currentAttemptId(worker);
      if (attemptId) currentAttemptIds[worker.id] = attemptId;
    }
    const uniqueAttemptIds = [...new Set(items.map((item) => item.attemptId).filter(Boolean))];
    return json(res, 200, { items, history: historical,
      currentAttemptId: uniqueAttemptIds.length === 1 ? uniqueAttemptIds[0] : null,
      currentAttemptIds });
  }

  if (req.method === "GET" && parts[0] === "api" && parts[1] === "lines" && parts[3] === "evidence"
    && parts.length === 8 && parts[5] === "steps" && parts[7] === "screenshot") {
    const line = lines.get(parts[2]);
    if (!line) return json(res, 404, { error: "no such line" });
    const item = (line.evidence || new Map()).get(parts[4]);
    const index = Number(parts[6]);
    if (!item || item.kind !== "showcase" || !Number.isInteger(index)
      || index < 0 || index >= item.steps.length) return json(res, 404, { error: "no such screenshot" });
    const screenshot = item.steps[index].screenshot;
    if (!fs.existsSync(screenshot)) return json(res, 404, { error: "screenshot file is gone" });
    const contentType = /\.png$/i.test(screenshot) ? "image/png" : "image/jpeg";
    res.writeHead(200, { "Content-Type": contentType, "Cache-Control": "no-cache" });
    fs.createReadStream(screenshot).pipe(res);
    return;
  }

  if (req.method === "GET" && parts[0] === "api" && parts[1] === "lines" && parts[3] === "evidence"
    && parts.length === 6 && parts[5] === "video") {
    const line = lines.get(parts[2]);
    if (!line) return json(res, 404, { error: "no such line" });
    const item = (line.evidence || new Map()).get(parts[4]);
    if (!item) return json(res, 404, { error: "no such evidence" });
    if (!fs.existsSync(item.path)) return json(res, 404, { error: "evidence file is gone" });
    const size = fs.statSync(item.path).size;
    const range = req.headers.range;
    if (range) {
      const m = range.match(/bytes=(\d+)-(\d*)/);
      const start = m ? Number(m[1]) : 0;
      const end = (m && m[2]) ? Math.min(Number(m[2]), size - 1) : size - 1;
      if (start >= size) {
        res.writeHead(416, { "Content-Range": `bytes */${size}` });
        return res.end();
      }
      res.writeHead(206, {
        "Content-Type": "video/webm",
        "Content-Length": end - start + 1,
        "Content-Range": `bytes ${start}-${end}/${size}`,
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-cache",
      });
      fs.createReadStream(item.path, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, {
      "Content-Type": "video/webm",
      "Content-Length": size,
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-cache",
    });
    fs.createReadStream(item.path).pipe(res);
    return;
  }

  if (req.method === "POST" && parts[0] === "api" && parts[1] === "lines" && parts[3] === "interrupt"
    && parts.length === 4) {
    readBody(req, res, (err, body) => {
      const keys = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : [];
      if (err || keys.length !== 1 || keys[0] !== "runId" || typeof body.runId !== "string" || !body.runId.trim()) {
        return json(res, 400, { error: "expected {runId} with a non-empty string runId" });
      }
      // Validation and stop run in one synchronous section: no await between them.
      const line = lines.get(parts[2]);
      if (!line) return json(res, 404, { error: "no such line" });
      if (line.compacting) return json(res, 409, { error: "the planner is compacting - retry when it is idle" });
      if (line.status !== "running") return json(res, 409, { error: "the planner is idle - nothing to interrupt" });
      if (line.activePlannerRun && line.activePlannerRun.intentionalStop) {
        return json(res, 409, { error: "the planner run is already stopping" });
      }
      if (!line.activePlannerRun || line.activePlannerRun.runId !== body.runId) {
        return json(res, 409, { error: "runId is not the active planner run - refresh the line state and retry" });
      }
      const stop = stopPlannerRun(line, body.runId);
      if (!stop.ok) {
        return json(res, 409, { error: stop.reason === "already-stopping"
          ? "the planner run is already stopping"
          : "the planner run is no longer active - refresh the line state and retry" });
      }
      return json(res, 202, { runId: stop.runId });
    });
    return;
  }

  if (req.method === "POST" && parts[0] === "api" && parts[1] === "lines" && parts[3] === "compact"
    && parts.length === 4) {
    const line = lines.get(parts[2]);
    if (!line) return json(res, 404, { error: "no such line" });
    if (line.compacting) return json(res, 409, { error: "the planner is already compacting" });
    if (line.status === "running") return json(res, 409, { error: "the planner is running - compact when it is idle" });
    if (!line.sessionId) return json(res, 409, { error: "the planner has no session to compact" });
    compactPlanner(line, "manual");
    return json(res, 202, { compacting: true });
  }

  if (req.method === "POST" && parts[0] === "api" && parts[1] === "protocol" && parts[2] === "workers"
    && parts[4] === "compact") {
    let line = null, worker = null;
    for (const l of lines.values()) {
      const w = l.workers.get(parts[3]);
      if (w) { line = l; worker = w; break; }
    }
    if (!worker) return json(res, 404, { error: "no such worker" });
    if (worker.role !== "implementor") {
      return json(res, 409, { error: "validators are fresh each run - nothing to compact" });
    }
    if (worker.compacting) return json(res, 409, { error: "worker is already compacting" });
    if (worker.child) return json(res, 409, { error: "worker is running - compact when it is idle" });
    if (!worker.sessionId) return json(res, 409, { error: "worker has no session to compact" });
    if (!worker.prompt) {
      return json(res, 409, { error: "the worker brief was not kept for this worker (created before compaction support), so a fresh session cannot be seeded" });
    }
    compactWorker(line, worker, "manual");
    return json(res, 202, { compacting: true });
  }

  if (req.method === "POST" && parts[0] === "api" && parts[1] === "protocol" && parts[2] === "workers"
    && parts[4] === "continue") {
    let line = null, worker = null;
    for (const l of lines.values()) {
      const w = l.workers.get(parts[3]);
      if (w) { line = l; worker = w; break; }
    }
    markDeprecated(res, line ? line.id : null);
    if (!worker) return json(res, 404, { error: "no such worker" });
    const blockedNow = deliverBlocker(line, worker);
    if (blockedNow) return json(res, blockedNow.status, { error: blockedNow.error });
    const feedback = line.graph && line.graph.interactions
      && Object.prototype.hasOwnProperty.call(line.graph.interactions, "feedback")
      ? line.graph.interactions.feedback : null;
    if (!feedback || feedback.effect !== "deliver"
      || !graphHasEdge(line.graph, line.graph.start, worker.node, "feedback")) {
      return unsupportedAlias(res, "POST /api/protocol/workers/:id/continue", "feedback");
    }
    readBody(req, res, (err, body) => {
      if (err || !body || typeof body.prompt !== "string" || !body.prompt.trim()) {
        return json(res, 400, { error: "expected {prompt}" });
      }
      // Alias of the feedback interaction: prompt becomes instructions.
      let prompt;
      try {
        prompt = renderDeliverMessage(feedback, { instance: worker.id, instructions: body.prompt },
          line.graph.start, worker.node);
      } catch (e) {
        return json(res, 500, { error: `the interaction 'feedback' cannot be rendered: ${e.message}` });
      }
      const out = deliverToInstance(line, worker, prompt, { logText: body.prompt });
      if (!out.ok) return json(res, out.status, { error: out.error });
      json(res, 202, { queued: true, compacting: out.compacting });
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/lines") {
    return json(res, 200, { lines: [...lines.values()].map(lineSummary) });
  }

  if (req.method === "GET" && parts[0] === "api" && parts[1] === "lines" && parts[3] === "preview") {
    const line = lines.get(parts[2]);
    if (!line) return json(res, 404, { error: "no such line" });
    try { return json(res, 200, previewForLine(line)); }
    catch { return json(res, 200, { eligible: false, reason: "Preview instructions are unavailable." }); }
  }

  if (req.method === "GET" && parts[0] === "api" && parts[1] === "lines"
    && ((parts.length === 4 && parts[3] === "transcript")
      || (parts.length === 6 && parts[3] === "workers" && parts[5] === "transcript"))) {
    const line = lines.get(parts[2]);
    if (!line) return json(res, 404, { error: "no such line" });
    const worker = parts.length === 6 ? line.workers.get(parts[4]) : null;
    if (parts.length === 6 && !worker) return json(res, 404, { error: "no such worker" });
    const cfg = worker ? workerSettings(line, worker) : plannerSettings(line);
    const target = worker || line;
    const harness = worker ? worker.harness || cfg.harness
      : line.sessionCfg?.harness || line.plannerHarness || cfg.harness;
    res.setHeader("Cache-Control", "no-store");
    const entry = getHarness(harness);
    const options = entry
      ? { entry, ctx: buildCtx({ entry, env: process.env, log: slog, sdk: HARNESS_SDK }), log: slog }
      : undefined;
    loadTranscript({ harness, sessionId: target.sessionId,
      workdir: worker ? worker.worktreePath || line.workdir : line.workdir,
      transcript: target.transcript }, options).then((history) => {
      if (!res.destroyed) json(res, 200, history);
    }).catch((error) => {
      slog("error", "transcript.load-failed", { lineId: line.id, workerId: worker?.id, error: String(error.message) });
      if (!res.destroyed) json(res, 500, { error: "Could not load chat history" });
    });
    return;
  }

  if (req.method === "GET" && parts[0] === "api" && parts[1] === "lines"
    && parts[3] === "workers" && parts[5] === "scope" && parts.length === 6) {
    const line = lines.get(parts[2]);
    if (!line) return json(res, 404, { error: "no such line" });
    const worker = line.workers.get(parts[4]);
    if (!worker) return json(res, 404, { error: "no such worker" });
    res.setHeader("Cache-Control", "no-store");
    return json(res, 200, { ...scopeFields(worker, line.workers),
      scopeRevision: scopeSummary(worker, line.workers).scopeRevision });
  }

  if (req.method === "GET" && url.pathname === "/api/events") {
    dashboardLive.attach(req, res, function* () {
      const currentLines = [...lines.values()];
      yield ["snapshot_begin", null, { lines: currentLines.map(lineSummary) }];
      for (const line of currentLines) {
        if (!line.deleted) yield ["state", line.id, dashboardStateForLine(line)];
      }
      yield ["snapshot_end", null, {}];
    });
    return;
  }

  // Deprecated compatibility endpoint. The dashboard uses /api/events instead.
  if (req.method === "GET" && parts[0] === "api" && parts[1] === "lines" && parts[3] === "events") {
    const line = lines.get(parts[2]);
    if (!line) return json(res, 404, { error: "no such line" });
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache",
      "Connection": "keep-alive", "X-Accel-Buffering": "no" });
    line.clients.add(res);
    slog("info", "sse.open", { lineId: line.id, clients: line.clients.size });
    sseSend(res, "state", dashboardStateForLine(line));
    req.on("close", () => {
      line.clients.delete(res);
      slog("info", "sse.close", { lineId: line.id, clients: line.clients.size });
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/") {
    try {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(fs.readFileSync(INDEX_HTML));
    } catch {
      return json(res, 404, { error: "not found" });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/pipelines") {
    try {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(fs.readFileSync(path.join(__dirname, "web", "pipelines.html")));
    } catch {
      return json(res, 404, { error: "not found" });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/favicon.svg") {
    try {
      res.writeHead(200, { "Content-Type": "image/svg+xml" });
      res.end(fs.readFileSync(path.join(__dirname, "web", "favicon.svg")));
    } catch {
      return json(res, 404, { error: "not found" });
    }
    return;
  }

  if (req.method === "GET" && (url.pathname === "/pipeline-ui.js" || url.pathname === "/registry-ui.js"
    || url.pathname === "/markdown-renderer.js" || url.pathname === "/registry-ui-extra.js"
    || url.pathname === "/pipelines-page.js" || url.pathname === "/pipeline-canvas.js" || url.pathname === "/pipeline-inspector.js" || url.pathname === "/worker-scope.js"
    || url.pathname === "/registry-line.js")) {
    try {
      res.writeHead(200, { "Content-Type": "application/javascript" });
      res.end(fs.readFileSync(path.join(__dirname, "web", url.pathname.slice(1))));
    } catch {
      return json(res, 404, { error: "not found" });
    }
    return;
  }

  if (registryRoutes.handle(req, res, url, parts, json)) return;

  json(res, 404, { error: "not found" });
};

// One error boundary for all routes. A route bug answers 500 and the
// router continues to supervise the other pipelines.
const requestHandler = (req, res) => {
  try {
    const out = routeRequest(req, res);
    if (out && typeof out.then === "function") out.catch((err) => handlerFailed(req, res, err));
  } catch (err) {
    handlerFailed(req, res, err);
  }
};

const server = http.createServer(requestHandler);
let secureServer = null;

setInterval(() => {
  for (const line of lines.values()) {
    for (const res of line.clients) {
      try { res.write(": ping\n\n"); } catch {}
    }
  }
}, 25000).unref();

function shutdown() {
  slog("info", "server.shutdown", { lines: lines.size });
  dashboardLive.close();
  for (const line of lines.values()) {
    if (line.child) line.child.kill("SIGTERM");
    for (const w of line.workers.values()) if (w.child) w.child.kill("SIGTERM");
    for (const res of line.clients) res.end();
  }
  const listeners = [server, ...(secureServer ? [secureServer] : [])];
  let remaining = listeners.length;
  for (const listener of listeners) listener.close(() => {
    if (--remaining === 0) process.exit(0);
  });
  setTimeout(() => process.exit(0), 1000).unref();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

function loadLines() {
  fs.mkdirSync(LINES_DIR, { recursive: true });
  for (const entry of fs.readdirSync(LINES_DIR, { withFileTypes: true })) {
    if (!isLineDirectory(entry)) continue;
    const metadataPath = path.join(LINES_DIR, entry.name, "line.json");
    if (!fs.existsSync(metadataPath)) {
      slog("error", "boot.line-quarantined", { directory: entry.name, reason: "line.json is missing" });
      continue;
    }
    try {
      const meta = normalizeLine(JSON.parse(fs.readFileSync(metadataPath, "utf8")), DEFAULT_PIPELINE, {
        log: slog,
        // The report of a completed worker, rendered as workerClosed renders it.
        renderReport: (worker, m) => {
          if (!kindOfNode(m.graph, worker.node)) return null;
          const source = worker.validates ? (m.workers || []).find((x) => x.id === worker.validates) || null : null;
          const item = renderReports({ graph: m.graph, worker, report: worker.lastRunText || "", timedOut: false,
            source }).find((r) => r.target === "starter");
          return item ? item.text : null;
        } });
      // Lines saved with an implicit "primary" repo adopt their workdir clone in place.
      const migration = adoptLegacyWorkdir(meta, path.join(LINES_DIR, entry.name));
      if (migration.adopted) {
        slog("info", "boot.repo-adopted", { lineId: meta.id, name: migration.adopted.name,
          path: migration.adopted.path, url: migration.adopted.url });
      }
      const workerRepo = (w) => (!w.repo || w.repo === "primary") && w.kind !== "integration"
        ? migration.workerRepo : w.repo || null;
      const workers = new Map();
      for (const w of meta.workers || []) {
        if (w.runner === "fragment") {
          workers.set(w.id, { ...restoreFragmentRun(w, meta.id), ...memberFieldsOf(w) });
          continue;
        }
        if (w.role === "validator") continue;
        if (w.runner === "wait") { workers.set(w.id, { ...restoreWait(w, meta.id), ...memberFieldsOf(w) }); continue; }
        workers.set(w.id, { id: w.id, lineId: meta.id, name: w.name,
          role: w.role === "coordinator" ? "coordinator" : "implementor",
          validates: null, prompt: typeof w.prompt === "string" ? w.prompt : null,
          rolePrompt: typeof w.rolePrompt === "string" && w.rolePrompt ? w.rolePrompt : null,
          taskPrompt: typeof w.taskPrompt === "string" && w.taskPrompt ? w.taskPrompt : null,
          kind: w.kind || "standard", verdict: w.verdict || null,
          context: restoreContextStats(w.context),
          handoff: typeof w.handoff === "string" ? w.handoff : null,
          persona: PERSONAS.includes(w.persona) ? w.persona : "backend",
          repo: workerRepo(w),
          node: w.node || null, acceptedRuns: Array.isArray(w.acceptedRuns) ? w.acceptedRuns : [],
          harness: w.harness || null, model: w.model || null, effort: w.effort || null,
          overrides: overridesOf(w),
          lastError: w.lastError || null,
          sessionId: w.sessionId,
          worktreePath: w.worktreePath
            || path.join(LINES_DIR, "worktrees", meta.id, sanitizeName(w.name)),
          branch: w.branch, status: w.status === "running" ? "stopped" : w.status,
          stopRequested: false, child: null, transcript: restoreWorkerTranscript(w.transcript), lastRunText: w.lastRunText || "",
          runGeneration: Number.isInteger(w.runGeneration) ? w.runGeneration : 0,
          activeInvocationId: w.activeInvocationId || null,
          lastCompletedInvocationId: w.lastCompletedInvocationId || null,
          baseCommit: w.baseCommit || null, changeset: w.changeset || null,
          validatedCommit: w.validatedCommit || null,
          ...memberFieldsOf(w), ...restorePendingWakes(w), ...baseFields(w), ...restoreChain(w) });
      }
      for (const w of meta.workers || []) {
        if (w.role !== "validator" || w.runner === "fragment") continue;
        const impl = workers.get(w.validates);
        if (!impl && w.kind !== "integration") continue;
        workers.set(w.id, { id: w.id, lineId: meta.id, name: w.name,
          role: "validator", node: w.node || null, validates: w.validates, prompt: w.kind === "integration" && typeof w.prompt === "string" ? w.prompt : null,
          rolePrompt: w.kind === "integration" && typeof w.rolePrompt === "string" && w.rolePrompt ? w.rolePrompt : null,
          taskPrompt: w.kind === "integration" && typeof w.taskPrompt === "string" && w.taskPrompt ? w.taskPrompt : null, kind: w.kind || "standard", verdict: w.verdict || null,
          validationSource: w.validationSource || null, validationCriteria: w.validationCriteria || null,
          validatedCommit: w.validatedCommit || null,
          ...(w.runner === "script" ? { runner: "script", scriptSpec: w.scriptSpec || null,
            checkedCommit: w.checkedCommit || null,
            checkResults: Array.isArray(w.checkResults) ? w.checkResults : [] } : {}),
          afterChecks: Array.isArray(w.afterChecks) ? w.afterChecks : [],
          persona: PERSONAS.includes(w.persona) ? w.persona : "backend",
          repo: impl ? impl.repo : workerRepo(w),
          integration: w.integration || null,
          harness: w.harness || null, model: w.model || null, effort: w.effort || null,
          overrides: overridesOf(w),
          lastError: w.lastError || null,
          sessionId: w.sessionId,
          worktreePath: w.worktreePath
            || (impl ? impl.worktreePath
              : path.join(LINES_DIR, "worktrees", meta.id, sanitizeName(w.name))),
          branch: w.branch,
          status: w.status === "running" ? "stopped" : w.status,
          stopRequested: false, child: null, transcript: restoreWorkerTranscript(w.transcript), lastRunText: w.lastRunText || "",
          runGeneration: Number.isInteger(w.runGeneration) ? w.runGeneration : 0,
          activeInvocationId: w.activeInvocationId || null,
          lastCompletedInvocationId: w.lastCompletedInvocationId || null,
          baseCommit: w.baseCommit || null, changeset: w.changeset || null,
          validatedCommit: w.validatedCommit || null,
          ...memberFieldsOf(w), ...baseFields(w) });
      }
      const started = meta.started === true || !!meta.sessionId;
      const inventory = new Map();
      for (const i of meta.inventory || []) {
        inventory.set(i.id, { id: i.id, kind: i.kind, name: i.name, by: i.by,
          ref: i.ref, keep: !!i.keep, status: "stopped" });
      }
      const hadLegacyRequestIds = (meta.plannerQueue || []).some((request) => !request || typeof request.id !== "string" || !request.id)
        || (meta.activePlannerRequest && !meta.activePlannerRequest.id);
      const line = { id: meta.id, name: meta.name, sessionId: meta.sessionId,
        context: restoreContextStats(meta.context),
        handoff: typeof meta.handoff === "string" ? meta.handoff : null,
        sessionCfg: meta.sessionCfg && typeof meta.sessionCfg.harness === "string" ? meta.sessionCfg : null,
        rolePrompt: typeof meta.rolePrompt === "string" && meta.rolePrompt ? meta.rolePrompt : null,
        initialBrief: meta.initialBrief && typeof meta.initialBrief.full === "string"
          && typeof meta.initialBrief.task === "string" ? meta.initialBrief : null,
        graph: meta.graph, nodeSettings: meta.nodeSettings || {},
        repos: new Map(migration.repos.map((r) => [r.name, r])), repoFragments: meta.repoFragments,
        workdir: path.join(LINES_DIR, entry.name),
        status: ["standby", "idle", "running", "attention", "failed"].includes(meta.status)
          ? meta.status : (started ? "idle" : "standby"),
        error: meta.error === true, lastError: meta.lastError || null,
        queue: restorePlannerRequests(meta.plannerQueue), activePlannerRequest: null,
        activePlannerRun: null, runId: null, stopPlannerRun,
        knownNoticeIds: restoreKnownNoticeIds(meta.knownNoticeIds),
        started, pendingHandoffs: restorePendingHandoffs(meta.pendingHandoffs),
        planApproved: meta.planApproved === true, workers, inventory,
        evidence: new Map((meta.evidence || []).map((e) => [e.id, e])),
        clients: new Set(), transcript: [] };
      const activeRequest = restorePlannerRequest(meta.activePlannerRequest);
      // An active request can also be present in the persisted queue when a
      // save happened between dequeue and dispatch. Deduplicate only by its
      // durable identity. Text is not an identity: two user submissions may
      // be identical, and legacy records receive distinct IDs on restore.
      if (activeRequest && !line.queue.some((request) => request.id === activeRequest.id)) {
        line.queue.unshift(activeRequest);
      }
      // Old lines: detect once for each repo without a snapshot. Then expand the graph.
      let detected = false;
      for (const repo of line.repos.values()) {
        if (line.repoFragments[repo.name]) continue;
        detectFragmentsFor(line, repo);
        detected = true;
      }
      expandLineGraph(line);
      lines.set(meta.id, line);
      if (detected) saveLine(line);
      const hadRunning = (meta.workers || []).some((w) => w.status === "running");
      if (hadRunning) {
        slog("info", "boot.stale-running", { lineId: meta.id,
          workers: (meta.workers || []).filter((w) => w.status === "running").map((w) => w.name) });
        saveLine(line);
      }
      if (hadLegacyRequestIds) saveLine(line);
      // No planner process survives a restart. Keep durable approval/failure
      // states, but recover stale running status before replaying queued work.
      const restoredStatus = !started ? "standby"
        : meta.status === "failed" || meta.status === "attention" ? meta.status : "idle";
      transitionPlannerStatus(line, restoredStatus, meta.lastError, { broadcastState: false });
      saveLine(line);
      if (line.queue.length) pump(line);
      waitRuntime.recoverAfterLoad(line);
      // Before the chain: a lost member fails its fragment with its own reason.
      fragmentRuntime.recoverAfterLoad(line);
      chain.recoverAfterLoad(line);
    } catch (error) {
      slog("error", "boot.line-load-failed", { directory: entry.name, error: String(error.message || error) });
      console.error(`line ${entry.name} did not load and is quarantined: its containers are kept`);
    }
  }
}

if (require.main === module) {
  // A promise rejection that no route catches must not stop the supervisor.
  process.on("unhandledRejection", (err) => {
    slog("error", "process.unhandled_rejection", { error: String((err && err.stack) || err) });
  });
loadLines();
// Boot sweep: remove ONLY containers of lines that this store deleted
// (tombstones in LINES_DIR/.deleted). A line that is absent, corrupt, or
// owned by another router is never proof of deletion.
(function bootCleanup() {
  let deleted = [];
  try { deleted = fs.readdirSync(TOMBSTONE_DIR); } catch {}
  for (const lineId of deleted) {
    dockerRun(["ps", "-aq", "--filter", `label=duck.line=${lineId}`], (out) => {
      if (out == null) return;
      const containers = out.split(/\s+/).filter(Boolean);
      // Forget the tombstone only after Docker shows no container for it.
      if (!containers.length) {
        try { fs.rmSync(path.join(TOMBSTONE_DIR, lineId), { force: true }); } catch {}
        return;
      }
      slog("info", "docker.boot-reap", { lineId, count: containers.length,
        containers: containers.map((c) => c.slice(0, 12)) });
      dockerRun(["rm", "-fv", ...containers]);
    });
  }
})();
slog("info", "server.boot", { lines: lines.size,
  workers: [...lines.values()].reduce((n, l) => n + l.workers.size, 0),
  port: PORT, httpsPort: HTTPS_PORT || null, logMaxBytes: LOG_MAX_BYTES, logKeep: LOG_KEEP });
if (!["127.0.0.1", "::1", "localhost"].includes(ROUTER_HOST)) {
  slog("warn", "server.remote_bind", { host: ROUTER_HOST,
    note: "no authentication: any peer that reaches this address can run agents" });
}
server.listen(PORT, ROUTER_HOST, () => slog("info", "server.listen", { port: PORT, host: ROUTER_HOST }));
startRegistryLoops();

if (HTTPS_PORT) {
  if (!TLS_KEY || !TLS_CERT) {
    throw new Error("HTTPS_PORT requires TLS_KEY and TLS_CERT paths");
  }
  secureServer = http2.createSecureServer({
    key: fs.readFileSync(path.resolve(TLS_KEY)),
    cert: fs.readFileSync(path.resolve(TLS_CERT)),
    allowHTTP1: true,
  }, requestHandler);
  secureServer.listen(HTTPS_PORT, ROUTER_HOST, () => {
    slog("info", "server.https_listen", { port: HTTPS_PORT, protocol: "h2" });
  });
}
}

module.exports = { tellStarter, setFragmentDelivery, broadcast, registryIdle, stopRegistryLoopsForTest, compactPlanner, saveLine, loadLines, restoreWorkerTranscript, normalizeWorkerTranscriptEntry, stopPlannerRun, pump, spawnWorker, deliverToInstance, drainPendingHandoffs: (line) => chain.drainPendingHandoffs(line), waitRuntime, dashboardStateForLine, requestHandler, lines,
  createServer: () => server,
  setSpawnForTest: (fn) => { spawnProcess = fn; },
  setLifecycleHooksForTest: (hooks) => { lifecycleTestHooks = hooks; },
  setTimerForTest: (clock) => { timerApi = clock || { setTimeout, clearTimeout }; } };
