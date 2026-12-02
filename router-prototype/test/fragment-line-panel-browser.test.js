"use strict";
// Real-browser check of the fragment groups in the Pipeline tab graph of a line: dashed
// boundaries with headers, pass and fail labels, the planner at the left edge of its boundary.
// Skipped when no Chrome is available. The screenshot goes to /tmp/frag-shot/line-panel.png.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { startDashboardFixture } = require("./fixtures/dashboard-browser");
const { openPage } = require("./fixtures/browser-driver");
const { fragmentLineGraph } = require("./fixtures/fragment-graph");

const STUBS = "window.mermaid = { initialize() {}, run() { return Promise.resolve(); } };"
  + "window.marked = { use() {}, parse: (t) => String(t) };"
  + "window.__errs = [];"
  + "window.addEventListener('error', (e) => window.__errs.push(String(e.message)));"
  + "const __ce = console.error; console.error = (...a) => { window.__errs.push(a.join(' ')); __ce.apply(console, a); };";
const PANE = "document.querySelector('.pipePane')";
const SVG = `${PANE}.querySelector('svg.pipeGraph')`;

test("line panel: fragment groups sit in dashed external boundaries", async (t) => {
  const fx = await startDashboardFixture();
  let page = null;
  try {
    const line = require("../server").lines.get(fx.lineId);
    line.graph = fragmentLineGraph().graph;
    // A worker on a member node gives it a live state.
    line.workers.set("w1", { id: "w1", name: "member", role: "implementor", persona: "backend", status: "running",
      node: "slot--app--lead--impl", repo: "api", branch: "b", runGeneration: 1, transcript: [], children: [] });
    try { page = await openPage(fx.url, { initScript: STUBS }); }
    catch (e) {
      if (e.code === "BROWSER_UNAVAILABLE") return t.skip("Chrome is missing: " + e.message);
      throw e;
    }
    await page.setViewport(1100, 1100);
    await page.waitFor("/browser[- ]line/i.test(document.body.innerText)");
    await page.evaluate("[...document.querySelectorAll('button.tabBtn')].find((b) => b.textContent === 'Pipeline').click()");
    await page.waitFor(`${PANE} && !${PANE}.hidden && ${SVG} && ${SVG}.querySelector('.pgFragment')`);

    const boundaries = await page.evaluate(`[...${SVG}.querySelectorAll('.pgFragment')].map((g) => {
      const r = g.querySelector('rect');
      return { head: g.querySelector('.pgFragHead').textContent, scope: g.querySelector('.pgFragScope').textContent,
        label: g.getAttribute('aria-label'), tab: g.getAttribute('tabindex'),
        x: +r.getAttribute('x'), y: +r.getAttribute('y'), w: +r.getAttribute('width'), h: +r.getAttribute('height'),
        dash: getComputedStyle(r).strokeDasharray }; })`);
    assert.deepEqual(boundaries.map((b) => b.head), ["external · app · .duck/pipeline.yaml",
      "external · app · tools/.duck/pipeline.yaml", "external · app · .duck/pipeline.yaml"]);
    assert.ok(boundaries.every((b) => b.scope === "scope: whole repo" || b.scope.startsWith("scope: ")));
    assert.ok(boundaries.every((b) => b.label.startsWith(b.head) && b.tab === "0" && b.dash !== "none"));

    // pass and fail leave the right side of the slot boundaries
    const labels = await page.evaluate(`[...${SVG}.querySelectorAll('.pgEdgeLabel')].map((l) => l.textContent)`);
    assert.ok(labels.includes("pass") && labels.includes("fail"), labels.join("|"));

    // the planner stands at the left edge of its boundary, left of the other members
    const x = await page.evaluate(`Object.fromEntries([...${SVG}.querySelectorAll('.pgNode rect')].map((r) =>
      [r.parentNode.dataset.node, +r.getAttribute('x')]))`);
    assert.ok(x["slot--app--lead--lead"] < x["slot--app--lead--impl"]);
    assert.equal(x["slot--app--lead--lead"], boundaries[0].x + 16);

    // the live state shows on the member node
    assert.match(await page.evaluate(`${SVG}.querySelector('[data-node="slot--app--lead--impl"]').textContent`), /running/);
    assert.ok(await page.evaluate(`${SVG}.querySelector('[data-node="slot--app--lead--impl"]').classList.contains('w-running')`));

    // the settings rows list the fragment nodes under a group header
    const heads = await page.evaluate(`[...${PANE}.querySelectorAll('.fragRowHead')].map((h) => h.textContent)`);
    assert.deepEqual(heads, ["app · lead", "app · nest", "app · lead"]);

    // Show the whole graph in the screenshot: the box scrolls in normal use.
    await page.setViewport(3100, 1400);
    await page.evaluate(`(() => { const b = ${PANE}.querySelector('.pipeGraphBox'); b.style.maxHeight = 'none';
      b.style.maxWidth = 'none'; ${PANE}.style.maxWidth = 'none'; ${SVG}.scrollIntoView(); })()`);
    fs.mkdirSync("/tmp/frag-shot", { recursive: true });
    await page.screenshot("/tmp/frag-shot/line-panel.png");
    assert.deepEqual(await page.evaluate("window.__errs"), []);
  } finally {
    if (page) await page.close();
    await fx.close();
  }
});

