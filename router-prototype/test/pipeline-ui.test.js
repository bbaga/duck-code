"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const {
  EFFORT_LEVELS,
  PI_HARNESS_ID,
  harnessHasProviders,
  providerDetailUrl,
  providerFromModel,
  authStatusText,
  VIBE_HARNESS_ID,
  filterInstalled,
  findHarness,
  normalizeOptions,
  mergeModelOptions,
  parseCommaSeparatedModels,
  authModeOptions,
  baseModelOptions,
  piDetailModels,
  modelOptionsForPhase,
  piDetailUrl,
  piProviderFromModel,
  authModeSelectState,
  piDetailApply,
  piAuthStatusText,
  createRequestTracker,
  fetchPiDetail,
  clearHarnessState,
  clearProviderState,
  authBadge,
  harnessOptionLabel,
  pluginProblemsSummary,
  isFailedValidator,
  shouldHideValidator,
  shouldShowIntegrationValidator,
  attentionIndicator,
  promptKeyAction,
} = require("../web/pipeline-ui.js");
const pipelineUiModule = require("../web/pipeline-ui.js");

test("attention indicators cover planner and worker states with error precedence", () => {
  assert.equal(attentionIndicator({ attention: true }), "attention");
  assert.equal(attentionIndicator({ needsAttention: true }), "attention");
  assert.equal(attentionIndicator({ humanIntervention: true }), "attention");
  assert.equal(attentionIndicator({ status: "blocked" }), "attention");
  assert.equal(attentionIndicator({ status: "failed", attention: true }), "error");
  assert.equal(attentionIndicator({ lastError: "worker failed", needsAttention: true }), "error");
  assert.equal(attentionIndicator({ status: "completed" }), null);
});

test("planner rendering passes human intervention to the attention indicator", () => {
  const html = fs.readFileSync(path.join(__dirname, "../web/index.html"), "utf8");
  assert.match(html, /plannerHumanIntervention: line\.humanIntervention === true/);
  assert.match(html, /humanIntervention: st\.plannerHumanIntervention/);
  assert.match(html, /const plannerMarker = markerState\(plannerState\)/);
  assert.match(html, /pd\.className = "dot " \+ plannerMarker\.className/);
  assert.equal(attentionIndicator({ humanIntervention: true }), "attention");
  assert.equal(attentionIndicator({ humanIntervention: true, error: true }), "error");
});

test("pipeline marker precedes the name and shares line-list state", () => {
  const html = fs.readFileSync(path.join(__dirname, "../web/index.html"), "utf8");
  assert.match(html, /head\.append\(dot, name,/);
  assert.match(html, /for \(const marker of \[st\.dot, st\.entryDot\]\)/);
  assert.match(html, /const markerStateValue = lineMarkerState\(statusMarkerState\(st\), \[\.\.\.st\.workers\.values\(\)\]\)/);
  assert.match(html, /\.dot\.marker-yellow \{ background:/);
  assert.deepEqual([
    pipelineUiModule.markerState({ status: "standby" }).color,
    pipelineUiModule.markerState({ status: "idle" }).color,
    pipelineUiModule.markerState({ status: "running" }).color,
    pipelineUiModule.markerState({ attention: true }).color,
    pipelineUiModule.markerState({ status: "failed", attention: true }).color,
  ], ["gray", "green", "blue", "yellow", "red"]);
});

test("narrow status events preserve omitted marker flags and full state replaces them", () => {
  const html = fs.readFileSync(path.join(__dirname, "../web/index.html"), "utf8");
  assert.match(html, /Narrow status events may omit marker fields/);
  assert.match(html, /hasOwnProperty\.call\(data, "attention"\)/);
  assert.match(html, /hasOwnProperty\.call\(data, "error"\)/);
  assert.match(html, /Full state is authoritative and replaces all stale marker flags/);
});

test("pipeline markup supports wrapped names", () => {
  const html = fs.readFileSync(path.join(__dirname, "../web/index.html"), "utf8");
  assert.match(html, /\.lineentry \.lname[^}]*overflow-wrap: anywhere/);
  assert.match(html, /\.gnode \.nodeName[^}]*text-overflow: ellipsis/);
});

test("prompt key action handles Enter, newlines, and composition", () => {
  assert.equal(promptKeyAction({ key: "Enter" }), "send");
  assert.equal(promptKeyAction({ key: "Enter", shiftKey: true }), "newline");
  assert.equal(promptKeyAction({ key: "Enter", isComposing: true }), "ignore");
  assert.equal(promptKeyAction({ key: "Enter", keyCode: 229 }), "ignore");
  assert.equal(promptKeyAction({ key: "a" }), "ignore");
});

test("preview eligibility accepts only available passing integration data", () => {
  const passing = { kind: "integration", status: "completed", verdict: "pass" };
  const preview = { eligible: true, availability: "available", steps: [{ command: "npm run dev" }] };
  assert.deepEqual(pipelineUiModule.previewForIntegration(passing, preview), preview);
  for (const worker of [
    { ...passing, verdict: "fail" }, { ...passing, status: "failed" },
    { ...passing, status: "stopped" }, { ...passing, status: "running" },
    { ...passing, kind: "validator" },
  ]) {
    const result = pipelineUiModule.previewForIntegration(worker, preview);
    if (worker.kind === "integration") assert.equal(result.eligible, false);
    else assert.equal(result, null);
  }
  assert.equal(pipelineUiModule.previewForIntegration(passing, { ...preview, stale: true }).eligible, false);
  assert.equal(pipelineUiModule.previewForIntegration(passing, { ...preview, availability: "unsupported" }).eligible, false);
  assert.equal(pipelineUiModule.previewForIntegration(passing, { eligible: true, availability: "available", steps: [] }).eligible, true);
  const staleWorker = { ...passing, status: "running" };
  assert.equal(pipelineUiModule.previewForIntegration(staleWorker, preview).eligible, false);
});

test("structured preview steps keep descriptions separate from sanitized copy commands", () => {
  const html = fs.readFileSync(path.join(__dirname, "../web/index.html"), "utf8");
  const render = html.slice(html.indexOf("function renderPreviewPanel"), html.indexOf("function selectNode"));
  assert.match(render, /phaseNames = \{ prerequisites: "Prerequisites", revision: "Get revision", install: "Install", run: "Run", verify: "Verify", stop: "Stop" \}/);
  assert.match(render, /label\.textContent = number \+ .*step\.description/);
  assert.match(render, /sanitizePreviewCommand\(step\.command\)/);
  assert.match(render, /navigator\.clipboard\.writeText\(command\)/);
  assert.match(render, /step\.manual !== true && step\.type !== "manual"/);
  assert.match(render, /if \(command\).*Copy command/s);
  assert.match(render, /Expected outcome: /);
  assert.match(render, /textContent = limitation/);
  assert.match(render, /Confirm the correct URL before verification/);
  assert.match(render, /Confirm required environment values yourself/);
  assert.match(render, /typeof rawStep === "string" \? rawStep/);
  const clone = "git clone https://example.test/repo.git && cd repo && git checkout abc123";
  const description = "Clone the repository and select the validated revision";
  const safeCommand = pipelineUiModule.sanitizePreviewCommand(clone + "\n$ API_KEY=secret SECRET=hidden\necho sk-1234567890abcdef");
  assert.equal(safeCommand, clone + "\necho [REDACTED]");
  assert.equal(pipelineUiModule.sanitizePreviewCommand(""), "");
  assert.equal(pipelineUiModule.sanitizePreviewCommand(null), "");
  assert.ok(description && safeCommand.includes("git checkout"));
  assert.ok(!safeCommand.includes(description));
});

test("preview selection survives refreshed worker instances and copy strips shell prompts and likely secrets", () => {
  const old = [{ id: "i1", kind: "integration" }];
  const selected = pipelineUiModule.previewSelectionKey("i1");
  assert.equal(pipelineUiModule.previewSelectionExists([{ ...old[0] }], selected), true);
  assert.equal(pipelineUiModule.previewSelectionExists([{ id: "i2", kind: "integration" }], selected), false);
  const safe = pipelineUiModule.sanitizePreviewCommand("npm run dev\n$ API_KEY=abc SECRET=xyz\necho hello");
  assert.equal(safe, "npm run dev\necho hello");
  assert.equal(pipelineUiModule.sanitizePreviewCommand("<img src=x onerror=alert(1)>"), "<img src=x onerror=alert(1)>");
});

test("GET preview mapping gates real integration worker states and supports stale PASS responses", async () => {
  const worker = { id: "integration-7", kind: "integration", role: "validator", status: "completed", verdict: "PASS" };
  const payload = { eligible: true, stale: false, sourceRevision: "abc123",
    projectDirectory: "/project", expectedUrl: null, stack: "vite", directory: ".", packageManager: "npm",
    steps: ["Run npm start"], instructions: ["Run npm start"], prerequisites: ["Node"], limitations: ["Local only"], verified: true, commit: "abc123" };
  const mapped = pipelineUiModule.mapPreviewPayload(payload, { ...worker });
  assert.equal(mapped.sourceRevision, "abc123");
  assert.equal(mapped.projectDirectory, "/project");
  assert.equal(mapped.expectedUrl, null);
  assert.deepEqual(mapped.steps, [{ text: "Run npm start" }]);
  assert.equal(mapped.eligible, true);
  const response = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
  assert.deepEqual(await pipelineUiModule.fetchLinePreview({ lineId: "line/1", fetchImpl: async (url) => {
    assert.equal(url, "/api/lines/line%2F1/preview"); return response(200, payload);
  } }), { ok: true, payload });
  const missing = await pipelineUiModule.fetchLinePreview({ lineId: "line-1", fetchImpl: async () => response(404, {}) });
  assert.equal(missing.availability, "unavailable");
  const network = await pipelineUiModule.fetchLinePreview({ lineId: "line-1", fetchImpl: async () => { throw Error("offline"); } });
  assert.equal(network.availability, "unavailable");
  const stale = await pipelineUiModule.fetchLinePreview({ lineId: "line-1", fetchImpl: async () => response(200, payload), isCurrent: () => false });
  assert.deepEqual(stale, { stale: true });
  const incomplete = { ...worker, status: "running" };
  const failed = { ...worker, verdict: "FAIL" };
  assert.equal(pipelineUiModule.mapPreviewPayload(payload, incomplete), null);
  assert.equal(pipelineUiModule.mapPreviewPayload(payload, failed), null);
  assert.equal(pipelineUiModule.mapPreviewPayload(payload, { ...worker, status: "completed", verdict: "PASS" }).eligible, true);
  const missingSource = { eligible: true, stale: true, reason: "The validated commit was not recorded.", limitations: [], prerequisites: [] };
  const staleMapped = pipelineUiModule.mapPreviewPayload(missingSource, worker);
  assert.equal(staleMapped.availability, "unavailable");
  assert.equal(staleMapped.stale, true);
  assert.equal(staleMapped.eligible, false);
  const reloadWorkers = [{ ...worker }];
  assert.equal(pipelineUiModule.previewSelectionExists(reloadWorkers, pipelineUiModule.previewSelectionKey(worker.id)), true);
});

