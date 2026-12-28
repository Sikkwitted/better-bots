import test from 'node:test';
import assert from 'node:assert/strict';
import { call, makeGate, makeHost, say } from './helpers.js';
import { ScriptedAdapter } from '../src/model/scripted-adapter.js';
import { createServer } from '../src/server.js';
import { askable, askStatus, quickAsk } from '../src/services/quick-ask.js';
import { buildToday } from '../src/services/today.js';
import { attentionChanges, attentionSnapshot } from '../web/attention-alerts.js';

// Goal: type, press Enter, walk away. "Done" is said once the whole job is done, never
// for a draft, and never held up by something else you asked meanwhile.

const add = (host, id, name, extra = {}) => host.registry.create({ id, profile: { name, ...extra } });

test('done means checked and answered, not drafted', async () => {
  const checking = makeGate(), gate = makeGate();
  const { host } = makeHost({ script: (ctx) => {
    if (ctx.agent_id === 'agt_q') return (async function* () { checking.release(); await gate.promise; yield say('PASS'); })();
    return ctx.payload.kind === 'agent_wake' ? [say('## Final: $280')] : [call('SendToAgent', { target_id: 'room_q', message: 'Draft' })];
  } });
  add(host, 'agt_r', 'Riley'); add(host, 'agt_q', 'Quinn');
  host.rooms.create({ id: 'room_q', member_ids: ['agt_q'], purpose: 'check', memory: 'room', wake_for: ['agt_r'], tools: ['SandboxReadFile'] });
  const { run_id } = quickAsk(host, { agent_id: 'agt_r', text: '  Find a deal ' });
  assert.equal(askStatus(host, run_id).state, 'working');
  const drained = host.drain(); await checking.promise;
  assert.equal(askStatus(host, run_id).state, 'working', 'the checker still has it');
  gate.release(); await drained;
  const { state, text, title, name, work_id } = askStatus(host, run_id);
  assert.deepEqual([state, text, title, name], ['done', 'Final: $280', 'Find a deal', 'Riley']);
  assert.equal(work_id, buildToday(host).finished[0].id, 'the notification opens the same work Today shows');
  assert.deepEqual(askable(host).map((b) => b.name), ['Riley'], 'a checker is not someone to ask');
});

test('the first answer is announced while a second request is still running', async () => {
  const second = makeGate(), gate = makeGate();
  const { host } = makeHost({ script: (ctx) => (ctx.payload.text === 'two' ? (async function* () { second.release(); await gate.promise; yield say('2'); })() : [say('1')]) });
  add(host, 'agt_r', 'Riley');
  const one = quickAsk(host, { agent_id: 'agt_r', text: 'one' }), two = quickAsk(host, { agent_id: 'agt_r', text: 'two' });
  const drained = host.drain(); await second.promise;
  assert.deepEqual([askStatus(host, one.run_id).state, askStatus(host, two.run_id).state], ['done', 'working']);
  gate.release(); await drained;
  assert.deepEqual([askStatus(host, one.run_id).text, askStatus(host, two.run_id).text], ['1', '2']);
});

test('a job long enough to need a second turn stays one job, with the name you gave it', async () => {
  const { host } = makeHost();
  // Straight to the adapter: this one keeps working until the host pauses it.
  let turns = 0;
  host.adapter = new ScriptedAdapter((ctx) => {
    if (ctx.payload.kind === 'continue') { turns++; assert.equal(askStatus(host, asked.run_id).state, 'working', 'paused is not finished'); return [say('All done')]; }
    return [call('Remember', { text: `step ${ctx.messages.length}`, scope: 'agent' })];
  });
  add(host, 'agt_r', 'Riley');
  const asked = quickAsk(host, { agent_id: 'agt_r', text: 'Long job' });
  await host.drain();
  assert.equal(turns, 1, 'it really was continued');
  assert.deepEqual(buildToday(host).finished.map((f) => [f.title, f.summary]), [['Long job', 'All done']]);
  assert.equal(askStatus(host, asked.run_id).text, 'All done');
});

test('failing, being stopped and nonsense each say so', async () => {
  const started = makeGate(), gate = makeGate();
  const { host } = makeHost({ script: (ctx) => { if (ctx.payload.text === 'break') throw new Error('HTTP 402 out of credit'); return (async function* () { started.release(); await gate.promise; yield say('late'); })(); } });
  add(host, 'agt_r', 'Riley');
  const broken = quickAsk(host, { agent_id: 'agt_r', text: 'break' }); await host.drain();
  assert.equal(askStatus(host, broken.run_id).state, 'failed'); assert.match(askStatus(host, broken.run_id).text, /out of credit/);
  const stopped = quickAsk(host, { agent_id: 'agt_r', text: 'long' }); const drained = host.drain(); await started.promise;
  host.scheduler.cancelRun(stopped.run_id); gate.release(); await drained;
  assert.equal(askStatus(host, stopped.run_id).state, 'stopped');
  assert.throws(() => quickAsk(host, { agent_id: 'agt_r', text: '  ' }), { code: 'bad_prompt' });
  assert.throws(() => askStatus(host, 'run_nope'), { code: 'run_not_found' });
});

test('over the web it answers before the work is done, and only for someone signed in', async (t) => {
  const gate = makeGate();
  const { host } = makeHost({ script: () => (async function* () { await gate.promise; yield say('Here'); })() });
  add(host, 'agt_r', 'Riley');
  const token = 'a-token-that-is-long-enough-for-the-host';
  const server = createServer({ host, catalog: { list: async () => ({ models: [], providers: [] }), invalidate() {} }, live: true, token });
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); t.after(() => server.close());
  const go = (method, path, body, auth = true) => fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  assert.equal((await go('POST', '/api/quick', { agent_id: 'agt_r', text: 'x' }, false)).status, 401);
  const asked = await (await go('POST', '/api/quick', { agent_id: 'agt_r', text: 'go', via: 'desktop' })).json();
  const status = async () => (await go('GET', `/api/quick?run_id=${asked.run_id}`)).json();
  assert.equal((await status()).state, 'working');
  gate.release();
  for (let i = 0; i < 100 && (await status()).state === 'working'; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual([(await status()).state, (await status()).text], ['done', 'Here']);
  assert.equal((await go('GET', '/api/quick?run_id=nope')).status, 404);
});

test('one finish, one notification: the app stays quiet about what the desktop box will announce', () => {
  const snap = (run) => attentionSnapshot({ agents: [{ id: 'a', name: 'Riley', active_run: run }] });
  const run = (via) => ({ id: 'r', lane: 'user', payload: { text: 'x', ...(via ? { via } : {}) } });
  assert.equal(attentionChanges(snap(run('desktop')), snap(null)).length, 0);
  assert.equal(attentionChanges(snap(run()), snap(null)).length, 1);
});
