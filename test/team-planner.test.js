import test from 'node:test';
import assert from 'node:assert/strict';
import { makeHost, say, call } from './helpers.js';
import { TeamPlanner, cleanPlan, cleanSchedule } from '../src/services/team-planner.js';
import { TEAM_TEMPLATES } from '../web/team-templates.js';
import { createServer } from '../src/server.js';
import { SHAPE_NAMES, STYLES, COLORS } from '../web/avatar.js';

// Goal of this file: one sentence really does become a working, checked,
// scheduled team, and nothing the model says can produce a broken or runaway one.

const PLAN = {
  desk: 'GPU deals', summary: 'A short list of 3080 deals each morning.',
  bots: [{ name: 'Riley', role: 'deal finder', job: 'Find used 3080 listings.' }],
  check: 'every link opens',
  routine: { name: 'Morning deals', instructions: 'Find used 3080 deals.', cron: '0 8 * * *' },
};
const isPlanning = (ctx) => /You set up small teams/.test(ctx.settings.system ?? '');
const NOW = '2026-07-01T00:00:00.000Z';
const context = { timezone: 'America/Chicago', now: NOW };
const snapshot = (host) => ({ agents: host.registry.list().length, rooms: host.rooms.list().length, routines: host.listAutomations().length, runs: host.scheduler.durableRuns().length });

test('a sentence becomes a proposal, and proposing creates nothing', async () => {
  const { host, adapter } = makeHost({ script: () => [say(`Here you go:\n${JSON.stringify(PLAN)}`)] });
  const before = snapshot(host);
  const plan = await new TeamPlanner({ host }).propose({ request: 'watch for used 3080 deals and tell me each morning', timezone: 'America/Chicago' });
  assert.match(adapter.calls[0].messages[0].content, /used 3080 deals.*America\/Chicago/s, 'the model sees the request and the time zone');
  assert.deepEqual(adapter.calls[0].tools, [], 'planning cannot act');
  assert.deepEqual(plan.bots.map((b) => [b.name, b.checker]), [['Riley', false], ['Quinn', true]]);
  assert.equal(plan.routine.cron, '0 8 * * *');
  assert.deepEqual(snapshot(host), before);
});

test('Start builds the desk, checker room and routine, and the draft goes through the checker before the person', async () => {
  const seen = [];
  let roomId;
  const { host } = makeHost({
    script: (ctx) => {
      if (isPlanning(ctx)) return [say(JSON.stringify(PLAN))];
      const name = host.registry.get(ctx.agent_id).profile.name;
      seen.push(`${name}:${ctx.payload?.kind}`);
      if (name === 'Quinn') return [say('PASS. Every link opens.')];
      if (ctx.payload?.kind === 'user_request') return [call('SendToAgent', { target_id: roomId, message: 'Draft: one deal at $280.' })];
      return [say('One deal at $280. Checked.')];
    },
  });
  const planner = new TeamPlanner({ host, defaults: () => ({ allowed_tools: ['SendToAgent', 'WebReadPublic'] }) });
  const plan = await planner.propose({ request: 'watch 3080 deals', timezone: 'America/Chicago' });
  const team = planner.start({ plan_id: plan.id });
  roomId = team.room_id;

  const [riley, quinn] = team.agent_ids.map((id) => host.registry.get(id));
  assert.deepEqual([riley.profile.desk, quinn.profile.desk], ['GPU deals', 'GPU deals']);
  assert.equal(riley.profile.lead, true);
  assert.deepEqual(riley.profile.allowed_tools, ['SendToAgent', 'WebReadPublic'], 'new bots get the safe tools they are given, not every tool');
  assert.ok(riley.profile.description.includes(roomId), 'the worker is told exactly where the checker is');
  assert.deepEqual(host.rooms.get(roomId).member_ids, [quinn.id]);
  const routine = host.listAutomations().find((a) => a.id === team.automation_id);
  assert.deepEqual([routine.agent_id, routine.cron, routine.timezone], [riley.id, '0 8 * * *', 'America/Chicago']);

  await host.drain();
  assert.deepEqual(seen.map((s) => s.split(':')[0]), ['Riley', 'Quinn', 'Riley'], 'draft, check, then the answer');
  const replies = host.transcripts.all('agent', riley.id).filter((e) => e.kind === 'agent_text');
  assert.match(JSON.stringify(replies.at(-1)), /Checked/, 'the person gets an answer after the check');
});

