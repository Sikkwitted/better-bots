import test from 'node:test';
import assert from 'node:assert/strict';
import { call, makeGate, makeHost, reopenHost, say } from './helpers.js';
import { buildToday, headline } from '../src/services/today.js';
import { TeamPlanner } from '../src/services/team-planner.js';
import { daySummary, greeting, hasToday, routineWhen, whenText } from '../web/today.js';

// Goal: Today tells the truth. Each job appears once, with its real ending; only
// things a person can act on ask for one; and looking at it changes nothing.

const HOUR = 3_600_000;
const work = (reply) => (ctx) => (ctx.messages.at(-1).role === 'tool_results' ? [say(reply)] : [call('Remember', { text: 'x', scope: 'agent' })]);
const add = (host, id, name, desk = '') => host.registry.create({ id, profile: { name, desk } });

test('a routine that ran overnight appears once, by name, with the first line of its answer', async () => {
  const { host, clock } = makeHost({ script: () => [say('## **Two** good deals\n\nDetails follow.')] });
  add(host, 'agt_r', 'Riley');
  host.scheduleAutomation({ agent_id: 'agt_r', name: 'Morning deals', text: 'Find deals', cron: '0 3 * * *', timezone: 'UTC' });
  clock.advance(16 * HOUR); host.tickAutomations(); await host.drain(); clock.advance(4 * HOUR);
  const today = buildToday(host);
  assert.deepEqual(today.finished.map((f) => [f.title, f.summary, f.ok, f.routine]), [['Morning deals', 'Two good deals', true, true]]);
  assert.equal(today.next.length, 1);
  assert.ok(today.next[0].due_at > today.now, 'the next run is ahead, not the one that just ran');
});

test('a checked job is one entry with the final answer, and is not "finished" while the checker still has it', async () => {
  const gate = makeGate(); const checking = makeGate();
  const made = makeHost({ script: (ctx) => {
    if (ctx.agent_id === 'agt_c') return (async function* () { checking.release(); await gate.promise; yield say('PASS'); })();
    return ctx.payload.kind === 'agent_wake' ? [say('Final: $280, checked.')] : [call('SendToAgent', { target_id: 'room_c', message: 'Draft' })];
  } });
  const { host } = made;
  add(host, 'agt_r', 'Riley'); add(host, 'agt_c', 'Quinn');
  host.rooms.create({ id: 'room_c', member_ids: ['agt_c'], purpose: 'Check', memory: 'room', wake_for: ['agt_r'] });
  host.userRequest({ agent_id: 'agt_r', text: 'Find a deal' });
  const drained = host.drain();
  await checking.promise;
  const during = buildToday(host);
  assert.deepEqual(during.finished, [], 'a draft is not a result');
  assert.ok(during.working.includes('agt_r'), 'waiting on the checker is still working');
  gate.release(); await drained;
  const after = buildToday(host);
  assert.deepEqual(after.finished.map((f) => [f.agent_id, f.title, f.summary]), [['agt_r', 'Find a deal', 'Final: $280, checked.']]);
  assert.deepEqual(after.working, []);
});

test('work you stopped yourself is not reported back to you', async () => {
  const started = makeGate(); const gate = makeGate();
  const { host } = makeHost({ script: () => (async function* () { started.release(); await gate.promise; yield say('late'); })() });
  add(host, 'agt_r', 'Riley');
  const run = host.userRequest({ agent_id: 'agt_r', text: 'Long job' });
  const drained = host.drain();
  await started.promise;
  assert.deepEqual(buildToday(host).working, ['agt_r'], 'it really was running');
  host.scheduler.cancelRun(run.run_id ?? run.id); gate.release(); await drained;
  const today = buildToday(host);
  assert.deepEqual([today.finished, today.working], [[], []]);
});

test('a new team\'s first run goes by its short name, not the instructions written for the bot', async () => {
  const { host } = makeHost(); host.adapter.script = work('Found it.');
  const planner = new TeamPlanner({ host });
  const plan = await planner.propose({ template_id: 'research', request: 'quiet keyboards', timezone: 'UTC' });
  planner.start({ plan_id: plan.id }); await host.drain();
  const [first] = buildToday(host).finished;
  assert.equal(first.title, plan.routine.name);
  assert.notEqual(first.title, plan.routine.instructions);
});

test('a failure says so and why; small talk is left out', async () => {
  const { host } = makeHost({ script: (ctx) => {
    if (ctx.agent_id === 'agt_bad') throw new Error('HTTP 402 out of credit');
    return [say('Hi!')];
  } });
  add(host, 'agt_bad', 'Bad'); add(host, 'agt_chat', 'Chat');
  host.userRequest({ agent_id: 'agt_bad', text: 'Do the thing' });
  host.userRequest({ agent_id: 'agt_chat', text: 'hello' });
  await host.drain();
  const { finished } = buildToday(host);
  assert.equal(finished.length, 1);
  assert.equal(finished[0].ok, false);
  assert.match(finished[0].summary, /402 out of credit/);
});

test('work you asked for counts when it took doing, and drops off after a day', async () => {
  const { host, clock } = makeHost();
  host.adapter.script = work('Report is ready.');
  add(host, 'agt_r', 'Riley');
  host.userRequest({ agent_id: 'agt_r', text: 'Write the report' }); await host.drain();
  assert.equal(buildToday(host).finished[0].summary, 'Report is ready.');
  clock.advance(25 * HOUR);
  assert.deepEqual(buildToday(host).finished, []);
});