test("EFFORT_LEVELS lists low, medium, high", () => {
  assert.deepEqual(EFFORT_LEVELS, ["low", "medium", "high"]);
});

test("filterInstalled keeps only installed entries", () => {
  const harnesses = [
    { id: "vibe", installed: true, auth: "ok" },
    { id: "pi", installed: true, auth: "missing" },
    { id: "codex", installed: false, auth: "unknown" },
    { id: "claude", installed: false, auth: "missing" },
  ];
  assert.deepEqual(filterInstalled(harnesses).map((h) => h.id), ["vibe", "pi"]);
});

test("filterInstalled tolerates missing or malformed input", () => {
  assert.deepEqual(filterInstalled(undefined), []);
  assert.deepEqual(filterInstalled(null), []);
  assert.deepEqual(filterInstalled([null, { id: "x" }]), []);
});

test("authBadge returns the four states", () => {
  assert.strictEqual(authBadge({ installed: true, auth: "ok" }), "ok");
  assert.strictEqual(authBadge({ installed: true, auth: "missing" }), "missing");
  assert.strictEqual(authBadge({ installed: true, auth: "unknown" }), "unknown");
  assert.strictEqual(authBadge({ installed: false, auth: "ok" }), "not installed");
  assert.strictEqual(authBadge(undefined), "not installed");
});

test("PI_HARNESS_ID and VIBE_HARNESS_ID are stable", () => {
  assert.strictEqual(PI_HARNESS_ID, "pi");
  assert.strictEqual(VIBE_HARNESS_ID, "vibe");
});

test("findHarness returns the matching entry or null", () => {
  const harnesses = [{ id: "vibe", installed: true }, { id: "pi", installed: true }];
  assert.strictEqual(findHarness(harnesses, "pi"), harnesses[1]);
  assert.strictEqual(findHarness(harnesses, "codex"), null);
  assert.strictEqual(findHarness(undefined, "pi"), null);
  assert.strictEqual(findHarness(harnesses, undefined), null);
});

test("normalizeOptions keeps value and label pairs", () => {
  assert.deepEqual(
    normalizeOptions([{ value: "openai", label: "OpenAI" }, { value: "anthropic", label: "Anthropic" }]),
    [{ value: "openai", label: "OpenAI" }, { value: "anthropic", label: "Anthropic" }],
  );
});

test("normalizeOptions drops empty, malformed, and duplicate entries", () => {
  assert.deepEqual(
    normalizeOptions([
      { value: "", label: "empty" },
      { value: "  ", label: "blank" },
      null,
      { label: "no value" },
      { value: "a" },
      { value: "a", label: "again" },
      { value: "b", label: "  " },
    ]),
    [{ value: "a", label: "a" }, { value: "b", label: "b" }],
  );
});

test("normalizeOptions accepts plain strings and tolerates bad input", () => {
  assert.deepEqual(normalizeOptions(["x", " y "]), [{ value: "x", label: "x" }, { value: "y", label: "y" }]);
  assert.deepEqual(normalizeOptions(undefined), []);
  assert.deepEqual(normalizeOptions("nope"), []);
  assert.deepEqual(normalizeOptions([42]), []);
});

test("mergeModelOptions keeps the first occurrence of each value", () => {
  assert.deepEqual(
    mergeModelOptions(
      [{ value: "vibe/m1", label: "m1" }],
      [{ value: "vibe/m1", label: "dup" }, { value: "vibe/m2", label: "m2" }],
    ),
    [{ value: "vibe/m1", label: "m1" }, { value: "vibe/m2", label: "m2" }],
  );
});

test("parseCommaSeparatedModels splits, trims, and drops empties", () => {
  assert.deepEqual(
    parseCommaSeparatedModels("vibe/m1, vibe/m2 ,,vibe/m3,"),
    [
      { value: "vibe/m1", label: "vibe/m1" },
      { value: "vibe/m2", label: "vibe/m2" },
      { value: "vibe/m3", label: "vibe/m3" },
    ],
  );
  assert.deepEqual(parseCommaSeparatedModels(""), []);
  assert.deepEqual(parseCommaSeparatedModels(undefined), []);
  assert.deepEqual(parseCommaSeparatedModels(42), []);
});

test("authModeOptions reads the Pi authModes list", () => {
  const harnesses = [
    { id: "pi", installed: true, authModes: [{ value: "openai", label: "OpenAI" }] },
    { id: "vibe", installed: true },
  ];
  assert.deepEqual(authModeOptions(harnesses, "pi"), [{ value: "openai", label: "OpenAI" }]);
  assert.deepEqual(authModeOptions(harnesses, "vibe"), []);
  assert.deepEqual(authModeOptions([], "pi"), []);
  assert.deepEqual(authModeOptions(undefined, "pi"), []);
});

test("baseModelOptions reads models and merges modelsEnv extras", () => {
  const harnesses = [
    { id: "vibe", installed: true, models: [{ value: "vibe/m1", label: "m1" }], modelsEnv: "vibe/m2" },
    { id: "pi", installed: true },
  ];
  assert.deepEqual(baseModelOptions(harnesses, "vibe"), [
    { value: "vibe/m1", label: "m1" },
    { value: "vibe/m2", label: "vibe/m2" },
  ]);
  assert.deepEqual(baseModelOptions(harnesses, "pi"), []);
});

test("piDetailModels normalizes the detail response models", () => {
  assert.deepEqual(
    piDetailModels({ id: "pi", authMode: "openai", models: [{ value: "openai/gpt-5", label: "gpt-5" }] }),
    [{ value: "openai/gpt-5", label: "gpt-5" }],
  );
  assert.deepEqual(piDetailModels(null), []);
  assert.deepEqual(piDetailModels({}), []);
});

test("modelOptionsForPhase returns Pi detail models only after a mode selection", () => {
  const detail = { id: "pi", authMode: "openai", models: [{ value: "openai/gpt-5", label: "gpt-5" }] };
  assert.deepEqual(
    modelOptionsForPhase({ harnesses: [], harnessId: "pi", piDetail: detail }),
    [{ value: "openai/gpt-5", label: "gpt-5" }],
  );
  assert.deepEqual(modelOptionsForPhase({ harnesses: [], harnessId: "pi", piDetail: null }), []);
});

test("modelOptionsForPhase returns Vibe and Claude base models and nothing for other harnesses", () => {
  const harnesses = [
    { id: "vibe", installed: true, models: [{ value: "vibe/m1", label: "m1" }] },
    { id: "claude", installed: true, models: [{ value: "opus", label: "opus" }] },
  ];
  assert.deepEqual(
    modelOptionsForPhase({ harnesses, harnessId: "vibe", piDetail: null }),
    [{ value: "vibe/m1", label: "m1" }],
  );
  assert.deepEqual(
    modelOptionsForPhase({ harnesses, harnessId: "claude", piDetail: null }),
    [{ value: "opus", label: "opus" }],
  );
  assert.deepEqual(modelOptionsForPhase({ harnesses, harnessId: "codex", piDetail: null }), []);
  assert.deepEqual(modelOptionsForPhase({ harnesses: [], harnessId: "vibe", piDetail: null }), []);
});

test("piDetailUrl encodes the provider query parameter", () => {
  assert.strictEqual(piDetailUrl("openai"), "/api/harnesses/pi?provider=openai");
  assert.strictEqual(piDetailUrl("a b&c"), "/api/harnesses/pi?provider=a%20b%26c");
});

test("piProviderFromModel reads the provider from a qualified Pi model id", () => {
  assert.strictEqual(piProviderFromModel("openai/gpt-5"), "openai");
  // Real provider ids carry separators: the full prefix is the provider.
  assert.strictEqual(piProviderFromModel("openai-codex/gpt-5.2"), "openai-codex");
  // Only the part before the first slash is the provider.
  assert.strictEqual(piProviderFromModel("openai/gpt-5/mini"), "openai");
  // A bare or absent model carries no provider: the form must not guess one.
  assert.strictEqual(piProviderFromModel("gpt-5"), "");
  assert.strictEqual(piProviderFromModel("/gpt-5"), "");
  assert.strictEqual(piProviderFromModel(""), "");
  assert.strictEqual(piProviderFromModel(undefined), "");
  assert.strictEqual(piProviderFromModel(null), "");
});

test("piAuthStatusText describes auth state and login hint", () => {
  assert.strictEqual(
    piAuthStatusText({ auth: "ok", loginHint: "pi /login" }),
    "pi auth ok - pi /login",
  );
  assert.strictEqual(
    piAuthStatusText({ auth: "missing", loginHint: "pi /login (in the pi TUI)" }),
    "pi auth missing - run pi /login (in the pi TUI)",
  );
  assert.strictEqual(piAuthStatusText({ auth: "missing" }), "pi auth missing - run pi /login");
  assert.strictEqual(piAuthStatusText({ auth: "unknown", loginHint: "check pi" }), "pi auth unknown - check pi");
  assert.strictEqual(piAuthStatusText(null), "");
  assert.strictEqual(piAuthStatusText("nope"), "");
});

test("createRequestTracker invalidates older tokens", () => {
  const tracker = createRequestTracker();
  const first = tracker.next();
  assert.ok(tracker.isCurrent(first));
  const second = tracker.next();
  assert.ok(!tracker.isCurrent(first));
  assert.ok(tracker.isCurrent(second));
});