test('work that is sent back gets fixed and checked again, and a stubborn checker cannot loop forever', async () => {
  for (const stubborn of [false, true]) {
    let roomId, checks = 0;
    const order = [];
    const { host } = makeHost({
      script: (ctx) => {
        if (isPlanning(ctx)) return [say(JSON.stringify(PLAN))];
        const name = host.registry.get(ctx.agent_id).profile.name;
        if (name === 'Quinn') {
          if (order.at(-1) === 'check') return [say('(pass)')]; // nothing to add in later rounds of one discussion
          order.push('check'); checks++;
          return [say(!stubborn && checks > 1 ? 'PASS.' : 'SENT BACK. The link is dead.')];
        }
        order.push('work');
        const verdict = JSON.stringify(ctx.payload?.messages ?? '');
        if (verdict.includes('PASS')) return [say('Final: checked.')];
        return [call('SendToAgent', { target_id: roomId, message: `Draft ${order.length}` })];
      },
    });
    const planner = new TeamPlanner({ host });
    const plan = await planner.propose({ request: 'deals', timezone: 'UTC' });
    roomId = planner.start({ plan_id: plan.id }).room_id;
    await host.drain();
    if (stubborn) assert.ok(checks >= 2 && checks <= 3, `the host stops the loop itself (${checks} checks)`);
    else assert.deepEqual(order, ['work', 'check', 'work', 'check', 'work']);
  }
});

test("only the desk's lead can start its checker; other bots' posts still wait for the person", async () => {
  const spoke = [];
  const { host } = makeHost({ script: (ctx) => { if (isPlanning(ctx)) return [say(JSON.stringify(PLAN))]; spoke.push(host.registry.get(ctx.agent_id).profile.name); return [say('ok')]; } });
  host.registry.create({ id: 'stranger', profile: { name: 'Stranger' } });
  const planner = new TeamPlanner({ host });
  const team = planner.start({ plan_id: (await planner.propose({ request: 'deals', timezone: 'UTC' })).id });
  await host.drain(); spoke.length = 0;
  const ack = host.deliverPeerMessage({ sender_id: 'stranger', target_id: team.room_id, text: 'hello' });
  await host.drain();
  assert.equal(ack.dispatch_status, 'posted');
  assert.deepEqual(spoke, []);
});

test('pressing Start twice builds one team', async () => {
  const { host } = makeHost({ script: () => [say(JSON.stringify(PLAN))] });
  const planner = new TeamPlanner({ host });
  const plan = await planner.propose({ request: 'deals', timezone: 'UTC' });
  const first = planner.start({ plan_id: plan.id });
  const after = snapshot(host);
  const second = planner.start({ plan_id: plan.id });
  assert.equal(second.already_started, true);
  assert.deepEqual(second.agent_ids, first.agent_ids);
  assert.deepEqual(snapshot(host), after);
  assert.throws(() => planner.start({ plan_id: 'plan_gone' }), { code: 'plan_expired' });
});

