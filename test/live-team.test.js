import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { call, makeGate, makeHost, reopenHost, say } from './helpers.js';
import { combineVerdicts, readVerdict } from '../src/core/verdict.js';
import { buildLive } from '../src/services/live-team.js';
import { ComputerService } from '../src/services/computer-service.js';
import { createServer } from '../src/server.js';

// Goal: the live view shows what is really happening. A pass is shown only when the
// checker clearly passed it, and watching a bot never changes what the bot does.

test('only a clear opening is a verdict; doubt is never a pass', () => {
  for (const text of ['PASS', 'PASS. Every link opens.', '**PASS**\n\nI opened all three.', '## Verdict: PASS', 'Passed — looks right', 'pass\nfine']) assert.equal(readVerdict(text).result, 'pass', text);
  for (const text of ['SENT BACK', '**SENT BACK**: the median is wrong', 'Verdict: Sent back. Fix it', 'Send back - two links are dead']) assert.equal(readVerdict(text).result, 'sent_back', text);
  for (const text of ['', null, 'I could not open the links.', 'This does not PASS.', 'PASS or SENT BACK? Hard to say.', 'PASS on prices, SENT BACK on links', 'PASS/SENT BACK', 'Passable at best', 'Password missing', 'Almost a PASS', 'I would normally say PASS']) assert.equal(readVerdict(text).result, 'unclear', String(text));
  assert.equal(readVerdict('**SENT BACK**: the median is wrong').note, 'the median is wrong');
});

test('with two checkers, one refusal or one shrug is enough to withhold the pass', () => {
  const v = (result) => ({ result });
  assert.equal(combineVerdicts([v('pass'), v('sent_back')]).result, 'sent_back');
  assert.equal(combineVerdicts([v('pass'), v('unclear')]).result, 'unclear');
  assert.equal(combineVerdicts([v('pass'), v('pass')]).result, 'pass');
  assert.equal(combineVerdicts([]), null);
});

function team({ answers = ['PASS. Good.'], hold = {} } = {}) {
  const made = makeHost();
  const { host } = made;
  let checks = 0;
  host.adapter.script = (ctx) => (async function* () {
    const step = `${ctx.agent_id}:${ctx.payload.kind}`;
    if (hold[step]) { hold[step].reached.release(); await hold[step].go.promise; }
    if (ctx.agent_id === 'agt_check') { yield say(answers[checks++] ?? 'PASS'); return; }
    if (ctx.messages.at(-1).role === 'tool_results') { yield say('sent'); return; }
    const text = ctx.payload.messages?.at(-1)?.text ?? '';
    if (ctx.payload.kind === 'user_request' || /SENT BACK/.test(text)) yield call('SendToAgent', { target_id: 'room_c', message: `Draft ${checks + 1}` });
    else yield say('Final answer.');
  })();
  host.registry.create({ id: 'agt_check', profile: { name: 'Quinn', desk: 'Deals' } });
  host.registry.create({ id: 'agt_help', profile: { name: 'Sam', desk: 'Deals' } });
  host.registry.create({ id: 'agt_work', profile: { name: 'Riley', desk: 'Deals', lead: true } });
  host.registry.create({ id: 'agt_else', profile: { name: 'Zed' } });
  host.rooms.create({ id: 'room_c', member_ids: ['agt_check'], purpose: 'Deals check', memory: 'room', wake_for: ['agt_work'], tools: ['WebReadPublic'] });
  return made;
}
const held = () => ({ reached: makeGate(), go: makeGate() });
const deals = (host) => buildLive(host).teams.find((t) => t.desk === 'Deals');
const states = (host) => Object.fromEntries(deals(host).members.map((m) => [m.id, m.state]));

test('one job, start to finish: working, then waiting on the checker, then stamped', async () => {
  const hold = { 'agt_work:user_request': held(), 'agt_check:room_turn': held() };
  const { host } = team({ hold });
  assert.deepEqual(deals(host).members.map((m) => m.id), ['agt_work', 'agt_help', 'agt_check'], 'lead first, checker last');
  assert.equal(deals(host).busy, false);
  host.userRequest({ agent_id: 'agt_work', text: 'go' });
  const drained = host.drain();
  await hold['agt_work:user_request'].reached.promise;
  assert.deepEqual(states(host), { agt_work: 'working', agt_help: 'idle', agt_check: 'idle' });
  hold['agt_work:user_request'].go.release();
  await hold['agt_check:room_turn'].reached.promise;
  const during = deals(host);
  assert.equal(states(host).agt_check, 'checking');
  assert.equal(during.members.at(-1).with, 'agt_work', 'it is known whose work is being checked');
  assert.equal(during.verdict, null, 'no stamp while it is still being checked');
  assert.deepEqual(during.handoffs.map((h) => [h.from, h.to, h.text, h.verdict]), [['agt_work', 'agt_check', 'Draft 1', null]]);
  hold['agt_check:room_turn'].go.release(); await drained;
  const after = deals(host);
  assert.deepEqual([after.verdict.result, after.verdict.by, after.verdict.note], ['pass', 'agt_check', 'Good.']);
  assert.deepEqual(after.handoffs.map((h) => [h.from, h.to, h.verdict]), [['agt_work', 'agt_check', null], ['agt_check', 'agt_work', 'pass']]);
  assert.equal(after.busy, false);
  assert.equal(buildLive(host).teams.find((t) => t.desk === '').handoffs.length, 0, "another desk does not see this desk's papers");
});

