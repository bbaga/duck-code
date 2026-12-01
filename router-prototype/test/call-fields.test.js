"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { requiredFields, checkCall, checkLineValues } = require("../call-fields");

const task = { description: "The task.", type: "text" };
const criteria = { description: "Criteria.", type: "text" };
const ticket = { description: "Ticket.", type: "string", pattern: "^[A-Z]+-[0-9]+$", optional: true };

function resolved(extra = {}) {
  return {
    name: "p", start: "planner", defaults: {},
    nodes: {
      planner: { type: "planner", fields: {}, checks: [] },
      A: { type: "implementor", fields: {}, checks: [] },
      B: { type: "validator", fields: {}, checks: ["A"] },
    },
    edges: [],
    types: {
      planner: { name: "planner", workspace: "coordinator", fields: {}, body: "" },
      implementor: {
        name: "implementor", workspace: "own-worktree", fields: { task, trackerTicket: ticket },
        body: "Repo {{repo.name}}.\n{{#if trackerTicket}}Ticket {{trackerTicket}}{{/if}}\n{{task}}",
      },
      validator: {
        name: "validator", workspace: "source", fields: { criteria },
        body: "Source {{source.report}}\n{{criteria}}",
      },
    },
    interactions: {
      start: { name: "start", effect: "create", trigger: "request", target: "new", fields: {}, body: "" },
      feedback: {
        name: "feedback", effect: "deliver", trigger: "request", target: "chosen",
        fields: { instructions: { description: "Follow-up.", type: "text" } }, body: "{{instructions}}",
      },
      ...(extra.interactions || {}),
    },
  };
}

test("start on an implementor needs task and repo", () => {
  const f = requiredFields(resolved(), "start", "A");
  assert.deepEqual(Object.keys(f).sort(), ["base", "name", "repo", "task", "trackerTicket"]);
  assert.equal(f.task.requiredBy, "node type implementor");
  assert.equal(f.repo.decl.type, "repo");
  assert.equal(f.base.decl.optional, true);
  assert.equal(f.name.decl.optional, true);
});

test("start on a validator needs criteria and source", () => {
  const f = requiredFields(resolved(), "start", "B");
  assert.deepEqual(Object.keys(f).sort(), ["criteria", "name", "source"]);
  assert.equal(f.source.decl.type, "instance");
  assert.equal(f.source.decl.node, "A");
  assert.equal(f.source.requiredBy, "workspace: source");
});

test("feedback needs instance and instructions", () => {
  const f = requiredFields(resolved(), "feedback", "A");
  assert.deepEqual(Object.keys(f).sort(), ["instance", "instructions"]);
  assert.equal(f.instructions.requiredBy, "interaction feedback");
  assert.equal(f.instance.decl.type, "instance");
});

test("a node prompt with {{riskLevel}} adds riskLevel", () => {
  const r = resolved();
  r.nodes.B.prompt = "Risk: {{riskLevel}}";
  r.nodes.B.fields = { riskLevel: { description: "Risk.", type: "enum", values: ["low", "high"] } };
  const f = requiredFields(r, "start", "B");
  assert.equal(f.riskLevel.requiredBy, "pipeline node B");
  const res = checkCall(r, "start", "B", { criteria: "1. x", source: "i1", riskLevel: "mid" });
  assert.equal(res.invalid[0].field, "riskLevel");
});

test("defaults prompt fields are required", () => {
  const r = resolved();
  r.defaults = { prompt: "Product {{product}}" };
  r.nodes.A.fields = { product: { description: "Product.", type: "string" } };
  assert.equal(requiredFields(r, "start", "A").product.requiredBy, "pipeline defaults");
});

test("two different declarations of one field throw", () => {
  const r = resolved();
  r.nodes.A.prompt = "{{task}}";
  r.nodes.A.fields = { task: { description: "Other.", type: "string" } };
  assert.throws(() => requiredFields(r, "start", "A"), /task/);
  const r2 = resolved({ interactions: {
    start: {
      name: "start", effect: "create", trigger: "request", target: "new",
      fields: { task: { description: "Different.", type: "text" } }, body: "{{task}}",
    },
  } });
  assert.throws(() => requiredFields(r2, "start", "A"), /different ways/);
});