// The browser gets the first-load line data from GET /api/lines and from the "dashboard" event
// stream. This script sets inherited.model = "parent" on one fragment node in that data, whatever the router
// resolver puts in "inherited" (task T4 fills it for every key of every fragment node).
const INHERIT_STUB = `(() => {
  const patch = (line) => {
    const eff = line && line.effectiveNodeSettings && line.effectiveNodeSettings["slot--app--lead--impl"];
    if (eff) eff.inherited = { ...(eff.inherited || {}), model: "parent" };
  };
  const realFetch = window.fetch;
  window.fetch = async (url, ...rest) => {
    const res = await realFetch(url, ...rest);
    if (String(url) !== "/api/lines" || rest.length) return res;
    const body = await res.json();
    for (const line of body.lines || []) patch(line);
    return new Response(JSON.stringify(body), { status: res.status, headers: { "Content-Type": "application/json" } });
  };
  const add = EventSource.prototype.addEventListener;
  EventSource.prototype.addEventListener = function (type, listener, ...rest) {
    if (type !== "dashboard") return add.call(this, type, listener, ...rest);
    return add.call(this, type, (e) => {
      const envelope = JSON.parse(e.data);
      for (const line of (envelope.data && envelope.data.lines) || []) patch(line);
      patch(envelope.data);
      listener({ data: JSON.stringify(envelope) });
    }, ...rest);
  };
})();`;

test("line panel: inherited-value tags show on first load, with no save", async (t) => {
  const fx = await startDashboardFixture();
  let page = null;
  try {
    const line = require("../server").lines.get(fx.lineId);
    line.graph = fragmentLineGraph().graph;
    try { page = await openPage(fx.url, { initScript: STUBS + INHERIT_STUB }); }
    catch (e) {
      if (e.code === "BROWSER_UNAVAILABLE") return t.skip("Chrome is missing: " + e.message);
      throw e;
    }
    await page.setViewport(1100, 1100);
    await page.waitFor("/browser[- ]line/i.test(document.body.innerText)");
    await page.evaluate("[...document.querySelectorAll('button.tabBtn')].find((b) => b.textContent === 'Pipeline').click()");
    await page.waitFor(`${PANE} && !${PANE}.hidden && ${PANE}.querySelector('.fragRowHead')`);
    // No "Save settings" click and no "pipeline" event: the tag comes from the first load.
    const withTag = await page.evaluate(`[...${PANE}.querySelectorAll('.phaseRow')]
      .filter((row) => [...row.querySelectorAll('.inheritTag')].some((tag) => tag.textContent === 'model: parent'))
      .map((row) => row.querySelector('.phaseName').textContent)`);
    assert.equal(withTag.length, 1, "one row has the tag: " + withTag.join("|"));
    assert.match(withTag[0], /impl/, "the tag sits in the row of the fragment node");
  } finally {
    if (page) await page.close();
    await fx.close();
  }
});
