"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { loadNodeType, resolveTypes } = require("../node-types");
const { loadInteraction } = require("../interactions");
const {
  FRAGMENT_FILE_RE, fragmentScope, parseFragment, listFragmentFiles, detectRepoFragments,
  applicableFragments, fragmentSummary,
} = require("../repo-fragments");

const ROOT = path.join(__dirname, "..");
const read = (p) => fs.readFileSync(p, "utf8");
const loadedTypes = {};
for (const name of fs.readdirSync(path.join(ROOT, "node-types"))) {
  loadedTypes[name] = loadNodeType(path.join(ROOT, "node-types", name), read);
}
const interactions = {};
for (const name of fs.readdirSync(path.join(ROOT, "interactions"))) {
  interactions[name] = loadInteraction(path.join(ROOT, "interactions", name), read, { builtIn: true });
}
const catalog = { types: resolveTypes(loadedTypes), interactions };

const noFile = () => { throw new Error("no such file"); };
const FILE = "apps/web/.duck/pipeline.yaml";
const parse = (text, file = FILE, readFile = noFile) => parseFragment(text, file, catalog, readFile);
const ruleList = (text, file, readFile) => parse(text, file, readFile).errors.map((e) => e.rule);

const EXAMPLE_1 = `
name: web-api
description: Docs update and checks for the web app.
defaults: { prompt: { append: "Work only inside apps/web/." } }
entry: [docs, lint]
nodes:
  docs:
    type: backend-implementor
    harness: claude
    model: sonnet
    inputs:
      task: |
        1. Read the change set of the work you build on.
        2. Update apps/web/docs/api.md for each changed HTTP route.
        3. Commit the change.
  docs-check:
    type: backend-validator
    checks: [docs]
    maxRounds: 2
    inputs:
      criteria: |
        1. Check that apps/web/docs/api.md lists every route in apps/web/src/routes.
  lint:
    type: script-check
    checks: [parent]
    required: true
    scripts:
      - { name: eslint, run: npx eslint ., cwd: . }
edges:
  - docs -> docs-check: handoff
  - docs-check -> docs: rework
  - docs-check -> parent: report
  - docs -> parent: report
  - lint -> parent: report
`.replace('defaults: { prompt: { append: "Work only inside apps/web/." } }', 'defaults: { prompt: "Work only inside apps/web/." }');

const EXAMPLE_2 = `
name: web-coordinated
entry: [lead]
nodes:
  lead:  { type: planner, model: opus, inputs: { task: "Plan the docs work for the change set. Conclude with PASS when the docs are complete." } }
  impl:  { type: frontend-implementor }
  val:   { type: frontend-validator, checks: [impl] }
edges:
  - lead -> impl: start, feedback, accept
  - impl -> lead: report
  - lead -> val: start
  - val -> lead: report
  - lead -> parent: conclude
`;

// Replace one piece of EXAMPLE_1 or EXAMPLE_2 and parse the result.
const variant = (base, from, to) => {
  assert.ok(base.includes(from), `the text has '${from}'`);
  return base.replace(from, to);
};

test("example 1 and example 2 pass", () => {
  assert.deepEqual(parse(EXAMPLE_1).errors, []);
  assert.deepEqual(parse(EXAMPLE_2).errors, []);
  const { fragment } = parse(EXAMPLE_1);
  assert.equal(fragment.scope, "apps/web/");
  assert.equal(fragment.nodes.lint.scripts[0].cwd, "apps/web");
  assert.deepEqual(fragment.entry, ["docs", "lint"]);
  assert.equal(fragment.nodes.docs.inputs.task.startsWith("1. Read"), true);
});

test("the root fragment keeps '.' as the cwd of a script", () => {
  const { fragment, errors } = parse(EXAMPLE_1, ".duck/pipeline.yaml");
  assert.deepEqual(errors, []);
  assert.equal(fragment.scope, "");
  assert.equal(fragment.nodes.lint.scripts[0].cwd, ".");
});

test("F1: bad YAML, no mapping, unknown key, too large", () => {
  assert.deepEqual(ruleList("a: [unclosed"), ["F1"]);
  assert.deepEqual(ruleList("- a\n- b"), ["F1"]);
  assert.deepEqual(ruleList(variant(EXAMPLE_2, "entry:", "start: lead\nentry:")), ["F1"]);
  assert.deepEqual(ruleList(`${EXAMPLE_2}\n# ${"x".repeat(70000)}\n`), ["F1"]);
});