for (const [step, breakIt] of [
  ['the checker room', (host) => { host.createRoom = () => { throw new Error('disk full'); }; }],
  ['the routine', (host) => { host.scheduleAutomation = () => { throw new Error('disk full'); }; }],
  ['the first run', (host) => { host.userRequest = () => { throw new Error('disk full'); }; }],
]) {
  test(`if ${step} cannot be made, nothing is left behind and Start can be retried`, async () => {
    const { host } = makeHost({ script: () => [say(JSON.stringify(PLAN))] });
    const planner = new TeamPlanner({ host });
    const plan = await planner.propose({ request: 'deals', timezone: 'UTC' });
    const before = snapshot(host);
    const own = Object.fromEntries(['createRoom', 'scheduleAutomation', 'userRequest'].map((k) => [k, Object.getOwnPropertyDescriptor(host, k)]));
    breakIt(host);
    assert.throws(() => planner.start({ plan_id: plan.id }), /disk full/);
    assert.deepEqual(snapshot(host), before, 'half a team is worse than none');
    for (const [k, d] of Object.entries(own)) if (d) Object.defineProperty(host, k, d); else delete host[k];
    assert.equal(planner.start({ plan_id: plan.id }).agent_ids.length, 2);
  });
}

test('an unusable reply is corrected once, then reported in plain words', async () => {
  const replies = ['Sure! I would suggest a team of bots.', JSON.stringify(PLAN)];
  const good = makeHost({ script: () => [say(replies.shift())] });
  assert.equal((await new TeamPlanner({ host: good.host }).propose({ request: 'deals', timezone: 'UTC' })).desk, 'GPU deals');
  assert.match(good.adapter.calls[1].messages.at(-1).content, /could not be used/, 'the model is told what was wrong');

  const hopeless = makeHost({ script: () => [say('no json here')] });
  await assert.rejects(new TeamPlanner({ host: hopeless.host }).propose({ request: 'deals', timezone: 'UTC' }), { code: 'plan_unreadable', message: /ready-made desk/ });
  assert.equal(hopeless.adapter.calls.length, 2, 'it does not keep spending');
});

const crew = (count, asked_for) => ({ ...PLAN, asked_for, bots: Array.from({ length: count }, (_, i) => ({ name: `Bot${i + 1}`, role: `step ${i + 1}`, job: `Does step ${i + 1}.` })) });

test('asking for ten bots gives ten, each with its own face', async () => {
  const { host } = makeHost({ script: (ctx) => [say(isPlanning(ctx) ? JSON.stringify(crew(9, 10)) : 'ok')] });
  const planner = new TeamPlanner({ host });
  const plan = await planner.propose({ request: 'I want 10 bots, one per step', timezone: 'UTC' });
  assert.deepEqual([plan.bots.length, plan.short], [10, false]);
  assert.equal(new Set(plan.bots.map((b) => b.face.join())).size, 10);
  for (const { face: [shape, style, color] } of cleanPlan(crew(12, null), context).bots)
    assert.ok(SHAPE_NAMES.includes(shape) && STYLES.includes(style) && COLORS.includes(color), 'a face the app can draw');
  assert.equal(planner.start({ plan_id: plan.id }).agent_ids.length, 10);
});

test('a plan with fewer bots than asked for is corrected once, then says so rather than hiding it', async () => {
  for (const second of [crew(9, 10), crew(3, 10), null]) {
    const replies = [JSON.stringify(crew(3, 10)), second ? JSON.stringify(second) : 'sorry, no'];
    const { host, adapter } = makeHost({ script: () => [say(replies.shift())] });
    const plan = await new TeamPlanner({ host }).propose({ request: '10 bots', timezone: 'UTC' });
    assert.match(adapter.calls[1].messages[2].content, /asked for 10 bots and this makes 4/);
    assert.equal(adapter.calls.length, 2);
    assert.deepEqual([plan.bots.length, plan.short], second === null || second.bots.length === 3 ? [4, true] : [10, false]);
  }
  const { host, adapter } = makeHost({ script: () => [say(JSON.stringify(crew(12, 40)))] });
  const most = await new TeamPlanner({ host }).propose({ request: '40 bots', timezone: 'UTC' });
  assert.deepEqual([most.bots.length, most.short, adapter.calls.length], [13, true, 1], 'the most it can build, without a pointless retry');
});

