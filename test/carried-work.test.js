import test from 'node:test';
import assert from 'node:assert/strict';
import { call, makeHost, reopenHost, say } from './helpers.js';
import { carriedRuns, carryWork } from '../src/carried-work.js';
import { OpenAICompatAdapter, toOpenAIMessages } from '../src/model/openai-adapter.js';

// Goal: a bot woken by the answer to its own draft still has what it read for that job,
// and only that job. New work and the checker both start fresh, as designed.
// Found live: Remy reopened six pages twice each because every wake began with nothing.

const results = (ctx) => ctx.messages.flatMap((m) => (m.role === 'tool_results' ? m.results : []));
const wire = (ctx) => JSON.stringify(ctx.messages);

function desk(verdicts = ['SENT BACK. Fix the median.', 'PASS']) {
  const made = makeHost();
  const { host } = made;
  const seen = { work: [], check: [] };
  let checks = 0;
  host.adapter.script = (ctx) => {
    if (ctx.agent_id === 'agt_check') { seen.check.push(ctx); return [say(verdicts[checks++] ?? 'PASS')]; }
    seen.work.push(ctx);
    const last = ctx.messages.at(-1);
    if (last.role !== 'tool_results') {
      if (ctx.payload.kind === 'user_request') return ctx.payload.text === 'unrelated' ? [say('ok')] : [say('Looking.'), call('SandboxWriteFile', { path: 'agents/agt_work/prices.md', content: 'SECRET-FINDING 435' })];
      return /SENT BACK/.test(last.content) ? [call('SendToAgent', { target_id: 'room_c', message: 'Draft two' })] : [say('Final: 435')];
    }
    if (last.results[0].name === 'SandboxWriteFile') return [call('SandboxReadFile', { path: 'agents/agt_work/prices.md' })];
    if (last.results[0].name === 'SandboxReadFile') return [call('SendToAgent', { target_id: 'room_c', message: 'Draft one' })];
    return [say('Sent.')];
  };
  host.registry.create({ id: 'agt_work', profile: { name: 'Remy' } });
  host.registry.create({ id: 'agt_check', profile: { name: 'Quinn' } });
  host.rooms.create({ id: 'room_c', member_ids: ['agt_check'], purpose: 'check', memory: 'room', wake_for: ['agt_work'], tools: ['SandboxReadFile'] });
  return { ...made, seen };
}
const wakes = (seen) => seen.work.filter((c) => c.payload.kind === 'agent_wake' && c.messages.at(-1).role === 'user');

test('sent back twice over, the bot still has every step of the job, in order, exactly once', async () => {
  const { host, seen } = desk();
  host.userRequest({ agent_id: 'agt_work', text: 'find deals' }); await host.drain();
  const [first, second] = wakes(seen);
  assert.deepEqual(results(first).map((r) => r.name), ['SandboxWriteFile', 'SandboxReadFile', 'SendToAgent']);
  assert.match(JSON.stringify(results(first)[1].output), /SECRET-FINDING 435/, 'what it read is still in front of it');
  assert.deepEqual(results(second).map((r) => r.name), ['SandboxWriteFile', 'SandboxReadFile', 'SendToAgent', 'SendToAgent'], 'the redo adds to the job');
  assert.equal(wire(second).split('find deals').length - 1, 1, 'the request is told once');
  assert.equal(wire(second).split('Fix the median').length - 1, 1, 'so is the first answer');
  // Every call is followed at once by its results: providers reject anything else.
  for (const ctx of [first, second]) for (const [i, m] of ctx.messages.entries()) {
    if (m.tool_calls) assert.deepEqual(ctx.messages[i + 1].results.map((r) => r.call_id), m.tool_calls.map((c) => c.id));
  }
});

// Found live: a lead asked Exit and Reconcile at once, heard from Exit, then on hearing
// from Reconcile said it was still waiting for Exit, and the desk stopped there.
function fanOut({ speak = false } = {}) {
  const { host } = makeHost();
  const lead = [];
  host.adapter.script = (ctx) => {
    if (ctx.agent_id !== 'lead') return ctx.messages.at(-1).role === 'tool_results' ? [say('Done.')] : [call('SendToAgent', { target_id: 'lead', message: `ANSWER-FROM-${ctx.agent_id}` })];
    if (ctx.messages.at(-1).role === 'tool_results') return [say('Sent.')];
    lead.push(ctx);
    if (ctx.payload.kind === 'user_request') return ctx.payload.text === 'run the desk' ? [call('SendToAgent', { target_id: 'monitor', message: 'go' })] : [say('Noted.')];
    if (ctx.payload.messages.some((m) => m.sender_id === 'monitor')) return ['exit', 'reconcile', 'audit'].map((target_id) => call('SendToAgent', { target_id, message: 'go' }));
    if (speak && ctx.payload.messages.some((m) => m.sender_id === 'exit')) host.userRequest({ agent_id: 'lead', text: 'ALSO-MENTION-TESLA' });
    return [say('Noted, waiting for the rest.')];
  };
  for (const id of ['lead', 'monitor', 'exit', 'reconcile', 'audit']) host.registry.create({ id, profile: { name: id } });
  return { host, lead };
}