test("F2: the name has a bad form", () => {
  assert.deepEqual(ruleList(variant(EXAMPLE_2, "name: web-coordinated", "name: Web_Bad")), ["F2"]);
  assert.deepEqual(ruleList(variant(EXAMPLE_2, "name: web-coordinated\n", "")), ["F2"]);
});

test("F3: node count and node ids", () => {
  assert.deepEqual(ruleList("name: a\nentry: [x]\nnodes: {}\n"), ["F3"]);
  assert.deepEqual(ruleList(variant(EXAMPLE_2, "  impl:", "  parent: { type: implementor }\n  impl:")), ["F3"]);
  assert.deepEqual(ruleList(variant(EXAMPLE_2, "  impl:", "  parent-source: { type: implementor }\n  impl:")), ["F3"]);
  assert.deepEqual(ruleList(variant(EXAMPLE_2, "  impl:", `  ${"n".repeat(21)}: { type: implementor }\n  impl:`)), ["F3"]);
});

test("F4: unknown node key, '..' in a prompt file, a prompt file that cannot be read", () => {
  const withNode = (extra) => variant(EXAMPLE_2, "  impl:  { type: frontend-implementor }", `  impl:  { type: frontend-implementor, ${extra} }`);
  const unknown = parse(withNode("colour: red"));
  assert.deepEqual(unknown.errors.map((e) => e.rule), ["F4"]);
  assert.match(unknown.errors[0].message, /unknown key 'colour'/);
  assert.deepEqual(ruleList(withNode("prompt: { file: ../x.md }")), ["F4"]);
  assert.deepEqual(ruleList(withNode("prompt: { file: /etc/x.md }")), ["F4"]);
  assert.deepEqual(ruleList(withNode("prompt: { file: x.md }")), ["F4"]);
});

test("F4: a prompt file is read from the .duck folder of the scope", () => {
  const asked = [];
  const reader = (p) => { asked.push(p); return "Extra rule."; };
  const text = variant(EXAMPLE_2, "  impl:  { type: frontend-implementor }", "  impl:  { type: frontend-implementor, prompt: { file: impl.md } }");
  const { fragment, errors } = parse(text, FILE, reader);
  assert.deepEqual(errors, []);
  assert.deepEqual(asked, ["apps/web/.duck/impl.md"]);
  assert.equal(fragment.nodes.impl.prompt, "Extra rule.");
});

test("F5: bad inputs", () => {
  const input = (field) => variant(EXAMPLE_2, 'inputs: { task: "Plan', `inputs: { ${field}, task: "Plan`);
  assert.deepEqual(ruleList(variant(EXAMPLE_2, /inputs: \{.*\} \}/.exec(EXAMPLE_2)[0], "}")), ["F5"]); // missing task
  assert.deepEqual(ruleList(input("repo: x")), ["F5"]);
  assert.deepEqual(ruleList(input("nothing: x")), ["F5"]);
  assert.deepEqual(ruleList(input(`task2: "${"x".repeat(8001)}"`)), ["F5", "F5"]); // unknown field and too long
  assert.deepEqual(ruleList(input("trackerTicket: 5")), ["F5"]);
});

test("F6: entry list", () => {
  assert.deepEqual(ruleList(variant(EXAMPLE_2, "entry: [lead]", "entry: []")), ["F6"]);
  assert.ok(ruleList(variant(EXAMPLE_2, "entry: [lead]", "entry: [ghost]")).includes("F6"));
  const impl = variant(EXAMPLE_2, "impl:  { type: frontend-implementor }", 'impl:  { type: frontend-implementor, inputs: { task: "Do it." } }');
  assert.deepEqual(ruleList(variant(impl, "entry: [lead]", "entry: [lead, impl]")), ["F6"]);
  const wait = variant(EXAMPLE_1, "entry: [docs, lint]", "entry: [docs, lint, gate]")
    .replace("  lint:", "  gate: { type: wait }\n  lint:");
  assert.ok(ruleList(wait).includes("F6"));
});