test('a long pasted workflow is read whole, and one that is too long is refused, not cut', async () => {
  const { host, adapter } = makeHost({ script: () => [say(JSON.stringify(PLAN))] });
  const planner = new TeamPlanner({ host });
  await planner.propose({ request: `${'step '.repeat(1500)}LAST STEP`, timezone: 'UTC' });
  assert.match(adapter.calls[0].messages[0].content, /LAST STEP/);
  await assert.rejects(planner.propose({ request: 'x'.repeat(12_001), timezone: 'UTC' }), { code: 'request_too_long' });
});

test('a ten-bot desk can pass work through every step, one after another, to a checked answer', async () => {
  let roomId; let ids; const worked = [];
  const { host } = makeHost({ script: (ctx) => {
    if (isPlanning(ctx)) return [say(JSON.stringify(crew(9, 10)))];
    const me = host.registry.get(ctx.agent_id);
    if (me.profile.name === 'Quinn') return [say('PASS.')];
    if (me.id !== ids[0]) { worked.push(me.profile.name); return [call('SendToAgent', { target_id: ids[0], message: `${me.profile.name} is done` })]; }
    if (JSON.stringify(ctx.payload?.messages ?? '').includes('PASS')) return [say('Final: checked.')];
    const next = ids[worked.length + 1];
    return [call('SendToAgent', next === ids[9] ? { target_id: roomId, message: 'Draft' } : { target_id: next, message: 'Your step' })];
  } });
  const planner = new TeamPlanner({ host });
  const team = planner.start({ plan_id: (await planner.propose({ request: '10 bots', timezone: 'UTC' })).id });
  ids = team.agent_ids; roomId = team.room_id;
  const brief = host.registry.get(ids[0]).profile.description;
  for (const id of ids.slice(1, 9)) assert.ok(brief.includes(id), 'the lead knows every teammate and its job');
  await host.drain();
  assert.deepEqual(worked, Array.from({ length: 8 }, (_, i) => `Bot${i + 2}`));
  assert.match(JSON.stringify(host.transcripts.all('agent', ids[0]).filter((e) => e.kind === 'agent_text').at(-1)), /Final: checked/);
});

test('two bots on a desk that bounce work forever are still stopped', async () => {
  let ids; let sent = 0;
  const { host } = makeHost({ script: (ctx) => {
    if (isPlanning(ctx)) return [say(JSON.stringify(crew(9, 10)))];
    sent++;
    return [call('SendToAgent', { target_id: ctx.agent_id === ids[0] ? ids[1] : ids[0], message: `again ${sent}` })];
  } });
  const planner = new TeamPlanner({ host });
  ids = planner.start({ plan_id: (await planner.propose({ request: '10 bots', timezone: 'UTC' })).id }).agent_ids;
  await host.drain();
  assert.equal(host.messages.allEnvelopes().length, 22);
  // A bot that is not the lead, or is outside the desk, gets no extra room.
  host.registry.create({ id: 'stranger', profile: { name: 'Stranger' } });
  for (const [sender_id, target_id] of [[ids[1], ids[2]], ['stranger', ids[0]]])
    assert.throws(() => host.deliverPeerMessage({ sender_id, target_id, text: 'x', chain_depth: 7 }), { code: 'chain_depth_exceeded' });
});

test('a provider failure says so instead of proposing something made up', async () => {
  const { host } = makeHost({ script: () => { throw new Error('HTTP 401 bad key'); } });
  await assert.rejects(new TeamPlanner({ host }).propose({ request: 'deals', timezone: 'UTC' }), { code: 'plan_failed', message: /401 bad key/ });
});