test("equal declarations from two sources are merged", () => {
  const r = resolved({ interactions: {
    start: { name: "start", effect: "create", trigger: "request", target: "new", fields: { task }, body: "{{task}}" },
  } });
  assert.equal(requiredFields(r, "start", "A").task.requiredBy, "interaction start");
});

test("an undeclared caller placeholder throws", () => {
  const r = resolved();
  r.nodes.A.prompt = "{{mystery}}";
  assert.throws(() => requiredFields(r, "start", "A"), /mystery/);
});

test("checkCall: extra key and router variable are unexpected", () => {
  const res = checkCall(resolved(), "feedback", "A", { instance: "i1", instructions: "go", extra: "x", report: "r" });
  assert.equal(res.ok, false);
  assert.deepEqual(res.unexpected.sort(), ["extra", "report"]);
  assert.deepEqual(res.missing, []);
});

test("checkCall: ok, missing, expected text", () => {
  const good = checkCall(resolved(), "start", "A", { task: "do", repo: "r" });
  assert.equal(good.ok, true);
  assert.equal(good.expected.task, "text, required");
  assert.equal(good.expected.trackerTicket, "string ^[A-Z]+-[0-9]+$, optional");
  const bad = checkCall(resolved(), "start", "B", {});
  assert.deepEqual(bad.missing.map((m) => m.field).sort(), ["criteria", "source"]);
  assert.equal(bad.expected.source, "instance of A, required");
});

test("unknown interaction or node throws", () => {
  assert.throws(() => requiredFields(resolved(), "nope", "A"), /unknown interaction/);
  assert.throws(() => requiredFields(resolved(), "start", "Z"), /unknown node/);
});

test("a declared field that the body does not use is still required (accept needs a reason)", () => {
  const r = resolved({ interactions: { accept: {
    name: "accept", effect: "accept", trigger: "request", target: "chosen", body: "",
    fields: { instance: { description: "The instance.", type: "instance" }, reason: { description: "Why.", type: "string" } },
  } } });
  const need = requiredFields(r, "accept", "A");
  assert.deepEqual(Object.keys(need).sort(), ["instance", "reason"]);
  assert.equal(need.instance.decl.node, "A", "the effect declaration of 'instance' wins");
  const bad = checkCall(r, "accept", "A", { instance: "i1" });
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.missing.map((m) => m.field), ["reason"]);
  assert.equal(checkCall(r, "accept", "A", { instance: "i1", reason: "reviewed" }).ok, true);
});

// checkLineValues: line state through accessors.
const SHA = "a".repeat(40);
function lineState(extra = {}) {
  return {
    instance: (id) => ({
      done: { node: "A", status: "completed", repo: "api" },
      busy: { node: "A", status: "running", repo: "api" },
      other: { node: "planner", status: "completed", repo: "api" },
    })[id],
    hasRepo: (name) => name === "api",
    commitExists: (repo, sha) => repo === "api" && sha === SHA,
    ...extra,
  };
}
const need = (field, decl) => ({ [field]: { decl: { description: "d", ...decl }, requiredBy: "t" } });

test("checkLineValues: instance must exist, not run, and belong to the node", () => {
  const req = need("source", { type: "instance", node: "A" });
  assert.deepEqual(checkLineValues(lineState(), req, { source: "done" }), []);
  assert.match(checkLineValues(lineState(), req, { source: "ghost" })[0].reason, /no such instance/);
  assert.match(checkLineValues(lineState(), req, { source: "busy" })[0].reason, /running/);
  const wrong = checkLineValues(lineState(), req, { source: "other" });
  assert.equal(wrong[0].field, "source");
  assert.match(wrong[0].reason, /belongs to node 'planner'/);
  const many = need("source", { type: "instance", node: ["A", "planner"] });
  assert.deepEqual(checkLineValues(lineState(), many, { source: "other" }), []);
  const any = need("instance", { type: "instance" });
  assert.deepEqual(checkLineValues(lineState(), any, { instance: "other" }), []);
});

