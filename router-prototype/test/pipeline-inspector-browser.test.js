"use strict";
// Real-browser check of the side panels of the visual editor on /pipelines. Skipped when no Chrome is available.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const home = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-inspector-home-"));
process.env.DUCK_HOME = home;
const dashboard = require("./fixtures/dashboard-browser");
const { openPage } = require("./fixtures/browser-driver");
const checks = require("./fixtures/choreo-graph-checks");

const ERRS = "window.__errs = [];"
  + "window.addEventListener('error', (e) => window.__errs.push(String(e.message)));"
  + "window.addEventListener('unhandledrejection', (e) => window.__errs.push(String(e.reason)));"
  + "const __ce = console.error; console.error = (...a) => { window.__errs.push(a.join(' ')); __ce.apply(console, a); };";

test("inspector: pipeline panel, node panel, rename, text round trip, arrow panel, read-only, 375 px", async (t) => {
  const fx = await dashboard.startDashboardFixture();
  let page = null;
  try {
    try { page = await openPage(fx.url + "/pipelines", { initScript: ERRS }); }
    catch (e) {
      if (e.code === "BROWSER_UNAVAILABLE") return t.skip("Chrome is missing: " + e.message);
      throw e;
    }
    const q = (sel) => JSON.stringify(sel);
    const click = (sel) => page.evaluate(`document.querySelector(${q(sel)}).click()`);
    const key = (k) => `#inspectorHost [data-k=${JSON.stringify(k)}]`;
    // Sets an input and fires the events of a user: input, then change (leaving the input).
    const setValue = (k, value) => page.evaluate(`(() => { const e = document.querySelector(${q(key(k))});
      e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    // Switching to Text and back mounts a new canvas. Wait for it: its panel is the pipeline panel.
    const yaml = async () => {
      await click("#tabText");
      await page.waitFor("document.getElementById('panelText').hidden === false");
      const text = await page.evaluate("document.getElementById('editor').value");
      await page.evaluate("window.__oldSvg = document.querySelector('.cvSvg')");
      await click("#tabVisual");
      await page.waitFor("document.querySelector('.cvSvg') && document.querySelector('.cvSvg') !== window.__oldSvg"
        + " && document.querySelector('#inspectorHost h2') && document.querySelector('#inspectorHost h2').textContent === 'Pipeline'");
      return text;
    };
    // The text writer answered: a request went out after mark(), and the check of the new text ended.
    const mark = () => page.evaluate("window.__mark = window.__posts");
    const settled = () => page.waitFor("window.__posts > window.__mark && !/Checking/.test(document.getElementById('saveWhy').textContent)");
    const selectNode = (id) => page.evaluate(`document.querySelector('.cvNode[data-node=${id}] rect').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))`);
    await page.setViewport(1280, 1000);

    await page.waitFor("!!document.querySelector('button[data-name=minimal]')");
    const status = await page.evaluate(`fetch('/api/pipelines/minimal/duplicate', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ newName: 'inspector-copy' }) }).then((r) => r.status)`);
    assert.equal(status, 201);
    await page.evaluate("location.reload()");
    await page.waitFor("!!document.querySelector('button[data-name=inspector-copy]')");
    await click("button[data-name=inspector-copy]");
    await page.waitFor("document.getElementById('editor') && /name: inspector-copy/.test(document.getElementById('editor').value)");
    await page.evaluate("window.__posts = 0; const __f = window.fetch; window.fetch = (u, ...a) => { if (String(u).endsWith('/api/pipelines/text')) window.__posts++; return __f(u, ...a); };");
    await click("#tabVisual");
    await page.waitFor("document.querySelectorAll('.cvNode').length === 4 && !!document.querySelector('#inspectorHost h2')");

    // The pipeline panel: name is text; description and start change.
    assert.equal(await page.evaluate("document.querySelector('#inspectorHost h2').textContent"), "Pipeline");
    assert.equal(await page.evaluate("document.querySelectorAll('#inspectorHost input[type=text], #inspectorHost input:not([type])').length"), 0, "name is not an input");
    assert.equal(await page.evaluate("[...document.querySelectorAll('#inspectorHost [data-k]')].every((e) => document.querySelector('label[for=\"' + e.id + '\"]'))"), true, "each input has a label");
    await setValue("pipe.description", "Edited by the inspector");
    await page.waitFor("!document.getElementById('saveBtn').disabled"); // the text is written and valid
    const start = await page.evaluate(`document.querySelector(${q(key("pipe.start"))}).value`);
    const other = await page.evaluate(`[...document.querySelector(${q(key("pipe.start"))}).options].map((o) => o.value).find((v) => v !== ${JSON.stringify(start)})`);
    await setValue("pipe.start", other);
    await page.waitFor(`document.querySelector('.cvNode[data-node=${other}]').classList.contains('start')`);
    await setValue("pipe.start", start);
    await page.waitFor(`document.querySelector('.cvNode[data-node=${start}]').classList.contains('start')`);

    // The node panel: model, effort, a field, a text prompt.
    await selectNode("impl");
    await page.waitFor("document.querySelector('#inspectorHost h2').textContent === 'Node impl'");
    await setValue("node.model", "__custom");
    await setValue("node.model.text", "my-model");
    await setValue("node.effort", "high");
    await click(key("node.fields.add"));
    await page.waitFor(`!!document.querySelector(${q(key("node.fields.0.description"))})`);
    await setValue("node.fields.0.description", "A test field");
    await setValue("node.fields.0.type", "string");
    await setValue("node.prompt", "text");
    await setValue("node.prompt.text", "Do the work.");
    await page.waitFor("document.querySelector('.cvNode[data-node=impl]').classList.contains('sel')");

    // Rename: the edges follow. A taken id is refused.
    await setValue("node.id", "val");
    await page.waitFor("document.querySelector('#inspectorHost .insErr').textContent.includes('taken')");
    await setValue("node.id", "worker");
    await page.waitFor("!!document.querySelector('.cvNode[data-node=worker]') && !document.querySelector('.cvNode[data-node=impl]')");
    assert.ok(await page.evaluate("document.querySelectorAll('[data-from=worker], [data-to=worker]').length > 0"));
    await page.waitFor("document.querySelector('#inspectorHost h2').textContent === 'Node worker'"); // the renamed node stays selected

    // The text shows each change and no default values.
    const text = await yaml();
    assert.match(text, /Edited by the inspector/);
    assert.match(text, /worker:/);
    assert.match(text, /model: my-model/);
    assert.match(text, /effort: high/);
    assert.match(text, /A test field/);
    assert.match(text, /prompt: Do the work\./);
    assert.doesNotMatch(text, /maxRounds|timeLimit|failFast|harness:/);
    assert.doesNotMatch(text, /\bimpl\b/);

    // An edit of effort in the text shows in the panel.
    await click("#tabText");
    await page.evaluate("(() => { const ta = document.getElementById('editor'); ta.value = ta.value.replace('effort: high', 'effort: low'); ta.dispatchEvent(new Event('input')); })()");
    await click("#tabVisual");
    await page.waitFor("document.querySelectorAll('.cvNode').length === 4");
    await selectNode("worker");
    await page.waitFor(`document.querySelector(${q(key("node.effort"))}) && document.querySelector(${q(key("node.effort"))}).value === 'low'`);

    // Clear the model: the key leaves the text.
    await setValue("node.model", "");
    await page.waitFor(`!document.querySelector(${q(key("node.model.text"))})`);
    assert.doesNotMatch(await yaml(), /model: my-model/);

    // An arrow: click the wide transparent click target. The panel shows from, to and the interactions.
    const arrow = await page.evaluate("(() => { const g = document.querySelector('[data-arrow]');"
      + " return { from: g.dataset.from, to: g.dataset.to, interaction: g.dataset.interaction }; })()");
    const arrowPanel = `(() => { const h = document.querySelector('#inspectorHost h2'); const d = document.querySelector('#inspectorHost dl');
      return !!h && h.textContent === 'Arrow' && !!d && d.textContent.includes(${JSON.stringify(arrow.from)})
        && d.textContent.includes(${JSON.stringify(arrow.to)}) && d.textContent.includes(${JSON.stringify(arrow.interaction)}); })()`;
    await page.evaluate("document.querySelector('[data-arrow] .cvHit').dispatchEvent(new MouseEvent('click', { bubbles: true }))");
    await page.waitFor(arrowPanel);
    assert.match(await page.evaluate("document.querySelector('#inspectorHost dl').textContent"), /from/);

    // A change that redraws keeps the arrow selected and the arrow panel shown.
    await page.evaluate("pipelineCanvas.applyChange((m) => ({ ...m, description: 'Changed while an arrow is selected' }))");
    await page.waitFor("document.getElementById('saveBtn') && !document.getElementById('saveBtn').disabled");
    assert.equal(await page.evaluate(arrowPanel), true, "the arrow panel stays after a redraw");
    assert.equal(await page.evaluate("document.querySelector('[data-arrow].sel') !== null"), true);

    // show() keeps a selection that is still in the model, and draws the pipeline panel when it is gone.
    const model = "JSON.parse(JSON.stringify(window.__model))";
    await page.evaluate("pipelineCanvas.onSelectionChange((s, m) => { window.__model = m; })");
    await selectNode("worker");
    await page.waitFor("document.querySelector('#inspectorHost h2').textContent === 'Node worker'");
    await page.evaluate(`pipelineInspector.show(${model}, false)`);
    await page.waitFor("document.querySelector('#inspectorHost h2').textContent === 'Node worker'");
    await page.evaluate(`pipelineInspector.show(${model}, false)`);
    assert.equal(await page.evaluate("document.querySelector('#inspectorHost h2').textContent"), "Node worker");
    await page.evaluate(`pipelineInspector.show({ ...${model}, nodes: ${model}.nodes.filter((n) => n.id !== 'worker') }, false)`);
    await page.waitFor("document.querySelector('#inspectorHost h2').textContent === 'Pipeline'");
    await page.evaluate("document.querySelector('[data-arrow] .cvHit').dispatchEvent(new MouseEvent('click', { bubbles: true }))");
    await page.waitFor("document.querySelector('#inspectorHost h2').textContent === 'Arrow'");
    await page.evaluate(`pipelineInspector.show(${model}, false)`);
    await page.waitFor("document.querySelector('#inspectorHost h2').textContent === 'Arrow'");

    // "Edit interactions" shows only when the canvas has openInteractionDialog (T4 adds it). The step works with and without it.
    const arrowButton = "document.querySelector('#inspectorHost [data-k=\"arrow.edit\"]')";
    const shownArrow = await page.evaluate("[...document.querySelectorAll('#inspectorHost dd')].slice(0, 3).map((d) => d.textContent)");
    await page.evaluate("window.__orig = pipelineCanvas.openInteractionDialog; window.__calls = [];"
      + "pipelineCanvas.openInteractionDialog = (...args) => { window.__calls.push(args); }; pipelineInspector.show(window.__model, false)");
    await page.waitFor("!!" + arrowButton);
    await page.evaluate(arrowButton + ".click()");
    const calls = await page.evaluate("window.__calls");
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].slice(0, 2), [shownArrow[0], shownArrow[1]], "the stub gets the from node and the to node");
    assert.equal(calls[0][2] == null && calls[0][3] == null, true, "a plain arrow has no anchor pair and no port");
    assert.equal(shownArrow[2].length > 0, true, "the panel shows the selected interaction");
    await page.evaluate("delete pipelineCanvas.openInteractionDialog; pipelineInspector.show(window.__model, false)");
    await page.waitFor("document.querySelector('#inspectorHost h2').textContent === 'Arrow' && !" + arrowButton);
    await page.evaluate("if (window.__orig === undefined) delete pipelineCanvas.openInteractionDialog; else pipelineCanvas.openInteractionDialog = window.__orig");

    // A script node with an unknown key, made in the Text tab. 
    await click("#tabText");
    await page.evaluate(`(() => { const ta = document.getElementById('editor');
      ta.value = ta.value.replace('  planner: { type: planner }\\n', '  planner: { type: planner }\\n  ci: { type: script-check, mystery: 7, checks: [worker], scripts: [{ name: unit, run: npm test }] }\\n');
      ta.dispatchEvent(new Event('input')); })()`);
    await page.evaluate("window.__oldSvg = document.querySelector('.cvSvg')");
    await click("#tabVisual");
    await page.waitFor("!!document.querySelector('.cvNode[data-node=ci]') && document.querySelector('.cvSvg') !== window.__oldSvg");
    await selectNode("ci");
    await page.waitFor("document.querySelector('#inspectorHost h2').textContent === 'Node ci'");
    const unknown = await page.evaluate("document.querySelector('.insUnknown').textContent");
    assert.match(unknown, /Unknown key/);
    assert.match(unknown, /mystery: 7/);
    assert.equal(await page.evaluate("!!document.querySelector('.insUnknown .warn') && !document.querySelector('.insUnknown input')"), true, "read-only row with a warning");

    // The script section: one script with one env entry, repos, failFast, required and checkout.
    assert.equal(await page.evaluate("document.querySelector('section[aria-label=\"Script settings\"]') !== null"), true);
    await mark();
    await setValue("node.scripts.0.cwd", "sub");
    await setValue("node.scripts.0.timeout", "30");
    await click(key("node.scripts.0.env.add"));
    await page.waitFor(`!!document.querySelector(${q(key("node.scripts.0.env.0.value"))})`);
    await setValue("node.scripts.0.env.0.name", "ci_mode");
    await page.waitFor(`document.querySelector(${q(key("node.scripts.0.env.0.name"))}).value === 'CI_MODE'`);
    await setValue("node.scripts.0.env.0.value", "fast");
    await setValue("node.scripts.0.repos", "app, lib");
    await setValue("node.failFast", "yes");
    await setValue("node.required", "no");
    await setValue("node.checkout", "clean");
    await settled();
    const scriptYaml = await yaml();
    assert.match(scriptYaml, /failFast: true/);
    assert.match(scriptYaml, /required: false/);
    assert.match(scriptYaml, /checkout: clean/);
    assert.match(scriptYaml, /CI_MODE: fast/);
    assert.match(scriptYaml, /cwd: sub/);
    assert.match(scriptYaml, /timeout: 30/);
    assert.match(scriptYaml, /repos:/);
    assert.match(scriptYaml, /mystery: 7/, "an unknown key stays");
    assert.match(scriptYaml, /^# The order of the nodes/m, "a comment stays after a change in the panel");
    // The only error is the unknown key that the test put in. The script keys give no error.
    const errors = await page.evaluate("[...document.querySelectorAll('#errors li')].map((l) => l.textContent)");
    assert.ok(errors.every((e) => /mystery/.test(e)), "no error for the script keys: " + errors.join(" | "));

    // A rename to an id that does not match the pattern is refused with a message.
    await selectNode("ci");
    await page.waitFor("document.querySelector('#inspectorHost h2').textContent === 'Node ci'");
    await setValue("node.id", "Bad Id");
    await page.waitFor("document.querySelector('#inspectorHost .insErr').textContent.includes('must match')");
    assert.ok(await page.evaluate("!!document.querySelector('.cvNode[data-node=ci]')"), "the node keeps its id");

    // Debounce: a typed text applies after about 400 ms, and the focus stays in the input.
    await selectNode("planner");
    await page.waitFor("document.querySelector('#inspectorHost h2').textContent === 'Node planner'");
    await page.evaluate(`(() => { const e = document.querySelector(${q(key("node.maxRounds"))}); e.focus(); window.__p0 = window.__posts;
      e.value = '3'; e.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await new Promise((resolve) => setTimeout(resolve, 150)); // the one fixed wait: inside the debounce window
    assert.equal(await page.evaluate("window.__posts === window.__p0"), true, "no write before the debounce time");
    await page.waitFor("window.__posts > window.__p0");
    await page.waitFor(`document.activeElement && document.activeElement.getAttribute('data-k') === 'node.maxRounds'`);
    assert.match(await yaml(), /maxRounds: 3/);

    // defaults.prompt in file mode writes { file }.
    await setValue("pipe.prompt", "file");
    await page.waitFor(`!!document.querySelector(${q(key("pipe.prompt.file"))})`);
    await mark();
    await setValue("pipe.prompt.file", "docs/prompt.md");
    await settled();
    assert.match(await yaml(), /file: docs\/prompt\.md/);

    // A built-in pipeline: all inputs are disabled.
    await click("button[data-name=default]");
    await page.waitFor("document.getElementById('tabVisual') && document.getElementById('source')");
    await click("#tabVisual");
    await page.waitFor("document.querySelectorAll('.cvNode').length === 6 && !!document.querySelector('#inspectorHost [data-k]')");
    assert.equal(await page.evaluate("[...document.querySelectorAll('#inspectorHost [data-k]')].every((e) => e.disabled)"), true);

    // 375 px: no horizontal page scroll.
    await page.setViewport(375, 900);
    await selectNode("planner");
    await page.waitFor("document.querySelector('#inspectorHost h2').textContent === 'Node planner'");
    assert.ok(await page.evaluate("document.documentElement.scrollWidth <= 376"), "no horizontal scroll at 375 px");
    assert.deepEqual(await page.evaluate("window.__errs"), []);
  } finally {
    if (page) await page.close();
    await checks.removeManaged(fx.url, ["inspector-copy"]);
    await fx.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
