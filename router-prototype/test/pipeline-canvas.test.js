"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const c = require("../web/pipeline-canvas");

const model = () => ({
  name: "demo", start: "planner", defaults: {}, extra: {},
  nodes: [{ id: "planner", type: "planner" }, { id: "impl", type: "implementor" }, { id: "check", type: "validator" }],
  edges: [{ from: "planner", to: "impl", interactions: ["start", "feedback", "accept"] },
    { from: "impl", to: "check", interactions: ["report"] }],
});
const box = (x, y) => ({ x, y, width: 190, height: 68 });

test("nextNodeId: type name, then -2, -3, and the id pattern", () => {
  const m = model();
  assert.equal(c.nextNodeId(m, "tester"), "tester");
  assert.equal(c.nextNodeId(m, "planner"), "planner-2");
  m.nodes.push({ id: "planner-2", type: "planner" });
  assert.equal(c.nextNodeId(m, "planner", "^[a-z][a-z0-9-]*$"), "planner-3");
  assert.equal(c.nextNodeId(m, "Planner", "^[a-z][a-z0-9-]*$").startsWith("Planner-"), true, "bounded when no id fits");
});

test("anchorPoints: the middle of each side", () => {
  assert.deepEqual(c.anchorPoints(box(10, 20)), { top: { x: 105, y: 20 }, right: { x: 200, y: 54 },
    bottom: { x: 105, y: 88 }, left: { x: 10, y: 54 } });
});

test("nearestAnchorPair: the shortest distance", () => {
  assert.deepEqual(c.nearestAnchorPair(box(0, 0), box(400, 0)), { fromAnchor: "right", toAnchor: "left" });
  assert.deepEqual(c.nearestAnchorPair(box(400, 0), box(0, 0)), { fromAnchor: "left", toAnchor: "right" });
  assert.deepEqual(c.nearestAnchorPair(box(0, 0), box(0, 300)), { fromAnchor: "bottom", toAnchor: "top" });
  const same = box(0, 0);
  assert.deepEqual(c.nearestAnchorPair(same, same), { fromAnchor: "right", toAnchor: "top" });
});

test("paletteGroups: the written order, base types last", () => {
  const t = (name, extra) => ({ name, ...extra });
  const groups = c.paletteGroups({ nodeTypes: [
    t("validator", { base: true, workspace: "source" }), t("zeta", { workspace: "none" }), t("checker", { workspace: "integration" }),
    t("implementor", { base: true, workspace: "own-worktree" }), t("backend", { workspace: "own-worktree" }),
    t("planner", { coordinator: true }), t("alpha", { workspace: "source" }),
  ] });
  assert.deepEqual(groups.map((g) => g.title), ["Planner types", "Worker types", "Checker types", "Other types", "Base types"]);
  assert.deepEqual(groups.map((g) => g.types.map((x) => x.name)),
    [["planner"], ["backend"], ["alpha", "checker"], ["zeta"], ["implementor", "validator"]]);
  assert.deepEqual(c.paletteGroups({ nodeTypes: [t("only", { coordinator: true })] }).map((g) => g.key), ["planner"]);
  assert.deepEqual(c.paletteGroups(null), []);
});

test("arrowsOf: one arrow for each interaction", () => {
  const arrows = c.arrowsOf(model());
  assert.deepEqual(arrows.map((a) => a.key), ["planner->impl:start", "planner->impl:feedback", "planner->impl:accept", "impl->check:report"]);
  assert.deepEqual(arrows[1], { key: "planner->impl:feedback", from: "planner", to: "impl", interaction: "feedback" });
});

test("anchorOffsets: two arrows in and two out at one anchor have four offsets", () => {
  const arrows = [
    { key: "a->b:x", from: "a", to: "b", interaction: "x" }, { key: "a->b:y", from: "a", to: "b", interaction: "y" },
    { key: "b->a:x", from: "b", to: "a", interaction: "x" }, { key: "b->a:y", from: "b", to: "a", interaction: "y" },
  ];
  const stored = { fromAnchor: "right", toAnchor: "left" };
  // every arrow ends at the right anchor of a: the a->b arrows start there, the b->a arrows arrive there
  const layout = { nodes: { a: box(0, 0), b: box(400, 0) }, arrows: {
    "a->b:x": stored, "a->b:y": stored, "b->a:x": { fromAnchor: "left", toAnchor: "right" }, "b->a:y": { fromAnchor: "left", toAnchor: "right" } } };
  const routes = c.anchorOffsets(arrows, layout);
  const atA = [routes["a->b:x"].fromOffset, routes["a->b:y"].fromOffset, routes["b->a:x"].toOffset, routes["b->a:y"].toOffset];
  assert.equal(new Set(atA).size, 4);
  assert.deepEqual([...atA].sort((p, q) => p - q), [-21, -7, 7, 21], "steps of 14 px around the anchor");
  assert.ok(atA.sort((p, q) => p - q).every((v, i, all) => !i || v - all[i - 1] >= 10), "more than the 10 px hit area");
  const again = c.anchorOffsets(arrows, layout);
  assert.deepEqual(again, routes, "same input, same offsets");
});

