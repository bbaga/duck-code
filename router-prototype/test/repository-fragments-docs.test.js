'use strict';

// Keeps docs/repository-fragments.md and the example files the same, checks
// that the examples are valid, and checks that the guide names every blocker
// reason that the line integration defines for fragments.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadNodeType, resolveTypes } = require('../node-types');
const { loadInteraction } = require('../interactions');
const { parseFragment } = require('../repo-fragments');
const { parsePipeline } = require('../pipelines');
const { checkPipeline } = require('../pipeline-rules');

const ROOT = path.join(__dirname, '..');
const guide = fs.readFileSync(path.join(ROOT, 'docs', 'repository-fragments.md'), 'utf8');
const EXAMPLES = path.join(ROOT, 'docs', 'examples', 'repository-fragments');
const read = (p) => fs.readFileSync(p, 'utf8');

// Each example block follows a line with the file name in backticks.
const LINE_FILE = 'line-pipeline.yaml';
const FRAGMENT_FILES = [
  'repo/.duck/pipeline.yaml',
  'repo/apps/web/.duck/pipeline.yaml',
  'repo/services/api/.duck/pipeline.yaml',
];

// The catalog is built as in test/fragment-expand.test.js.
const loadedTypes = {};
for (const name of fs.readdirSync(path.join(ROOT, 'node-types'))) {
  loadedTypes[name] = loadNodeType(path.join(ROOT, 'node-types', name), read);
}
const interactions = {};
for (const name of fs.readdirSync(path.join(ROOT, 'interactions'))) {
  interactions[name] = loadInteraction(path.join(ROOT, 'interactions', name), read, { builtIn: true });
}
const catalog = { types: resolveTypes(loadedTypes), interactions };

function blockAfter(name) {
  const m = new RegExp('^`' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '`:\\n\\n```\\w*\\n([\\s\\S]*?)```', 'm').exec(guide);
  return m ? m[1] : null;
}

for (const name of [LINE_FILE, ...FRAGMENT_FILES]) {
  test(`the guide block for ${name} equals the example file`, () => {
    const block = blockAfter(name);
    assert.notEqual(block, null, `no code block after "${name}"`);
    assert.equal(block, read(path.join(EXAMPLES, name)));
  });
}

for (const name of FRAGMENT_FILES) {
  test(`${name} is a valid fragment`, () => {
    const file = name.replace(/^repo\//, '');
    const noFile = () => { throw new Error('no prompt file'); };
    const { fragment, errors } = parseFragment(read(path.join(EXAMPLES, name)), file, catalog, noFile);
    assert.deepEqual(errors, []);
    assert.ok(fragment);
  });
}

test('the line example has no pipeline errors, also for R19, R20 and R21', () => {
  const file = path.join(EXAMPLES, LINE_FILE);
  const pipeline = parsePipeline(read(file), file, read);
  const errors = checkPipeline(pipeline, catalog.types, catalog.interactions);
  assert.deepEqual(errors, []);
  for (const rule of ['R19', 'R20', 'R21']) {
    assert.deepEqual(errors.filter((e) => e.rule === rule), []);
  }
});

test('the guide names every fragment blocker reason of the line integration', () => {
  const src = read(path.join(ROOT, 'line-repos.js'));
  const reasons = new Set(src.match(/fragment-(?:check-[a-z]+|member-not-passed)/g));
  for (const reason of ['fragment-check-missing', 'fragment-check-running', 'fragment-check-fail', 'fragment-member-not-passed']) {
    assert.ok(reasons.has(reason), `${reason} is not in line-repos.js`);
  }
  for (const reason of reasons) assert.ok(guide.includes('`' + reason + '`'), `${reason} missing in the guide`);
});