test('a hostile or sloppy proposal is refused or repaired, never built as given', () => {
  const make = (patch) => cleanPlan({ ...PLAN, ...patch }, context);
  assert.throws(() => make({ bots: [] }), { code: 'plan_unreadable' });
  assert.throws(() => make({ bots: Array(20).fill(PLAN.bots[0]) }), /at most 12/);
  assert.throws(() => make({ bots: [{ name: 'X' }] }), /job/);
  assert.throws(() => make({ check: '' }), /check/);
  assert.throws(() => make({ routine: { cron: null } }), /instructions/);
  assert.throws(() => cleanPlan(null, context), { code: 'plan_unreadable' });
  const twins = make({ bots: [PLAN.bots[0], { ...PLAN.bots[0] }] });
  assert.equal(new Set(twins.bots.map((b) => b.name)).size, 3, 'two bots with one name cannot be told apart');
  const sneaky = make({ bots: [{ ...PLAN.bots[0], allowed_tools: null, checker: true }] });
  assert.equal('allowed_tools' in sneaky.bots[0], false, 'the model cannot grant tools');
  assert.equal(sneaky.bots.filter((b) => b.checker).length, 1);
});

test('the checker line reads as one sentence however the model phrased it', () => {
  for (const check of ['Confirm that every link opens.', 'every link opens', 'Verify every link opens..'])
    assert.equal(cleanPlan({ ...PLAN, check }, context).bots.at(-1).job, 'Confirms that every link opens.');
});

test('names and desks already in use are not duplicated', () => {
  const plan = cleanPlan(PLAN, { ...context, takenNames: ['riley', 'Quinn'], takenDesks: ['gpu DEALS'] });
  assert.equal(plan.desk, 'GPU deals 2');
  assert.ok(!plan.bots.some((b) => ['riley', 'quinn'].includes(b.name.toLowerCase())));
  assert.equal(plan.bots.at(-1).checker, true);
});

test('a schedule can be missing or sensible, but not a money pit', () => {
  const ok = (cron) => cleanSchedule(cron, 'America/Chicago', NOW);
  assert.equal(ok(null), null);
  assert.equal(ok('*/15 * * * *'), '*/15 * * * *');
  assert.equal(ok('0 9 1 1 *'), '0 9 1 1 *', 'yearly is fine');
  for (const cron of ['* * * * *', '*/5 * * * *', '0,5 8 * * *', '0,59 8,9 * * 1,2']) assert.throws(() => ok(cron), /every 15 minutes/, cron);
  assert.throws(() => ok('every morning'), { code: 'bad_cron' });
  assert.throws(() => ok('0 0 31 2 *'), /never matches/);
});

test('the person can change the schedule before starting, and it is checked again', async () => {
  const { host } = makeHost({ script: () => [say(JSON.stringify(PLAN))] });
  const planner = new TeamPlanner({ host });
  const plan = await planner.propose({ request: 'deals', timezone: 'UTC' });
  assert.throws(() => planner.start({ plan_id: plan.id, cron: '* * * * *' }), { code: 'bad_cron' });
  const team = planner.start({ plan_id: plan.id, cron: null });
  assert.equal(team.automation_id, null, 'just once means no routine');
  assert.equal(host.listAutomations().length, 0);
});

test('new bots use the model the person already relies on', async () => {
  const { host, adapter } = makeHost({ script: () => [say(JSON.stringify(PLAN))] });
  host.registry.create({ id: 'agt_keef', profile: { name: 'Keef', model: 'deepseek-flash', model_provider: 'deepseek' } });
  const planner = new TeamPlanner({ host });
  const plan = await planner.propose({ request: 'deals', timezone: 'UTC' });
  assert.deepEqual([adapter.calls[0].settings.model, adapter.calls[0].settings.provider], ['deepseek-flash', 'deepseek']);
  const team = planner.start({ plan_id: plan.id });
  for (const id of team.agent_ids) assert.equal(host.registry.get(id).profile.model, 'deepseek-flash');
});