test("anchorOffsets: a single arrow has no offset; without stored anchors the nearest pair is used", () => {
  const arrows = c.arrowsOf(model()).slice(3);
  const routes = c.anchorOffsets(arrows, { nodes: { impl: box(0, 0), check: box(400, 0) }, arrows: {} });
  assert.deepEqual(routes["impl->check:report"], { fromAnchor: "right", toAnchor: "left", fromOffset: 0, toOffset: 0, fromIndex: 0, toIndex: 0, rank: 0 });
});

test("offsetPoint and arrowCurve", () => {
  assert.deepEqual(c.offsetPoint(box(0, 0), "top", 8), { x: 103, y: 0 });
  assert.deepEqual(c.offsetPoint(box(0, 0), "right", -8), { x: 190, y: 26 });
  const curve = c.arrowCurve({ x: 0, y: 0 }, "right", { x: 100, y: 0 }, "left", 0.5);
  assert.match(curve.d, /^M0 0 C/);
  assert.equal(curve.labelX, 50);
  assert.equal(curve.labelY, 0);
});

test("nextFreePosition: the next free grid cell", () => {
  assert.deepEqual(c.nextFreePosition([]), { x: 20, y: 20 });
  assert.deepEqual(c.nextFreePosition([box(20, 20)]), { x: 250, y: 20 });
  const row = [20, 250, 480, 710].map((x) => box(x, 20));
  assert.deepEqual(c.nextFreePosition(row), { x: 20, y: 120 });
});

test("removeNode: the node and all its edges go; start keeps its value", () => {
  const m = model();
  const out = c.removeNode(m, "planner");
  assert.deepEqual(out.nodes.map((n) => n.id), ["impl", "check"]);
  assert.deepEqual(out.edges.map((e) => e.from + ">" + e.to), ["impl>check"]);
  assert.equal(out.start, "planner");
  assert.equal(m.nodes.length, 3, "the input model is not changed");
  assert.equal(c.removeNode(m, "impl").edges.length, 0);
});

test("removeArrow: one interaction goes; an empty edge goes", () => {
  const m = model();
  const out = c.removeArrow(m, "planner", "impl", "feedback");
  assert.deepEqual(out.edges[0].interactions, ["start", "accept"]);
  assert.deepEqual(m.edges[0].interactions, ["start", "feedback", "accept"], "the input model is not changed");
  const gone = c.removeArrow(m, "impl", "check", "report");
  assert.deepEqual(gone.edges.map((e) => e.to), ["impl"]);
});

test("addNode, pruneLayout and layoutInput", () => {
  const m = c.addNode(model(), "extra", "tester");
  assert.deepEqual(m.nodes[3], { id: "extra", type: "tester" });
  const layout = { nodes: { planner: { x: 1, y: 2 }, gone: { x: 3, y: 4 } },
    arrows: { "planner->impl:start": { fromAnchor: "top", toAnchor: "top" }, "x->y:z": { fromAnchor: "top", toAnchor: "top" } } };
  assert.deepEqual(c.pruneLayout(layout, m), { nodes: { planner: { x: 1, y: 2 } },
    arrows: { "planner->impl:start": { fromAnchor: "top", toAnchor: "top" } } });
  const input = c.layoutInput(m);
  assert.deepEqual(input.columns, { planner: 0, impl: 1, check: 2, extra: 0 });
  assert.equal(input.relations.length, 2);
});

test("addInteractions: adds the edge when missing, never a second edge, no name twice", () => {
  const m = model();
  const added = c.addInteractions(m, "check", "planner", ["report", "report"]);
  assert.deepEqual(added.edges.at(-1), { from: "check", to: "planner", interactions: ["report"] });
  const more = c.addInteractions(m, "planner", "impl", ["accept", "report"]);
  assert.equal(more.edges.filter((e) => e.from === "planner" && e.to === "impl").length, 1);
  assert.deepEqual(more.edges[0].interactions, ["start", "feedback", "accept", "report"]);
  assert.deepEqual(m.edges[0].interactions, ["start", "feedback", "accept"], "the input is not changed");
});

test("setInteractions: sets the list; an empty list removes the edge", () => {
  const m = model();
  const set = c.setInteractions(m, "planner", "impl", ["accept", "report"]);
  assert.deepEqual(set.edges[0].interactions, ["accept", "report"]);
  assert.equal(c.setInteractions(m, "planner", "impl", []).edges.length, 1);
  assert.deepEqual(c.setInteractions(m, "check", "impl", ["report"]).edges.at(-1).interactions, ["report"]);
});

