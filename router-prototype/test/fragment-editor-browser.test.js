"use strict";
// Real-browser check of the slot node (type repo-fragment) in the visual editor on /pipelines:
// add the node, set its checks, connect its "pass" handle to the planner, save, reload.
// Skipped when no Chrome is available.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const home = fs.mkdtempSync(path.join(os.tmpdir(), "fragment-editor-home-"));
process.env.DUCK_HOME = home;
const dashboard = require("./fixtures/dashboard-browser");
const { openPage } = require("./fixtures/browser-driver");
const checks = require("./fixtures/choreo-graph-checks");

const ERRS = "window.__errs = [];"
  + "window.addEventListener('error', (e) => window.__errs.push(String(e.message)));"
  + "window.addEventListener('unhandledrejection', (e) => window.__errs.push(String(e.reason)));"
  + "const __ce = console.error; console.error = (...a) => { window.__errs.push(a.join(' ')); __ce.apply(console, a); };";

test("fragment editor: add a slot node, set its checks, connect pass and plain edges, save, reload", async (t) => {
  const fx = await dashboard.startDashboardFixture();
  const managedFile = path.join(process.env.LINES_DIR, "plugins", "pipelines", "slot-copy.yaml");
  let page = null;
  try {
    try { page = await openPage(fx.url + "/pipelines", { initScript: ERRS }); }
    catch (e) {
      if (e.code === "BROWSER_UNAVAILABLE") return t.skip("Chrome is missing: " + e.message);
      throw e;
    }
    const q = (sel) => JSON.stringify(sel);
    const click = (sel) => page.evaluate(`document.querySelector(${q(sel)}).click()`);
    const count = (sel) => page.evaluate(`document.querySelectorAll(${q(sel)}).length`);
    const center = (sel) => page.evaluate(`(() => { const el = document.querySelector(${q(sel)});
      el.scrollIntoView({ block: "center", inline: "center" }); const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    const settle = () => page.evaluate("new Promise((r) => setTimeout(r, 300))");
    // A real mouse drag from one handle to another. The canvas box scrolls: measure both points until they stand still.
    const drag = async (from, to) => {
      // A text-tab round trip keeps the old canvas in a hidden panel until the new one
      // mounts: wait for the panel to be back, so the drag cannot measure the old,
      // hidden canvas, whose rectangles are all zero and look stable.
      await page.waitFor("!!document.querySelector('#panelVisual') && !document.querySelector('#panelVisual').hidden");
      await settle();
      await center(to);
      let a = null, b = null;
      for (let i = 0; i < 50 && !a; i++) {
        const a1 = await center(from), b1 = await page.evaluate(`(() => { const r = document.querySelector(${q(to)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
        const a2 = await center(from), b2 = await page.evaluate(`(() => { const r = document.querySelector(${q(to)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
        if (a1.x === a2.x && a1.y === a2.y && b1.x === b2.x && b1.y === b2.y) { a = a2; b = b2; }
      }
      assert.ok(a, "the canvas did not stop moving");
      await page.mouse("mouseMoved", a.x, a.y);
      await page.mouse("mousePressed", a.x, a.y);
      await page.mouse("mouseMoved", (a.x + b.x) / 2, (a.y + b.y) / 2);
      await page.mouse("mouseMoved", b.x, b.y);
      await page.mouse("mouseReleased", b.x, b.y);
    };
    const choose = async (name) => {
      await page.waitFor("!!document.querySelector('.cvDialog[open] input')");
      await page.waitFor(`!!document.querySelector('.cvDialog[open] input[value=${name}]')`);
      await click(`.cvDialog input[value=${name}]`);
      await click(".cvDialog .cvOk");
      await page.waitFor("!document.querySelector('.cvDialog')");
    };
    const editorText = async (ok) => {
      for (let i = 0; i < 100; i++) {
        await click("#tabText");
        const text = await page.evaluate("document.getElementById('editor').value");
        await click("#tabVisual");
        if (ok(text)) return text;
        await page.evaluate("new Promise((r) => setTimeout(r, 100))");
      }
      throw new Error("The text did not reach the expected state");
    };
    // Select an arrow. The text-tab round trip in editorText hides the visual panel, then
    // remounts the canvas and resets the inspector only after a model call: the old, hidden
    // panel stays clickable until then. So first wait for the fresh inspector (the pipeline
    // panel shows only after the remount), then click and verify in one evaluate call, so a
    // re-render cannot land between the wait and the click. A retry only selects the same
    // arrow again, which the canvas allows.
    const selectArrow = async (arrowSel, port) => {
      await page.waitFor(`(() => { const h = document.querySelector('#inspectorHost h2');
        return !!h && /^Pipeline/.test(h.textContent || ''); })()`);
      await page.waitFor(`(() => {
        const a = document.querySelector(${q(arrowSel)});
        if (!a) return false;
        a.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        const s = document.querySelector('#inspectorHost [data-k="arrow.port"]');
        return !!s && s.value === ${q(port)};
      })()`);
    };
    await page.setViewport(1280, 1000);

    // Duplicate "minimal" and open it in the Visual tab.
    await page.waitFor("!!document.querySelector('button[data-name=minimal]')");
    await page.evaluate(`fetch('/api/pipelines/minimal/duplicate', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ newName: 'slot-copy' }) })`);
    await page.evaluate("location.reload()");
    await page.waitFor("!!document.querySelector('button[data-name=slot-copy]')");
    await click("button[data-name=slot-copy]");
    await page.waitFor("document.getElementById('editor') && /name: slot-copy/.test(document.getElementById('editor').value)");
    await click("#tabVisual");
    await page.waitFor("document.querySelectorAll('.cvNode').length === 4");

    // The palette card of the slot type comes from the catalog and has the label.
    assert.equal(await page.evaluate("document.querySelector('.cvPalItem[data-type=repo-fragment] .cvPalSub').textContent"),
      "Repository fragments (generic slot)");

    // Add the node (the keyboard path of the palette). It has the "external" badge and two port handles.
    await page.evaluate("document.querySelector('.cvPalItem[data-type=repo-fragment]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))");
    await page.waitFor("!!document.querySelector('.cvNode[data-node=repo-fragment]')");
    assert.equal(await page.evaluate("document.querySelector('.cvNode[data-node=repo-fragment] .cvBadgeText').textContent"), "external");
    assert.equal(await count(".cvNode[data-node=repo-fragment] .cvSlotInner"), 1, "the double border");
    assert.deepEqual(await page.evaluate("[...document.querySelectorAll('.cvNode[data-node=repo-fragment] .cvPortLabel')].map((x) => x.textContent)"), ["pass", "fail"]);
    assert.equal(await count(".cvNode[data-node=repo-fragment] circle[data-port]"), 2);
    assert.equal(await count(".cvNode[data-node=impl] circle[data-port]"), 0, "a normal node has no port handles");
    assert.equal(await count(".cvNode[data-node=repo-fragment] circle[data-anchor]"), 4, "the plain edge handles stay");

    // The node panel has only the slot fields and the note.
    await page.waitFor("/^Node repo-fragment/.test((document.querySelector('#inspectorHost h2') || {}).textContent || '')");
    assert.deepEqual(await page.evaluate("[...document.querySelectorAll('#inspectorHost .insRow label, #inspectorHost legend')].map((x) => x.textContent)"),
      ["id", "type", "checks", "harness", "model", "effort", "timeLimit (minutes, above 0)", "maxContext (tokens, at least 1000)"]);
    assert.match(await page.evaluate("document.querySelector('#inspectorHost .insNote').textContent"),
      /^These settings are the defaults of the fragment nodes\. The fragments come from \.duck\/pipeline\.yaml files in the repository and are read-only here\.$/);

    // Rename it, then set its checks to the implementor. R19 shows until the checks are set.
    await page.evaluate("(() => { const i = document.querySelector('#inspectorHost [data-k=\"node.id\"]'); i.value = 'repo-checks'; i.dispatchEvent(new Event('input')); })()");
    await page.waitFor("!!document.querySelector('.cvNode[data-node=repo-checks]')");
    await page.waitFor("[...document.querySelectorAll('#errors li')].some((l) => /^R19:/.test(l.textContent))");
    await page.waitFor("[...document.querySelectorAll('#inspectorHost .insCheck label')].some((l) => l.textContent === 'impl')");
    await page.evaluate("[...document.querySelectorAll('#inspectorHost .insCheck')].find((d) => d.querySelector('label').textContent === 'impl').querySelector('input').click()");
    await page.waitFor("![...document.querySelectorAll('#errors li')].some((l) => /^R19:/.test(l.textContent))");

    // The planner starts the slot node: a plain edge from the normal anchors.
    await drag(".cvNode[data-node=planner] circle[data-anchor=bottom]", ".cvNode[data-node=repo-checks] circle[data-anchor=left]");
    await choose("start");

    // Drag from the "pass" handle to the planner; choose "report".
    await drag(".cvNode[data-node=repo-checks] circle[data-port=pass]", ".cvNode[data-node=planner] circle[data-anchor=right]");
    await choose("report");
    await page.waitFor("!!document.querySelector('[data-arrow=\"repo-checks.pass->planner:report\"]')");
    assert.equal(await page.evaluate("document.querySelector('[data-arrow=\"repo-checks.pass->planner:report\"]').getAttribute('data-port')"), "pass");
    await editorText((x) => /repo-checks\.pass -> planner: report/.test(x));
    await page.waitFor("document.querySelectorAll('#errors li').length === 0 && !document.getElementById('saveBtn').disabled");

    // The arrow panel shows the port. Change it to "fail", then back to "pass".
    await selectArrow('[data-arrow="repo-checks.pass->planner:report"]', "pass");
    await page.waitFor("!!document.querySelector('#inspectorHost [data-k=\"arrow.port\"]')");
    assert.equal(await page.evaluate("document.querySelector('#inspectorHost [data-k=\"arrow.port\"]').value"), "pass");
    assert.deepEqual(await page.evaluate("[...document.querySelectorAll('#inspectorHost [data-k=\"arrow.port\"] option')].map((o) => o.value)"), ["none", "pass", "fail"]);
    // One step again: a re-render can replace the select, so wait for it, set it and fire
    // the change event in the same evaluate call.
    const setPort = (value) => page.waitFor(`(() => { const s = document.querySelector('#inspectorHost [data-k="arrow.port"]');
      if (!s) return false; s.value = ${q(value)}; s.dispatchEvent(new Event('change')); return true; })()`);
    await setPort("fail");
    await page.waitFor("!!document.querySelector('[data-arrow=\"repo-checks.fail->planner:report\"].sel')");
    await editorText((x) => /repo-checks\.fail -> planner: report/.test(x));
    // The tab switch above mounted the canvas again: select the arrow once more.
    await selectArrow('[data-arrow="repo-checks.fail->planner:report"]', "fail");
    await page.waitFor("(document.querySelector('#inspectorHost [data-k=\"arrow.port\"]') || {}).value === 'fail'");
    await setPort("pass");
    await page.waitFor("!!document.querySelector('[data-arrow=\"repo-checks.pass->planner:report\"].sel')");

    // A second port edge: "fail" to the planner too (a report goes to the node that started the slot). Then the screenshot.
    await drag(".cvNode[data-node=repo-checks] circle[data-port=fail]", ".cvNode[data-node=planner] circle[data-anchor=bottom]");
    await choose("report");
    await page.waitFor("!!document.querySelector('[data-arrow=\"repo-checks.fail->planner:report\"]')");
    if (process.env.FRAGMENT_SCREENSHOT) {
      // Move the node down with the keyboard (10 px a key) so that its arrows are clear of the planner.
      // One step: click and focus the node inside the same evaluate call.
      await page.waitFor(`(() => { const n = document.querySelector('.cvNode[data-node=repo-checks]');
        if (!n) return false; n.dispatchEvent(new MouseEvent('click', { bubbles: true })); n.focus(); return true; })()`);
      for (let i = 0; i < 12; i++) await page.press("ArrowDown");
      await settle();
      await page.screenshot(process.env.FRAGMENT_SCREENSHOT);
    }

    // Save, reload, and read the text again.
    const text = await editorText((x) => /repo-checks\.pass -> planner: report/.test(x));
    await page.waitFor("document.querySelectorAll('#errors li').length === 0 && !document.getElementById('saveBtn').disabled");
    await click("#saveBtn");
    await page.waitFor("/Saved 'slot-copy'/.test(document.getElementById('status').textContent)");
    assert.match(fs.readFileSync(managedFile, "utf8"), /repo-checks\.pass -> planner: report/);
    assert.match(text, /type: repo-fragment/);
    await page.evaluate("location.reload()");
    await page.waitFor("!!document.querySelector('button[data-name=slot-copy]')");
    await click("button[data-name=slot-copy]");
    await page.waitFor("document.getElementById('editor') && /repo-checks\\.pass -> planner: report/.test(document.getElementById('editor').value)");
    assert.match(await page.evaluate("document.getElementById('editor').value"), /repo-checks:\s+\{?.*type: repo-fragment/);
    await page.waitFor("document.querySelectorAll('.cvNode').length === 5 || document.getElementById('tabVisual')");
    assert.deepEqual(await page.evaluate("window.__errs"), []);
  } finally {
    if (page) await page.close();
    await checks.removeManaged(fx.url, ["slot-copy"]);
    await fx.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