test('a fresh key with several models asks which to use, and the whole team then uses it', async () => {
  const { host, adapter } = makeHost({ script: () => [say(JSON.stringify(PLAN))] });
  adapter.model = null; adapter.fallback = 'deepseek';
  const row = (provider, id, extra = {}) => ({ provider, id, label: id.toUpperCase(), ...extra });
  let listed = [row('other', 'x'), row('deepseek', 'flash'), row('deepseek', 'pro'), row('deepseek', 'gone', { stale: true })];
  const planner = new TeamPlanner({ host, catalog: { list: async () => ({ models: listed }) } });
  const { models, suggested } = await planner.modelChoices();
  assert.deepEqual(models.map((m) => m.id), ['flash', 'pro', 'x'], 'your main provider first, nothing that is gone');
  assert.equal(suggested.id, 'flash');
  for (const template_id of [null, 'research']) await assert.rejects(planner.propose({ request: 'deals', template_id, timezone: 'UTC' }), { code: 'model_needed' });
  assert.equal(adapter.calls.length, 0, 'nothing is spent before the choice');
  const plan = await planner.propose({ request: 'deals', timezone: 'UTC', model: 'pro', model_provider: 'deepseek' });
  assert.equal(adapter.calls[0].settings.model, 'pro');
  const team = planner.start({ plan_id: plan.id });
  for (const id of team.agent_ids) assert.deepEqual([host.registry.get(id).profile.model, host.registry.get(id).profile.model_provider], ['pro', 'deepseek']);
  assert.deepEqual((await planner.modelChoices()).models, [], 'once a bot has a model, nobody is asked again');
  // When the router can settle it alone, there is no question to ask.
  for (const id of team.agent_ids) await host.deleteAgent(id, { confirm: true, actor: 'user' });
  listed = [row('deepseek', 'only')];
  assert.deepEqual((await planner.modelChoices()).models, []);
});

test('every ready-made desk builds without an AI call and carries what the person typed', async () => {
  assert.ok(TEAM_TEMPLATES.length >= 4 && TEAM_TEMPLATES.length <= 5);
  for (const template of TEAM_TEMPLATES) {
    const { host, adapter } = makeHost({ script: () => { throw new Error('no AI should be used to plan'); } });
    const planner = new TeamPlanner({ host });
    const plan = await planner.propose({ request: 'purple widgets', template_id: template.id, timezone: 'UTC' });
    assert.equal(adapter.calls.length, 0);
    assert.match(plan.routine.instructions, /purple widgets/, template.id);
    const team = planner.start({ plan_id: plan.id });
    assert.equal(Boolean(team.automation_id), template.schedule !== null, template.id);
    assert.equal(host.rooms.get(team.room_id).member_ids.length, 1);
  }
});

test('over HTTP: no provider blocks free text but not a ready-made desk, and new bots cannot reach this machine', async (t) => {
  const { host } = makeHost({ script: () => [say('ok')] });
  const server = createServer({ host, live: false, catalog: { list: async () => ({ models: [], providers: [] }) } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const post = async (route, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const refused = await post('/api/teams/plan', { request: 'deals', timezone: 'UTC' });
  assert.deepEqual([refused.status, refused.body.error], [400, 'no_provider']);
  assert.equal((await post('/api/teams/plan', { request: '  ', template_id: 'research' })).body.error, 'empty_request');
  const plan = await post('/api/teams/plan', { request: 'desks', template_id: 'research', timezone: 'UTC' });
  assert.equal(plan.status, 200);
  const team = await post('/api/teams/start', { plan_id: plan.body.id });
  assert.equal(team.status, 200);
  const names = host.registry.get(team.body.lead_id).profile.allowed_tools;
  const reaching = [...host.tools.tools.values()].filter((tool) => typeof tool.permission?.action === 'string' && tool.permission.action.startsWith('local.')).map((tool) => tool.name);
  assert.ok(reaching.length > 0 && names.length > 0);
  assert.deepEqual(names.filter((n) => reaching.includes(n)), []);
  await host.drain();
});