test("rememberAnchors keeps the anchors of old arrows; pruneLayout removes those of a removed arrow", () => {
  const model1 = model();
  const layout = { nodes: {}, arrows: { "planner->impl:start": { fromAnchor: "top", toAnchor: "top" } } };
  const pair = { fromAnchor: "left", toAnchor: "bottom" };
  const next = c.rememberAnchors(layout, "planner", "impl", ["start", "feedback"], pair);
  assert.deepEqual(next.arrows["planner->impl:start"], { fromAnchor: "top", toAnchor: "top" });
  assert.deepEqual(next.arrows["planner->impl:feedback"], pair);
  const pruned = c.pruneLayout(next, c.removeArrow(model1, "planner", "impl", "start"));
  assert.deepEqual(Object.keys(pruned.arrows), ["planner->impl:feedback"], "start is gone, feedback stays");
});

test("arrowBow and labelPosition: arrows at one anchor part in the middle, labels are outside the node boxes", () => {
  const boxes = [box(0, 0), box(400, 0)];
  const stored = { fromAnchor: "right", toAnchor: "left" };
  const names = ["accept", "feedback", "start"];
  const arrows = names.map((n) => ({ key: "a->b:" + n, from: "a", to: "b", interaction: n }));
  const layout = { nodes: { a: boxes[0], b: boxes[1] }, arrows: Object.fromEntries(arrows.map((a) => [a.key, stored])) };
  const routes = c.anchorOffsets(arrows, layout);
  const placed = [];
  const middles = [];
  for (const a of arrows) {
    const p1 = c.offsetPoint(boxes[0], "right", routes[a.key].fromOffset), p2 = c.offsetPoint(boxes[1], "left", routes[a.key].toOffset);
    const bow = c.arrowBow(routes[a.key], p1, p2);
    middles.push(c.arrowCurve(p1, "right", p2, "left", 0.5, bow).labelY);
    // t0 = 0.02 would put the label inside the first node: it must move along the path
    const width = a.interaction.length * 7 + 10;
    const spot = c.labelPosition(p1, "right", p2, "left", bow, 0.02, boxes, width, placed);
    placed.push({ x: spot.x, y: spot.y, width });
    for (const b of boxes) {
      const apart = spot.x + width / 2 < b.x || spot.x - width / 2 > b.x + b.width || spot.y + 8 < b.y || spot.y - 8 > b.y + b.height;
      assert.ok(apart, a.key + " label " + JSON.stringify(spot));
    }
  }
  assert.ok(middles.every((y, i) => !i || y - middles[i - 1] >= 20), "the middles are far apart: " + middles);
  for (const [i, p] of placed.entries()) {
    for (const o of placed.slice(i + 1)) assert.ok(Math.abs(p.x - o.x) >= (p.width + o.width) / 2 || Math.abs(p.y - o.y) >= 16, "labels apart");
  }
});

test("anchorOffsets: 12 arrows on one anchor stay on the node side", () => {
  const tall = { x: 0, y: 0, width: 190, height: 71 };
  const arrows = Array.from({ length: 12 }, (_, i) => ({ key: "p->n" + i + ":start", from: "p", to: "n" + i, interaction: "start" }));
  const nodes = { p: tall, ...Object.fromEntries(arrows.map((a, i) => [a.to, box(400, i * 100)])) };
  const stored = { fromAnchor: "right", toAnchor: "left" };
  const routes = c.anchorOffsets(arrows, { nodes, arrows: Object.fromEntries(arrows.map((a) => [a.key, stored])) });
  const offsets = arrows.map((a) => routes[a.key].fromOffset);
  assert.ok(offsets.every((o) => Math.abs(o) <= 71 / 2 - 6 + 1e-9), "within 29.5 px of the center: " + offsets);
  assert.ok(Math.abs(offsets[1] - offsets[0]) < 14, "the step is smaller than 14 px");
  assert.equal(c.anchorOffsets(arrows.slice(0, 2), { nodes, arrows: {} })[arrows[1].key].fromOffset > 0, true);
});

test("arrowCurve with an area: the control points are inside the canvas", () => {
  const area = { width: 600, height: 400 };
  const numbers = (d) => d.match(/-?[\d.]+/g).map(Number);
  const cases = [
    [{ x: 590, y: 34 }, "right", { x: 50, y: 300 }, "left"], // a node below and to the left
    [{ x: 100, y: 0 }, "top", { x: 400, y: 0 }, "top"], // a node at the top edge
  ];
  for (const [p1, a1, p2, a2] of cases) {
    const n = numbers(c.arrowCurve(p1, a1, p2, a2, 0.5, 60, area).d);
    for (const [x, y] of [[n[2], n[3]], [n[4], n[5]]]) {
      assert.ok(x >= 8 && x <= 592 && y >= 8 && y <= 392, "control point " + x + "," + y);
    }
  }
});