test("F7: parent as a source, a bad edge to parent, conclude on another edge", () => {
  assert.deepEqual(ruleList(variant(EXAMPLE_2, "  - lead -> parent: conclude", "  - lead -> parent: conclude\n  - parent -> impl: start")), ["F7"]);
  assert.deepEqual(ruleList(variant(EXAMPLE_1, "  - lint -> parent: report", "  - lint -> parent: report\n  - docs -> parent: start")), ["F7"]);
  assert.deepEqual(ruleList(variant(EXAMPLE_2, "  - impl -> lead: report", "  - impl -> lead: report\n  - impl -> parent: conclude")), ["F7"]);
  assert.deepEqual(ruleList(variant(EXAMPLE_2, "  - lead -> parent: conclude", "  - lead -> parent: conclude\n  - lead -> impl: conclude")), ["F7"]);
  assert.deepEqual(ruleList(variant(EXAMPLE_2, "lead -> impl: start", "lead -> impl start")), ["F7"]);
});

test("F8: the planner needs exactly one conclude edge", () => {
  assert.deepEqual(ruleList(variant(EXAMPLE_2, "  - lead -> parent: conclude\n", "")), ["F8"]);
});

test("F9: a script cwd with '..' or an absolute path; cwd values get the scope", () => {
  assert.deepEqual(ruleList(variant(EXAMPLE_1, "cwd: .", "cwd: ../other")), ["F9"]);
  assert.deepEqual(ruleList(variant(EXAMPLE_1, "cwd: .", "cwd: /tmp")), ["F9"]);
  const { fragment } = parse(variant(EXAMPLE_1, "cwd: .", "cwd: ./src/"));
  assert.equal(fragment.nodes.lint.scripts[0].cwd, "apps/web/src");
});

test("R21: a normal pipeline cannot use the type, the id or the edges of parent", () => {
  const { checkPipeline } = require("../pipeline-rules");
  const pipeline = {
    name: "p", start: "lead", nodes: { lead: { type: "planner" }, parent: { type: "fragment-parent" } },
    edges: [{ from: "lead", to: "parent", interactions: ["start"] }],
  };
  const errors = checkPipeline(pipeline, catalog.types, catalog.interactions).filter((e) => e.rule === "R21");
  assert.equal(errors.length, 3);
});

test("rule errors of a fragment carry the file", () => {
  // R2: a node that no edge starts.
  const r2 = parse(variant(EXAMPLE_2, "  impl:  {", "  lone:  { type: implementor }\n  impl:  {"));
  assert.ok(r2.errors.some((e) => e.rule === "R2" && e.message.includes("'lone'")));
  // R4: the result of a node gets lost.
  const r4 = parse(variant(EXAMPLE_2, "  - impl -> lead: report\n", ""));
  assert.ok(r4.errors.some((e) => e.rule === "R4"));
  // R14: a handoff to a checker that does not check the sender.
  const r14 = parse(variant(EXAMPLE_1, "  - docs -> docs-check: handoff", "  - docs -> docs-check: handoff\n  - lint -> docs-check: handoff"));
  assert.ok(r14.errors.some((e) => e.rule === "R14"));
  // R15: a rework edge to a node that the sender does not check.
  const r15 = parse(variant(EXAMPLE_1, "  - lint -> parent: report", "  - lint -> parent: report\n  - docs -> lint: rework"));
  assert.ok(r15.errors.some((e) => e.rule === "R15"));
  for (const r of [r2, r4, r14, r15]) {
    assert.ok(r.errors.length > 0);
    for (const e of r.errors) assert.equal(e.file, FILE);
  }
});

test("a fragment with two planners fails with R17", () => {
  const text = variant(EXAMPLE_2, "  impl:  {", "  lead2: { type: planner }\n  impl:  {");
  assert.ok(ruleList(text).includes("R17"));
});

test("a message about parent-source names parent", () => {
  const text = variant(EXAMPLE_1, "  - lint -> parent: report", "");
  const { errors } = parse(text);
  assert.ok(errors.length > 0);
  for (const e of errors) assert.equal(e.message.includes("parent-source"), false);
});

test("fragmentScope", () => {
  assert.equal(fragmentScope(".duck/pipeline.yaml"), "");
  assert.equal(fragmentScope("apps/web/.duck/pipeline.yaml"), "apps/web/");
  assert.ok(FRAGMENT_FILE_RE.test("a/b/.duck/pipeline.yaml"));
  assert.equal(FRAGMENT_FILE_RE.test("a/x.duck/pipeline.yaml"), false);
});