test("clearHarnessState resets everything but keeps the tracker", () => {
  const tracker = createRequestTracker();
  const state = clearHarnessState({
    tracker,
    authMode: "openai",
    model: "openai/gpt-5",
    models: [{ value: "openai/gpt-5", label: "gpt-5" }],
    piDetail: { auth: "ok" },
    statusText: "pi auth ok",
  });
  assert.strictEqual(state.tracker, tracker);
  assert.strictEqual(state.authMode, "");
  assert.strictEqual(state.model, "");
  assert.deepEqual(state.models, []);
  assert.strictEqual(state.piDetail, null);
  assert.strictEqual(state.statusText, "");
});

test("clearHarnessState creates a tracker when none exists", () => {
  const state = clearHarnessState(null);
  assert.ok(state.tracker && typeof state.tracker.next === "function");
  assert.strictEqual(state.authMode, "");
});

test("clearProviderState keeps the auth mode but drops provider state", () => {
  const tracker = createRequestTracker();
  const state = clearProviderState({
    tracker,
    authMode: "openai",
    model: "openai/gpt-5",
    models: [{ value: "openai/gpt-5", label: "gpt-5" }],
    piDetail: { auth: "ok" },
    statusText: "pi auth ok",
  });
  assert.strictEqual(state.tracker, tracker);
  assert.strictEqual(state.authMode, "openai");
  assert.strictEqual(state.model, "");
  assert.deepEqual(state.models, []);
  assert.strictEqual(state.piDetail, null);
  assert.strictEqual(state.statusText, "");
});

test("authModeSelectState resets a retained value on a non-Pi harness", () => {
  const state = authModeSelectState({
    harnessId: "vibe",
    options: [{ value: "openai", label: "OpenAI" }],
    currentValue: "openai",
  });
  assert.deepEqual(state, { hidden: true, disabled: true, options: [], value: "" });
});

test("authModeSelectState resets to the default for an empty harness", () => {
  const state = authModeSelectState({ harnessId: "", options: [], currentValue: "openai" });
  assert.deepEqual(state, { hidden: true, disabled: true, options: [], value: "" });
});

test("authModeSelectState keeps a valid Pi selection and drops an invalid one", () => {
  const options = [{ value: "openai", label: "OpenAI" }, { value: "anthropic", label: "Anthropic" }];
  assert.deepEqual(
    authModeSelectState({ harnessId: "pi", options, currentValue: "anthropic" }),
    { hidden: false, disabled: false, options, value: "anthropic" },
  );
  assert.deepEqual(
    authModeSelectState({ harnessId: "pi", options, currentValue: "gone" }),
    { hidden: false, disabled: false, options, value: "" },
  );
});

test("piDetailApply drops a stale error response", () => {
  const outcome = piDetailApply({
    isCurrent: false,
    ok: false,
    status: 400,
    data: { error: "unknown provider" },
  });
  assert.deepEqual(outcome, { apply: false });
});

test("piDetailApply drops a stale success response", () => {
  const outcome = piDetailApply({
    isCurrent: false,
    ok: true,
    status: 200,
    data: { id: "pi", auth: "ok", models: [{ value: "openai/gpt-5", label: "gpt-5" }] },
  });
  assert.deepEqual(outcome, { apply: false });
});

test("piDetailApply applies a current error response with its message", () => {
  const outcome = piDetailApply({
    isCurrent: true,
    ok: false,
    status: 400,
    data: { error: "unknown provider 'nope'" },
  });
  assert.deepEqual(outcome, {
    apply: true,
    statusText: "unknown provider 'nope'",
    models: [],
    piDetail: null,
  });
});

test("piDetailApply falls back to a status message without an error body", () => {
  const outcome = piDetailApply({ isCurrent: true, ok: false, status: 400, data: {} });
  assert.equal(outcome.apply, true);
  assert.equal(outcome.statusText, "Pi detail failed (HTTP 400)");
});

test("piDetailApply applies a current success response", () => {
  const detail = { id: "pi", authMode: "openai", auth: "ok", loginHint: "pi /login",
    models: [{ value: "openai/gpt-5", label: "gpt-5" }] };
  const outcome = piDetailApply({ isCurrent: true, ok: true, status: 200, data: detail });
  assert.equal(outcome.apply, true);
  assert.equal(outcome.statusText, "pi auth ok - pi /login");
  assert.deepEqual(outcome.models, [{ value: "openai/gpt-5", label: "gpt-5" }]);
  assert.strictEqual(outcome.piDetail, detail);
});

test("piDetailApply ignores a malformed success body", () => {
  assert.deepEqual(piDetailApply({ isCurrent: true, ok: true, status: 200, data: null }), { apply: false });
  assert.deepEqual(piDetailApply({ isCurrent: true, ok: true, status: 200, data: "nope" }), { apply: false });
});

test("fetchPiDetail drops a response that goes stale when fetch resolves", async () => {
  const tracker = createRequestTracker();
  const token = tracker.next();
  let jsonCalled = false;
  const response = {
    ok: true,
    status: 200,
    json: async () => {
      jsonCalled = true;
      return { models: [{ value: "openai/gpt-5", label: "gpt-5" }] };
    },
  };
  // The row selection changes exactly as the fetch resolves, before the
  // body parsing starts.
  const result = await fetchPiDetail({
    url: "/pi/detail",
    fetchImpl: async () => {
      tracker.next();
      return response;
    },
    isCurrent: (t) => tracker.isCurrent(t),
    token,
  });
  assert.equal(result.stage, "stale-after-fetch");
  assert.equal(jsonCalled, false);
});

test("fetchPiDetail parses and reports a current response", async () => {
  const tracker = createRequestTracker();
  const token = tracker.next();
  const result = await fetchPiDetail({
    url: "/pi/detail",
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ auth: "ok" }) }),
    isCurrent: (t) => tracker.isCurrent(t),
    token,
  });
  assert.equal(result.stage, "parsed");
  assert.equal(result.current, true);
  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
  assert.deepEqual(result.data, { auth: "ok" });
});

test("fetchPiDetail reports a response that goes stale during body parsing", async () => {
  const tracker = createRequestTracker();
  const token = tracker.next();
  const result = await fetchPiDetail({
    url: "/pi/detail",
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => {
        tracker.next();
        return { auth: "ok" };
      },
    }),
    isCurrent: (t) => tracker.isCurrent(t),
    token,
  });
  assert.equal(result.stage, "parsed");
  assert.equal(result.current, false);
  assert.deepEqual(piDetailApply({ isCurrent: result.current, ok: result.ok, status: result.status, data: result.data }), {
    apply: false,
  });
});

test("fetchPiDetail reports a fetch error only when the token is current", async () => {
  const tracker = createRequestTracker();
  const token = tracker.next();
  const stale = await fetchPiDetail({
    url: "/pi/detail",
    fetchImpl: async () => {
      tracker.next();
      throw new Error("boom");
    },
    isCurrent: (t) => tracker.isCurrent(t),
    token,
  });
  assert.equal(stale.stage, "fetch-error");
  assert.equal(stale.current, false);
  const freshTracker = createRequestTracker();
  const freshToken = freshTracker.next();
  const fresh = await fetchPiDetail({
    url: "/pi/detail",
    fetchImpl: async () => {
      throw new Error("boom");
    },
    isCurrent: (t) => freshTracker.isCurrent(t),
    token: freshToken,
  });
  assert.equal(fresh.stage, "fetch-error");
  assert.equal(fresh.current, true);
  assert.match(fresh.error, /boom/);
});

test("isFailedValidator is true for status failed and verdict fail", () => {
  assert.strictEqual(isFailedValidator({ status: "failed" }), true);
  assert.strictEqual(isFailedValidator({ verdict: "fail" }), true);
});

test("isFailedValidator is false for other states and bad input", () => {
  assert.strictEqual(isFailedValidator({ status: "completed" }), false);
  assert.strictEqual(isFailedValidator({ status: "running" }), false);
  assert.strictEqual(isFailedValidator({ status: "stopped" }), false);
  assert.strictEqual(isFailedValidator({}), false);
  assert.strictEqual(isFailedValidator(null), false);
  assert.strictEqual(isFailedValidator(undefined), false);
});

test("shouldHideValidator hides only failed validators when the flag is on", () => {
  assert.strictEqual(
    shouldHideValidator({ role: "implementor", status: "failed" }, true),
    false,
  );
  assert.strictEqual(
    shouldHideValidator({ role: "validator", status: "failed" }, true),
    true,
  );
  assert.strictEqual(
    shouldHideValidator({ role: "validator", verdict: "fail", status: "completed" }, true),
    true,
  );
  assert.strictEqual(
    shouldHideValidator({ role: "validator", verdict: "fail", status: "completed" }, false),
    false,
  );
  assert.strictEqual(
    shouldHideValidator({ role: "validator", kind: "integration", status: "failed" }, true),
    true,
  );
  assert.strictEqual(
    shouldHideValidator({ role: "validator", status: "failed" }, undefined),
    false,
  );
});

test("shouldHideValidator defaults a missing role to implementor", () => {
  assert.strictEqual(shouldHideValidator({ status: "failed" }, true), false);
});

test("integration graph keeps running and completed PASS validators visible", () => {
  assert.strictEqual(
    shouldShowIntegrationValidator({
      role: "validator", kind: "integration", status: "running",
    }, true),
    true,
  );
  assert.strictEqual(
    shouldShowIntegrationValidator({
      role: "validator", kind: "integration", status: "completed", verdict: "pass",
    }, true),
    true,
  );
});

test("integration graph keeps stopped validators visible and applies the failed toggle", () => {
  const stopped = { role: "validator", kind: "integration", status: "stopped" };
  const failed = { role: "validator", kind: "integration", status: "failed" };
  assert.strictEqual(shouldShowIntegrationValidator(stopped, true), true);
  assert.strictEqual(shouldShowIntegrationValidator(failed, false), true);
  assert.strictEqual(shouldShowIntegrationValidator(failed, true), false);
});

test("integration graph rejects non-integration workers", () => {
  assert.strictEqual(
    shouldShowIntegrationValidator({ role: "validator", status: "running" }, true),
    false,
  );
  assert.strictEqual(
    shouldShowIntegrationValidator({ role: "implementor", kind: "integration" }, true),
    false,
  );
});

test("pipeline-ui exports fetchPiDetail for the browser global and Node tests", () => {
  assert.equal(typeof pipelineUiModule.fetchPiDetail, "function");
});