test('only a person-sized problem needs you: a login does, a site refusing a bot does not', async () => {
  const { host } = makeHost();
  add(host, 'agt_r', 'Riley');
  await host.reportBlocked({ agent_id: 'agt_r', reason: 'other', detail: 'WebReadPublic (ebay.com) refused access', automatic: true, source: 'ebay.com' });
  await host.reportBlocked({ agent_id: 'agt_r', reason: 'rate_limited', detail: 'slow down', automatic: true, source: 'x' });
  assert.deepEqual(buildToday(host).needs, []);
  await host.reportBlocked({ agent_id: 'agt_r', reason: 'login', detail: 'Sign in to the shop', automatic: true, source: 'shop' });
  await host.reportBlocked({ agent_id: 'agt_r', reason: 'other', detail: 'I need the address', ladder: ['looked'] });
  host.permissions.setStandingMode('external', 'ask', { actor: 'user' });
  host.permissions.authorize({ agent_id: 'agt_r', action: 'external.pay', target: 'shop', scope_id: 's' });
  const needs = buildToday(host).needs;
  assert.deepEqual(needs.filter((n) => n.kind === 'blocked').map((n) => n.detail).sort(), ['I need the address', 'Sign in to the shop']);
  assert.deepEqual(needs.filter((n) => n.kind === 'approval').map((n) => [n.action, n.target]), [['external.pay', 'shop']]);
});

test('up next is soonest first and never promises a paused, finished or orphaned routine', () => {
  const { host, clock } = makeHost();
  add(host, 'agt_a', 'A', 'On'); add(host, 'agt_b', 'B', 'Off');
  const at = (h) => new Date(clock.now() + h * HOUR).toISOString();
  host.scheduleAutomation({ agent_id: 'agt_a', name: 'later', text: 'x', due_at: at(5) });
  host.scheduleAutomation({ agent_id: 'agt_a', name: 'soon', text: 'x', due_at: at(1) });
  const off = host.scheduleAutomation({ agent_id: 'agt_a', name: 'switched off', text: 'x', due_at: at(2) });
  host.setAutomationEnabled(off.id, false);
  host.scheduleAutomation({ agent_id: 'agt_b', name: 'paused desk', text: 'x', due_at: at(1) });
  host.updateDesk({ name: 'Off', enabled: false });
  assert.deepEqual(buildToday(host).next.map((n) => n.name), ['soon', 'later']);
  for (let i = 0; i < 6; i++) host.scheduleAutomation({ agent_id: 'agt_a', name: `n${i}`, text: 'x', due_at: at(9) });
  assert.deepEqual([buildToday(host).next.length, buildToday(host).more_next], [6, 2]);
});

test('looking changes nothing, and the same answer comes back after a restart', async () => {
  const { host, dir, clock } = makeHost({ script: () => [say('Done.')] });
  add(host, 'agt_r', 'Riley');
  host.scheduleAutomation({ agent_id: 'agt_r', name: 'Job', text: 'go' }); host.tickAutomations(); await host.drain();
  const events = host.audit.all().length;
  const before = buildToday(host);
  assert.equal(host.audit.all().length, events);
  assert.deepEqual(buildToday(reopenHost({ dir, clock }).host).finished, before.finished);
});

test('headline reads like a sentence whatever Markdown it came in', () => {
  assert.equal(headline('---\n\n### **Deals** for `3080`'), 'Deals for 3080');
  assert.equal(headline('1. See [the listing](https://x.test/a_b)'), 'See the listing');
  assert.equal(headline('```\n```'), '');
  assert.equal(headline('snake_case_name stays'), 'snake_case_name stays');
  assert.ok(headline('word '.repeat(200)).length <= 180);
});

test('the page says it plainly', () => {
  const now = new Date(2026, 11, 28, 9, 0).getTime();
  const at = (d, h) => new Date(2026, 11, d, h, 0).toISOString();
  assert.match(whenText(at(28, 17), now), /^5:00\sPM$/);
  assert.match(whenText(at(29, 8), now), /^Tomorrow 8:00/);
  assert.match(whenText(at(27, 23), now), /^Yesterday 11:00/);
  assert.equal(whenText('nonsense', now), '');
  const empty = { finished: [], needs: [], working: [], next: [] };
  assert.equal(daySummary(empty, now), 'All quiet.');
  assert.equal(hasToday(empty), false);
  assert.match(daySummary({ finished: [1, 2], needs: [1], working: [], next: [{ due_at: at(29, 8) }] }, now), /^1 thing needs you, 2 finished\. Next run: Tomorrow 8:00/);
  assert.equal(daySummary({ ...empty, finished: [{ ok: true }, { ok: false }] }, now), '1 finished, 1 didn’t finish.', 'a failure is never counted as finished');
  const daily = { cron: '0 3 * * *', timezone: 'America/New_York' };
  assert.equal(routineWhen(daily, 'America/New_York'), 'Every day at 3:00 AM');
  assert.equal(routineWhen(daily, 'America/Chicago'), 'Every day at 3:00 AM (New York time)');
  assert.deepEqual([3, 9, 14, 20].map(greeting), ['Still up?', 'Good morning', 'Good afternoon', 'Good evening']);
});
