'use strict';
const { test, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createFakeClock } = require('./fixtures/fake-clock');
const { createFakeChild } = require('./fixtures/planner-child');

const state = fs.mkdtempSync(path.join(os.tmpdir(), 'router-send-now-api-'));
process.env.LINES_DIR = state;
const server = require('../server');
const { pump, lines, dashboardStateForLine, setSpawnForTest, setTimerForTest, setLifecycleHooksForTest } = server;
let app; let port; let spawned; let clock; let errors;

function makeLine(id = 'line-api') {
  const item = { id, name: id, status: 'idle', child: null, activePlannerRun: null, runId: null,
    deleted: false, compacting: false, queue: [], transcript: [], workers: new Map(),
    clients: new Set(), inventory: new Map(), repos: new Map(), pendingValidations: [],
    sessionId: null, sessionCfg: null, context: null, started: true, planApproved: true,
    workdir: state, pipeline: null, lastRun: null, activePlannerRequest: null };
  lines.set(id, item);
  return item;
}
function enqueue(item, id) { item.queue.push({ id, text: id, source: null, fromUser: false, recorded: true }); }
function userRequest(id) {
  return { id, text: `wrapped ${id}`, source: null, fromUser: true, userText: id, recorded: false };
}
function post(urlPath, raw) {
  return new Promise((resolve, reject) => {
    const req = http.request({ port, method: 'POST', path: urlPath,
      headers: { 'Content-Type': 'application/json' } }, (res) => {
      let data = ''; res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null }));
    });
    req.on('error', reject); req.end(raw);
  });
}
const sendNow = (requestId, id = 'line-api') => post(`/api/lines/${id}/prompts/${requestId}/send-now`, '');
const prompt = (body, id = 'line-api') => post(`/api/lines/${id}/prompts`, JSON.stringify(body));

beforeEach(async () => {
  lines.clear(); spawned = [];
  clock = createFakeClock(); errors = [];
  setTimerForTest(clock);
  setLifecycleHooksForTest({ broadcast: (item, event, data) => { if (event === 'error') errors.push(data.message); } });
  setSpawnForTest(() => { const child = createFakeChild(); spawned.push(child); return child; });
  if (!app) await new Promise((resolve) => { app = server.createServer().listen(0, () => { port = app.address().port; resolve(); }); });
});
after(async () => {
  setTimerForTest(null); setLifecycleHooksForTest(null);
  if (app) await new Promise((resolve) => app.close(resolve));
  fs.rmSync(state, { recursive: true, force: true });
});

test('unknown line and unknown request return 404', async () => {
  assert.equal((await sendNow('x', 'missing')).status, 404);
  const item = makeLine();
  const first = userRequest('u1');
  item.queue.push(first);
  const res = await sendNow('missing');
  assert.equal(res.status, 404);
  assert.match(res.body.error, /unknown prompt request/);
  assert.deepEqual(item.queue.map((r) => r.id), ['u1']);
});

test('internal and active requests return 409', async () => {
  const item = makeLine();
  const internal = { id: 'internal', text: 'notice', source: null, fromUser: false, recorded: true };
  item.queue.push(internal);
  const internalRes = await sendNow('internal');
  assert.equal(internalRes.status, 409);
  assert.match(internalRes.body.error, /internal/);
  item.activePlannerRequest = userRequest('active');
  const activeRes = await sendNow('active');
  assert.equal(activeRes.status, 409);
  assert.match(activeRes.body.error, /active/);
  assert.deepEqual(item.queue.map((r) => r.id), ['internal']);
});

test('compacting line returns 409', async () => {
  const item = makeLine();
  item.compacting = true;
  item.queue.push(userRequest('u1'));
  const res = await sendNow('u1');
  assert.equal(res.status, 409);
  assert.match(res.body.error, /compacting/);
  assert.deepEqual(item.queue.map((r) => r.id), ['u1']);
});

test('send-now while the run is already stopping returns 202, stopped false, and no second signal', async () => {
  const item = makeLine();
  enqueue(item, 'a'); pump(item);
  const first = userRequest('u1'); const second = userRequest('u2');
  item.queue.push(first, second);
  assert.equal((await post(`/api/lines/line-api/interrupt`, JSON.stringify({ runId: item.runId }))).status, 202);
  assert.deepEqual(spawned[0].signals, ['SIGTERM']);
  const res = await sendNow('u2');
  assert.equal(res.status, 202);
  assert.equal(res.body.stopped, false);
  assert.equal(res.body.runId, item.runId);
  assert.deepEqual(spawned[0].signals, ['SIGTERM']);
  assert.deepEqual(item.queue.map((r) => r.id), ['u2', 'u1']);
});

