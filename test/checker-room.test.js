import test from 'node:test';
import assert from 'node:assert/strict';
import { Host } from '../src/host.js';
import { ScriptedAdapter } from '../src/model/scripted-adapter.js';
import { fixedClock } from '../src/core/clock.js';
import { call, makeHost, say, tmpDir } from './helpers.js';

// Goal: a checker can look at what it is asked to check, and can do nothing else.
// Found live: with no tools, a checker could only ever answer "I could not open the links".

function room({ script, tools = ['SandboxReadFile'] }) {
  const host = new Host({ dir: tmpDir(), adapter: new ScriptedAdapter(script), clock: fixedClock(), window_count: 1 });
  host.registry.create({ id: 'agt_work', profile: { name: 'Remy' } });
  host.registry.create({ id: 'agt_check', profile: { name: 'Quinn' } });
  const made = host.createRoom({ member_ids: ['agt_check'], purpose: 'Check', memory: 'room', wake_for: ['agt_work'], ...(tools ? { tools } : {}) });
  return { host, id: made.id, spoken: () => host.transcripts.all('room', made.id).filter((e) => e.sender_id === 'agt_check').map((e) => e.text) };
}
const outputs = (ctx) => (ctx.messages.at(-1).role === 'tool_results' ? ctx.messages.at(-1).results.map((r) => r.output) : null);

test("the checker opens a teammate's file, and only its verdict is published", async () => {
  let read;
  const { host, id, spoken } = room({ script: (ctx) => {
    if (ctx.agent_id === 'agt_work') return outputs(ctx) ? [say('saved')] : [call('SandboxWriteFile', { path: 'agents/agt_work/report.md', content: 'The median is 435.' })];
    if (spoken().length) return [say('(pass)')];
    const seen = outputs(ctx);
    if (!seen) return [say('Let me look.'), call('SandboxReadFile', { path: written })];
    read = seen[0];
    return [say(JSON.stringify(read).includes('median is 435') ? 'PASS. I read the file.' : `SENT BACK. ${JSON.stringify(read)}`)];
  } });
  // The shell calls it /work/…, so that is what the draft says.
  const written = '/work/agents/agt_work/report.md';
  host.userRequest({ agent_id: 'agt_work', text: 'write it' }); await host.drain();
  await host.runRoom(id, { request: `Check ${written}` });
  assert.deepEqual(spoken(), ['PASS. I read the file.'], '"Let me look" is working out loud, not a contribution');
});

test('a checker is offered only reading tools, and a call to anything else does nothing', async () => {
  const offered = [];
  let refused;
  const { host, id } = room({ tools: ['WebReadPublic', 'SandboxReadFile'], script: (ctx) => {
    offered.push(ctx.tools.map((t) => t.name).sort());
    const seen = outputs(ctx);
    if (seen) { refused = seen; return [say('PASS')]; }
    return [call('SandboxRunCommand', { command: 'touch /tmp/should-not-exist' }), call('SendToAgent', { target_id: 'agt_work', message: 'psst' })];
  } });
  await host.runRoom(id, { request: 'check' });
  assert.deepEqual(offered[0], ['SandboxReadFile', 'WebReadPublic']);
  assert.deepEqual(refused.map((r) => r.error), ['tool_not_available', 'tool_not_available']);
  assert.equal(host.messages.allEnvelopes().length, 0);
  assert.equal(host.audit.where((e) => e.type === 'tool.executed').length, 0);
  for (const name of ['SandboxRunCommand', 'SandboxWriteFile', 'LocalReadFile', 'SendToAgent']) {
    assert.throws(() => host.createRoom({ member_ids: ['agt_check'], purpose: 'x', tools: [name] }), { code: 'bad_room_tools' });
  }
});

test('a bot whose own tools exclude web reading does not gain it by joining a checker room', async () => {
  const offered = [];
  const { host, id } = room({ tools: ['WebReadPublic', 'SandboxReadFile'], script: (ctx) => { offered.push(ctx.tools.map((t) => t.name)); return [say('PASS')]; } });
  host.registry.updateProfile('agt_check', { allowed_tools: ['SandboxReadFile'] });
  await host.runRoom(id, { request: 'check' });
  assert.deepEqual(offered[0], ['SandboxReadFile']);
});