test('a lead that asked several bots at once remembers every answer when the last one arrives', async () => {
  const { host, lead } = fanOut();
  host.userRequest({ agent_id: 'lead', text: 'run the desk' }); await host.drain();
  const last = lead.at(-1);
  for (const id of ['monitor', 'exit', 'reconcile', 'audit']) assert.equal(wire(last).split(`ANSWER-FROM-${id}`).length - 1, 1, `${id} answered, and is told once`);
  assert.equal(wire(last).split('run the desk').length - 1, 1);
  for (const [i, m] of last.messages.entries()) if (m.tool_calls) assert.deepEqual(last.messages[i + 1].results.map((r) => r.call_id), m.tool_calls.map((c) => c.id));
});

test('what the person says in the middle of a job is not lost when the next answer arrives', async () => {
  const { host, lead } = fanOut({ speak: true });
  host.userRequest({ agent_id: 'lead', text: 'run the desk' }); await host.drain();
  assert.equal(lead.at(-1).payload.kind, 'agent_wake', 'an answer arrived after the person spoke');
  assert.match(wire(lead.at(-1)), /ALSO-MENTION-TESLA/);
});

test('a lead at the end of a long line of handoffs still has the request it started from', async () => {
  const { host } = makeHost(); const ids = Array.from({ length: 9 }, (_, i) => `step${i + 1}`); const lead = [];
  host.adapter.script = (ctx) => {
    if (ctx.agent_id !== 'lead') return ctx.messages.at(-1).role === 'tool_results' ? [say('Done.')] : [call('SendToAgent', { target_id: 'lead', message: `DONE-${ctx.agent_id}` })];
    if (ctx.messages.at(-1).role === 'tool_results') return [say('Sent.')];
    lead.push(ctx);
    return lead.length <= ids.length ? [call('SendToAgent', { target_id: ids[lead.length - 1], message: 'go' })] : [say('All in.')];
  };
  host.registry.create({ id: 'lead', profile: { name: 'Lead', desk: 'H1', lead: true } });
  for (const id of ids) host.registry.create({ id, profile: { name: id, desk: 'H1' } });
  host.userRequest({ agent_id: 'lead', text: 'THE-ORIGINAL-RULES' }); await host.drain();
  assert.equal(lead.length, 10);
  for (const text of ['THE-ORIGINAL-RULES', ...ids.map((id) => `DONE-${id}`)]) assert.ok(wire(lead.at(-1)).includes(text), text);
});

test('the checker still starts fresh: it sees the draft, never the work behind it', async () => {
  const { host, seen } = desk();
  host.userRequest({ agent_id: 'agt_work', text: 'find deals' }); await host.drain();
  assert.equal(seen.check.length, 2);
  for (const ctx of seen.check) { assert.doesNotMatch(wire(ctx), /SECRET-FINDING|find deals/); assert.equal(results(ctx).length, 0); }
});

test('a new request starts fresh, and mail from someone else brings nothing along', async () => {
  const { host, seen } = desk(['PASS']);
  host.registry.create({ id: 'agt_other', profile: { name: 'Sam' } });
  host.userRequest({ agent_id: 'agt_work', text: 'find deals' }); await host.drain();
  seen.work.length = 0;
  host.userRequest({ agent_id: 'agt_work', text: 'unrelated' }); await host.drain();
  assert.equal(results(seen.work[0]).length, 0);
  host.deliverPeerMessage({ sender_id: 'agt_other', target_id: 'agt_work', text: 'hi', attachments: [] }); await host.drain();
  assert.equal(results(wakes(seen).at(-1)).length, 0);
});

test('work the person stopped is not brought back', async () => {
  const { host } = desk(['PASS']);
  host.userRequest({ agent_id: 'agt_work', text: 'find deals' }); await host.drain();
  const entries = host.transcripts.all('agent', 'agt_work');
  const refused = [];
  assert.equal(carryWork(entries, { senders: ['room_c'], maxChars: 1e6, renderMail: String, mayCarry: (id) => { refused.push(id); return false; } }), null);
  assert.equal(refused.length, 1);
});