test("applicableFragments: nested scopes, no match, empty list", () => {
  const snapshot = { fragments: [{ name: "root", scope: "" }, { name: "web", scope: "apps/web/" }, { name: "api", scope: "apps/api/" }] };
  const names = (files) => applicableFragments(snapshot, files).map((f) => f.name);
  assert.deepEqual(names([{ path: "apps/web/src/a.js" }]), ["root", "web"]);
  assert.deepEqual(names([{ path: "apps/web/a.js" }, { path: "apps/api/b.js" }]), ["root", "web", "api"]);
  assert.deepEqual(names([{ path: "README.md" }]), ["root"]);
  assert.deepEqual(applicableFragments({ fragments: [{ name: "web", scope: "apps/web/" }] }, [{ path: "docs/a.md" }]), []);
  assert.deepEqual(names([]), []);
});

// ---- git ----

function git(cwd, ...args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

test("detectRepoFragments and fragmentSummary on a git repository", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "repo-fragments-"));
  const put = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.writeFileSync(path.join(repo, rel), text);
  };
  git(repo, "init", "-q");
  git(repo, "config", "user.email", "t@example.com");
  git(repo, "config", "user.name", "T");
  put("apps/web/.duck/pipeline.yaml", EXAMPLE_1);
  put(".duck/pipeline.yaml", variant(EXAMPLE_2, "name: web-coordinated", "name: root-plan"));
  put("apps/bad/.duck/pipeline.yaml", "name: bad\nentry: [x]\nnodes: {}\n");
  put("apps/xdup/.duck/pipeline.yaml", variant(EXAMPLE_2, "name: web-coordinated", "name: web-api"));
  put("apps/prompt/.duck/pipeline.yaml", variant(EXAMPLE_2, "name: web-coordinated", "name: prompted")
    .replace("  impl:  { type: frontend-implementor }", "  impl:  { type: frontend-implementor, prompt: { file: impl.md } }"));
  put("apps/prompt/.duck/impl.md", "Prompt from a file.");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "fragments");
  const commit = git(repo, "rev-parse", "HEAD");
  const run = (args) => spawnSync("git", args, { encoding: "utf8" });
  const now = () => new Date("2026-01-02T03:04:05.000Z");

  const snapshot = detectRepoFragments({ repoPath: repo, commit, run, catalog, now });
  assert.equal(snapshot.commit, commit);
  assert.equal(snapshot.detectedAt, "2026-01-02T03:04:05.000Z");
  assert.deepEqual(snapshot.fragments.map((f) => f.name), ["root-plan", "prompted", "web-api"]);
  assert.equal(snapshot.fragments[1].nodes.impl.prompt, "Prompt from a file.");
  const problems = snapshot.problems.map((p) => `${p.file} ${p.rule}`);
  assert.deepEqual(problems, ["apps/bad/.duck/pipeline.yaml F3", "apps/xdup/.duck/pipeline.yaml F2"]);

  const summary = fragmentSummary(snapshot).split("\n");
  assert.equal(summary[0], "- root-plan (.duck/pipeline.yaml, scope 'whole repo'): entry lead; nodes lead:planner, impl:frontend-implementor, val:frontend-validator");
  assert.ok(summary[2].startsWith("- web-api (apps/web/.duck/pipeline.yaml, scope 'apps/web/'): entry docs, lint; nodes docs:backend-implementor"));
  assert.match(summary[3], /^Ignored \(invalid\): apps\/bad\/\.duck\/pipeline\.yaml: F3 /);
  assert.equal(summary.length, 5);

  // A broken run never throws.
  const failing = detectRepoFragments({ repoPath: repo, commit: "0".repeat(40), run, catalog, now });
  assert.deepEqual(failing.fragments, []);
  assert.equal(failing.problems[0].rule, "F0");
});

test("listFragmentFiles keeps 50 files and reports F0", () => {
  const paths = Array.from({ length: 52 }, (_, i) => `d${String(i).padStart(2, "0")}/.duck/pipeline.yaml`);
  const run = () => ({ status: 0, stdout: ["README.md", ...paths.reverse()].join("\n"), stderr: "" });
  const { files, problems } = listFragmentFiles("/r", "abc", run);
  assert.equal(files.length, 50);
  assert.equal(files[0], "d00/.duck/pipeline.yaml");
  assert.deepEqual(problems, [{ rule: "F0", file: null, message: "more than 50 fragment files; only the first 50 are read" }]);
});