test('an ordinary room still has no tools', async () => {
  const offered = [];
  const { host, id } = room({ tools: null, script: (ctx) => { offered.push(ctx.tools.length); return [call('SandboxReadFile', { path: 'x' }), say('hello')]; } });
  await host.runRoom(id, { request: 'talk' });
  assert.ok(offered.length > 0 && offered.every((n) => n === 0));
  assert.equal(host.audit.where((e) => ['tool.executed', 'tool.failed'].includes(e.type)).length, 0);
});

test('a checker that never stops looking is made to answer, and every step is on the bill', async () => {
  let steps = 0;
  const { host, id, spoken } = room({ script: (ctx) => {
    if (spoken().length) return [say('(pass)')];
    steps++;
    return ctx.tools.length ? [call('SandboxReadFile', { path: `missing-${steps}.md` })] : [say('SENT BACK. Nothing there.')];
  } });
  await host.runRoom(id, { request: 'check' });
  assert.equal(steps, 12);
  assert.deepEqual(spoken(), ['SENT BACK. Nothing there.']);
  const run = host.scheduler.durableRuns().find((r) => r.payload.kind === 'room_turn');
  assert.equal(run.usage.calls, 12);
});

test('a new team gets a checker that can read', async () => {
  const { TeamPlanner } = await import('../src/services/team-planner.js');
  const { host } = makeHost({ script: () => [say('ok')] });
  const planner = new TeamPlanner({ host });
  const team = planner.start({ plan_id: (await planner.propose({ request: 'x', template_id: 'research', timezone: 'UTC' })).id });
  assert.deepEqual(host.rooms.get(team.room_id).tools, ['WebReadPublic', 'SandboxReadFile', 'SandboxReadPDF']);
  await host.drain();
});

test('a /work path names the same file as the plain one, and still cannot climb out', async () => {
  const { host } = room({ script: () => [say('ok')] });
  const agent = host.registry.get('agt_work');
  const use = (name, input) => host.tools.tools.get(name).handler({ agent, input });
  assert.equal((await use('SandboxWriteFile', { path: '/work/agents/agt_work/a.md', content: 'one' })).ok, true);
  assert.equal((await use('SandboxReadFile', { path: 'agents/agt_work/a.md' })).content, 'one');
  assert.equal((await use('SandboxReadFile', { path: '/work/agents/agt_work/a.md' })).content, 'one');
  for (const path of ['/work/../secret', '/work//etc/passwd', '/etc/passwd', '/work/agents/../../x']) {
    assert.equal((await use('SandboxReadFile', { path })).error, 'outside_workspace', path);
  }
  const other = await use('SandboxWriteFile', { path: '/work/agents/agt_check/a.md', content: 'x', operation_id: 'op1', expected_revision: 'missing' });
  assert.equal(other.ok, false, "a full path is no way into a teammate's folder");
});

test('saving under a bare file name says where to save instead, and that path works everywhere', async () => {
  const { host } = makeHost();
  const seen = [];
  host.adapter.script = (ctx) => {
    const got = outputs(ctx);
    if (!got) return [call('SandboxWriteFile', { path: 'prices.md', content: 'hi' })];
    seen.push(got[0]);
    if (seen.length === 1) return [call('SandboxWriteFile', { path: got[0].message.match(/write to "([^"]+)"/)[1], content: 'hi' })];
    if (seen.length === 2) return [call('SandboxReadFile', { path: seen[1].path })];
    return [say('ok')];
  };
  host.registry.create({ id: 'agt_a', profile: { name: 'A' } });
  host.userRequest({ agent_id: 'agt_a', text: 'go' }); await host.drain();
  assert.equal(seen[0].ok, false);
  assert.match(seen[0].message, /Nothing was saved/);
  assert.equal(seen[1].path, 'agents/agt_a/prices.md');
  assert.equal(seen[2].content, 'hi');
});