test('send-now with an active run promotes to the front and signals SIGTERM once', async () => {
  const item = makeLine();
  enqueue(item, 'a'); pump(item);
  const first = userRequest('u1'); const second = userRequest('u2');
  item.queue.push(first, second);
  const res = await sendNow('u2');
  assert.equal(res.status, 202);
  assert.equal(res.body.stopped, true);
  assert.equal(res.body.runId, item.runId);
  assert.deepEqual(res.body.queuedUserPrompts, [
    { id: 'u2', text: 'u2', position: 1 },
    { id: 'u1', text: 'u1', position: 2 },
  ]);
  assert.equal(typeof res.body.stateEpoch, 'string');
  assert.equal(Number.isInteger(res.body.stateRevision), true);
  assert.deepEqual(item.queue.map((r) => r.id), ['u2', 'u1']);
  assert.deepEqual(spawned[0].signals, ['SIGTERM']);
  assert.equal(item.activePlannerRun.intentionalStop, true);
});

test('send-now on an idle line pumps the promoted prompt at once', async () => {
  const item = makeLine();
  const first = userRequest('u1'); const second = userRequest('u2');
  item.queue.push(first, second);
  const res = await sendNow('u2');
  assert.equal(res.status, 202);
  assert.equal(res.body.stopped, false);
  assert.equal(res.body.runId, null);
  assert.equal(spawned.length, 1);
  assert.deepEqual(spawned[0].signals, []);
  assert.equal(item.status, 'running');
  assert.equal(item.activePlannerRequest.id, 'u2');
  assert.deepEqual(item.queue.map((r) => r.id), ['u1']);
  assert.deepEqual(res.body.queuedUserPrompts, [{ id: 'u1', text: 'u1', position: 1 }]);
});

test('send-now rolls back the promotion when the save fails', async () => {
  const item = makeLine('line-rollback');
  item.workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'send-now-rollback-'));
  item.status = 'running';
  item.child = createFakeChild();
  item.activePlannerRun = { runId: 'run-1', child: item.child, intentionalStop: false, stopTimer: null, errorTimer: null };
  item.runId = 'run-1';
  item.queue.push(userRequest('u1'), userRequest('u2'));
  fs.mkdirSync(path.join(item.workdir, 'line.json'));
  try {
    const res = await sendNow('u2', 'line-rollback');
    assert.equal(res.status, 500);
    assert.match(res.body.error, /could not save/);
    assert.deepEqual(item.queue.map((r) => r.id), ['u1', 'u2']);
    assert.deepEqual(item.child.signals, []);
    assert.equal(item.activePlannerRun.intentionalStop, false);
  } finally {
    fs.rmSync(item.workdir, { recursive: true, force: true });
  }
});

test('POST /prompts with sendNow true queues at position 1 and stops the run', async () => {
  const item = makeLine();
  enqueue(item, 'a'); pump(item);
  item.queue.push(userRequest('u1'));
  const res = await prompt({ text: 'urgent task', sendNow: true });
  assert.equal(res.status, 202);
  assert.equal(res.body.queued, true);
  assert.equal(res.body.position, 1);
  assert.equal(res.body.stopped, true);
  assert.equal(res.body.runId, item.runId);
  assert.equal(typeof res.body.requestId, 'string');
  assert.equal(item.queue[0].userText, 'urgent task');
  assert.deepEqual(item.queue.map((r) => r.id), [res.body.requestId, 'u1']);
  assert.deepEqual(spawned[0].signals, ['SIGTERM']);
});

test('POST /prompts rejects a non-boolean sendNow with 400', async () => {
  makeLine();
  const res = await prompt({ text: 'x', sendNow: 'yes' });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /sendNow/);
  assert.equal(spawned.length, 0);
});

test('POST /prompts with sendNow true on an idle line returns 409', async () => {
  const item = makeLine();
  const res = await prompt({ text: 'x', sendNow: true });
  assert.equal(res.status, 409);
  assert.match(res.body.error, /the planner is idle - send the prompt without sendNow/);
  assert.equal(spawned.length, 0);
  assert.equal(item.queue.length, 0);
  assert.equal(item.started, true);
});

test('POST /prompts with sendNow true while the run is already stopping returns 409', async () => {
  const item = makeLine();
  enqueue(item, 'a'); pump(item);
  assert.equal((await post(`/api/lines/line-api/interrupt`, JSON.stringify({ runId: item.runId }))).status, 202);
  assert.deepEqual(spawned[0].signals, ['SIGTERM']);
  const res = await prompt({ text: 'x', sendNow: true });
  assert.equal(res.status, 409);
  assert.match(res.body.error, /already stopping/);
  assert.deepEqual(spawned[0].signals, ['SIGTERM']);
  assert.equal(item.queue.length, 0);
});

test('send-now response matches the broadcast dashboard state', async () => {
  const item = makeLine();
  enqueue(item, 'a'); pump(item);
  item.queue.push(userRequest('u1'));
  const states = [];
  setLifecycleHooksForTest({ broadcast: (target, event, data) => {
    if (event === 'state' && target.id === 'line-api') states.push(data);
  } });
  const res = await sendNow('u1');
  assert.equal(res.status, 202);
  const state = states.at(-1);
  assert.deepEqual(res.body.queuedUserPrompts, state.queuedUserPrompts);
  assert.equal(res.body.stateEpoch, state.stateEpoch);
  assert.equal(res.body.stateRevision, state.stateRevision);
  assert.equal(dashboardStateForLine(item).activePlannerRunId, item.runId);
});