test("index.html binds fetchPiDetail from window.pipelineUI", () => {
  const indexSource = fs.readFileSync(
    path.join(__dirname, "..", "web", "index.html"),
    "utf8",
  );
  const destructure = indexSource.match(
    /const\s*\{([\s\S]*?)\}\s*=\s*window\.pipelineUI;/,
  );
  assert.ok(destructure, "index.html destructures window.pipelineUI");
  const bound = new Set(
    destructure[1].split(",").map((name) => name.trim()).filter(Boolean),
  );
  assert.ok(bound.has("fetchPiDetail"), "fetchPiDetail must be bound");
});

test("index.html binds every pipelineUI helper its script uses", () => {
  const indexSource = fs.readFileSync(
    path.join(__dirname, "..", "web", "index.html"),
    "utf8",
  );
  const destructureMatch = indexSource.match(
    /const\s*\{([\s\S]*?)\}\s*=\s*window\.pipelineUI;/,
  );
  assert.ok(destructureMatch, "index.html destructures window.pipelineUI");
  const bound = new Set(
    destructureMatch[1].split(",").map((name) => name.trim()).filter(Boolean),
  );
  // Remove the destructure itself, then look for bare uses of exported names.
  const script = indexSource.replace(
    /const\s*\{[\s\S]*?\}\s*=\s*window\.pipelineUI;/,
    "",
  );
  const unbound = Object.keys(pipelineUiModule).filter(
    (name) => new RegExp("\\b" + name + "\\b").test(script) && !bound.has(name),
  );
  assert.deepEqual(unbound, []);
});

// ---- Line graph: placement from declared relations ----

const CI_GRAPH = { nodes: { "backend-impl": {}, ci: {}, "backend-val": {}, integration: {} },
  columns: { planner: 0, "backend-impl": 1, ci: 2, "backend-val": 3, integration: 4 } };
const ciWorkers = () => [
  { id: "i1", node: "backend-impl" },
  { id: "c1", node: "ci", role: "validator", runner: "script", validates: "i1", verdict: "pass" },
  { id: "v1", node: "backend-val", role: "validator", validates: "i1", afterChecks: ["c1"] },
  { id: "g1", node: "integration", role: "validator", kind: "integration", merged: ["i1"] },
];
const placement = (r) => r.placed.map((e) => [e.worker.id, e.column, e.row]);

test("duck-ci: implementor, check, validator and integration share one lane in columns 1 to 4", () => {
  const r = pipelineUiModule.buildGraphLanes(ciWorkers(), false, CI_GRAPH);
  assert.deepEqual(r.columns, [1, 2, 3, 4]);
  assert.deepEqual(placement(r), [["i1", 1, 0], ["c1", 2, 0], ["v1", 3, 0], ["g1", 4, 2]]);
  assert.equal(r.lanes.length, 1);
});

test("a column without a worker collapses out of the result", () => {
  const r = pipelineUiModule.buildGraphLanes(ciWorkers().filter((w) => w.id !== "c1"), false, CI_GRAPH);
  assert.deepEqual(r.columns, [1, 3, 4]);
});

test("renaming every node id keeps the placement", () => {
  const rename = (id) => "x-" + id.toUpperCase();
  const graph = { nodes: Object.fromEntries(Object.keys(CI_GRAPH.nodes).map((k) => [rename(k), {}])),
    columns: Object.fromEntries(Object.entries(CI_GRAPH.columns).map(([k, c]) => [rename(k), c])) };
  const workers = ciWorkers().map((w) => ({ ...w, node: rename(w.node) }));
  const renamed = pipelineUiModule.buildGraphLanes(workers, false, graph);
  assert.deepEqual(placement(renamed), placement(pipelineUiModule.buildGraphLanes(ciWorkers(), false, CI_GRAPH)));
});

test("a worker of an unknown node goes to unplaced", () => {
  const workers = [...ciWorkers(), { id: "old", node: "gone" }, { id: "older" }];
  const r = pipelineUiModule.buildGraphLanes(workers, false, CI_GRAPH);
  assert.deepEqual(r.unplaced.map((e) => [e.worker.id, e.column]), [["old", null], ["older", null]]);
  assert.deepEqual(r.unplaced.map((e) => e.row), [4, 5]);
  assert.equal(r.placed.some((e) => e.worker.id === "old"), false);
});

test("without graph.columns every worker is in column 1", () => {
  const r = pipelineUiModule.buildGraphLanes(ciWorkers(), false, { nodes: {} });
  assert.deepEqual(r.columns, [1]);
  assert.deepEqual(pipelineUiModule.buildGraphLanes([{ id: "a" }]).placed.map((e) => e.column), [1]);
});

test("instances of one node in one lane stack in rows, oldest first", () => {
  const workers = ciWorkers().slice(0, 2);
  workers.push({ ...workers[1], id: "c2" });
  const r = pipelineUiModule.buildGraphLanes(workers, false, CI_GRAPH);
  assert.deepEqual(placement(r), [["i1", 1, 0], ["c1", 2, 0], ["c2", 2, 1]]);
  assert.equal(r.lanes[0].rowCount, 2);
});

test("the failed filter hides a failed script check", () => {
  const workers = ciWorkers();
  workers[1].verdict = "fail";
  const shown = pipelineUiModule.buildGraphLanes(workers, false, CI_GRAPH);
  assert.ok(shown.placed.some((e) => e.worker.id === "c1"));
  const hidden = pipelineUiModule.buildGraphLanes(workers, true, CI_GRAPH);
  assert.equal(hidden.placed.some((e) => e.worker.id === "c1"), false);
});

test("scriptSummary shows passed over total with a mark for pass, fail and running", () => {
  const steps = [{}, {}, {}];
  const results = (...statuses) => statuses.map((status, i) => ({ index: i + 1, status }));
  const summary = (w) => pipelineUiModule.scriptSummary({ scriptSpec: { steps }, ...w });
  assert.equal(summary({ status: "completed", verdict: "pass", checkResults: results("pass", "pass", "pass") }), "3/3 \u2713");
  assert.equal(summary({ status: "completed", verdict: "fail", checkResults: results("pass", "pass", "fail") }), "2/3 \u2717");
  assert.equal(summary({ status: "running", checkResults: results("pass") }), "1/3 \u2026");
  assert.equal(summary({ status: "running" }), "0/3 \u2026");
});

// ---- D4: create panel helpers ----

const D4_ROOT = path.join(__dirname, "..");
function resolvedBuiltIn(name) {
  const { resolvePipelineDefinition } = require("../resolve-pipeline");
  const { buildCatalog } = require("../plugin-catalog");
  const cat = buildCatalog({ managedDir: "/nonexistent-d4-managed", builtInDir: D4_ROOT, userDir: "/nonexistent-d4-user" });
  return JSON.parse(JSON.stringify(resolvePipelineDefinition(name, cat)));
}
// A review-gate shaped pipeline: one extra fresh-session reviewer between implementor and validator.
const REVIEW_GATE = {
  nodes: {
    planner: { type: "planner" }, impl: { type: "implementor" }, reviewer: { type: "validator" },
    val: { type: "validator" }, integration: { type: "integration-validator" },
  },
  types: {
    planner: { session: "resume" }, implementor: { session: "resume" }, validator: { session: "fresh" },
    "integration-validator": { session: "fresh" },
  },
};

test("D4 rows: default has six node rows, minimal four, title is id and type", () => {
  const def = pipelineUiModule.nodeRowsFromResolved(resolvedBuiltIn("default"));
  assert.deepEqual(def.map((r) => r.id),
    ["planner", "backend-impl", "frontend-impl", "backend-val", "frontend-val", "integration"]);
  assert.equal(def[1].title, "backend-impl (backend-implementor)");
  const min = pipelineUiModule.nodeRowsFromResolved(resolvedBuiltIn("minimal"));
  assert.deepEqual(min.map((r) => r.id), ["planner", "impl", "val", "integration"]);
  assert.deepEqual(pipelineUiModule.nodeRowsFromResolved(null), []);
});

test("D4 rows: review-gate rows and the fresh-session rule for max context", () => {
  const rows = pipelineUiModule.nodeRowsFromResolved(REVIEW_GATE);
  assert.deepEqual(rows.map((r) => [r.id, r.maxContext]),
    [["planner", true], ["impl", true], ["reviewer", false], ["val", false], ["integration", false]]);
  const def = pipelineUiModule.nodeRowsFromResolved(resolvedBuiltIn("default"));
  assert.deepEqual(def.map((r) => r.maxContext), [true, true, true, false, false, false]);
  assert.equal(pipelineUiModule.isFreshSessionNode(REVIEW_GATE, "reviewer"), true);
  assert.equal(pipelineUiModule.isFreshSessionNode(REVIEW_GATE, "impl"), false);
  assert.equal(pipelineUiModule.isFreshSessionNode(REVIEW_GATE, "nope"), false);
});

test("D4 nodeSettings body: empty values omitted, fresh nodes never send maxContext", () => {
  const b = pipelineUiModule.buildNodeSettingsPayload;
  assert.equal(b({}, REVIEW_GATE), null);
  assert.equal(b({ planner: { harness: "", model: " ", effort: "" } }, REVIEW_GATE), null);
  assert.deepEqual(b({
    planner: { harness: " claude ", effort: "high", maxContext: 200000 },
    impl: { harness: "", model: "m" },
    reviewer: { maxContext: 5000, timeLimit: "10m" },
    val: { maxContext: 5000 },
  }, REVIEW_GATE), {
    planner: { harness: "claude", effort: "high", maxContext: 200000 },
    impl: { model: "m" },
    reviewer: { timeLimit: "10m" },
  });
});

test("D4 create body and picker helpers", () => {
  const c = pipelineUiModule.buildCreateBody;
  assert.deepEqual(c({ name: " ", repoUrl: "", pipelineName: "default", nodeSettings: null }), { pipelineName: "default" });
  assert.deepEqual(c({ name: "n", repoUrl: "u", pipelineName: "minimal", nodeSettings: { planner: { model: "m" } } }),
    { name: "n", repoUrl: "u", pipelineName: "minimal", nodeSettings: { planner: { model: "m" } } });
  const list = [{ name: "minimal", description: "d", layer: "built-in" }, { name: "default", description: "x", layer: "built-in" }];
  assert.deepEqual(pipelineUiModule.pickerPipelines(list).map((p) => p.name), ["default", "minimal"]);
  assert.equal(pipelineUiModule.pipelineOptionLabel(list[1]), "default - x (built-in)");
  assert.equal(pipelineUiModule.pipelineOptionLabel({ name: "a", layer: "managed" }), "a (managed)");
  assert.equal(pipelineUiModule.pipelineErrorsText([{ rule: "R", message: "m" }, { message: "n" }]), "R: m; n");
  assert.equal(pipelineUiModule.pipelineErrorsText([]), "");
});

