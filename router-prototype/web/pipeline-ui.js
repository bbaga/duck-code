// Pure helpers for the pipeline config UI. No DOM access.
// Loaded in the browser via <script> and in Node tests via require().
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.pipelineUI = factory();
})(typeof self !== "undefined" ? self : this, function () {
  const EFFORT_LEVELS = ["low", "medium", "high"];

  const NODE_FONT = '0.8rem system-ui, sans-serif';
  const NODE_CONFIG_FONT = '0.8rem system-ui, sans-serif';
  const NODE_WIDTH_MARGIN = 8;
  const NODE_PADDING = 20;
  const NODE_BORDER = 2;
  const NODE_GAP = 8;

  // Return one visual marker for a planner or worker state.
  // Error states always take priority over attention states.
  function markerState(item) {
    const value = item || {};
    const state = String(value.state || value.status || "").toLowerCase();
    const failed = value.error === true || value.hasError === true || !!value.lastError
      || value.verdict === "fail" || state === "error" || state === "failed";
    if (failed) return { className: "marker-red", color: "red", label: "Failed" };
    const attention = value.attention === true || value.needsAttention === true
      || value.humanIntervention === true || ["attention", "needs_attention", "blocked"].includes(state);
    if (attention) return { className: "marker-yellow", color: "yellow", label: "Needs attention" };
    if (state === "running") return { className: "marker-blue marker-running", color: "blue", label: "Running" };
    if (state === "idle" || state === "completed") return { className: "marker-green", color: "green", label: "Idle" };
    return { className: "marker-gray", color: "gray", label: "Standby" };
  }

  // Explicit error state wins over human intervention state.
  // The marker of a whole line (sidebar entry and card header). The planner is idle between its turns
  // while implementors and validators keep working: the line is still running then. Failed and
  // needs-attention keep their priority, and a line with nothing running shows the planner's state.
  function lineMarkerState(plannerState, workers) {
    const base = markerState(plannerState);
    if (base.color !== "green") return base;
    const list = Array.isArray(workers) ? workers : [];
    const running = list.filter((w) => w && String(w.state || w.status || "").toLowerCase() === "running").length;
    if (!running) return base;
    return { className: "marker-blue marker-running", color: "blue",
      label: "Running: " + running + (running === 1 ? " worker is" : " workers are") + " active" };
  }
  function attentionIndicator(item) {
    const value = item || {};
    const state = String(value.state || value.status || "").toLowerCase();
    const error = value.error === true || value.hasError === true || !!value.lastError
      || value.verdict === "fail" || ["error", "failed"].includes(state);
    if (error) return "error";
    const attention = value.attention === true || value.needsAttention === true
      || value.humanIntervention === true || ["attention", "needs_attention", "blocked"].includes(state);
    return attention ? "attention" : null;
  }

  function nodeWidth(worker, measureText) {
    const measure = typeof measureText === "function" ? measureText : (text) => String(text).length * 8;
    const w = worker || {};
    const persona = (w.role || "implementor") === "validator" ? "val" : (w.persona || "backend");
    const config = [w.harness, w.model, w.effort].filter(Boolean).join(" · ");
    const parts = [persona, w.name || "", config];
    let content = measure(parts[0]) + 12;
    content += NODE_GAP + measure(parts[1]);
    if (config) content += NODE_GAP + measure(config);
    content += NODE_GAP + 10;
    if (w.status === "running") content += NODE_GAP + measure("Stop") + 16;
    return Math.ceil(content + NODE_PADDING + NODE_BORDER + NODE_WIDTH_MARGIN);
  }

  function columnWidth(widths) {
    const values = Array.isArray(widths) ? widths.filter(Number.isFinite) : [];
    return Math.max(0, ...values);
  }

  // Parse a max context size typed in thousands: "200K", "50k", "1M",
  // "1.5M", or a bare "200" (read as 200K). Returns tokens, null for an
  // empty value, or NaN for anything else.
  function parseContextSize(text) {
    const raw = String(text === undefined || text === null ? "" : text).trim();
    if (!raw) return null;
    const m = raw.match(/^(\d+(?:\.\d+)?)\s*([kKmM]?)$/);
    if (!m) return NaN;
    const unit = m[2].toLowerCase() === "m" ? 1000000 : 1000;
    const tokens = Math.round(Number(m[1]) * unit);
    return tokens >= 1000 ? tokens : NaN;
  }

  // Compact token count for display: 950, 12K, 1.2M.
  function formatTokens(n) {
    if (!Number.isFinite(n) || n < 1000) return String(Math.max(0, Math.round(n || 0)));
    if (n < 1000000) return Math.round(n / 1000) + "K";
    return (Math.round(n / 100000) / 10) + "M";
  }

  // Labels of the empty ("use the default") options of a node row. The model
  // label follows the harness the row selects; a null model means the harness
  // CLI picks its own.
  function defaultOptionLabels(defaults, harnessId) {
    if (!defaults || typeof defaults !== "object") {
      return { harness: "default", model: "default", effort: "default", maxContext: "max ctx" };
    }
    const h = harnessId || defaults.harness;
    const byHarness = defaults.modelByHarness || {};
    const model = Object.prototype.hasOwnProperty.call(byHarness, h) ? byHarness[h] : defaults.model;
    return {
      harness: "default (" + defaults.harness + ")",
      model: typeof model === "string" ? "default (" + model + ")" : "default (" + h + " CLI default)",
      effort: "default (" + defaults.effort + ")",
      maxContext: Number.isFinite(defaults.maxContext)
        ? "default " + formatTokens(defaults.maxContext) : "max ctx",
    };
  }

  const PI_HARNESS_ID = "pi";
  const VIBE_HARNESS_ID = "vibe";
  const CLAUDE_HARNESS_ID = "claude";

  function filterInstalled(harnesses) {
    return (harnesses || []).filter((h) => h && h.installed === true);
  }

  function findHarness(harnesses, id) {
    if (!Array.isArray(harnesses) || typeof id !== "string") return null;
    return harnesses.find((h) => h && h.id === id) || null;
  }

  // Normalize a {value,label} list (or plain strings) into clean options.
  // Drops empty values, trims, dedupes by value, and defaults label to value.
  function normalizeOptions(list) {
    const out = [];
    const seen = new Set();
    for (const item of Array.isArray(list) ? list : []) {
      if (item === null || item === undefined) continue;
      const rawValue = typeof item === "string" ? item : item.value;
      const rawLabel = typeof item === "string" ? item : item.label;
      if (typeof rawValue !== "string" || rawValue.trim() === "") continue;
      const value = rawValue.trim();
      if (seen.has(value)) continue;
      seen.add(value);
      const label =
        typeof rawLabel === "string" && rawLabel.trim() !== "" ? rawLabel.trim() : value;
      out.push({ value, label });
    }
    return out;
  }

  // Merge option lists; first occurrence of a value wins.
  function mergeModelOptions(...lists) {
    return normalizeOptions(lists.flat());
  }

  // VIBE_MODELS is the documented comma-separated environment variable for
  // extra Vibe model choices. The server may forward it as modelsEnv.
  function parseCommaSeparatedModels(raw) {
    if (typeof raw !== "string") return [];
    return normalizeOptions(raw.split(","));
  }

  function authModeOptions(harnesses, harnessId) {
    return normalizeOptions(
      findHarness(harnesses, harnessId) &&
        findHarness(harnesses, harnessId).authModes,
    );
  }

  function baseModelOptions(harnesses, harnessId) {
    const entry = findHarness(harnesses, harnessId);
    return mergeModelOptions(
      normalizeOptions(entry && entry.models),
      parseCommaSeparatedModels(entry && entry.modelsEnv),
    );
  }

  function piDetailModels(piDetail) {
    return normalizeOptions(piDetail && piDetail.models);
  }

  // True when the harness has a provider layer (listProviders/checkAuth).
  // The authModes fallback keeps this working with a backend that does not
  // send capabilities yet.
  function harnessHasProviders(harnesses, harnessId) {
    const entry = findHarness(harnesses, harnessId);
    if (!entry) return false;
    if (entry.capabilities && entry.capabilities.providers === true) return true;
    return Array.isArray(entry.authModes) && entry.authModes.length > 0;
  }

  // Model choices for one phase row. A providers harness (Pi today) shows
  // only the selected provider's qualified models from its detail response;
  // every other harness shows its base metadata models, which is empty for
  // harnesses without models.
  function modelOptionsForPhase({ harnesses, harnessId, piDetail }) {
    if (harnessId === PI_HARNESS_ID || harnessHasProviders(harnesses, harnessId)) {
      return piDetail ? piDetailModels(piDetail) : [];
    }
    return baseModelOptions(harnesses, harnessId);
  }

  function providerDetailUrl(harnessId, provider) {
    return (
      "/api/harnesses/" +
      encodeURIComponent(harnessId) +
      "?provider=" +
      encodeURIComponent(provider)
    );
  }

  function piDetailUrl(provider) {
    return providerDetailUrl(PI_HARNESS_ID, provider);
  }

  // The provider of a saved provider-qualified model id
  // ("provider/model"). Returns "" when the id has no provider part.
  function providerFromModel(model) {
    if (typeof model !== "string") return "";
    const cut = model.indexOf("/");
    return cut > 0 ? model.slice(0, cut).trim() : "";
  }

  const piProviderFromModel = providerFromModel;

  // Human-readable auth state and login hint from a detail response.
  function authStatusText(detail, harnessId) {
    if (!detail || typeof detail !== "object") return "";
    const hint =
      typeof detail.loginHint === "string" ? detail.loginHint.trim() : "";
    const suffix = hint ? " - " + hint : "";
    if (detail.auth === "ok") return harnessId + " auth ok" + suffix;
    if (detail.auth === "missing") {
      return harnessId + " auth missing - run " + (hint || harnessId + " /login");
    }
    return harnessId + " auth unknown" + suffix;
  }

  function piAuthStatusText(detail) {
    return authStatusText(detail, PI_HARNESS_ID);
  }

  // Pure decision for one phase row's auth mode select. A harness without
  // providers always resets the select to the empty default, so a stale
  // selected value cannot survive a harness change. Without `harnesses`,
  // only Pi has providers (the rule old callers rely on).
  function authModeSelectState({ harnessId, options, currentValue, harnesses }) {
    const hasProviders = harnesses
      ? harnessHasProviders(harnesses, harnessId)
      : harnessId === PI_HARNESS_ID;
    if (!hasProviders) {
      return { hidden: true, disabled: true, options: [], value: "" };
    }
    const opts = normalizeOptions(options);
    const value = opts.some((o) => o.value === currentValue) ? currentValue : "";
    return { hidden: false, disabled: false, options: opts, value };
  }

  // Pure decision for applying a Pi detail response. Call it after every
  // asynchronous boundary (fetch and response.json()) with a fresh
  // isCurrent check, so a stale response never touches newer state.
  // harnessId names the harness in texts; Pi texts stay as they were.
  function piDetailApply({ isCurrent, ok, status, data, harnessId = PI_HARNESS_ID }) {
    if (!isCurrent) return { apply: false };
    if (!ok) {
      const error =
        data && typeof data.error === "string" && data.error.trim() !== ""
          ? data.error
          : null;
      return {
        apply: true,
        statusText: error || (harnessId === PI_HARNESS_ID ? "Pi" : harnessId)
          + " detail failed (HTTP " + status + ")",
        models: [],
        piDetail: null,
      };
    }
    const detail = data && typeof data === "object" ? data : null;
    if (!detail) return { apply: false };
    return {
      apply: true,
      statusText: piAuthStatusText(detail),
      models: piDetailModels(detail),
      piDetail: detail,
    };
  }

  // Monotonic request tokens: a response may only touch the UI while its
  // token is still current, so an older response cannot overwrite a newer
  // selection.
  function createRequestTracker() {
    let current = 0;
    return {
      next() {
        current += 1;
        return current;
      },
      isCurrent(token) {
        return token === current;
      },
    };
  }

  // Fetch a Pi detail response and gate it against the request token at
  // both asynchronous boundaries: immediately after fetch resolves (before
  // the status is read or the body parses) and again after the body parses
  // (before the caller applies it). A stale response is never parsed.
  async function fetchPiDetail({ url, fetchImpl, isCurrent, token }) {
    let res;
    try {
      res = await fetchImpl(url);
    } catch (err) {
      return { stage: "fetch-error", current: isCurrent(token), error: String(err) };
    }
    if (!isCurrent(token)) return { stage: "stale-after-fetch" };
    const ok = res.ok;
    const status = res.status;
    const data = await res.json().catch(() => (ok ? null : {}));
    return { stage: "parsed", current: isCurrent(token), ok, status, data };
  }

  // Full reset for a phase row: used when the harness changes. Keeps the
  // row's request tracker so in-flight fetches can be invalidated.
  function clearHarnessState(state) {
    return {
      tracker: state && state.tracker ? state.tracker : createRequestTracker(),
      authMode: "",
      model: "",
      models: [],
      piDetail: null,
      statusText: "",
    };
  }

  // Provider-specific reset: used when the auth mode changes. Keeps the
  // chosen auth mode but drops models, detail, and status text.
  function clearProviderState(state) {
    return {
      tracker: state && state.tracker ? state.tracker : createRequestTracker(),
      authMode: state && typeof state.authMode === "string" ? state.authMode : "",
      model: "",
      models: [],
      piDetail: null,
      statusText: "",
    };
  }

  function formatScopePanelData(worker) {
    if (!worker || typeof worker !== "object") return null;
    const validator = (worker.role || "implementor") === "validator";
    const lines = [["Role", worker.role || "implementor"], ["Persona", worker.persona || "backend"],
      ["Repository", worker.repo || (worker.kind === "integration" ? "all accepted repositories" : "unknown")], ["Branch", worker.branch || ""], ["Goal", worker.goal || worker.name || ""]];
    if (validator && worker.validatesName) lines.push(["Checked implementor", worker.validatesName]);
    if (validator && worker.criteria) lines.push(["Validation criteria", worker.criteria]);
    if (worker.prompt) lines.push(["Prompt", worker.prompt]);
    return lines.filter(([, value]) => value !== null && value !== undefined && String(value) !== "")
      .map(([label, value]) => label + ": " + String(value)).join("\n\n");
  }

  // ---- Create panel: pipeline picker and per-node settings ----

  // Picker label: "name - description (layer)".
  function pipelineOptionLabel(p) {
    const desc = p && p.description ? " - " + p.description : "";
    return (p && p.name) + desc + (p && p.layer ? " (" + p.layer + ")" : "");
  }

  // Pipelines for the picker: `default` first, then the others in listing order.
  // Pipelines that do not resolve stay in the list (the panel shows their errors).
  function pickerPipelines(list) {
    const items = Array.isArray(list) ? list.filter((p) => p && typeof p.name === "string") : [];
    return [...items.filter((p) => p.name === "default"), ...items.filter((p) => p.name !== "default")];
  }

  // True when the node type keeps a fresh session per run (no max context).
  function isFreshSessionNode(resolved, nodeId) {
    const node = resolved && resolved.nodes && resolved.nodes[nodeId];
    const type = node && resolved.types && resolved.types[node.type];
    return !!type && type.session === "fresh";
  }

  // Graph layout (pure). `graph` is the API graph view: { nodes: {id: {type, runner, ...}},
  // relations: [{from, to, kind, label, dashed?}], columns: {id: n}, rows: {id: n} }.
  // The router decides the column and the row of each node and the relations to draw.
  // This function reads no phase, type name or node id. Without `columns` (an old
  // server answer) every node is in column 0, in the order of graph.nodes.
  // Forward edges run between the boxes, a relation that skips columns goes over the
  // top, a back edge (to the same or an earlier column) goes out to the right of its
  // box, under all boxes and up into the bottom of the target.
  // The choreography style of a relation, from its interactions list: "handoff",
  // "rework", "arrive" or "". A relation with several of them takes the first in this order.
  const CHOREO_STYLES = ["rework", "arrive", "handoff"];
  const CHOREO_LABELS = { rework: "rework (FAIL)", arrive: "arrive (PASS)" };
  function choreoStyle(edge) {
    const names = Array.isArray(edge && edge.interactions) ? edge.interactions : [];
    return CHOREO_STYLES.find((name) => names.includes(name)) || "";
  }

  // The SVG class of an edge path: kind, dashed flag and the "edge-<style>" class.
  function edgeClassName(edge) {
    const style = edge.style;
    return "pgEdge " + edge.kind + (edge.dashed ? " dashed" : "") + (style ? " edge-" + style : "");
  }

  // True for a node that only waits for its member tasks (runner "wait").
  const isWaitNode = (node) => !!node && node.runner === "wait";

  const GRAPH_GEOMETRY = { nodeWidth: 190, nodeHeight: 68, columnGap: 190, rowGap: 26, margin: 20, lane: 17 };

  // The main layout. opts.origin = { x, y } replaces the margin as the top left corner.
  // opts.sizes = { <id>: { width, height } } gives a node its own size (a slot node
  // takes the size of its fragment groups). Without opts the layout is the plain grid.
  function layoutMain(graph, opts = {}) {
    const ids = graph && graph.nodes ? Object.keys(graph.nodes) : [];
    if (!ids.length) return { nodes: [], edges: [], width: 0, height: 0 };
    const G = GRAPH_GEOMETRY;
    const ox = opts.origin ? opts.origin.x : G.margin, oy = opts.origin ? opts.origin.y : G.margin;
    const sizes = opts.sizes || {};
    const edges = Array.isArray(graph.relations) ? graph.relations : [];
    const columns = graph.columns || {}, rowsOf = graph.rows || {};
    const nextRow = {};
    const nodes = ids.map((id) => {
      const column = Number.isInteger(columns[id]) ? columns[id] : 0;
      const row = Number.isInteger(rowsOf[id]) ? rowsOf[id] : (nextRow[column] || 0);
      nextRow[column] = Math.max(nextRow[column] || 0, row + 1);
      const size = sizes[id] || {};
      return { ...graph.nodes[id], id, column, row, width: size.width || G.nodeWidth, height: size.height || G.nodeHeight };
    });
    const byId = Object.fromEntries(nodes.map((n) => [n.id, n]));

    const forward = [], back = [];
    edges.forEach((edge, index) => {
      const a = byId[edge.from], b = byId[edge.to];
      if (!a || !b) return;
      (b.column > a.column ? forward : back).push({ edge, index, a, b });
    });
    const skips = forward.filter((e) => e.b.column - e.a.column > 1);
    const originY = oy + (skips.length ? skips.length * G.lane + 8 : 0);
    const maxRows = Math.max(...nodes.map((n) => n.row)) + 1;
    // A column is as wide as its widest node, a row as high as its highest node.
    const columnWidth = {}, rowHeight = {};
    for (const n of nodes) {
      columnWidth[n.column] = Math.max(columnWidth[n.column] || G.nodeWidth, n.width);
      rowHeight[n.row] = Math.max(rowHeight[n.row] || G.nodeHeight, n.height);
    }
    const columnX = {}, rowY = {};
    let nextX = ox, nextY = originY;
    for (let c = 0; c <= Math.max(...nodes.map((n) => n.column)); c++) { columnX[c] = nextX; nextX += (columnWidth[c] || G.nodeWidth) + G.columnGap; }
    for (let r = 0; r < maxRows; r++) { rowY[r] = nextY; nextY += (rowHeight[r] || G.nodeHeight) + G.rowGap; }
    for (const n of nodes) { n.x = columnX[n.column]; n.y = rowY[n.row]; }
    const boxesBottom = nextY - G.rowGap;
    const out = new Array(edges.length);
    let maxX = Math.max(...nodes.map((n) => n.x + n.width));
    // Relations between the same two nodes share one path: each next label moves down one line.
    const sameEnds = {};
    const finish = (item, points, path, labelX, labelY) => {
      for (const [x] of points) maxX = Math.max(maxX, x);
      const ends = item.edge.from + "\u0000" + item.edge.to;
      labelY += (sameEnds[ends] || 0) * 13;
      sameEnds[ends] = (sameEnds[ends] || 0) + 1;
      const style = item.edge.kind === "interaction" ? choreoStyle(item.edge) : "";
      out[item.index] = { from: item.edge.from, to: item.edge.to, kind: item.edge.kind, style,
        label: !item.edge.port && (item.edge.interactions || []).length === 1 && CHOREO_LABELS[style] || item.edge.label || "",
        dashed: item.edge.dashed === true || style === "rework", path, points, labelX, labelY };
    };
    const pathOf = (pts) => "M" + pts.map(([x, y]) => x + " " + y).join(" L");

    // Forward edges between neighbouring columns: a curve from the right side to the left side.
    for (const item of forward) {
      const { a, b } = item;
      if (b.column - a.column > 1) continue;
      const x1 = a.x + a.width, y1 = a.y + a.height / 2, x2 = b.x, y2 = b.y + b.height / 2;
      const mx = (x1 + x2) / 2;
      finish(item, [[x1, y1], [mx, y1], [mx, y2], [x2, y2]],
        "M" + x1 + " " + y1 + " C" + mx + " " + y1 + " " + mx + " " + y2 + " " + x2 + " " + y2,
        mx, (y1 + y2) / 2 - (y1 === y2 ? 9 : 0));
    }
    // Forward edges that skip columns: over the top, through the gaps between columns.
    skips.forEach((item, k) => {
      const { a, b } = item;
      const laneY = oy + k * G.lane;
      const x1 = a.x + a.width, y1 = a.y + a.height / 2, x2 = b.x, y2 = b.y + b.height / 2;
      const gx1 = x1 + 14 + k * 6, gx2 = x2 - 14 - k * 6;
      const pts = [[x1, y1], [gx1, y1], [gx1, laneY], [gx2, laneY], [gx2, y2], [x2, y2]];
      finish(item, pts, pathOf(pts), (gx1 + gx2) / 2, laneY);
    });
    // Back edges: lanes below all boxes. Lower rows get the shallower lanes, and the
    // deepest lane arrives furthest left on the target, so lanes cross as little as possible.
    back.sort((p, q) => (q.a.row - p.a.row) || (q.a.column - p.a.column) || (p.index - q.index));
    back.forEach((item, k) => { item.lane = k; });
    const exitRank = {};
    for (const item of back) {
      exitRank[item.a.column] = exitRank[item.a.column] === undefined ? 0 : exitRank[item.a.column] + 1;
      item.exitRank = exitRank[item.a.column];
    }
    const arrivals = {};
    for (const item of back) (arrivals[item.b.id] = arrivals[item.b.id] || []).push(item);
    for (const list of Object.values(arrivals)) {
      list.sort((p, q) => q.lane - p.lane);
      list.forEach((item, j) => { item.arriveX = item.b.x + item.b.width * (j + 1) / (list.length + 1); });
    }
    for (const item of back) {
      const { a, b } = item;
      const x1 = a.x + a.width, y1 = a.y + a.height / 2;
      const gx = x1 + 14 + item.exitRank * 9;
      const laneY = boxesBottom + 16 + item.lane * G.lane;
      const pts = [[x1, y1], [gx, y1], [gx, laneY], [item.arriveX, laneY], [item.arriveX, b.y + b.height]];
      finish(item, pts, pathOf(pts), (gx + item.arriveX) / 2, laneY);
    }
    const lastLane = back.length ? boxesBottom + 16 + (back.length - 1) * G.lane : boxesBottom;
    return { nodes, edges: out, width: Math.ceil(maxX + G.margin), height: Math.ceil(lastLane + G.margin) };
  }

  // ---- Repository fragments: sub-graphs inside a dashed "external" boundary ----

  const FRAG = { pad: 16, head: 44, gutter: 30, gap: 14, lane: 10, charWidth: 6.6, emptyWidth: 270 };
  const isSlotNode = (node) => !!node && node.runner === "fragment";
  const fragmentHeader = (group) => "external · " + group.repo + " · " + (group.file || group.name);
  const fragmentScopeText = (group) => "scope: " + (group.scopePath ? group.scopePath : "whole repo");

  function validGroups(graph) {
    const list = graph && Array.isArray(graph.fragmentGroups) ? graph.fragmentGroups : [];
    return list.filter((g) => g && typeof g.scope === "string" && Array.isArray(g.nodes));
  }

  // The interaction relation of a graph edge, in the shape of the server relations.
  function edgeRelation(edge) {
    const names = Array.isArray(edge.interactions) ? edge.interactions : [];
    const kinds = edge.kinds || {};
    return { from: edge.from, to: edge.to, kind: "interaction", label: edge.port || names.join(", "),
      interactions: [...names], port: !!edge.port,
      dashed: names.length > 0 && names.every((n) => kinds[n] && kinds[n].trigger === "complete") };
  }

  // The server relations of the line miss the port of a slot edge: put it in as the label.
  function withPorts(graph) {
    const ported = (graph.edges || []).filter((e) => e.port && e.fragmentScope === undefined);
    if (!ported.length || !Array.isArray(graph.relations)) return graph;
    const used = new Set();
    const relations = graph.relations.map((rel) => {
      if (rel.kind !== "interaction") return rel;
      const at = ported.findIndex((e, k) => !used.has(k) && e.from === rel.from && e.to === rel.to);
      if (at < 0) return rel;
      used.add(at);
      return { ...rel, label: ported[at].port, port: true };
    });
    return { ...graph, relations };
  }

  // The relations between the member nodes of one group: its interaction edges, checks and after.
  function groupRelations(graph, group) {
    const members = new Set(group.nodes);
    const relations = [];
    for (const edge of graph.edges || []) {
      if (edge.fragmentScope === group.scope && members.has(edge.from) && members.has(edge.to)) relations.push(edgeRelation(edge));
    }
    for (const id of group.nodes) {
      const node = graph.nodes[id] || {};
      for (const from of node.checks || []) if (members.has(from)) relations.push({ from, to: id, kind: "checks", label: "checks" });
      for (const from of node.after || []) if (members.has(from)) relations.push({ from, to: id, kind: "after", label: "after PASS" });
    }
    return relations;
  }

  // Columns of the members: the longest path from the entry nodes. A relation that closes
  // a loop is a back edge and does not count. A planner stands alone in column 0.
  function groupColumns(group, relations) {
    const next = Object.fromEntries(group.nodes.map((id) => [id, []]));
    for (const r of relations) if (r.from !== r.to) next[r.from].push(r.to);
    const state = {}, order = [], back = new Set();
    const visit = (id) => {
      state[id] = 1;
      for (const to of next[id]) {
        if (state[to] === 1) back.add(id + "\u0000" + to);
        else if (!state[to]) visit(to);
      }
      state[id] = 2;
      order.push(id);
    };
    for (const id of [...(group.entry || []), ...group.nodes]) if (next[id] && !state[id]) visit(id);
    const columns = Object.fromEntries(group.nodes.map((id) => [id, 0]));
    for (const id of order.reverse()) {
      for (const to of next[id]) if (!back.has(id + "\u0000" + to)) columns[to] = Math.max(columns[to], columns[id] + 1);
    }
    if (group.planner && columns[group.planner] !== undefined) {
      for (const id of group.nodes) columns[id] = id === group.planner ? 0 : columns[id] + 1;
    }
    return columns;
  }

  // The layout of a graph view that has fragment groups. It sizes each slot node to the
  // stack of its groups, so the edges of the slot meet the boundary: edges into the slot end
  // at its left side, port edges leave its right side.
  function layoutWithFragments(graph, groups) {
    const G = GRAPH_GEOMETRY;
    const bySlot = new Map();
    for (const group of groups) bySlot.set(group.slot, [...(bySlot.get(group.slot) || []), group]);
    const measured = new Map();
    const measure = (group) => {
      if (!measured.has(group.scope)) { const b = buildGroup(group, 0, 0); measured.set(group.scope, { width: b.box.width, height: b.box.height }); }
      return measured.get(group.scope);
    };
    const sizesOf = (nodes) => {
      const sizes = {};
      for (const [id, node] of Object.entries(nodes)) {
        if (!isSlotNode(node)) continue;
        const stack = bySlot.get(id);
        if (!stack) { sizes[id] = { width: FRAG.emptyWidth, height: G.nodeHeight }; continue; }
        const boxes = stack.map(measure);
        sizes[id] = { width: Math.max(...boxes.map((b) => b.width)),
          height: boxes.reduce((sum, b) => sum + b.height, 0) + FRAG.gap * (boxes.length - 1) };
      }
      return sizes;
    };
    const placeStack = (slot, out) => {
      let y = slot.y;
      slot.hasGroups = true;
      for (const group of bySlot.get(slot.id)) { y += buildGroup(group, slot.x, y, out).box.height + FRAG.gap; }
    };
    // One group at (x, y). Its nodes, edges and nested groups go into `out` when given.
    function buildGroup(group, x, y, out) {
      const nodes = Object.fromEntries(group.nodes.filter((id) => graph.nodes[id]).map((id) => [id, graph.nodes[id]]));
      const relations = groupRelations(graph, group);
      const sub = layoutMain({ nodes, relations, columns: groupColumns(group, relations), start: (group.entry || [])[0] },
        { origin: { x: x + FRAG.pad, y: y + FRAG.head + FRAG.pad }, sizes: sizesOf(nodes) });
      // Edges to "parent" run under the content, in lanes inside the boundary.
      const parentEdges = (graph.edges || []).filter((e) => e.fragmentScope === group.scope && e.to === group.slot
        && group.nodes.includes(e.from));
      const headerWidth = Math.max(fragmentHeader(group).length, fragmentScopeText(group).length) * FRAG.charWidth + 2 * FRAG.pad;
      const hasNodes = sub.nodes.length > 0;
      const box = { x, y,
        width: Math.ceil(Math.max(headerWidth, hasNodes ? sub.width - G.margin - x + FRAG.gutter : 0)),
        height: (hasNodes ? sub.height - G.margin - y : FRAG.head + FRAG.pad) + FRAG.pad + parentEdges.length * FRAG.lane };
      if (!out) return { box };
      out.boundaries.push({ scope: group.scope, slot: group.slot, repo: group.repo, name: group.name, file: group.file,
        scopePath: group.scopePath, depth: group.depth, parentScope: group.parentScope, planner: group.planner || null,
        header: fragmentHeader(group), scopeText: fragmentScopeText(group), ...box });
      const byId = {};
      for (const n of sub.nodes) {
        byId[n.id] = n;
        if (bySlot.has(n.id)) n.hasGroups = true;
        out.nodes.push({ ...n, scope: group.scope });
      }
      sub.edges.forEach((e) => out.edges.push(e && { ...e, scope: group.scope }));
      // An edge to "parent" (the slot) ends on the right inner side of the boundary.
      const lanesTop = sub.height - G.margin + FRAG.lane;
      parentEdges.forEach((edge, k) => {
        const a = byId[edge.from];
        if (!a) return;
        const x1 = a.x + a.width, y1 = a.y + a.height / 2, x2 = x + box.width, laneY = lanesTop + k * FRAG.lane;
        const gx = x1 + 14 + k * 6;
        const style = choreoStyle(edge), rel = edgeRelation(edge), points = [[x1, y1], [gx, y1], [gx, laneY], [x2, laneY]];
        out.edges.push({ from: edge.from, to: group.slot, kind: "interaction", style, parent: true, scope: group.scope,
          label: rel.interactions.length === 1 && CHOREO_LABELS[style] || rel.label, dashed: rel.dashed || style === "rework",
          path: "M" + points.map(([px, py]) => px + " " + py).join(" L"), points, labelX: (gx + x2) / 2, labelY: laneY - 7 });
      });
      for (const n of sub.nodes) if (bySlot.has(n.id)) placeStack(n, out);
      return { box };
    }

    const mainNodes = Object.fromEntries(Object.entries(graph.nodes).filter(([, node]) => !node.fragment));
    const main = layoutMain({ ...withPorts(graph), nodes: mainNodes }, { sizes: sizesOf(mainNodes) });
    const out = { nodes: [...main.nodes], edges: [...main.edges], boundaries: [] };
    for (const n of main.nodes) if (bySlot.has(n.id)) placeStack(n, out);
    for (const n of main.nodes) if (isSlotNode(n) && !n.hasGroups) n.noFragments = true;
    const right = Math.max(main.width, ...out.boundaries.map((b) => b.x + b.width + G.margin));
    const bottom = Math.max(main.height, ...out.boundaries.map((b) => b.y + b.height + G.margin));
    return { ...out, width: Math.ceil(right), height: Math.ceil(bottom) };
  }

  function layoutGraph(graph) {
    const groups = validGroups(graph);
    if (groups.length) return layoutWithFragments(graph, groups);
    const nodes = graph && graph.nodes || {};
    const sizes = {};
    for (const [id, node] of Object.entries(nodes)) if (isSlotNode(node)) sizes[id] = { width: FRAG.emptyWidth, height: GRAPH_GEOMETRY.nodeHeight };
    const layout = layoutMain(graph && withPorts(graph), { sizes });
    for (const n of layout.nodes) if (isSlotNode(n)) n.noFragments = true;
    return layout;
  }

  // The live state of the nodes `ids` from the worker list. A worker belongs to a node by
  // worker.node. Result per node with a worker: { state: "running" | "completed" | "failed" | "",
  // rounds, text }. The last worker of a node gives the state; rounds is the highest rework round.
  function fragmentMemberStates(workers, ids) {
    const list = Array.isArray(workers) ? workers.filter((w) => w && typeof w === "object") : [];
    const out = {};
    for (const id of ids) {
      const own = list.filter((w) => w.node === id);
      // Rework rounds sit on the head worker of a chain, by node id.
      const rounds = Math.max(0, ...list.map((w) => (w.reworkRounds && Number(w.reworkRounds[id])) || 0));
      if (!own.length && !rounds) continue;
      const last = own[own.length - 1] || {};
      const state = last.status === "running" ? "running" : last.status === "failed" || last.verdict === "fail" ? "failed"
        : last.status === "completed" ? "completed" : "";
      out[id] = { state, rounds, text: [{ running: "running", completed: "pass", failed: "fail" }[state],
        rounds ? "rework " + rounds : ""].filter(Boolean).join(" · ") };
    }
    return out;
  }

  // One form row per node of a resolved pipeline (GET /api/pipelines/:name `resolved`),
  // in file order: { id, type, title, maxContext }. Empty for a pipeline that did not resolve.
  function nodeRowsFromResolved(resolved) {
    if (!resolved || typeof resolved.nodes !== "object" || resolved.nodes === null) return [];
    return Object.entries(resolved.nodes).map(([id, node]) => {
      const type = resolved.types && resolved.types[node.type];
      const row = { id, type: node.type, title: id + " (" + node.type + ")", maxContext: !isFreshSessionNode(resolved, id) };
      return type && type.runner === "script" ? scriptRow(row, node) : row;
    });
  }

  // A script node has one read-only row: no harness, model or effort, no max
  // context. Only its time limit can be set. `node` carries scripts, required, checkout.
  function scriptRow(row, node) {
    return { ...row, maxContext: false, runner: "script", required: node.required === true,
      checkout: node.checkout || "worktree", scripts: Array.isArray(node.scripts) ? node.scripts : [] };
  }

  // The working directory of a script as shown: "<run root>/<cwd>", or "<run root>".
  function scriptCwdText(cwd) {
    return !cwd || cwd === "." ? "<run root>" : "<run root>/" + cwd;
  }

  // Form rows for a line, from the graph view the API sends (nodes and freshNodes):
  // the same shape as nodeRowsFromResolved.
  function nodeRowsFromGraphView(graph) {
    if (!graph || typeof graph.nodes !== "object" || graph.nodes === null) return [];
    const fresh = new Set(Array.isArray(graph.freshNodes) ? graph.freshNodes : []);
    return Object.entries(graph.nodes).map(([id, node]) => {
      const row = { id, type: node.type, title: id + " (" + node.type + ")", maxContext: !fresh.has(id) };
      // A fragment node shows its own name under a header of its group: "<repo> · <fragment name>".
      if (node.fragment) Object.assign(row, { title: node.fragment.node + " (" + node.type + ")",
        group: node.fragment.scope, groupTitle: node.fragment.repo + " · " + node.fragment.name });
      return node.runner === "script" ? scriptRow(row, node) : row;
    });
  }

  // The source tags of a settings row: from the "inherited" field of its effective settings, a
  // string ("fragment", "parent" or "default") or an object { field: source }. No field, no tags.
  function inheritedTags(settings) {
    const inherited = settings && settings.inherited;
    if (typeof inherited === "string" && inherited) return [inherited];
    if (!inherited || typeof inherited !== "object") return [];
    return Object.entries(inherited).filter(([, source]) => typeof source === "string" && source)
      .map(([field, source]) => field + ": " + source);
  }

  // Relation kinds the graph draws, in legend order. A hidden kind removes only its
  // edges and labels from the picture; no node moves.
  const GRAPH_KINDS = [
    { kind: "interaction", text: "Interaction" }, { kind: "checks", text: "Checks" },
    { kind: "after", text: "After" }, { kind: "accepted-work", text: "Accepted work" },
    { kind: "required", text: "Required" },
  ];
  const GRAPH_KINDS_KEY = "pipe-graph-kinds";

  // The visible kinds from storage: { kind: boolean }, all on by default.
  function loadGraphKinds(storage) {
    let saved = {};
    try { saved = JSON.parse(storage.getItem(GRAPH_KINDS_KEY)) || {}; } catch (e) { saved = {}; }
    return Object.fromEntries(GRAPH_KINDS.map((k) => [k.kind, saved[k.kind] !== false]));
  }

  // The legend with one checkbox per kind. `onChange(kinds)` runs after each change.
  function buildKindLegend(doc, kinds, storage, onChange) {
    const box = doc.createElement("fieldset");
    box.className = "pgLegend";
    const title = doc.createElement("legend");
    title.textContent = "Show relations";
    box.appendChild(title);
    for (const { kind, text } of GRAPH_KINDS) {
      const label = doc.createElement("label");
      label.className = "pgKind " + kind;
      const input = doc.createElement("input");
      input.type = "checkbox";
      input.dataset.kind = kind;
      input.checked = kinds[kind] !== false;
      input.addEventListener("change", () => {
        kinds[kind] = input.checked;
        try { storage.setItem(GRAPH_KINDS_KEY, JSON.stringify(kinds)); } catch (e) { /* storage is optional */ }
        onChange(kinds);
      });
      const swatch = doc.createElement("span");
      swatch.className = "pgSwatch";
      swatch.setAttribute("aria-hidden", "true");
      label.append(input, swatch, " " + text);
      box.appendChild(label);
    }
    return box;
  }

  // The second line of a script node box: "<type> · <n> scripts".
  function scriptNodeLine(node) {
    const n = Array.isArray(node.scripts) ? node.scripts.length : 0;
    return (node.type || "") + " · " + n + (n === 1 ? " script" : " scripts");
  }

  // One-line settings summary of a node box: harness and model, from the effective settings.
  function nodeSummaryText(effective, max = 30) {
    const cfg = effective && typeof effective === "object" ? effective : {};
    const text = [cfg.harness, cfg.model || "default model"].filter(Boolean).join(" / ");
    return text.length > max ? text.slice(0, max - 1) + "…" : text;
  }

  // The same relations as plain text, one line each: "planner -> backend-impl: start, feedback".
  function edgeTextLines(graph) {
    return ((graph && graph.relations) || []).map((e) => e.from + " -> " + e.to + ": " + (e.label || e.kind));
  }

  // The `nodeSettings` request body from form values { <nodeId>: {harness, model,
  // effort, timeLimit, maxContext} }. Empty values are left out; a fresh-session
  // node never sends maxContext. Returns null when no node has a setting.
  function buildNodeSettingsPayload(values, resolved) {
    const out = {};
    for (const [id, row] of Object.entries(values || {})) {
      if (!row || typeof row !== "object") continue;
      const entry = {};
      for (const field of ["harness", "model", "effort", "timeLimit", "maxContext"]) {
        if (field === "maxContext" && resolved && isFreshSessionNode(resolved, id)) continue;
        const v = row[field];
        if (v !== undefined && v !== null && String(v).trim() !== "") {
          entry[field] = typeof v === "number" ? v : String(v).trim();
        }
      }
      if (Object.keys(entry).length) out[id] = entry;
    }
    return Object.keys(out).length ? out : null;
  }

  // The `POST /api/lines` body of the create panel. Empty name/repo are omitted.
  function buildCreateBody({ name, repoUrl, pipelineName, nodeSettings }) {
    const body = {};
    if (name && String(name).trim()) body.name = String(name).trim();
    if (repoUrl && String(repoUrl).trim()) body.repoUrl = String(repoUrl).trim();
    if (pipelineName) body.pipelineName = pipelineName;
    if (nodeSettings && Object.keys(nodeSettings).length) body.nodeSettings = nodeSettings;
    return body;
  }

  // Error lines of a pipeline answer (`errors: [{rule, message}]`) as one text, or "".
  function pipelineErrorsText(errors) {
    if (!Array.isArray(errors) || !errors.length) return "";
    return errors.map((e) => (e && e.rule ? e.rule + ": " : "") + (e && e.message || String(e))).join("; ");
  }

  // A validator counts as failed when its status is "failed" or its
  // verdict is "fail". Non-objects are never failed.
  function isFailedValidator(w) {
    if (!w || typeof w !== "object") return false;
    return w.status === "failed" || w.verdict === "fail";
  }

  // Pure decision for hiding a validator row. Only validators hide, and
  // only when the hide-failed flag is on. Integration validators get the
  // same treatment as other validators.
  function shouldHideValidator(w, hideFailed) {
    if (hideFailed !== true) return false;
    if (!w || typeof w !== "object") return false;
    if ((w.role || "implementor") !== "validator") return false;
    return isFailedValidator(w);
  }

  // Integration graph nodes remain visible while running and after stopping.
  // A failed node follows the existing hide-failed toggle.
  function shouldShowIntegrationValidator(w, hideFailed) {
    if (!w || typeof w !== "object") return false;
    return w.kind === "integration"
      && (w.role || "implementor") === "validator"
      && !shouldHideValidator(w, hideFailed);
  }

  const NODE_FONT_FAMILY = "system-ui, sans-serif";
  const NODE_FONTS = {
    name: "12.8px " + NODE_FONT_FAMILY,
    chip: "10.4px " + NODE_FONT_FAMILY,
    cfg: "9.92px " + NODE_FONT_FAMILY,
    stop: "11.2px " + NODE_FONT_FAMILY,
  };
  const NODE_MIN_COLUMN_WIDTH = 120;

  function nodeWidth(worker, measureText) {
    const gap = 8, safety = 6;
    const validator = (worker.role || "implementor") === "validator";
    const chipText = validator ? "val" : (worker.persona || "backend");
    const chip = measureText(chipText.toUpperCase(), NODE_FONTS.chip)
      + chipText.length * 0.4 + 12 + 6;
    if (worker.runner === "script") {
      const script = [measureText("\u2699 " + String(worker.name || ""), NODE_FONTS.name),
        measureText(scriptSummary(worker), NODE_FONTS.chip), 10];
      if (worker.status === "running") script.push(measureText("Stop", NODE_FONTS.stop) + 16 + 4);
      return Math.ceil(script.reduce((sum, w) => sum + w, 0) + gap * (script.length - 1) + 20 + 2 + safety);
    }
    const parts = [chip, measureText(String(worker.name || ""), NODE_FONTS.name)];
    const cfg = [worker.harness, worker.model, worker.effort].filter(Boolean).join(" · ");
    if (cfg) parts.push(measureText(cfg, NODE_FONTS.cfg));
    parts.push(10);
    if (worker.status === "running") parts.push(measureText("Stop", NODE_FONTS.stop) + 16 + 4);
    const content = parts.reduce((sum, w) => sum + w, 0) + gap * (parts.length - 1);
    return Math.ceil(content + 20 + 2 + safety);
  }

  function columnWidth(widths) {
    return Math.max(NODE_MIN_COLUMN_WIDTH, ...widths);
  }

  // The implementor ids each integration validator merged, by worker id.
  // Exact when the router recorded them (`merged`). Otherwise inferred from the
  // old rule: an integration started after the validators of every implementor
  // then existing had passed, so it merged the implementors that have a validator
  // EARLIER in the list. Only the relative order of validators and integrations
  // is used. Empty when neither source gives anything (never guess).
  function integrationMergedIds(list) {
    const result = new Map();
    const seen = new Set();
    for (const w of list) {
      if (!w) continue;
      const role = w.role || "implementor";
      if (role === "validator" && w.kind !== "integration" && w.validates) seen.add(w.validates);
      else if (role === "validator" && w.kind === "integration") {
        const exact = Array.isArray(w.merged) ? w.merged : [];
        result.set(w.id, exact.length ? exact.slice() : [...seen]);
      }
    }
    return result;
  }

  // The worker ids that feed a choreographed worker, from the graph edges into its node.
  // A wait worker: per member, the latest validator on an "arrive" edge, in member order.
  // An integration worker: the latest earlier wait worker whose handoff (create on
  // complete) started it and whose members cover every merged id. Empty otherwise.
  function choreographySourceIds(worker, workers, graph) {
    if (!worker || !worker.node || !graph || !Array.isArray(graph.edges)) return [];
    const list = (Array.isArray(workers) ? workers : []).filter(Boolean);
    const nodes = graph.nodes && typeof graph.nodes === "object" ? graph.nodes : {};
    const sourceNodes = (keep) => new Set(graph.edges
      .filter((edge) => edge && edge.to === worker.node && Object.values(edge.kinds || {}).some((k) => k && keep(k)))
      .map((edge) => edge.from));
    const memberIds = (w) => (Array.isArray(w.members) ? w.members : [])
      .map((m) => (m && typeof m === "object" ? m.id : m));
    if (worker.runner === "wait") {
      const from = sourceNodes((k) => k.effect === "arrive");
      const ids = [];
      for (const member of memberIds(worker)) {
        let latest = null;
        for (const w of list) if (w.validates === member && from.has(w.node)) latest = w;
        if (latest && !ids.includes(latest.id)) ids.push(latest.id);
      }
      return ids;
    }
    if (worker.kind === "integration") {
      const from = sourceNodes((k) => k.effect === "create" && k.trigger === "complete");
      const merged = integrationMergedIds(list).get(worker.id) || [];
      const index = list.findIndex((w) => w.id === worker.id);
      if (!merged.length || index < 0) return [];
      let match = null;
      for (const w of list.slice(0, index)) {
        const node = nodes[w.node];
        if (w.runner !== "wait" || !from.has(w.node) || !node || node.runner !== "wait") continue;
        const members = memberIds(w);
        if (merged.every((id) => members.includes(id))) match = w;
      }
      return match ? [match.id] : [];
    }
    return [];
  }

  // The column of a worker comes from the declared relations (graph.columns),
  // never from its role. Without them (an old server answer) every worker is
  // in column 1. A node that the graph does not know has no column.
  function graphColumnOf(worker, graph) {
    const columns = graph && graph.columns && typeof graph.columns === "object" ? graph.columns : null;
    if (!columns) return 1;
    return Number.isInteger(columns[worker.node]) ? columns[worker.node] : null;
  }

  // Lanes come from instance relations only: a worker with a source (validates)
  // joins the lane of its source; an instance that merged others goes in a block
  // after the last lane it merged; every other worker starts a lane (creation order).
  // Result: { lanes: [{ startRow, rowCount, entries }], placed, columns, unplaced, totalRows }.
  // Each entry is { worker, column, row, lane }.
  function buildGraphLanes(workers, hideFailed, graph) {
    const list = (Array.isArray(workers) ? workers : []).filter(Boolean);
    const mergedIds = integrationMergedIds(list);
    const unplaced = [];
    const lanable = [];
    const mergers = [];
    const workerById = new Map(list.map((w) => [w.id, w]));
    // A member of a repository fragment has no graph column: it stands one column after its starter.
    const columnOf = (worker, seen = new Set()) => {
      const column = graphColumnOf(worker, graph);
      const starter = workerById.get(worker.startedBy);
      if (column !== null || !starter || seen.has(starter.id)) return column;
      seen.add(worker.id);
      const base = columnOf(starter, seen);
      return base === null ? null : base + 1;
    };
    for (const worker of list) {
      if (shouldHideValidator(worker, hideFailed)) continue;
      const column = columnOf(worker);
      const entry = { worker, column, row: 0, lane: null };
      if (column === null) unplaced.push(entry);
      else if (mergedIds.has(worker.id)) mergers.push(entry);
      else lanable.push(entry);
    }
    const byId = new Map(lanable.map((e) => [e.worker.id, e]));
    // A wait worker joins the lane of its first member, so it stands in the row of the members.
    const sourceOf = (worker) => (worker.runner === "wait" && Array.isArray(worker.members) && worker.members.length
      ? worker.members[0].id : worker.validates);
    const rootOf = (entry) => {
      let current = entry;
      for (let hops = 0; hops <= lanable.length; hops++) {
        const next = byId.get(sourceOf(current.worker));
        if (!next || next === current) return current;
        current = next;
      }
      return current;
    };
    const lanes = [];
    const laneOfRoot = new Map();
    const laneOfWorker = new Map();
    for (const entry of lanable) {
      const root = rootOf(entry);
      if (!laneOfRoot.has(root)) { laneOfRoot.set(root, lanes.length); lanes.push({ entries: [], block: [] }); }
      entry.lane = laneOfRoot.get(root);
      lanes[entry.lane].entries.push(entry);
      laneOfWorker.set(entry.worker.id, entry.lane);
    }
    const tail = [];
    for (const entry of mergers) {
      let anchor = -1;
      for (const id of mergedIds.get(entry.worker.id) || []) {
        if (laneOfWorker.has(id)) anchor = Math.max(anchor, laneOfWorker.get(id));
      }
      entry.lane = anchor >= 0 ? anchor : null;
      (anchor >= 0 ? lanes[anchor].block : tail).push(entry);
    }
    // Entries of one column stack in rows, oldest first. Blocks have one empty row between them.
    // A member stands no higher than its starter, and the next siblings of the starter go below it.
    let row = 0;
    let first = true;
    const place = (entries) => {
      if (!first) row++;
      first = false;
      const start = row;
      const counts = new Map();
      const placedHere = new Map(entries.map((e) => [e.worker.id, e]));
      for (const entry of entries) {
        const starter = placedHere.get(entry.worker.startedBy);
        const n = Math.max(counts.get(entry.column) || 0, starter ? starter.row - start : 0);
        entry.row = start + n;
        counts.set(entry.column, n + 1);
        for (let up = starter, hops = 0; up && hops < entries.length; up = placedHere.get(up.worker.startedBy), hops++) {
          counts.set(up.column, Math.max(counts.get(up.column) || 0, n + 1));
        }
      }
      const size = Math.max(0, ...counts.values());
      row += size;
      return { start, size };
    };
    for (const lane of lanes) {
      const own = place(lane.entries);
      lane.startRow = own.start;
      lane.rowCount = own.size;
      if (lane.block.length) place(lane.block);
    }
    if (tail.length) place(tail);
    if (unplaced.length) place(unplaced);
    const placed = [...lanable, ...mergers];
    const columns = [...new Set(placed.map((e) => e.column))].sort((a, b) => a - b);
    return { lanes, placed, columns, unplaced, totalRows: row };
  }

  const WAIT_MEMBER_STATES = ["waiting", "arrived", "stale"];
  const OUTCOME_TEXT = { timeout: "timed out", stopped: "stopped", pass: "all members arrived" };

  // The view of a wait worker card, or null for any other worker.
  // Members keep their order. An unknown member state shows as "waiting".
  function waitCardView(worker) {
    if (!worker || worker.runner !== "wait") return null;
    const members = (Array.isArray(worker.members) ? worker.members : []).map((m) => {
      const state = WAIT_MEMBER_STATES.includes(m && m.state) ? m.state : "waiting";
      return { id: m && m.id, name: (m && m.name) || String(m && m.id), state, className: "wait-member-" + state };
    });
    const outcome = worker.outcome ? (OUTCOME_TEXT[worker.outcome] || String(worker.outcome)) : null;
    return { id: worker.id, name: worker.name, status: worker.status, outcome, members };
  }

  // The text of one stage member: queued and running, PASS or FAIL, or the outcome text.
  function stageChipView(member) {
    let state = "queued";
    let label = "queued";
    if (member.status === "running") { state = "running"; label = "running"; }
    else if (member.status === "done") {
      const outcome = member.outcome;
      if (outcome === "pass") { state = "pass"; label = "PASS"; }
      else if (!outcome || outcome === "reject") { state = "fail"; label = "FAIL"; }
      else { state = "outcome"; label = String(outcome); }
    }
    return { node: member.node, state, label, className: "stage-chip-" + state };
  }

  // The view of the chain state of a head card, or null when it has no rework and no stage.
  function headCardView(worker) {
    if (!worker) return null;
    const rounds = worker.reworkRounds && typeof worker.reworkRounds === "object" ? worker.reworkRounds : {};
    const limits = worker.maxRounds && typeof worker.maxRounds === "object" ? worker.maxRounds : {};
    const rework = Object.keys(rounds).map((node) => "rework round " + rounds[node]
      + (Number.isInteger(limits[node]) ? " / " + limits[node] : ""));
    const members = worker.stage && Array.isArray(worker.stage.members) ? worker.stage.members.map(stageChipView) : [];
    if (!rework.length && !members.length) return null;
    return { id: worker.id, name: worker.name, rework, chips: members };
  }

  // The step summary of a script check: "3/3 ✓", "2/3 ✗" or "1/3 …".
  // The count is the number of passed steps over the number of steps.
  function scriptSummary(worker) {
    const results = Array.isArray(worker && worker.checkResults) ? worker.checkResults : [];
    const steps = worker && worker.scriptSpec && Array.isArray(worker.scriptSpec.steps)
      ? worker.scriptSpec.steps.length : 0;
    const total = Math.max(steps, results.length);
    const passed = results.filter((r) => r && r.status === "pass").length;
    const failed = worker && worker.verdict === "fail" || results.some((r) => r && r.status === "fail");
    const mark = failed ? "\u2717" : worker && worker.status === "running" ? "\u2026" : "\u2713";
    return passed + "/" + total + " " + mark;
  }

  function previewSelectionKey(workerId) {
    return "preview:" + String(workerId);
  }

  function isPassingIntegration(worker) {
    return !!worker && worker.kind === "integration" && worker.role === "validator"
      && worker.status === "completed" && String(worker.verdict || "").toLowerCase() === "pass";
  }

  function previewSelectionExists(workers, selected) {
    if (typeof selected !== "string" || !selected.startsWith("preview:")) return false;
    return (workers || []).some((worker) => worker && worker.kind === "integration"
      && previewSelectionKey(worker.id) === selected);
  }

  // Read-only preview contract adapter. Unknown or stale data is never eligible.
  function previewForIntegration(worker, preview) {
    if (!worker || worker.kind !== "integration" || !preview || typeof preview !== "object") return null;
    const passing = worker.status === "completed" && String(worker.verdict || "").toLowerCase() === "pass";
    const eligible = passing && preview.availability === "available" && preview.stale !== true
      && preview.eligible === true && Array.isArray(preview.steps);
    return { ...preview, eligible, steps: Array.isArray(preview.steps) ? preview.steps : [] };
  }

  function mapPreviewPayload(payload, worker) {
    if (!payload || typeof payload !== "object" || !isPassingIntegration(worker)) return null;
    const steps = Array.isArray(payload.steps) ? payload.steps
      : Array.isArray(payload.instructions) ? payload.instructions : [];
    const preview = {
      ...payload,
      sourceRevision: payload.sourceRevision || payload.source_revision || payload.revision || null,
      projectDirectory: payload.projectDirectory || payload.project_directory || null,
      expectedUrl: payload.expectedUrl || payload.expected_url || payload.url || null,
      availability: payload.availability || (payload.available === false ? "unavailable"
        : payload.stale === true ? "unavailable" : payload.eligible === true ? "available" : "unavailable"),
      stale: payload.stale === true,
      eligible: payload.eligible === true,
      steps: steps.map((step) => typeof step === "string" ? { text: step } : step),
    };
    return previewForIntegration(worker, preview);
  }

  async function fetchLinePreview({ lineId, fetchImpl, isCurrent = () => true }) {
    let response;
    try { response = await fetchImpl("/api/lines/" + encodeURIComponent(lineId) + "/preview"); }
    catch (error) { return isCurrent() ? { ok: false, availability: "unavailable", message: "Preview request failed." } : { stale: true }; }
    if (!isCurrent()) return { stale: true };
    if (response.status === 404) return { ok: false, availability: "unavailable", message: "No preview data is available for this line (HTTP 404)." };
    if (!response.ok) return { ok: false, availability: "unavailable", message: "Preview request failed (HTTP " + response.status + ")." };
    let payload;
    try { payload = await response.json(); } catch { payload = null; }
    if (!isCurrent()) return { stale: true };
    return payload && typeof payload === "object"
      ? { ok: true, payload }
      : { ok: false, availability: "unavailable", message: "Preview response was invalid." };
  }

  // Accept a state only when it is newer than the stored stamp (same epoch) or from a new epoch.
  function acceptStateStamp(current, incoming) {
    if (!incoming || typeof incoming.epoch !== "string" || !incoming.epoch
      || !Number.isInteger(incoming.revision)) return false;
    if (!current || current.epoch !== incoming.epoch) return true;
    return incoming.revision > current.revision;
  }

  function queueRowLabel(row) {
    const r = row || {};
    const text = String(r.text || "").replace(/\s+/g, " ").trim();
    const short = text.length > 40 ? text.slice(0, 40) + "\u2026" : text;
    return "Cancel queued prompt " + r.position + ": " + short;
  }

  function sendNowRowLabel(row) {
    const r = row || {};
    const text = String(r.text || "").replace(/\s+/g, " ").trim();
    const short = text.length > 40 ? text.slice(0, 40) + "\u2026" : text;
    return "Send now queued prompt " + r.position + ": " + short;
  }

  // Tracks edits so a response clears the draft only when the user did not touch it.
  function createDraftOwner() {
    let generation = 0;
    return {
      touch() { generation += 1; },
      begin(text) { return { text: String(text).trim(), generation }; },
      canClear(ticket, currentText) {
        return !!ticket && ticket.generation === generation && String(currentText).trim() === ticket.text;
      },
    };
  }

  function promptKeyAction({ key, shiftKey = false, isComposing = false, keyCode } = {}) {
    if (isComposing || keyCode === 229) return "ignore";
    if (key !== "Enter") return "ignore";
    return shiftKey ? "newline" : "send";
  }

  function sanitizePreviewCommand(value) {
    if (typeof value !== "string") return "";
    let text = value.replace(/\r/g, "").split("\n").filter((line) => !/^\s*(?:\$|#|> )\s*/.test(line)).join("\n");
    text = text.replace(/\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|ACCESS_KEY)[A-Z0-9_]*)\s*=\s*\S+/gi, "$1=[REDACTED]")
      .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,})\b/g, "[REDACTED]");
    return text;
  }

  // Option text for a harness select: the display name (or id), a plugin
  // marker, and the version. A built-in keeps its "id (version)" text.
  function harnessOptionLabel(entry) {
    const name = entry.displayName || entry.id;
    return name + (entry.plugin ? " (plugin)" : "")
      + (entry.version ? " (" + entry.version + ")" : "");
  }

  // Warning for plugins that failed to load, or null when there is none.
  // The paths go in the title so the line stays short.
  function pluginProblemsSummary(problems) {
    if (!Array.isArray(problems) || problems.length === 0) return null;
    return {
      text: problems.length + " harness plugin(s) failed to load",
      title: problems.map((p) => (p && p.path) || "unknown path").join("\n"),
    };
  }

  function authBadge(entry) {
    if (!entry || entry.installed !== true) return "not installed";
    if (entry.auth === "ok") return "ok";
    if (entry.auth === "missing") return "missing";
    return "unknown";
  }

  // Pure decision for applying a harness catalog (probe) response. A failed,
  // invalid, or unreachable load keeps the previous list and reports the
  // error, so the UI never presents stale data as current. A valid response
  // replaces the list with its installed entries and collects login hints.
  // The catalog stays authoritative: nothing here adds or keeps a harness
  // that the response does not report as installed.
  function harnessReloadOutcome({ ok, status, data, fetchError, previous, previousMissingText, previousPluginProblems }) {
    const keep = { harnesses: previous || [], missingText: previousMissingText || "",
      pluginProblems: previousPluginProblems || [] };
    if (fetchError) {
      return { ...keep, errorText: "Harness catalog load failed: " + String(fetchError) };
    }
    if (!ok) {
      return { ...keep, errorText: "Harness catalog load failed (HTTP " + status + ")" };
    }
    if (!data || !Array.isArray(data.harnesses)) {
      return { ...keep, errorText: "Harness catalog response is invalid" };
    }
    const harnesses = filterInstalled(data.harnesses);
    const missing = harnesses.filter((h) => h.auth === "missing");
    return {
      harnesses,
      pluginProblems: Array.isArray(data.pluginProblems) ? data.pluginProblems : [],
      errorText: "",
      missingText: missing.length
        ? "Login needed: " + missing.map((h) =>
            h.id + " (" + (h.loginHint || h.id + " login") + ")").join(", ")
        : "",
    };
  }

  // Evidence is current only when the API identifies its integration attempt.
  // Never infer currentness from timestamps, and keep all other records in history.
  function selectEvidenceAttempt(response) {
    const data = response && typeof response === "object" ? response : {};
    let currentAttemptId = typeof data.currentAttemptId === "string" && data.currentAttemptId
      ? data.currentAttemptId : null;
    const ids = data.currentAttemptIds && typeof data.currentAttemptIds === "object"
      ? Object.values(data.currentAttemptIds).filter((id) => typeof id === "string" && id) : [];
    const uniqueIds = [...new Set(ids)];
    if (!currentAttemptId && uniqueIds.length === 1) currentAttemptId = uniqueIds[0];
    const items = Array.isArray(data.items) ? data.items : [];
    const historyItems = Array.isArray(data.history) ? data.history : [];
    const current = currentAttemptId ? items.filter((item) => item && item.attemptId === currentAttemptId) : [];
    const primary = sortEvidenceNewestFirst(current.filter((item) => item.kind === "showcase" && item.version === 1))[0] || null;
    return { currentAttemptId, ambiguous: !currentAttemptId && uniqueIds.length > 1,
      primary, history: sortEvidenceNewestFirst([...items.filter((item) => item !== primary), ...historyItems]) };
  }

  function clampEvidenceStep(step, length) {
    if (!Number.isFinite(step) || length <= 0) return 0;
    return Math.max(0, Math.min(Math.floor(step), length - 1));
  }

  // Newest first by numeric "at"; records with an invalid "at" go last.
  function sortEvidenceNewestFirst(list) {
    const time = (item) => { const at = item && item.at; return at === null || at === undefined || at === "" ? NaN : Number(at); };
    return (Array.isArray(list) ? list : []).slice().sort((a, b) => {
      const x = time(a); const y = time(b);
      if (Number.isNaN(x) || Number.isNaN(y)) return Number.isNaN(x) - Number.isNaN(y);
      return y - x;
    });
  }

  function formatEvidenceAuthor(item) {
    const by = item && item.addedBy;
    const name = by && typeof by.name === "string" ? by.name.trim() : "";
    if (!name) return "unknown validator";
    return by.role ? name + " (" + by.role + ")" : name;
  }

  function evidenceMeta(item) {
    const at = item && item.at;
    const date = at === null || at === undefined || at === "" ? null : new Date(Number(at));
    const valid = date && !Number.isNaN(date.getTime());
    return { text: (valid ? date.toLocaleString() : "unknown time") + " \u00b7 added by " + formatEvidenceAuthor(item) + " \u00b7 " + ((item && item.name) || "evidence"),
      iso: valid ? date.toISOString() : "" };
  }

  // Maps a keydown event to "prev", "next", "close", or null.
  // state: { open: large view is open, visible: Evidence tab is visible }.
  function evidenceKeyAction(event, state) {
    if (!event || !state || !state.visible || event.altKey || event.ctrlKey || event.metaKey) return null;
    const t = event.target;
    if (t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || "") || t.isContentEditable === true)) return null;
    if (event.key === "Escape") return state.open ? "close" : null;
    if (event.key === "ArrowRight") return "next";
    if (event.key === "ArrowLeft") return "prev";
    return null;
  }

  function evidenceShift(st, delta) {
    const response = st.evidenceResponse;
    const view = st.evidenceView;
    if (!st.evidenceState || !view) return;
    const showcase = selectEvidenceAttempt(response).primary;
    const length = showcase && Array.isArray(showcase.steps) ? showcase.steps.length : 0;
    st.evidenceState.step = clampEvidenceStep(st.evidenceState.step + delta, length);
    renderEvidence(st, response);
  }

  function closeEvidenceLightbox(st, restoreFocus) {
    const box = st.evidenceLightbox;
    if (!box) return;
    box.overlay.remove(); st.evidenceLightbox = null;
    if (restoreFocus && st.evidenceView && st.evidenceView.image) st.evidenceView.image.focus();
  }

  function openEvidenceLightbox(st) {
    if (st.evidenceLightbox || !st.evidenceView || !st.evidenceView.image) return;
    const doc = st.evPane.ownerDocument || document;
    const overlay = doc.createElement("div"); overlay.className = "evLightbox";
    overlay.setAttribute("role", "dialog"); overlay.setAttribute("aria-modal", "true"); overlay.setAttribute("aria-label", "Screenshot viewer");
    const panel = doc.createElement("div"); panel.className = "evLbPanel";
    const image = doc.createElement("img"); image.className = "evLbImage";
    const title = doc.createElement("h3"); const explanation = doc.createElement("p");
    const bar = doc.createElement("div"); bar.className = "evNav";
    const mk = (label, fn) => { const b = doc.createElement("button"); b.type = "button"; b.textContent = label; b.addEventListener("click", fn); return b; };
    const prev = mk("Previous", () => evidenceShift(st, -1));
    const counter = doc.createElement("span"); counter.className = "evCounter";
    const next = mk("Next", () => evidenceShift(st, 1));
    const close = mk("Close", () => closeEvidenceLightbox(st, true));
    bar.append(prev, counter, next, close); panel.append(image, title, explanation, bar); overlay.appendChild(panel);
    overlay.addEventListener("click", (event) => { if (event.target === overlay) closeEvidenceLightbox(st, true); });
    doc.body.appendChild(overlay);
    st.evidenceLightbox = { overlay, image, title, explanation, counter, prev, next, close, src: null };
    updateEvidenceLightbox(st);
    close.focus();
  }

  function updateEvidenceLightbox(st) {
    const box = st.evidenceLightbox;
    const view = st.evidenceView;
    if (!box || !view) return;
    const showcase = selectEvidenceAttempt(st.evidenceResponse).primary;
    const steps = showcase && Array.isArray(showcase.steps) ? showcase.steps : [];
    const index = st.evidenceState.step;
    const step = steps[index];
    if (!step || !step.screenshot) { closeEvidenceLightbox(st, false); return; }
    if (box.src !== step.screenshot) { box.src = step.screenshot; box.image.src = step.screenshot; }
    box.image.alt = step.title || "Demonstration screenshot";
    box.title.textContent = step.title || "Untitled step";
    box.explanation.textContent = step.explanation || "No explanation provided.";
    box.counter.textContent = (index + 1) + " of " + steps.length;
    box.prev.disabled = index === 0; box.next.disabled = index >= steps.length - 1;
  }

  // One document-level keydown listener serves every render; it finds the latest state.
  const evidenceKeyStates = new WeakMap();
  function installEvidenceKeys(doc, st) {
    const first = !evidenceKeyStates.has(doc);
    evidenceKeyStates.set(doc, st);
    if (!first || typeof doc.addEventListener !== "function") return;
    doc.addEventListener("keydown", (event) => {
      const cur = evidenceKeyStates.get(doc);
      if (!cur || !cur.evidenceView) return;
      if (event.key === "Tab" && cur.evidenceLightbox) {
        const box = cur.evidenceLightbox;
        const stops = [box.prev, box.next, box.close].filter((b) => !b.disabled);
        const at = stops.indexOf(event.target);
        const edge = event.shiftKey ? at <= 0 : at === stops.length - 1 || at < 0;
        if (edge) { if (event.preventDefault) event.preventDefault(); stops[event.shiftKey ? stops.length - 1 : 0].focus(); }
        return;
      }
      const action = evidenceKeyAction(event, { open: Boolean(cur.evidenceLightbox), visible: !cur.evPane.hidden });
      if (!action) return;
      if (event.preventDefault) event.preventDefault();
      if (action === "close") closeEvidenceLightbox(cur, true);
      else evidenceShift(cur, action === "next" ? 1 : -1);
    });
  }

  function evidencePollIsCurrent(st, lineId, generation, selectedLine, currentState) {
    return selectedLine === lineId && currentState === st && generation === st.evidenceGen;
  }

  // This is the production evidence renderer. The page delegates to this
  // function so unit tests exercise the same DOM path as the browser.
  function renderEvidence(st, response) {
    const doc = st.evPane.ownerDocument || document;
    const pane = st.evPane;
    installEvidenceKeys(doc, st);
    const selection = selectEvidenceAttempt(response);
    const showcase = selection.primary;
    const previous = st.evidenceState || { itemId: null, step: 0, time: 0 };
    const steps = showcase && Array.isArray(showcase.steps) ? showcase.steps : [];
    const selected = showcase && previous.itemId === showcase.id
      ? clampEvidenceStep(previous.step, steps.length) : 0;
    st.evidenceState = { itemId: showcase ? showcase.id : null, step: selected,
      time: showcase && previous.itemId === showcase.id ? previous.time : 0 };
    if (!showcase) {
      closeEvidenceLightbox(st, false);
      if (st.evidenceView && st.evidenceView.kind === "showcase") { st.evidenceView.box.remove(); st.evidenceView = null; }
      const message = selection.ambiguous ? "Current evidence attempt is ambiguous; history is shown below." : "No evidence registered for this line yet.";
      if (!st.emptyView || st.emptyView.text !== message) {
        if (st.emptyView) st.emptyView.node.remove();
        const empty = doc.createElement("div"); empty.className = "pEmpty"; empty.textContent = message;
        pane.appendChild(empty); st.emptyView = { node: empty, text: message };
      }
    } else {
      if (st.emptyView) { st.emptyView.node.remove(); st.emptyView = null; }
      if (!st.evidenceView || st.evidenceView.itemId !== showcase.id) {
      pane.innerHTML = "";
      const box = doc.createElement("section"); box.className = "evCase evShowcase";
      const heading = doc.createElement("h2"); heading.className = "uc";
      const meta = doc.createElement("div"); meta.className = "meta";
      const video = doc.createElement("video"); video.controls = true; video.preload = "metadata";
      const videoUnavailable = doc.createElement("div"); videoUnavailable.className = "pEmpty"; videoUnavailable.textContent = "Video unavailable for this showcase.";
      video.addEventListener("loadedmetadata", () => { if (st.evidenceState) video.currentTime = st.evidenceState.time || 0; });
      video.addEventListener("timeupdate", () => { if (st.evidenceState) st.evidenceState.time = video.currentTime; });
      box.append(heading, meta, video, videoUnavailable);
      const slide = doc.createElement("div"); slide.className = "evSlides";
      const copy = doc.createElement("div"); copy.className = "evCopy";
      const title = doc.createElement("h3"); const explanation = doc.createElement("p"); copy.append(title, explanation);
      slide.append(copy); box.append(slide);
      const nav = doc.createElement("div"); nav.className = "evNav";
      const prev = doc.createElement("button"); prev.type = "button"; prev.textContent = "Previous";
      const counter = doc.createElement("span"); counter.className = "evCounter";
      const next = doc.createElement("button"); next.type = "button"; next.textContent = "Next";
      prev.addEventListener("click", () => { st.evidenceState.step--; renderEvidence(st, st.evidenceResponse); });
      next.addEventListener("click", () => { st.evidenceState.step++; renderEvidence(st, st.evidenceResponse); });
      nav.append(prev, counter, next); box.append(nav); pane.appendChild(box);
      st.evidenceView = { kind: "showcase", itemId: showcase.id, box, heading, meta, video, videoUnavailable, videoUrl: null, slide, copy, title, explanation, prev, counter, next, slideKey: null };
      }
    }
    if (showcase) {
      const view = st.evidenceView;
      view.heading.textContent = showcase.useCase || "Feature demonstration";
      const info = evidenceMeta({ ...showcase, name: showcase.name || "showcase" });
      view.meta.textContent = info.text; view.meta.setAttribute("title", info.iso);
      if (view.videoUrl !== (showcase.video || "")) {
        view.videoUrl = showcase.video || ""; view.video.src = view.videoUrl;
        view.video.hidden = !view.videoUrl; view.videoUnavailable.hidden = Boolean(view.videoUrl);
      }
      const step = steps[selected];
      const slideKey = selected + "|" + (step && step.screenshot || "");
      if (view.slideKey !== slideKey) {
        view.slide.innerHTML = "";
        if (step && step.screenshot) {
          const image = doc.createElement("img"); image.className = "evShot"; image.alt = step.title || "Demonstration screenshot";
          image.setAttribute("tabindex", "0"); image.setAttribute("role", "button");
          image.setAttribute("aria-label", "Open large view: " + (step.title || "screenshot"));
          image.addEventListener("click", () => openEvidenceLightbox(st));
          image.addEventListener("keydown", (event) => { if (event.key === "Enter" || event.key === " ") { if (event.preventDefault) event.preventDefault(); openEvidenceLightbox(st); } });
          const missing = doc.createElement("div"); missing.className = "pEmpty"; missing.textContent = "Screenshot unavailable."; missing.hidden = true;
          image.addEventListener("error", () => { image.hidden = true; missing.hidden = false; }); image.src = step.screenshot;
          view.slide.append(image, view.copy, missing); view.image = image; view.imageMissing = missing;
        } else {
          const missing = doc.createElement("div"); missing.className = "pEmpty"; missing.textContent = "Screenshot unavailable for this step.";
          view.slide.append(missing, view.copy); view.image = null; view.imageMissing = missing;
        }
        view.slideKey = slideKey;
      }
      view.title.textContent = step ? (step.title || "Untitled step") : "Screenshots unavailable";
      view.explanation.textContent = step ? (step.explanation || "No explanation provided.") : "This showcase has no screenshot steps.";
      view.prev.disabled = selected === 0; view.next.disabled = selected >= steps.length - 1;
      view.counter.textContent = steps.length ? (selected + 1) + " of " + steps.length : "No steps";
      updateEvidenceLightbox(st);
    }
    const legacy = selection.history;
    const historyKey = legacy.map((item) => (item.id || item.at || item.name) + "@" + item.at + "@" + formatEvidenceAuthor(item)).join("|");
    if (legacy.length && (!st.historyView || st.historyView.key !== historyKey || !st.historyView.node.isConnected)) {
      const history = doc.createElement("section"); history.className = "evHistory";
      const heading = doc.createElement("h3"); heading.textContent = showcase ? "Previous evidence" : "Evidence history"; history.appendChild(heading);
      for (const item of legacy) {
        const box = doc.createElement("article"); box.className = "evLegacy";
        const name = doc.createElement("div"); name.className = "uc"; name.textContent = item.useCase || "Legacy recording";
        const meta = doc.createElement("div"); meta.className = "meta";
        const info = evidenceMeta(item); meta.textContent = info.text; meta.setAttribute("title", info.iso); box.append(name, meta);
        if (item.video) { const oldVideo = doc.createElement("video"); oldVideo.controls = true; oldVideo.preload = "metadata"; oldVideo.src = item.video; box.appendChild(oldVideo); }
        else { const empty = doc.createElement("div"); empty.className = "pEmpty"; empty.textContent = "Video unavailable."; box.appendChild(empty); }
        history.appendChild(box);
      }
      if (st.historyView) st.historyView.node.replaceWith(history); else pane.appendChild(history);
      st.historyView = { key: historyKey, node: history };
    } else if (!legacy.length && st.historyView) { st.historyView.node.remove(); st.historyView = null; }
  }

  function clampSize(value, min, max) {
    const n = Number(value);
    if (!Number.isFinite(n)) return min;
    return Math.min(Math.max(n, min), Math.max(min, max));
  }

  function stepSize(size, delta, min, max) {
    const next = clampSize(size + delta, min, max);
    return (delta < 0 && next > size) || (delta > 0 && next < size) ? size : next;
  }

  // ---- Zoom of the pipeline graph (whole percents) ----
  const ZOOM_MIN = 10;
  const ZOOM_MAX = 100;
  const ZOOM_STEP = 1.0625;

  function clampZoom(percent) {
    const n = Number(percent);
    if (!Number.isFinite(n)) return 100;
    return Math.round(clampSize(n, ZOOM_MIN, ZOOM_MAX));
  }

  function stepZoom(percent, direction) {
    const from = clampZoom(percent);
    const next = clampZoom(Math.round(from * ZOOM_STEP ** direction));
    // Rounding must never leave a step without effect away from the limits.
    if (next === from && direction > 0 && from < ZOOM_MAX) return from + 1;
    if (next === from && direction < 0 && from > ZOOM_MIN) return from - 1;
    return next;
  }

  function fitZoom(contentWidth, boxWidth) {
    const c = Number(contentWidth);
    const b = Number(boxWidth);
    if (!Number.isFinite(c) || !Number.isFinite(b) || c <= 0 || b <= 0) return 100;
    return clampZoom(Math.floor(100 * b / c));
  }

  // The scroll offset that keeps the graph point under the pointer in place.
  function zoomScrollOffset(scroll, pointer, oldPercent, newPercent) {
    return Math.max(0, (scroll + pointer) * newPercent / oldPercent - pointer);
  }

  // Zoom toolbar, wheel and key handling for one graph box. The toolbar lives in
  // toolbarHost (outside the box, so redraws of the box keep it). getContentSize()
  // returns { width, height } of the current layout (optionally fitWidth, the width Fit
  // targets). With onZoom(percent, size) the caller scales the content itself.
  function attachGraphZoom({ doc, box, toolbarHost, getContentSize, storage, storageKey, onZoom }) {
    let zoom = readStoredSize(storage, storageKey, ZOOM_MIN, ZOOM_MAX) || 100;
    let svg = null;
    const bar = doc.createElement("div");
    bar.className = "zoomBar";
    bar.setAttribute("role", "toolbar");
    bar.setAttribute("aria-label", "Graph zoom");
    const button = (label, text, onClick) => {
      const b = doc.createElement("button");
      b.type = "button";
      b.textContent = text;
      b.setAttribute("aria-label", label);
      b.addEventListener("click", onClick);
      return b;
    };
    const out = button("Zoom out", "\u2212", () => set(stepZoom(zoom, -1)));
    const reset = button("Reset zoom", "100%", () => set(100));
    const zin = button("Zoom in", "+", () => set(stepZoom(zoom, 1)));
    const fit = button("Fit graph to width", "Fit", () => {
      const size = getContentSize() || {};
      set(fitZoom(size.fitWidth || size.width, box.clientWidth - 10));
    });
    bar.append(out, reset, zin, fit);
    toolbarHost.append(bar);
    box.tabIndex = 0;

    function paint() {
      reset.textContent = zoom + "%";
      out.disabled = zoom <= ZOOM_MIN;
      zin.disabled = zoom >= ZOOM_MAX;
      const size = getContentSize();
      if (onZoom) { if (size) onZoom(zoom, size); }
      else if (svg && size) {
        svg.setAttribute("width", String(size.width * zoom / 100));
        svg.setAttribute("height", String(size.height * zoom / 100));
      }
    }

    function set(percent, pointer) {
      const old = zoom;
      zoom = clampZoom(percent);
      writeStoredSize(storage, storageKey, zoom);
      paint();
      if (pointer && zoom !== old) {
        box.scrollLeft = zoomScrollOffset(box.scrollLeft, pointer.x, old, zoom);
        box.scrollTop = zoomScrollOffset(box.scrollTop, pointer.y, old, zoom);
      }
    }

    box.addEventListener("wheel", (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      // The pointer relative to the box scroll area, so that padding and border do not count.
      const rect = (svg || box).getBoundingClientRect();
      const lead = svg ? { x: box.scrollLeft, y: box.scrollTop } : { x: 0, y: 0 };
      set(stepZoom(zoom, e.deltaY < 0 ? 1 : -1),
        { x: e.clientX - rect.left - lead.x, y: e.clientY - rect.top - lead.y });
    }, { passive: false });
    box.addEventListener("keydown", (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.target !== box) return;
      if (e.key === "+" || e.key === "=") set(stepZoom(zoom, 1));
      else if (e.key === "-") set(stepZoom(zoom, -1));
      else if (e.key === "0") set(100);
      else return;
      e.preventDefault();
    });
    paint();
    return {
      apply(el) { svg = el; paint(); },
      get() { return zoom; },
      set(percent) { set(percent); },
    };
  }

  function chatMaxHeight(windowHeight) {
    return Math.max(120, Number(windowHeight) || 0);
  }

  function readStoredSize(storage, key, min, max) {
    try {
      const raw = storage && storage.getItem(key);
      if (raw === null || raw === undefined || raw === "") return null;
      const n = Number(raw);
      if (!Number.isFinite(n) || n <= 0) return null;
      return clampSize(n, min, max);
    } catch { return null; }
  }

  function writeStoredSize(storage, key, value) {
    try {
      if (!storage) return false;
      if (value === null || value === undefined) storage.removeItem(key);
      else storage.setItem(key, String(Math.round(value)));
      return true;
    } catch { return false; }
  }

  // ---- Change the pipeline of a line (POST /api/lines/:id/graph) ----

  // Request body. `remap` is kept only when it has entries; dryRun only when true.
  function buildGraphChangeBody(pipelineName, remap, dryRun) {
    const body = { pipelineName };
    const entries = Object.entries(remap || {}).filter(([, to]) => typeof to === "string" && to);
    if (entries.length) body.remap = Object.fromEntries(entries);
    if (dryRun) body.dryRun = true;
    return body;
  }

  // Orphan rows with the choice preselected when a node has exactly one candidate.
  function preselectRemap(orphanRows) {
    const choices = {};
    for (const row of orphanRows || []) {
      choices[row.node] = row.choice || (row.candidates && row.candidates.length === 1 ? row.candidates[0] : "");
    }
    return choices;
  }

  // True when every orphan has a choice that is one of its candidates.
  function remapComplete(orphanRows, choices) {
    const map = choices || {};
    return (orphanRows || []).every((row) => !!map[row.node] && (row.candidates || []).includes(map[row.node]));
  }

  // Model of a dry-run answer: { state, message, orphanRows, moves, droppedSettings, canApply }.
  function graphSwitchView(status, body) {
    const b = body && typeof body === "object" ? body : {};
    const base = { message: "", orphanRows: [], moves: [], droppedSettings: [], canApply: false };
    const dropped = Array.isArray(b.droppedSettings) ? b.droppedSettings : [];
    if (status === 409 && b.code === "INSTANCES_RUNNING") {
      const names = Array.isArray(b.running) ? b.running : [];
      return { ...base, state: "blocked", message: "These instances are running: " + (names.join(", ") || "unknown")
        + ". Wait until they finish or stop them, then check again." };
    }
    if (status === 409 && b.code === "PLANNER_BUSY") {
      return { ...base, state: "blocked", message: "The planner is running or compacting. Wait until it is idle, then check again." };
    }
    if (status === 409 && Array.isArray(b.removeFirst) && b.removeFirst.length) {
      return graphSwitchView(200, b);
    }
    if (status !== 200) {
      const rules = Array.isArray(b.rules) ? b.rules : (Array.isArray(b.errors) ? b.errors : []);
      const text = b.error || (rules.length ? "" : "The pipeline could not be checked.");
      return { ...base, state: "error", message: [text, ...rules.map((r) => (r && r.message) || String(r))].filter(Boolean).join(" ") };
    }
    // A node of this line has no candidate in the new pipeline: its workers go first.
    const removeFirst = Array.isArray(b.removeFirst) ? b.removeFirst : [];
    if (removeFirst.length) {
      return { ...base, state: "blocked", removeFirst, message: b.error
        || "The new pipeline has no node for some workers. Remove these workers first: " + removeFirst.join(", ") + "." };
    }
    if (b.unchanged) return { ...base, state: "unchanged", message: "This line already uses this pipeline." };
    const moves = Array.isArray(b.moves) ? b.moves : [];
    if (b.ok === false || (b.code === "GRAPH_REMAP_REQUIRED")) {
      const orphanRows = (Array.isArray(b.orphans) ? b.orphans : []).map((o) => ({
        node: o.node, phase: o.phase || "", workers: Number.isFinite(o.workers) ? o.workers : (o.workerNames || []).length,
        workerNames: o.workerNames || [], candidates: o.candidates || (b.candidates && b.candidates[o.node]) || [], choice: "" }));
      for (const row of orphanRows) if (row.candidates.length === 1) row.choice = row.candidates[0];
      return { ...base, state: "needs-remap", orphanRows, moves, droppedSettings: dropped,
        message: "Some nodes of this line do not exist in the new pipeline. Choose a node for each.",
        canApply: remapComplete(orphanRows, preselectRemap(orphanRows)) };
    }
    return { ...base, state: "ready", moves, droppedSettings: dropped, canApply: true,
      message: moves.length ? "Ready. " + moves.length + (moves.length === 1 ? " worker moves" : " workers move") + " to a node of the new pipeline."
        : "Ready. No worker has to move." };
  }

  return {
    EFFORT_LEVELS,
    NODE_FONT,
    NODE_CONFIG_FONT,
    NODE_WIDTH_MARGIN,
    nodeWidth,
    columnWidth,
    choreographySourceIds,
    parseContextSize,
    formatTokens,
    PI_HARNESS_ID,
    VIBE_HARNESS_ID,
    CLAUDE_HARNESS_ID,
    filterInstalled,
    findHarness,
    normalizeOptions,
    mergeModelOptions,
    parseCommaSeparatedModels,
    authModeOptions,
    baseModelOptions,
    piDetailModels,
    modelOptionsForPhase,
    harnessHasProviders,
    providerDetailUrl,
    providerFromModel,
    authStatusText,
    piDetailUrl,
    piProviderFromModel,
    piAuthStatusText,
    authModeSelectState,
    piDetailApply,
    createRequestTracker,
    fetchPiDetail,
    clearHarnessState,
    clearProviderState,
    pipelineOptionLabel,
    pickerPipelines,
    isFreshSessionNode,
    nodeRowsFromResolved,
    defaultOptionLabels,
    layoutGraph, fragmentMemberStates, inheritedTags, choreoStyle, edgeClassName, isWaitNode,
    scriptCwdText, GRAPH_KINDS, GRAPH_KINDS_KEY, loadGraphKinds, buildKindLegend, scriptNodeLine,
    GRAPH_GEOMETRY,
    nodeRowsFromGraphView,
    nodeSummaryText,
    edgeTextLines,
    buildNodeSettingsPayload,
    buildCreateBody,
    pipelineErrorsText,
    buildGraphChangeBody,
    graphSwitchView,
    remapComplete,
    preselectRemap,
    formatScopePanelData,
    authBadge,
    harnessOptionLabel,
    pluginProblemsSummary,
    harnessReloadOutcome,
    previewForIntegration,
    isPassingIntegration,
    previewSelectionKey,
    previewSelectionExists,
    mapPreviewPayload,
    fetchLinePreview,
    sanitizePreviewCommand,
    promptKeyAction,
    acceptStateStamp,
    queueRowLabel,
    sendNowRowLabel,
    createDraftOwner,
    isFailedValidator,
    shouldHideValidator,
    shouldShowIntegrationValidator,
    buildGraphLanes,
    waitCardView,
    stageChipView,
    headCardView,
    scriptSummary,
    graphColumnOf,
    attentionIndicator,
    markerState,
    lineMarkerState,
    nodeWidth,
    columnWidth,
    NODE_FONTS,
    selectEvidenceAttempt,
    sortEvidenceNewestFirst,
    formatEvidenceAuthor,
    evidenceKeyAction,
    clampEvidenceStep,
    renderEvidenceFromState: renderEvidence,
    evidencePollIsCurrent,
    clampSize,
    stepSize,
    chatMaxHeight,
    readStoredSize,
    writeStoredSize,
    ZOOM_MIN,
    ZOOM_MAX,
    ZOOM_STEP,
    clampZoom,
    stepZoom,
    fitZoom,
    zoomScrollOffset,
    attachGraphZoom,
  };
});