test("checkLineValues: repo must be registered", () => {
  const req = need("repo", { type: "repo" });
  assert.deepEqual(checkLineValues(lineState(), req, { repo: "api" }), []);
  assert.match(checkLineValues(lineState(), req, { repo: "web" })[0].reason, /not a registered repo/);
});

test("checkLineValues: commit is 40 lowercase hex and exists in the repo of the call", () => {
  const req = { ...need("repo", { type: "repo" }), ...need("rev", { type: "commit" }) };
  assert.deepEqual(checkLineValues(lineState(), req, { repo: "api", rev: SHA }), []);
  assert.match(checkLineValues(lineState(), req, { repo: "api", rev: "abc" })[0].reason, /40 lowercase hex/);
  assert.match(checkLineValues(lineState(), req, { repo: "api", rev: SHA.toUpperCase() })[0].reason, /40 lowercase hex/);
  assert.match(checkLineValues(lineState(), req, { repo: "api", rev: "b".repeat(40) })[0].reason, /not found in repo 'api'/);
  // the repo of the call can come from a named instance
  const viaInstance = { ...need("source", { type: "instance" }), ...need("rev", { type: "commit" }) };
  assert.deepEqual(checkLineValues(lineState(), viaInstance, { source: "done", rev: SHA }), []);
  assert.match(checkLineValues(lineState(), need("rev", { type: "commit" }), { rev: SHA })[0].reason, /repo of the call is unknown/);
});

test("checkLineValues: blank, optional and other fields are left alone", () => {
  const req = { ...need("repo", { type: "repo", optional: true }), ...need("task", { type: "text" }) };
  assert.deepEqual(checkLineValues(lineState(), req, { task: "x" }), []);
  assert.deepEqual(checkLineValues(lineState(), req, { repo: "", task: "x" }), []);
});

test("start of a script node requires only source; name is optional", () => {
  const r = resolved();
  r.types["script-check"] = { name: "script-check", workspace: "source", runner: "script", fields: {}, body: "This node runs the scripts of its pipeline node. No agent runs." };
  r.nodes.ci = { type: "script-check", fields: {}, checks: ["A"] };
  const req = requiredFields(r, "start", "ci");
  assert.ok("source" in req);
  assert.equal(req.name.decl.optional, true);
  assert.ok(!("criteria" in req));
  assert.equal(checkCall(r, "start", "ci", { source: "i1" }).ok, true);
});

// ---- type instances ----

function manyLine() {
  const known = { a: "A", b: "A", c: "A", p: "planner" };
  return lineState({ instance: (id) => (known[id] ? { id, node: known[id], status: "completed", repo: "api" } : undefined) });
}

test("checkLineValues: instances accepts a good list", () => {
  const req = need("members", { type: "instances", node: "A" });
  assert.deepEqual(checkLineValues(manyLine(), req, { members: "a, b ,c" }), []);
});

test("checkLineValues: instances rejects an unknown entry", () => {
  const req = need("members", { type: "instances" });
  assert.match(checkLineValues(manyLine(), req, { members: "a,ghost" })[0].reason, /'ghost': no such instance/);
});

test("checkLineValues: instances rejects a duplicate entry", () => {
  const req = need("members", { type: "instances" });
  assert.match(checkLineValues(manyLine(), req, { members: "a,b,a" })[0].reason, /'a': listed twice/);
});

test("checkLineValues: instances rejects an entry of the wrong node", () => {
  const req = need("members", { type: "instances", node: "A" });
  const problems = checkLineValues(manyLine(), req, { members: "a,p" });
  assert.equal(problems.length, 1);
  assert.match(problems[0].reason, /'p'.*belongs to node 'planner': expected A/);
});

test("checkLineValues: instances rejects more than 50 entries and an empty entry", () => {
  const req = need("members", { type: "instances" });
  const fifty1 = Array.from({ length: 51 }, (_, i) => `n${i}`).join(",");
  assert.match(checkLineValues(manyLine(), req, { members: fifty1 })[0].reason, /1 to 50 instances/);
  assert.match(checkLineValues(manyLine(), req, { members: "a,,b" })[0].reason, /1 to 50 instances/);
});