// D5: graph layout.
const { graphView: viewOf } = require("../line-graph");
const layoutOf = (name) => pipelineUiModule.layoutGraph(viewOf(resolvedBuiltIn(name)));
const REVIEW_VIEW = (() => {
  const rel = (from, to, label, dashed) => ({ from, to, kind: "interaction", label, ordering: !dashed, dashed });
  return {
    name: "review-gate", start: "planner",
    nodes: { planner: { type: "planner" }, A: { type: "implementor" }, B: { type: "validator" } },
    relations: [rel("planner", "A", "start"), rel("A", "B", "start"), rel("planner", "B", "start"),
      rel("B", "planner", "report", true), rel("A", "planner", "report", true)],
    columns: { planner: 0, A: 1, B: 2 }, rows: { planner: 0, A: 0, B: 0 },
  };
})();

test("D5 layout: default places nodes by the server columns and rows, one path per relation", () => {
  const view = viewOf(resolvedBuiltIn("default"));
  const g = pipelineUiModule.layoutGraph(view);
  const by = Object.fromEntries(g.nodes.map((n) => [n.id, n]));
  assert.deepEqual(g.nodes.map((n) => n.id), Object.keys(view.nodes));
  assert.equal(by.planner.column, 0);
  assert.equal(by.planner.row, 0);
  assert.deepEqual(["backend-impl", "frontend-impl", "backend-val", "frontend-val", "integration"]
    .map((id) => [by[id].column, by[id].row]), [[1, 0], [1, 1], [2, 0], [2, 1], [3, 0]]);
  for (const n of g.nodes) assert.deepEqual([n.column, n.row], [view.columns[n.id], view.rows[n.id]], n.id);
  assert.equal(by["backend-impl"].type, "backend-implementor");
  assert.equal(by["backend-impl"].phase, "implementor");
  assert.equal(g.edges.length, view.relations.length);
  for (const n of g.nodes) assert.ok(n.x >= 0 && n.y >= 0 && n.x + n.width <= g.width && n.y + n.height <= g.height, n.id);
  const dashed = g.edges.filter((e) => e.dashed);
  assert.equal(dashed.length, 5);
  assert.ok(dashed.every((e) => e.to === "planner" && e.label === "report"));
  const first = g.edges.find((e) => e.from === "planner" && e.to === "backend-impl" && e.kind === "interaction");
  assert.equal(first.label, "start, feedback, accept");
  assert.equal(first.dashed, false);
  for (const e of g.edges) assert.ok(typeof e.path === "string" && e.path.startsWith("M") && Array.isArray(e.points), e.label);
});

test("D5 layout: minimal", () => {
  const g = layoutOf("minimal");
  assert.deepEqual(g.nodes.map((n) => [n.id, n.column, n.row]),
    [["planner", 0, 0], ["impl", 1, 0], ["val", 2, 0], ["integration", 3, 0]]);
  assert.equal(g.edges.length, 8);
  assert.deepEqual(g.edges.filter((e) => e.dashed).map((e) => e.from), ["impl", "val", "integration"]);
});

test("D5 layout: review-gate chain puts B in the third column (the server column)", () => {
  const g = pipelineUiModule.layoutGraph(REVIEW_VIEW);
  assert.deepEqual(g.nodes.map((n) => [n.id, n.column, n.row]), [["planner", 0, 0], ["A", 1, 0], ["B", 2, 0]]);
  const skip = g.edges.find((e) => e.from === "planner" && e.to === "B");
  assert.equal(skip.label, "start");
  assert.equal(skip.dashed, false);
  const by = Object.fromEntries(g.nodes.map((n) => [n.id, n]));
  // the edge that skips a column does not run through the box of A
  for (const [x, y] of skip.points) {
    const inside = x > by.A.x && x < by.A.x + by.A.width && y > by.A.y && y < by.A.y + by.A.height;
    assert.ok(!inside, "point " + x + "," + y);
  }
  assert.equal(g.edges.filter((e) => e.dashed).length, 2);
});

test("D5 helpers: rows from the graph view, node summary text, edge text", () => {
  const view = viewOf(resolvedBuiltIn("default"));
  const rows = pipelineUiModule.nodeRowsFromGraphView(view);
  assert.deepEqual(rows, pipelineUiModule.nodeRowsFromResolved(resolvedBuiltIn("default")));
  assert.deepEqual(pipelineUiModule.nodeRowsFromGraphView(null), []);
  assert.equal(pipelineUiModule.nodeSummaryText({ harness: "claude", model: "opus" }), "claude / opus");
  assert.equal(pipelineUiModule.nodeSummaryText({ harness: "vibe" }), "vibe / default model");
  assert.equal(pipelineUiModule.nodeSummaryText({ harness: "vibe", model: "x".repeat(60) }, 12).length, 12);
  assert.equal(pipelineUiModule.nodeSummaryText(null), "default model");
  assert.equal(pipelineUiModule.edgeTextLines(view)[0], "planner -> backend-impl: start, feedback, accept");
  assert.equal(pipelineUiModule.edgeTextLines(view).length, view.relations.length);
});

test("D5 layout: pure, tolerant of missing data", () => {
  const before = JSON.stringify(REVIEW_VIEW);
  pipelineUiModule.layoutGraph(REVIEW_VIEW);
  assert.equal(JSON.stringify(REVIEW_VIEW), before);
  assert.deepEqual(pipelineUiModule.layoutGraph(null), { nodes: [], edges: [], width: 0, height: 0 });
  // no columns: a view from an older server puts every node in column 0, in node order
  const old = { nodes: { a: { type: "t" }, b: { type: "t" } }, relations: [{ from: "a", to: "b", kind: "interaction", label: "start" }] };
  assert.deepEqual(pipelineUiModule.layoutGraph(old).nodes.map((n) => [n.column, n.row]), [[0, 0], [0, 1]]);
});

test("graph switch: request body", () => {
  const u = pipelineUiModule;
  assert.deepEqual(u.buildGraphChangeBody("minimal"), { pipelineName: "minimal" });
  assert.deepEqual(u.buildGraphChangeBody("minimal", { a: "b", c: "" }, true), { pipelineName: "minimal", remap: { a: "b" }, dryRun: true });
  assert.deepEqual(u.buildGraphChangeBody("minimal", {}, false), { pipelineName: "minimal" });
});

test("graph switch: view of the dry-run answers", () => {
  const u = pipelineUiModule;
  assert.equal(u.graphSwitchView(200, { ok: true, unchanged: true, moves: [] }).state, "unchanged");
  const run = u.graphSwitchView(409, { code: "INSTANCES_RUNNING", running: ["api", "ui"] });
  assert.equal(run.state, "blocked");
  assert.match(run.message, /api, ui/);
  assert.equal(run.canApply, false);
  assert.match(u.graphSwitchView(409, { code: "PLANNER_BUSY" }).message, /planner is running/);
  const bad = u.graphSwitchView(400, { error: "pipeline broken", rules: [{ message: "rule 1" }, "rule 2"] });
  assert.equal(bad.state, "error");
  assert.equal(bad.message, "pipeline broken rule 1 rule 2");
  assert.equal(u.graphSwitchView(500, null).state, "error");
  const ready = u.graphSwitchView(200, { ok: true, moves: [{ name: "api" }], orphans: [], droppedSettings: ["x"], unchanged: false });
  assert.equal(ready.state, "ready");
  assert.equal(ready.canApply, true);
  assert.deepEqual(ready.droppedSettings, ["x"]);
  const needs = u.graphSwitchView(200, { ok: false, code: "GRAPH_REMAP_REQUIRED", moves: [], droppedSettings: [],
    orphans: [{ node: "a", phase: "implementor", workers: 1, workerNames: ["w"], candidates: ["x"] },
      { node: "b", phase: "validator", workers: 2, workerNames: ["v", "u"], candidates: ["y", "z"] }] });
  assert.equal(needs.state, "needs-remap");
  assert.deepEqual(needs.orphanRows.map((r) => r.choice), ["x", ""]);
  assert.equal(needs.canApply, false);
});

test("graph switch: preselect and completeness of the remap", () => {
  const u = pipelineUiModule;
  const rows = [{ node: "a", candidates: ["x"], choice: "" }, { node: "b", candidates: ["y", "z"], choice: "" }];
  assert.deepEqual(u.preselectRemap(rows), { a: "x", b: "" });
  assert.equal(u.remapComplete(rows, { a: "x", b: "" }), false);
  assert.equal(u.remapComplete(rows, { a: "x", b: "z" }), true);
  assert.equal(u.remapComplete(rows, { a: "x", b: "nope" }), false);
  assert.equal(u.remapComplete([], {}), true);
});

test("a line keeps showing running while workers run after the planner went idle", () => {
  const { lineMarkerState } = pipelineUiModule;
  const idle = { status: "idle" };
  const running = [{ id: "a", status: "completed" }, { id: "b", status: "running" }, { id: "c", status: "running" }];
  const busy = lineMarkerState(idle, running);
  assert.equal(busy.color, "blue");
  assert.match(busy.className, /marker-running/);
  assert.equal(busy.label, "Running: 2 workers are active");
  assert.equal(lineMarkerState(idle, [{ status: "running" }]).label, "Running: 1 worker is active");
  // nothing running: the planner state is shown as before
  assert.equal(lineMarkerState(idle, [{ status: "completed" }, { status: "stopped" }, { status: "failed" }]).color, "green");
  assert.equal(lineMarkerState(idle, []).color, "green");
  assert.equal(lineMarkerState(idle, undefined).color, "green");
  // failed and needs attention keep their priority over running workers
  assert.equal(lineMarkerState({ status: "failed" }, running).color, "red");
  assert.equal(lineMarkerState({ status: "idle", error: true }, running).color, "red");
  assert.equal(lineMarkerState({ status: "attention" }, running).color, "yellow");
  assert.equal(lineMarkerState({ status: "idle", humanIntervention: true }, running).color, "yellow");
  // a running planner is running; a line that has not started stays standby
  assert.equal(lineMarkerState({ status: "running" }, []).color, "blue");
  assert.equal(lineMarkerState({ status: "standby" }, running).color, "gray");
  // the planner node itself still shows only the planner state
  assert.equal(pipelineUiModule.markerState(idle).color, "green");
});