test('sent back, redone, passed: both decisions are kept, in order, with who asked', async () => {
  const { host } = team({ answers: ['SENT BACK. Wrong median.', 'PASS'] });
  host.userRequest({ agent_id: 'agt_work', text: 'go' }); await host.drain();
  const { verdicts } = host.rooms.get('room_c');
  assert.deepEqual(verdicts.map((v) => [v.result, v.by, v.for]), [['sent_back', 'agt_check', 'agt_work'], ['pass', 'agt_check', 'agt_work']]);
  assert.ok(verdicts.every((v) => v.run_id && v.for_run_id), 'each can be traced to its runs');
  assert.deepEqual(deals(host).handoffs.map((h) => h.verdict), [null, 'sent_back', null, 'pass']);
});

test('an answer that is neither shows as unclear, and an ordinary room records nothing', async () => {
  const { host } = team({ answers: ['Looks fine to me, mostly.'] });
  host.userRequest({ agent_id: 'agt_work', text: 'go' }); await host.drain();
  assert.equal(deals(host).verdict.result, 'unclear');
  const plain = host.createRoom({ member_ids: ['agt_check'], purpose: 'Chat', memory: 'none' });
  await host.runRoom(plain.id, { request: 'PASS?' });
  assert.equal(host.rooms.get(plain.id).verdicts, undefined);
});

test('the stamp comes off when new work starts, and survives a restart', async () => {
  const hold = {};
  const { host, dir, clock } = team({ hold });
  host.userRequest({ agent_id: 'agt_work', text: 'go' }); await host.drain();
  assert.equal(buildLive(reopenHost({ dir, clock }).host).teams.find((t) => t.desk === 'Deals').verdict.result, 'pass');
  clock.advance(1000);
  hold['agt_work:user_request'] = held();
  host.userRequest({ agent_id: 'agt_work', text: 'another' });
  const drained = host.drain();
  await hold['agt_work:user_request'].reached.promise;
  assert.equal(deals(host).verdict, null);
  hold['agt_work:user_request'].go.release(); await drained;
});

test('a waiting approval and a paused desk are shown as such; commands are never shown', async () => {
  const { host } = team();
  host.permissions.setStandingMode('external', 'ask', { actor: 'user' });
  host.permissions.authorize({ agent_id: 'agt_work', action: 'external.pay', target: 'shop', scope_id: 's' });
  assert.equal(states(host).agt_work, 'approval');
  host.updateDesk({ name: 'Deals', enabled: false });
  assert.equal(states(host).agt_help, 'paused');
  const gate = held();
  const busy = makeHost({ script: () => [] });
  busy.host.adapter.script = (ctx) => (async function* () {
    if (ctx.messages.at(-1).role === 'tool_results') { gate.reached.release(); await gate.go.promise; yield say('ok'); return; }
    yield call('SandboxRunCommand', { command: 'echo hunter2' });
  })();
  busy.host.registry.create({ id: 'agt_x', profile: { name: 'X' } });
  busy.host.userRequest({ agent_id: 'agt_x', text: 'go' });
  const drained = busy.host.drain(); await gate.reached.promise;
  const live = buildLive(busy.host);
  assert.equal(live.teams[0].members[0].tool, 'SandboxRunCommand');
  assert.doesNotMatch(JSON.stringify(live), /hunter2/);
  gate.go.release(); await drained;
});

test('peeking never counts as using the desktop, and never shows one bot another bot\'s screen', async () => {
  const { host } = makeHost();
  const entries = [];
  let peeks = 0, on = true, during = () => {};
  const backend = { kind: 'fake', vncUrl: () => '', ensureMonitor: async () => { throw new Error('a peek must not start a desktop'); },
    canPeek: () => on, peek: async () => { peeks++; await during(); return Buffer.from('png'); }, release() {} };
  let now = 1_000_000;
  const clock = { now: () => now, iso: () => new Date(now).toISOString() };
  const computer = new ComputerService({ dir: fs.mkdtempSync(path.join(host.dir, 'c-')), clock, audit: { record: (...e) => entries.push(e) }, backend });
  assert.equal(await computer.peek('agt_a'), null, 'no window, no picture');
  computer.assignWindow('agt_a');
  const before = computer.assignments()[0].last_seen; const logged = entries.length;
  now += 60_000;
  assert.equal(String(await computer.peek('agt_a')), 'png');
  await computer.peek('agt_a');
  assert.equal(peeks, 1, 'several viewers share one picture');
  assert.equal(computer.assignments()[0].last_seen, before, 'an idle desktop still looks idle');
  assert.equal(entries.length, logged);
  on = false;
  assert.equal(await computer.peek('agt_a'), null);
  on = true; computer.peeks.clear();
  during = async () => { computer.doc.update((s) => { s.assignments.agt_a.owner_token = 'someone-else'; return s; }); };
  assert.equal(await computer.peek('agt_a'), null, 'the window changed hands mid-picture');
});

test('the picture route needs a login like everything else, and says "nothing" plainly', async () => {
  const { host } = makeHost();
  host.registry.create({ id: 'agt_a', profile: { name: 'A' } });
  const server = createServer({ host, live: false, token: 'secret-token', catalog: { list: async () => ({ models: [], providers: [] }), invalidate() {} } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const route of ['/api/live', '/api/live/screen?agent_id=agt_a']) assert.equal((await fetch(url + route)).status, 401, route);
    const headers = { Authorization: 'Bearer secret-token' };
    assert.equal((await fetch(`${url}/api/live/screen?agent_id=agt_a`, { headers })).status, 204);
    assert.equal((await fetch(`${url}/api/live/screen?agent_id=__proto__`, { headers })).status, 204);
    assert.equal((await (await fetch(`${url}/api/live`, { headers })).json()).teams.length, 1);
  } finally { server.close(); }
});