test('it survives a restart: the same job is rebuilt from disk', async () => {
  const { host, dir, clock } = desk(['PASS']);
  host.userRequest({ agent_id: 'agt_work', text: 'find deals' }); await host.drain();
  const read = (h) => {
    const entries = h.transcripts.all('agent', 'agt_work');
    const current = new Set([entries.findLast((e) => e.kind === 'peer_message_in').message_id]); // the PASS that woke it
    return carriedRuns(entries, { senders: ['room_c'], current }).map((r) => r.id);
  };
  assert.deepEqual(read(reopenHost({ dir, clock }).host), read(host));
  assert.equal(read(host).length, 1);
});

test('when it will not all fit, old results shrink first; if even that fails, nothing is sent', () => {
  const entries = [{ kind: 'user_message', text: 'go' }];
  for (let i = 0; i < 4; i++) entries.push({ kind: 'tool_call', name: 'Read', input: { i }, run_id: 'r1', call_id: `c${i}` }, { kind: 'tool_result', name: 'Read', result: { ok: true, text: `${i}`.repeat(5000) } }, { kind: 'reasoning', text: 'hm', run_id: 'r1' });
  entries.push({ kind: 'tool_call', name: 'SendToAgent', input: { target_id: 'x' }, run_id: 'r1', call_id: 's' }, { kind: 'tool_result', name: 'SendToAgent', result: { ok: true } });
  const carry = (maxChars) => carryWork(entries, { senders: ['x'], maxChars, renderMail: String });
  assert.ok(!JSON.stringify(carry(1e6)).includes('shortened'));
  const tight = carry(13_000);
  const out = tight.messages.flatMap((m) => m.results ?? []).map((r) => Boolean(r.output.shortened));
  assert.deepEqual(out, [true, true, false, false, false], 'the newest findings stay whole');
  assert.ok(JSON.stringify(tight.messages).length <= 13_500);
  assert.equal(carry(200), null);
});

test('DeepSeek gets its thinking back on the next step; nobody else is sent a field they may reject', async () => {
  const sent = {};
  const sse = (...chunks) => new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n', { status: 200 });
  for (const provider of ['deepseek', 'local']) {
    process.env.DEEPSEEK_API_KEY ??= 'test-only';
    const adapter = new OpenAICompatAdapter({ provider, model: 'm', apiKey: 'test-only', fetchImpl: async (_, req) => {
      (sent[provider] ??= []).push(JSON.parse(req.body));
      return sse({ choices: [{ delta: { reasoning_content: 'I should ' } }] }, { choices: [{ delta: { reasoning_content: 'look.' } }] }, { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'Read', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] });
    } });
    const events = [];
    for await (const e of adapter.stream([{ role: 'user', content: 'go' }], [], { reasoning_effort: 'low' })) events.push(e);
    const carried = events.find((e) => e.type === 'reasoning_carry')?.text;
    assert.equal(carried, provider === 'deepseek' ? 'I should look.' : undefined);
  }
  assert.equal(sent.deepseek[0].reasoning_effort, 'low', 'the setting in the app now does something');
  assert.equal('max_tokens' in sent.deepseek[0], false, 'thinking is not squeezed into 8K');
  assert.equal(sent.local[0].max_tokens, 8192);
  assert.equal('reasoning_effort' in sent.local[0], false);
  const step = [{ role: 'assistant', content: '', reasoning: 'why', tool_calls: [{ id: 'c', name: 'Read', input: {} }] }];
  assert.equal(toOpenAIMessages(step, null, { reasoning: true })[0].reasoning_content, 'why');
  assert.equal('reasoning_content' in toOpenAIMessages(step, null)[0], false);
});

test('inside one turn the host hands each step\'s thinking to the next', async () => {
  const { host } = makeHost();
  const seen = [];
  host.adapter.script = (ctx) => { seen.push(ctx.messages); return ctx.messages.at(-1).role === 'tool_results' ? [say('ok')] : [{ type: 'reasoning_carry', text: 'plan A' }, call('Recall', { query: 'x' })]; };
  host.registry.create({ id: 'agt_a', profile: { name: 'A' } });
  host.userRequest({ agent_id: 'agt_a', text: 'go' }); await host.drain();
  assert.equal(seen[1].find((m) => m.tool_calls).reasoning, 'plan A');
});