// ---- harnessReloadOutcome: the catalog reload decision ----

const CLAUDE_ENTRY = { id: "claude", installed: true, auth: "ok", loginHint: "claude login",
  version: "2.1.317", models: [{ value: "opus", label: "opus" }, { value: "sonnet", label: "sonnet" }] };

test("harness reload: installed Claude with catalog models replaces the list", () => {
  const out = pipelineUiModule.harnessReloadOutcome({
    ok: true, status: 200, data: { harnesses: [CLAUDE_ENTRY] },
    previous: [{ id: "vibe", installed: true }], previousMissingText: "",
  });
  assert.deepEqual(out.harnesses, [CLAUDE_ENTRY]);
  assert.equal(out.errorText, "");
  // auth is ok: no login hint is shown for the new list
  assert.equal(out.missingText, "");
});

test("harness reload: installed Claude with missing auth shows its login hint", () => {
  const out = pipelineUiModule.harnessReloadOutcome({
    ok: true, status: 200,
    data: { harnesses: [{ ...CLAUDE_ENTRY, auth: "missing" }] },
    previous: [], previousMissingText: "",
  });
  assert.match(out.missingText, /^Login needed: claude \(claude login\)$/);
});

test("harness reload: absent Claude keeps the previous list and no login text", () => {
  const previous = [{ id: "vibe", installed: true }];
  const out = pipelineUiModule.harnessReloadOutcome({
    ok: true, status: 200, data: { harnesses: [{ id: "vibe", installed: true }] },
    previous, previousMissingText: "Login needed: vibe (vibe --setup)",
  });
  assert.deepEqual(out.harnesses, previous);
  assert.ok(!out.harnesses.some((h) => h.id === "claude"));
  // The new list has no missing-auth entry, so the previous list's login
  // hint must not be shown as current.
  assert.equal(out.missingText, "");
});

test("harness reload: a failed load keeps the previous list and reports the error", () => {
  const previous = [{ id: "vibe", installed: true }];
  const out = pipelineUiModule.harnessReloadOutcome({
    ok: false, status: 500, previous, previousMissingText: "",
  });
  assert.deepEqual(out.harnesses, previous);
  assert.match(out.errorText, /HTTP 500/);
  assert.equal(out.missingText, "");
});

test("harness reload: a fetch error keeps the previous list and reports it", () => {
  const previous = [];
  const out = pipelineUiModule.harnessReloadOutcome({
    ok: false, status: 0, fetchError: new Error("network down"), previous, previousMissingText: "",
  });
  assert.deepEqual(out.harnesses, previous);
  assert.match(out.errorText, /network down/);
});

test("harness reload: an invalid body keeps the previous list and reports it", () => {
  const previous = [{ id: "vibe", installed: true }];
  const out = pipelineUiModule.harnessReloadOutcome({
    ok: true, status: 200, data: { harnesses: "nope" }, previous, previousMissingText: "",
  });
  assert.deepEqual(out.harnesses, previous);
  assert.match(out.errorText, /invalid/);
});

test("harness reload: a valid response clears the error text", () => {
  const out = pipelineUiModule.harnessReloadOutcome({
    ok: true, status: 200, data: { harnesses: [CLAUDE_ENTRY] },
    previous: [], previousMissingText: "",
  });
  assert.equal(out.errorText, "");
});

