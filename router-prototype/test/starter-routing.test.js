"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { starterOf, FRAGMENT_FIELDS, inheritFragmentFields } = require("../starter-routing");

const lineOf = (...workers) => ({ workers: new Map(workers.map((w) => [w.id, w])) });

test("a worker without startedBy has the line planner as starter", () => {
  assert.deepEqual(starterOf(lineOf(), { id: "w" }), { kind: "line" });
});

test("a worker started by a fragment run has the run as starter", () => {
  const run = { id: "r", runner: "fragment" };
  assert.deepEqual(starterOf(lineOf(run), { id: "w", startedBy: "r" }), { kind: "run", run });
});

test("a worker started by another instance has that instance as starter", () => {
  const planner = { id: "p", runner: "planner" };
  assert.deepEqual(starterOf(lineOf(planner), { id: "w", startedBy: "p" }), { kind: "instance", instance: planner });
});

test("a startedBy that names no worker gives the line planner and the orphan flag", () => {
  assert.deepEqual(starterOf(lineOf(), { id: "w", startedBy: "gone" }), { kind: "line", orphan: true });
});

test("inheritFragmentFields copies the four fields and never fragmentNode", () => {
  assert.deepEqual(FRAGMENT_FIELDS, ["fragmentRun", "fragmentScope", "fragmentEntry", "startedBy"]);
  const from = { fragmentRun: "r", fragmentScope: "s", fragmentEntry: "e", startedBy: "r", fragmentNode: "n1", other: 1 };
  const to = { fragmentNode: "n2" };
  assert.equal(inheritFragmentFields(from, to), to);
  assert.deepEqual(to, { fragmentRun: "r", fragmentScope: "s", fragmentEntry: "e", startedBy: "r", fragmentNode: "n2" });
});

test("inheritFragmentFields skips fields that the source lacks", () => {
  const to = { startedBy: "keep" };
  inheritFragmentFields({ fragmentRun: "r" }, to);
  assert.deepEqual(to, { startedBy: "keep", fragmentRun: "r" });
});