test("labelPosition: the label stays inside the right and bottom edges", () => {
  const area = { width: 300, height: 100 };
  const spot = c.labelPosition({ x: 0, y: 50 }, "right", { x: 400, y: 120 }, "left", 0, 0.9, [], 52, [], area);
  assert.ok(spot.x + 26 <= 300 && spot.y + 8 <= 100, JSON.stringify(spot));
});

const slotModel = () => ({
  name: "p", start: "planner",
  nodes: [{ id: "planner", type: "planner" }, { id: "repo-checks", type: "repo-fragment", checks: ["impl"] }, { id: "impl", type: "implementor" }],
  edges: [{ from: "planner", to: "impl", interactions: ["start"] }],
});

test("addInteractions with a port makes a port edge; a plain edge to the same node stays apart", () => {
  const next = c.addInteractions(slotModel(), "repo-checks", "planner", ["report"], "pass");
  assert.deepEqual(next.edges[1], { from: "repo-checks", port: "pass", to: "planner", interactions: ["report"] });
  const both = c.addInteractions(next, "repo-checks", "planner", ["report"]);
  assert.equal(both.edges.length, 3, "the plain edge is a second edge");
  assert.equal("port" in both.edges[2], false, "a plain edge has no port key");
  assert.deepEqual(c.arrowsOf(next).map((a) => a.key), ["planner->impl:start", "repo-checks.pass->planner:report"]);
});

test("setArrowPort moves one interaction to another port, or to none", () => {
  const withPort = c.addInteractions(slotModel(), "repo-checks", "planner", ["report", "accept"], "pass");
  const fail = c.setArrowPort(withPort, "repo-checks", "planner", "report", "pass", "fail");
  assert.deepEqual(fail.edges.slice(1), [{ from: "repo-checks", port: "pass", to: "planner", interactions: ["accept"] },
    { from: "repo-checks", port: "fail", to: "planner", interactions: ["report"] }]);
  assert.equal(c.setArrowPort(withPort, "repo-checks", "planner", "report", "pass", "pass"), withPort);
});

test("setArrowPort to none removes the port key; the last interaction removes the old edge", () => {
  const withPort = c.addInteractions(slotModel(), "repo-checks", "planner", ["report"], "fail");
  const plain = c.setArrowPort(withPort, "repo-checks", "planner", "report", "fail", undefined);
  assert.deepEqual(plain.edges[1], { from: "repo-checks", to: "planner", interactions: ["report"] });
  assert.equal(plain.edges.length, 2);
  assert.equal(withPort.edges[1].port, "fail", "the input stays");
});

test("removeArrow and setInteractions only touch the edge with the same port", () => {
  let model = c.addInteractions(slotModel(), "repo-checks", "planner", ["report"], "pass");
  model = c.addInteractions(model, "repo-checks", "planner", ["report"], "fail");
  assert.deepEqual(c.removeArrow(model, "repo-checks", "planner", "report", "pass").edges.map((e) => e.port), [undefined, "fail"]);
  assert.deepEqual(c.setInteractions(model, "repo-checks", "planner", [], "fail").edges.map((e) => e.port), [undefined, "pass"]);
});

test("isSlot: a node whose type has runner fragment", () => {
  const palette = { nodeTypes: [{ name: "repo-fragment", runner: "fragment" }, { name: "planner", runner: "agent" }] };
  assert.equal(c.isSlot(palette, { id: "x", type: "repo-fragment" }), true);
  assert.equal(c.isSlot(palette, { id: "x", type: "planner" }), false);
  assert.equal(c.isSlot(null, { id: "x", type: "repo-fragment" }), false);
});

test("anchorOffsets: a port arrow leaves the right side at its handle; pass is above fail", () => {
  const boxes = { a: { x: 0, y: 0, width: 190, height: 68 }, b: { x: 400, y: 0, width: 190, height: 68 } };
  const arrows = [{ key: "a.pass->b:report", from: "a", port: "pass", to: "b", interaction: "report" },
    { key: "a.fail->b:report", from: "a", port: "fail", to: "b", interaction: "report" }];
  const routes = c.anchorOffsets(arrows, { nodes: boxes, arrows: {} });
  assert.equal(routes["a.pass->b:report"].fromAnchor, "right");
  assert.ok(routes["a.pass->b:report"].fromOffset < 0 && routes["a.fail->b:report"].fromOffset > 0);
  assert.equal(routes["a.pass->b:report"].toAnchor, "left");
});