// Chain fields (choreographed pipelines).
const { chainFieldNames } = require("../call-fields");
const { CHAIN, STAGE, resolve: resolveChain } = require("./choreo-fixtures");

test("the start of impl in a chain also requires the fields of the checkers", () => {
  const fields = requiredFields(resolveChain(CHAIN), "start", "impl");
  assert.ok(["task", "repo", "criteria"].every((f) => f in fields));
  assert.equal(fields.criteria.requiredBy, "handoff to node val");
  assert.ok(!("source" in fields));
});

test("the start of batch requires members and the fields of integration", () => {
  const fields = requiredFields(resolveChain(CHAIN), "start", "batch");
  assert.ok("members" in fields && "instructions" in fields);
  assert.equal(fields.instructions.requiredBy, "handoff to node integration");
});

test("the arrive edge stops the chain fields, and a stage adds all its members", () => {
  assert.deepEqual(chainFieldNames(resolveChain(CHAIN), "impl"), ["criteria"]);
  assert.deepEqual(chainFieldNames(resolveChain(CHAIN), "batch"), ["instructions"]);
  assert.deepEqual(chainFieldNames(resolveChain(CHAIN), "val"), []);
  assert.ok(chainFieldNames(resolveChain(STAGE), "impl").includes("criteria"));
});

test("a pipeline without complete-create edges has no chain fields", () => {
  const r = resolved({ edges: [{ from: "planner", to: "A", interactions: ["start"] }] });
  assert.deepEqual(chainFieldNames(r, "A"), []);
  assert.throws(() => chainFieldNames(r, "ghost"), /unknown node/);
});

// A line node A and a fragment node F. The line defaults prompt needs lineVar; the fragment one needs fragVar.
function withFragment(groupExtra = { defaultsPrompt: "Frag {{fragVar}}" }) {
  const r = resolved();
  const decl = (description) => ({ description, type: "string" });
  r.defaults = { prompt: "Line {{lineVar}}" };
  r.nodes.A.fields = { lineVar: decl("Line."), fragVar: decl("Fragment.") };
  r.nodes.F = {
    type: "implementor", checks: [], fields: { lineVar: decl("Line."), fragVar: decl("Fragment.") },
    fragment: { scope: "s1", slot: "slot", repo: "app", name: "web", node: "F", depth: 1, entry: true },
  };
  r.fragmentGroups = [{ scope: "s1", ...groupExtra }];
  return r;
}

test("a fragment node requires the fields of the defaults prompt of its fragment", () => {
  const r = withFragment();
  const f = requiredFields(r, "start", "F");
  assert.equal(f.fragVar.requiredBy, "fragment defaults");
  assert.equal("lineVar" in f, false);
});

test("a line node requires the fields of the line defaults prompt, not the fragment one", () => {
  const f = requiredFields(withFragment(), "start", "A");
  assert.equal(f.lineVar.requiredBy, "pipeline defaults");
  assert.equal("fragVar" in f, false);
});

test("a fragment node of a fragment without defaults requires neither field", () => {
  const f = requiredFields(withFragment({}), "start", "F");
  assert.equal("lineVar" in f, false);
  assert.equal("fragVar" in f, false);
});

test("chainFieldNames for a fragment node uses the defaults of its fragment", () => {
  const r = withFragment();
  r.interactions.handoff = { name: "handoff", effect: "create", trigger: "complete", target: "new", fields: {}, body: "" };
  r.edges = [{ from: "planner", to: "F", interactions: ["handoff"] }, { from: "planner", to: "A", interactions: ["handoff"] }];
  const names = chainFieldNames(r, "planner");
  assert.ok(names.includes("fragVar") && names.includes("lineVar"));
  r.edges = [r.edges[0]];
  const fragOnly = chainFieldNames(r, "planner");
  assert.ok(fragOnly.includes("fragVar"));
  assert.equal(fragOnly.includes("lineVar"), false);
});