test("harness reload: a throwing listener cannot stall later reloads", () => {
  // A listener throw is not reachable from outside the page, so the guard is
  // checked at the source: the in-flight slot must clear in a finally block.
  const html = fs.readFileSync(path.join(__dirname, "../web/index.html"), "utf8");
  const reload = html.slice(html.indexOf("function reloadHarnesses"), html.indexOf("function setSelectOptions"));
  assert.match(reload, /try \{[\s\S]*?for \(const listener of harnessListeners\) listener\(\);[\s\S]*?\} finally \{[\s\S]*?harnessRequest = null;/);
});

test("harnessHasProviders uses capabilities or a non-empty authModes list", () => {
  const harnesses = [
    { id: "a", capabilities: { providers: true } },
    { id: "b", authModes: [{ value: "x", label: "X" }] },
    { id: "c", authModes: [], capabilities: { providers: false } },
    { id: "d" },
  ];
  assert.strictEqual(harnessHasProviders(harnesses, "a"), true);
  assert.strictEqual(harnessHasProviders(harnesses, "b"), true);
  assert.strictEqual(harnessHasProviders(harnesses, "c"), false);
  assert.strictEqual(harnessHasProviders(harnesses, "d"), false);
  assert.strictEqual(harnessHasProviders(harnesses, "missing"), false);
  assert.strictEqual(harnessHasProviders(undefined, "a"), false);
});

test("providerDetailUrl encodes the harness id and the provider", () => {
  assert.strictEqual(
    providerDetailUrl("remote claude", "a/b"),
    "/api/harnesses/remote%20claude?provider=a%2Fb",
  );
  assert.strictEqual(piDetailUrl("x y"), providerDetailUrl("pi", "x y"));
});

test("providerFromModel matches piProviderFromModel", () => {
  assert.strictEqual(providerFromModel("openai/gpt-5"), "openai");
  assert.strictEqual(providerFromModel("gpt-5"), "");
  assert.strictEqual(providerFromModel(null), "");
  assert.strictEqual(piProviderFromModel, providerFromModel);
});

test("authStatusText is generic over the harness id", () => {
  assert.strictEqual(authStatusText({ auth: "ok" }, "rc"), "rc auth ok");
  assert.strictEqual(
    authStatusText({ auth: "missing", loginHint: "rc login" }, "rc"),
    "rc auth missing - run rc login",
  );
  assert.strictEqual(authStatusText({ auth: "x" }, "rc"), "rc auth unknown");
  assert.strictEqual(authStatusText(null, "rc"), "");
  assert.strictEqual(piAuthStatusText({ auth: "ok" }), authStatusText({ auth: "ok" }, "pi"));
});

test("authModeSelectState uses harnesses when given", () => {
  const harnesses = [{ id: "rc", capabilities: { providers: true } }, { id: "pi" }];
  const options = [{ value: "p", label: "P" }];
  assert.strictEqual(
    authModeSelectState({ harnessId: "rc", options, currentValue: "p", harnesses }).value,
    "p",
  );
  assert.strictEqual(
    authModeSelectState({ harnessId: "pi", options, currentValue: "p", harnesses }).hidden,
    true,
  );
  assert.strictEqual(
    authModeSelectState({ harnessId: "pi", options, currentValue: "p" }).hidden,
    false,
  );
});

test("modelOptionsForPhase: providers harness uses detail, others use base models", () => {
  const harnesses = [
    { id: "rc", capabilities: { providers: true }, models: [{ value: "m", label: "m" }] },
    { id: "other", models: [{ value: "m", label: "M" }] },
    { id: "codex" },
  ];
  const piDetail = { models: [{ value: "p/m", label: "p/m" }] };
  assert.deepStrictEqual(
    modelOptionsForPhase({ harnesses, harnessId: "rc", piDetail }),
    [{ value: "p/m", label: "p/m" }],
  );
  assert.deepStrictEqual(modelOptionsForPhase({ harnesses, harnessId: "rc" }), []);
  assert.deepStrictEqual(
    modelOptionsForPhase({ harnesses, harnessId: "other" }),
    [{ value: "m", label: "M" }],
  );
  assert.deepStrictEqual(modelOptionsForPhase({ harnesses, harnessId: "codex" }), []);
});

test("harnessOptionLabel keeps built-in labels and marks plugins", () => {
  assert.strictEqual(harnessOptionLabel({ id: "pi", version: "0.87" }), "pi (0.87)");
  assert.strictEqual(harnessOptionLabel({ id: "pi" }), "pi");
  assert.strictEqual(
    harnessOptionLabel({ id: "acme", displayName: "Acme", version: "1.0", plugin: { folder: "acme" } }),
    "Acme (plugin) (1.0)");
  assert.strictEqual(harnessOptionLabel({ id: "acme", plugin: { folder: "acme" } }), "acme (plugin)");
});

test("pluginProblemsSummary is null without problems and counts them otherwise", () => {
  assert.strictEqual(pluginProblemsSummary(undefined), null);
  assert.strictEqual(pluginProblemsSummary([]), null);
  assert.deepStrictEqual(
    pluginProblemsSummary([{ layer: "user", path: "/a", errors: [] }, { path: "/b" }]),
    { text: "2 harness plugin(s) failed to load", title: "/a\n/b" });
});

test("harnessReloadOutcome carries pluginProblems and keeps them on failure", () => {
  const problems = [{ layer: "user", path: "/a", errors: ["x"] }];
  const ok = pipelineUiModule.harnessReloadOutcome({ ok: true, status: 200,
    data: { harnesses: [], pluginProblems: problems } });
  assert.deepStrictEqual(ok.pluginProblems, problems);
  assert.deepStrictEqual(pipelineUiModule.harnessReloadOutcome({ ok: true, status: 200, data: { harnesses: [] } })
    .pluginProblems, []);
  assert.deepStrictEqual(pipelineUiModule.harnessReloadOutcome({ ok: false, status: 500, previousPluginProblems: problems })
    .pluginProblems, problems);
});

test("piDetailApply names a plugin harness in its failure text", () => {
  const out = piDetailApply({ isCurrent: true, ok: false, status: 502, data: null, harnessId: "acme" });
  assert.strictEqual(out.statusText, "acme detail failed (HTTP 502)");
});

test("defaultOptionLabels names the real defaults", () => {
  const d = {
    harness: "vibe", model: "glm-5-3-flash", effort: "medium", maxContext: 200000,
    modelByHarness: { vibe: "glm-5-3-flash", pi: null, claude: null },
  };
  const f = pipelineUiModule.defaultOptionLabels;
  assert.strictEqual(f(d, "").harness, "default (vibe)");
  assert.strictEqual(f(d, "").model, "default (glm-5-3-flash)");
  assert.strictEqual(f(d, "claude").model, "default (claude CLI default)");
  assert.strictEqual(f(d, "other").model, "default (glm-5-3-flash)");
  assert.strictEqual(f(d, "").effort, "default (medium)");
  assert.strictEqual(f(d, "").maxContext, "default 200K");
  assert.strictEqual(f({ ...d, maxContext: undefined }, "").maxContext, "max ctx");
  assert.deepEqual(f(null, "vibe"),
    { harness: "default", model: "default", effort: "default", maxContext: "max ctx" });
});

// E1: the layout comes from the server data only.
const stripped = (view) => JSON.parse(JSON.stringify(view, (k, v) => (k === "phase" ? undefined : v)));
const geometry = (g) => ({ w: g.width, h: g.height, nodes: g.nodes.map((n) => [n.x, n.y]),
  edges: g.edges.map((e) => [e.path, e.labelX, e.labelY, e.dashed]) });

test("E1 layout: nodes sit at their column and row, each relation has a path", () => {
  const view = viewOf(resolvedBuiltIn("default"));
  const g = pipelineUiModule.layoutGraph(view);
  const G = pipelineUiModule.GRAPH_GEOMETRY;
  assert.equal(g.edges.length, view.relations.length);
  for (const n of g.nodes) {
    assert.equal(n.x, G.margin + view.columns[n.id] * (G.nodeWidth + G.columnGap), n.id);
    assert.ok(n.y >= G.margin + view.rows[n.id] * (G.nodeHeight + G.rowGap), n.id);
  }
  g.edges.forEach((e, i) => {
    assert.ok(e.path.startsWith("M"), e.label);
    assert.deepEqual([e.from, e.to, e.kind, e.label], [view.relations[i].from, view.relations[i].to,
      view.relations[i].kind, view.relations[i].label]);
  });
});

test("E1 layout: a graph without phase fields gives the same layout", () => {
  const view = viewOf(resolvedBuiltIn("default"));
  assert.deepEqual(geometry(pipelineUiModule.layoutGraph(stripped(view))), geometry(pipelineUiModule.layoutGraph(view)));
});

test("E1 layout: renaming every node id and type keeps the geometry", () => {
  const view = viewOf(resolvedBuiltIn("default"));
  const rename = (id) => "n-" + Object.keys(view.nodes).indexOf(id);
  const copy = {
    nodes: Object.fromEntries(Object.entries(view.nodes).map(([id, n]) => [rename(id), { ...n, type: "type-" + rename(id) }])),
    relations: view.relations.map((r) => ({ ...r, from: rename(r.from), to: rename(r.to) })),
    columns: Object.fromEntries(Object.entries(view.columns).map(([id, c]) => [rename(id), c])),
    rows: Object.fromEntries(Object.entries(view.rows).map(([id, c]) => [rename(id), c])),
  };
  assert.deepEqual(geometry(pipelineUiModule.layoutGraph(copy)), geometry(pipelineUiModule.layoutGraph(view)));
});

test("E1 script row: read-only, no harness controls, only timeLimit is sent", () => {
  const u = pipelineUiModule;
  const view = { nodes: { ci: { type: "script-check", runner: "script", required: true, checkout: "clean",
    scripts: [{ name: "unit", run: "npm test", cwd: "." }] }, impl: { type: "impl", runner: "agent" } }, freshNodes: ["ci"] };
  const [ci, impl] = u.nodeRowsFromGraphView(view);
  assert.deepEqual([ci.runner, ci.required, ci.checkout, ci.maxContext, ci.scripts.length], ["script", true, "clean", false, 1]);
  assert.equal(impl.runner, undefined);
  assert.equal(u.scriptCwdText("."), "<run root>");
  assert.equal(u.scriptCwdText(undefined), "<run root>");
  assert.equal(u.scriptCwdText("router-prototype"), "<run root>/router-prototype");
  assert.equal(u.scriptNodeLine({ type: "script-check", scripts: [{}, {}, {}] }), "script-check · 3 scripts");
  assert.deepEqual(u.buildNodeSettingsPayload({ ci: { timeLimit: 900 } }), { ci: { timeLimit: 900 } });
  assert.equal(u.buildNodeSettingsPayload({ ci: { timeLimit: "" } }), null);
});

test("E1 kinds: all on by default, the stored choice is read back", () => {
  const u = pipelineUiModule;
  const store = (value) => ({ getItem: () => value });
  assert.ok(Object.values(u.loadGraphKinds(store(null))).every((v) => v === true));
  assert.equal(u.loadGraphKinds(store("not json")).after, true);
  const kinds = u.loadGraphKinds(store(JSON.stringify({ checks: false })));
  assert.deepEqual([kinds.checks, kinds.after], [false, true]);
  assert.deepEqual(u.GRAPH_KINDS.map((k) => k.kind), ["interaction", "checks", "after", "accepted-work", "required"]);
});

// P5: choreographed pipelines in the graph.
const choreo = require("./choreo-fixtures");
const choreoLayout = (text) => pipelineUiModule.layoutGraph(viewOf(choreo.resolve(text)));
const choreoEdge = (g, from, to, style) => g.edges.find((e) => e.from === from && e.to === to && e.style === style);

test("P5 layout: pipeline 1 draws handoff, rework and arrive edges with their labels", () => {
  const g = choreoLayout(choreo.CHAIN);
  const css = pipelineUiModule.edgeClassName;
  assert.match(css(choreoEdge(g, "impl", "val", "handoff")), /\bedge-handoff\b/);
  const rework = choreoEdge(g, "val", "impl", "rework");
  assert.match(css(rework), /\bedge-rework\b.*\bdashed\b|\bdashed\b.*\bedge-rework\b/);
  assert.equal(rework.label, "rework (FAIL)");
  const arrive = choreoEdge(g, "val", "batch", "arrive");
  assert.match(css(arrive), /\bedge-arrive\b/);
  assert.equal(arrive.label, "arrive (PASS)");
  assert.deepEqual(g.edges.filter((e) => e.style).map((e) => e.style).sort(), ["arrive", "handoff", "handoff", "rework"]);
  const report = g.edges.find((e) => e.from === "impl" && e.to === "planner");
  assert.equal(report.style, "");
  assert.equal(report.label, "report");
  assert.doesNotMatch(css(report), /edge-/);
});

test("P5 layout: the wait node is found by its runner", () => {
  const g = choreoLayout(choreo.CHAIN);
  assert.deepEqual(g.nodes.filter(pipelineUiModule.isWaitNode).map((n) => n.id), ["batch"]);
  assert.equal(pipelineUiModule.isWaitNode(null), false);
});

test("P5 layout: a fan-out draws one edge per target and the targets share a column", () => {
  const g = choreoLayout(choreo.STAGE);
  const by = Object.fromEntries(g.nodes.map((n) => [n.id, n]));
  assert.equal(by.val.column, by.lint.column);
  assert.equal(by.val.x, by.lint.x);
  assert.notEqual(by.val.row, by.lint.row);
  assert.ok(choreoEdge(g, "impl", "val", "handoff"));
  assert.ok(choreoEdge(g, "impl", "lint", "handoff"));
  assert.ok(choreoEdge(g, "lint", "impl", "rework"));
  assert.ok(choreoEdge(g, "lint", "batch", "arrive"));
  assert.notEqual(choreoEdge(g, "impl", "val", "handoff").path, choreoEdge(g, "impl", "lint", "handoff").path);
});

test("P5 layout: planner-only draws one node, implement-only draws two", () => {
  const one = pipelineUiModule.layoutGraph(viewOf(resolvedBuiltIn("planner-only")));
  assert.equal(one.nodes.length, 1);
  assert.equal(one.edges.length, 0);
  assert.ok(one.width > 0 && one.height > 0);
  const two = pipelineUiModule.layoutGraph(viewOf(resolvedBuiltIn("implement-only")));
  assert.deepEqual(two.nodes.map((n) => n.id), ["planner", "impl"]);
  assert.equal(pipelineUiModule.nodeRowsFromGraphView(viewOf(resolvedBuiltIn("planner-only"))).length, 1);
  assert.equal(pipelineUiModule.nodeRowsFromGraphView(viewOf(resolvedBuiltIn("implement-only"))).length, 2);
});

test("P5 change: removeFirst names the workers to remove first and blocks Apply", () => {
  const text = "the new pipeline has no node for some workers: remove these workers first: api, ui";
  const dry = pipelineUiModule.graphSwitchView(200, { ok: false, code: "GRAPH_REMAP_REQUIRED", orphans: [{ node: "x" }], removeFirst: ["api", "ui"] });
  assert.equal(dry.state, "blocked");
  assert.equal(dry.canApply, false);
  assert.match(dry.message, /Remove these workers first: api, ui/);
  const hard = pipelineUiModule.graphSwitchView(409, { code: "GRAPH_REMAP_REQUIRED", removeFirst: ["api"], error: text });
  assert.equal(hard.state, "blocked");
  assert.equal(hard.message, text);
  assert.equal(pipelineUiModule.graphSwitchView(200, { ok: false, orphans: [], removeFirst: [] }).state, "needs-remap");
});

test("waitCardView: members keep their order and an unknown state shows as waiting", () => {
  const ui = require("../web/pipeline-ui.js");
  assert.equal(ui.waitCardView({ runner: "agent" }), null);
  const view = ui.waitCardView({ id: "w", name: "b", runner: "wait", status: "stopped", outcome: "timeout",
    members: [{ id: "1", name: "x", state: "stale" }, { id: "2", name: "y", state: "odd" }] });
  assert.deepEqual(view.members.map((m) => m.className), ["wait-member-stale", "wait-member-waiting"]);
  assert.equal(view.outcome, "timed out");
});

test("headCardView and stageChipView: counter, PASS, FAIL and other outcomes", () => {
  const ui = require("../web/pipeline-ui.js");
  assert.equal(ui.headCardView({ reworkRounds: {}, stage: null }), null);
  assert.equal(ui.headCardView({ id: "h", reworkRounds: { impl: 1 }, maxRounds: { impl: 3 } }).rework[0], "rework round 1 / 3");
  const label = (m) => ui.stageChipView({ node: "n", ...m }).label;
  assert.equal(label({ status: "queued" }), "queued");
  assert.equal(label({ status: "running" }), "running");
  assert.equal(label({ status: "done", outcome: "pass" }), "PASS");
  assert.equal(label({ status: "done", outcome: "reject" }), "FAIL");
  assert.equal(label({ status: "done" }), "FAIL");
  assert.equal(label({ status: "done", outcome: "timeout" }), "timeout");
});

test("buildGraphLanes: a wait worker joins the lane and the row of its first member", () => {
  const ui = require("../web/pipeline-ui.js");
  const graph = { columns: { impl: 1, val: 2, batch: 3 } };
  const workers = [{ id: "a", node: "impl" }, { id: "v", node: "val", role: "validator", validates: "a" },
    { id: "w", node: "batch", runner: "wait", members: [{ id: "a" }] }];
  const out = ui.buildGraphLanes(workers, false, graph);
  assert.equal(out.lanes.length, 1);
  assert.deepEqual(out.placed.map((e) => [e.worker.id, e.column, e.row]), [["a", 1, 0], ["v", 2, 0], ["w", 3, 0]]);
});

// ---- Line graph: incoming edges of wait and integration workers ----

const CHAIN_VIEW = viewOf(choreo.resolve(choreo.CHAIN));
const chainImpl = (id) => ({ id, name: id, role: "implementor", node: "impl" });
const chainVal = (id, validates) => ({ id, name: id, role: "validator", node: "val", validates, verdict: "pass" });
const chainWait = (id, members) => ({ id, name: id, role: "wait", kind: "wait", runner: "wait", node: "batch",
  members: members.map((m) => ({ id: m, name: m, state: "arrived" })) });
const chainIntegration = (id, merged) => ({ id, name: id, role: "validator", kind: "integration",
  node: "integration", merged });
const chainWorkers = () => [chainImpl("a"), chainImpl("b"), chainImpl("c"),
  chainVal("vc", "c"), chainVal("va", "a"), chainVal("vb", "b"),
  chainWait("w", ["a", "b", "c"]), chainIntegration("g", ["a", "b", "c"])];
const sourcesOf = (id, workers, graph = CHAIN_VIEW) =>
  pipelineUiModule.choreographySourceIds(workers.find((w) => w.id === id), workers, graph);

test("a wait worker gets one source per member validator, in member order", () => {
  assert.deepEqual(sourcesOf("w", chainWorkers()), ["va", "vb", "vc"]);
});

test("a wait handoff makes the wait worker the source of the integration worker", () => {
  assert.deepEqual(sourcesOf("g", chainWorkers()), ["w"]);
});

test("only the latest validator of a member supplies the wait edge", () => {
  const workers = chainWorkers();
  workers.splice(3, 0, chainVal("va-old", "a"));
  workers.push(chainVal("va-new", "a"));
  assert.deepEqual(sourcesOf("w", workers), ["va-new", "vb", "vc"]);
});

test("a wait worker gains a member edge when the validator of that member appears", () => {
  const workers = chainWorkers().filter((w) => w.id !== "vc");
  assert.deepEqual(sourcesOf("w", workers), ["va", "vb"]);
  workers.push(chainVal("vc", "c"));
  assert.deepEqual(sourcesOf("w", workers), ["va", "vb", "vc"]);
});

test("an integration worker without a matching earlier wait worker has no choreography source", () => {
  const workers = chainWorkers();
  workers.push(chainIntegration("g2", ["a", "b", "c", "d"]));
  assert.deepEqual(sourcesOf("g2", workers), []);
  const early = [chainIntegration("g0", ["a"]), ...chainWorkers()];
  assert.deepEqual(sourcesOf("g0", early), []);
});

test("other worker shapes have no choreography source", () => {
  const workers = chainWorkers();
  for (const id of ["a", "va"]) assert.deepEqual(sourcesOf(id, workers), []);
  assert.deepEqual(sourcesOf("w", workers, null), []);
});

test("the default pipeline has no wait handoff and gives no choreography source", () => {
  const view = viewOf(resolvedBuiltIn("default"));
  const workers = [{ id: "i1", role: "implementor", node: "backend-impl" },
    { id: "v1", role: "validator", node: "backend-val", validates: "i1" },
    { id: "g1", role: "validator", kind: "integration", node: "integration", merged: ["i1"] }];
  for (const id of ["i1", "v1", "g1"]) assert.deepEqual(sourcesOf(id, workers, view), []);
});

// T9: repository fragment groups in the layout.
const { fragmentLineGraph } = require("./fixtures/fragment-graph");
const crypto = require("node:crypto");
const FRAG_HASHES = { default: "7d39949468888d81", minimal: "dc806488981adce8", choreographed: "15db715facc65511" };
const overlaps = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
const inside = (n, b) => n.x >= b.x && n.y >= b.y && n.x + n.width <= b.x + b.width && n.y + n.height <= b.y + b.height;

test("T9 layout: a graph without groups lays out as before", () => {
  for (const [name, hash] of Object.entries(FRAG_HASHES)) {
    const text = JSON.stringify(layoutOf(name));
    assert.equal(crypto.createHash("sha256").update(text).digest("hex").slice(0, 16), hash, name);
    const view = { ...viewOf(resolvedBuiltIn(name)), fragmentGroups: [] };
    assert.equal(JSON.stringify(pipelineUiModule.layoutGraph(view)), text, name + " with an empty list");
  }
});

test("T9 layout: members are inside their boundary, nested groups inside the enclosing group", () => {
  const g = pipelineUiModule.layoutGraph(fragmentLineGraph().view);
  assert.equal(g.boundaries.length, 3);
  const byScope = Object.fromEntries(g.boundaries.map((b) => [b.scope, b]));
  const members = g.nodes.filter((n) => n.fragment && !n.hasGroups);
  assert.equal(members.length, 6);
  for (const n of members) assert.ok(inside(n, byScope[n.scope]), n.id);
  const nested = g.boundaries.find((b) => b.parentScope);
  assert.ok(inside(nested, byScope[nested.parentScope]));
  assert.ok(nested.y > byScope[nested.parentScope].y);
});

test("T9 layout: no group overlaps a main node, and two groups of a slot stack", () => {
  const g = pipelineUiModule.layoutGraph(fragmentLineGraph().view);
  const main = g.nodes.filter((n) => !n.fragment && !n.hasGroups);
  const top = g.boundaries.filter((b) => !b.parentScope);
  for (const b of g.boundaries) for (const n of main) assert.equal(overlaps(b, n), false, n.id);
  assert.equal(top.length, 2);
  assert.ok(top[0].y + top[0].height <= top[1].y);
  assert.equal(top[0].x, top[1].x);
  assert.ok(top[0].header.startsWith("external · app · ") && top[0].scopeText === "scope: whole repo");
  assert.equal(top[1].scopeText, "scope: tools/");
  const planner = g.nodes.find((n) => n.id === top[0].planner);
  assert.ok(g.nodes.filter((n) => n.scope === top[0].scope && n !== planner).every((n) => n.x > planner.x));
  assert.deepEqual(g.edges.filter((e) => e && e.port === undefined).map((e) => e.label).filter((l) => l === "pass" || l === "fail").sort(), ["fail", "pass"]);
  assert.ok(g.edges.some((e) => e && e.parent && e.points.at(-1)[0] === top[0].x + top[0].width));
});

test("T9 layout: a slot without groups is one node with the none-detected note", () => {
  const { graph } = fragmentLineGraph();
  const bare = { ...graph, nodes: Object.fromEntries(Object.entries(graph.nodes).filter(([, n]) => !n.fragment)),
    edges: graph.edges.filter((e) => e.fragmentScope === undefined) };
  delete bare.fragmentGroups;
  const g = pipelineUiModule.layoutGraph(viewOf(bare));
  assert.equal(g.boundaries, undefined);
  const slot = g.nodes.find((n) => n.id === "slot");
  assert.equal(slot.noFragments, true);
  for (const n of g.nodes) if (n !== slot) assert.equal(overlaps(slot, n), false, n.id);
});

test("T9 member states and settings rows of fragment nodes", () => {
  const states = pipelineUiModule.fragmentMemberStates([
    { id: "a", node: "x", status: "running" }, { id: "b", node: "y", status: "completed", verdict: "fail" },
    { id: "c", node: "other", status: "running", reworkRounds: { x: 2 } }], ["x", "y"]);
  assert.deepEqual(states, { x: { state: "running", rounds: 2, text: "running · rework 2" }, y: { state: "failed", rounds: 0, text: "fail" } });
  const rows = pipelineUiModule.nodeRowsFromGraphView(fragmentLineGraph().view).filter((r) => r.group);
  assert.equal(rows[0].groupTitle, "app · lead");
  assert.equal(rows[0].title.startsWith("lead ("), true);
  assert.deepEqual(pipelineUiModule.inheritedTags({}), []);
  assert.deepEqual(pipelineUiModule.inheritedTags({ inherited: "parent" }), ["parent"]);
  assert.deepEqual(pipelineUiModule.inheritedTags({ inherited: { model: "fragment" } }), ["model: fragment"]);
});

test("buildGraphLanes: a fragment member stands one column after its run, in rows beside it", () => {
  const graph = { nodes: { impl: {}, slot: {}, "slot--app--f--size": {}, "slot--app--f--ui": {} },
    columns: { impl: 1, slot: 2 } };
  const run = (id) => ({ id, node: "slot", runner: "fragment", validates: "i1" });
  const member = (id, node, startedBy) => ({ id, node, validates: "i1", startedBy, fragmentRun: startedBy });
  const workers = [{ id: "i1", node: "impl" },
    run("r1"), member("s1", "slot--app--f--size", "r1"), member("u1", "slot--app--f--ui", "r1"),
    run("r2"), member("s2", "slot--app--f--size", "r2"),
    member("orphan", "slot--app--f--size", "gone")];
  const r = pipelineUiModule.buildGraphLanes(workers, false, graph);
  assert.deepEqual(placement(r), [["i1", 1, 0], ["r1", 2, 0], ["s1", 3, 0], ["u1", 3, 1], ["r2", 2, 2], ["s2", 3, 2]]);
  assert.deepEqual(r.unplaced.map((e) => e.worker.id), ["orphan"]);
});
