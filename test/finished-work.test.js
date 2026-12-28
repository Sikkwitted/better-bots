import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { call, makeHost, reopenHost, say } from './helpers.js';
import { createServer } from '../src/server.js';
import { buildToday } from '../src/services/today.js';
import { fileType, openWorkspaceFile, readWork, repeatWork, workInChat } from '../src/services/finished-work.js';

// Goal: what a bot finished can be opened, saved and repeated, the badge never claims a
// check that did not happen, and a file a bot wrote can never reach past its own job.

const HTML = '<h1>Hi</h1><script>parent.pwned = 1</script>';
/** Riley writes the given files, has Quinn check them if asked, then answers. */
function office({ files = { 'report.md': '# Espresso\n\nBuy the small one.' }, verdict = null, answer = 'The report is in **report.md**.', after = null } = {}) {
  const made = makeHost();
  const { host } = made;
  let write = 0;
  const names = Object.keys(files);
  const save = (name, content) => call('SandboxWriteFile', { path: `agents/agt_r/${name}`, content });
  host.adapter.script = (ctx) => {
    if (ctx.agent_id === 'agt_q') return [say(verdict)];
    const last = ctx.messages.at(-1);
    if (ctx.payload.kind === 'agent_wake') return after && last.role !== 'tool_results' ? [save(names[0], after)] : [say(answer)];
    if (last.role !== 'tool_results') write = 0;
    if (write < names.length) { const name = names[write++]; return [save(name, files[name])]; }
    if (verdict && last.results[0].name !== 'SendToAgent') return [call('SendToAgent', { target_id: 'room_q', message: 'Draft' })];
    return [say(verdict ? 'Sent.' : answer)];
  };
  host.registry.create({ id: 'agt_r', profile: { name: 'Riley' } });
  host.registry.create({ id: 'agt_q', profile: { name: 'Quinn' } });
  host.rooms.create({ id: 'room_q', member_ids: ['agt_q'], purpose: 'check', memory: 'room', wake_for: ['agt_r'], tools: ['SandboxReadFile'] });
  const ask = async (text = 'Compare espresso machines') => { host.userRequest({ agent_id: 'agt_r', text }); await host.drain(); return buildToday(host).finished[0]; };
  return { ...made, ask, folder: path.join(host.workspace, 'agents', 'agt_r') };
}
async function serve(host, t, options = {}) {
  const server = createServer({ host, catalog: { list: async () => ({ models: [], providers: [] }), invalidate() {} }, live: true, ...options });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}
const fileUrl = (base, id, file, extra = '') => `${base}/api/work/file?run_id=${id}&path=${encodeURIComponent(file)}${extra}`;

test('the file the answer names comes first, with its real contents; other saved files follow', async () => {
  const { host, ask } = office({ files: { 'notes.txt': 'raw', 'report.md': '# Espresso\n\nBuy the small one.' } });
  const item = await ask();
  assert.deepEqual(item.files.map((f) => [f.name, f.kind, f.named]), [['report.md', 'markdown', true], ['notes.txt', 'text', false]]);
  const work = readWork(host, item.id);
  assert.equal(work.files[0].text, '# Espresso\n\nBuy the small one.');
  assert.equal(work.text, 'The report is in **report.md**.');
  assert.equal(work.request, 'Compare espresso machines');
});

test('a file made by a command counts once the answer names it; a web address never does', async () => {
  const { host, folder, ask } = office({ files: { 'a.txt': 'x' }, answer: 'See /work/agents/agt_r/made.csv and https://example.com/other.pdf' });
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'made.csv'), 'model,price\nA,1');
  fs.writeFileSync(path.join(folder, 'other.pdf'), '%PDF-1.4');
  fs.writeFileSync(path.join(folder, 'unmentioned.csv'), 'x');
  assert.deepEqual((await ask()).files.map((f) => f.name), ['made.csv', 'a.txt']);
  assert.equal(host.registry.has('agt_r'), true);
});

test('"Checked by" appears only for a clear pass on this very job, and says when the file changed afterwards', async () => {
  for (const [verdict, result] of [['PASS', 'pass'], ['SENT BACK. Wrong price.', 'sent_back'], ['Looks fine I think', 'unclear']]) {
    const { check } = await office({ verdict }).ask();
    assert.deepEqual([check.result, check.by, check.edited_after], [result, 'agt_q', false], verdict);
  }
  assert.equal((await office().ask()).check, null, 'nobody checked it');

  const made = office({ verdict: 'PASS', after: 'Rewritten after the check' });
  // The clock only moves when told to, so make the later write later.
  const append = made.host.transcripts.append.bind(made.host.transcripts);
  made.host.transcripts.append = (...args) => { made.clock.advance(1000); return append(...args); };
  assert.equal((await made.ask()).check.edited_after, true);

  const later = office({ verdict: 'PASS' });
  const first = await later.ask();
  later.host.adapter.script = (ctx) => (ctx.messages.at(-1).role === 'tool_results' ? [say('ok')] : [call('Remember', { text: 'x', scope: 'agent' })]);
  const second = await later.ask('Something else');
  assert.equal(second.check, null, 'an earlier pass does not rub off on the next job');
  assert.equal(readWork(later.host, first.id).check.result, 'pass');
});

test('a file written over since is marked, so old work is not passed off as what you see', async () => {
  const { host, folder, ask } = office();
  const item = await ask();
  assert.equal(readWork(host, item.id).files[0].changed, false);
  fs.writeFileSync(path.join(folder, 'report.md'), 'tomorrow');
  assert.equal(readWork(host, item.id).files[0].changed, true);
  fs.rmSync(path.join(folder, 'report.md'));
  assert.deepEqual(readWork(host, item.id).files, [], 'and a deleted one is not offered');
});

test('a link a bot leaves in its folder never opens what it points at', async (t) => {
  const { host, dir, folder, ask } = office({ answer: 'See report.md, link.md, hard.md, door/keys.json and ../../../keys.json' });
  fs.writeFileSync(path.join(dir, 'keys.json'), 'SECRET-KEY');
  fs.mkdirSync(folder, { recursive: true });
  fs.symlinkSync(path.join(dir, 'keys.json'), path.join(folder, 'link.md'));
  fs.linkSync(path.join(dir, 'keys.json'), path.join(folder, 'hard.md'));
  fs.symlinkSync(dir, path.join(folder, 'door'));
  const item = await ask();
  assert.deepEqual(item.files.map((f) => f.name), ['report.md']);
  for (const bad of ['link.md', 'hard.md', 'door/keys.json', '../../../keys.json', '.tmp', '']) assert.equal(openWorkspaceFile(host.workspace, `agents/agt_r/${bad}`), null, bad);
  // Swapped after the card was drawn: the address must be checked again at the door.
  const base = await serve(host, t);
  assert.equal(await (await fetch(fileUrl(base, item.id, 'agents/agt_r/report.md'))).text(), '# Espresso\n\nBuy the small one.');
  fs.rmSync(path.join(folder, 'report.md'));
  fs.symlinkSync(path.join(dir, 'keys.json'), path.join(folder, 'report.md'));
  for (const file of ['agents/agt_r/report.md', 'agents/agt_r/link.md', '../keys.json', '/etc/passwd']) {
    const res = await fetch(fileUrl(base, item.id, file));
    assert.equal(res.status, 404, file);
    assert.doesNotMatch(await res.text(), /SECRET-KEY|root:/);
  }
});

test('only files of that job open, and only for someone signed in', async (t) => {
  const { host, folder, ask } = office();
  const item = await ask();
  fs.writeFileSync(path.join(folder, 'private.txt'), 'not part of it');
  const token = 'a-token-that-is-long-enough-for-the-host';
  const base = await serve(host, t, { token });
  const auth = { headers: { Authorization: `Bearer ${token}` } };
  assert.equal((await fetch(fileUrl(base, item.id, 'agents/agt_r/report.md'))).status, 401);
  assert.equal((await fetch(fileUrl(base, item.id, 'agents/agt_r/report.md'), auth)).status, 200);
  assert.equal((await fetch(fileUrl(base, item.id, 'agents/agt_r/private.txt'), auth)).status, 404);
  assert.equal((await fetch(fileUrl(base, 'run_nope', 'agents/agt_r/report.md'), auth)).status, 404);
});

test('a page a bot wrote is locked down, a picture must really be one, and names survive the download', async (t) => {
  const { host, ask } = office({ files: { 'page.html': HTML, 'fake.png': '<script>1</script>', 'Café "best" 2026.md': 'hi' }, answer: 'done' });
  const item = await ask();
  const base = await serve(host, t);
  const page = await fetch(fileUrl(base, item.id, 'agents/agt_r/page.html'));
  assert.match(page.headers.get('content-security-policy'), /^sandbox; default-src 'none'/);
  assert.doesNotMatch(page.headers.get('content-security-policy'), /allow-|script-src/);
  const fake = await fetch(fileUrl(base, item.id, 'agents/agt_r/fake.png'));
  assert.match(fake.headers.get('content-type'), /^text\/plain/);
  assert.equal(fake.headers.get('x-content-type-options'), 'nosniff');
  const saved = await fetch(fileUrl(base, item.id, 'agents/agt_r/Café "best" 2026.md', '&download=1'));
  assert.equal(saved.headers.get('content-disposition'), `attachment; filename="Caf_ _best_ 2026.md"; filename*=UTF-8''Caf%C3%A9%20%22best%22%202026.md`);
  const answer = await fetch(`${base}/api/work/file?run_id=${item.id}&download=1`);
  assert.match(answer.headers.get('content-disposition'), /Compare espresso machines\.md/);
  assert.equal(await answer.text(), 'done');
  assert.equal(fileType('a.pdf', Buffer.from('%PDF-1.7')).kind, 'pdf');
  assert.equal(fileType('a.txt', Buffer.from([1, 0, 2])).kind, 'other');
});

test('"every week" really runs the same request again, once, and can be undone', async () => {
  const { host, clock, ask } = office();
  const item = await ask();
  assert.equal(item.repeats, null);
  const when = { run_id: item.id, cron: '0 9 * * 1', timezone: 'America/Chicago' };
  const { repeats } = repeatWork(host, when);
  assert.equal(repeatWork(host, when).already, true);
  assert.equal(host.listAutomations().length, 1, 'pressing it twice makes one routine');
  clock.advance(8 * 86_400_000); host.tickAutomations(); await host.drain();
  const [again] = buildToday(host).finished;
  assert.deepEqual([again.title, again.routine, again.files[0].name, again.repeats.id], ['Compare espresso machines', true, 'report.md', repeats.id]);
  host.cancelAutomation(repeats.id);
  assert.equal(readWork(host, item.id).repeats, null);
  assert.throws(() => repeatWork(host, { ...when, cron: '* * * * *' }), { code: 'bad_cron' });
  assert.throws(() => repeatWork(host, { ...when, cron: null }), { code: 'bad_cron' });
});

test('chat shows a card for real work only, keeps it after a restart, and drawing it changes nothing', async () => {
  const { host, dir, clock, ask } = office({ verdict: 'PASS' });
  const item = await ask();
  const shape = (h) => workInChat(h, 'agt_r').map((w) => [w.id, w.files.map((f) => f.name), w.check.result]);
  const before = JSON.stringify([host.audit.readAll?.() ?? [], host.results.readAll(), host.transcripts.all('agent', 'agt_r')]);
  assert.deepEqual(shape(host), [[item.id, ['report.md'], 'pass']]);
  assert.equal(JSON.stringify([host.audit.readAll?.() ?? [], host.results.readAll(), host.transcripts.all('agent', 'agt_r')]), before);
  assert.deepEqual(shape(reopenHost({ dir, clock }).host), [[item.id, ['report.md'], 'pass']]);
  host.adapter.script = () => [say('hello')];
  await ask('hi');
  assert.equal(workInChat(host, 'agt_r').length, 1, 'small talk gets no card');
});

test('a preview reads as words: no table bars, dashes or Markdown marks', async () => {
  const { checkWords, plainExcerpt } = await import('../web/finished-work.js');
  assert.equal(plainExcerpt('# Title\n\n| A | B |\n|---|---|\n| **1** | `2` |\n---\n- item'), 'Title\nA · B\n1 · 2\nitem');
  assert.deepEqual([{ result: 'pass' }, { result: 'pass', edited_after: true }, { result: 'sent_back' }, { result: 'unclear' }].map((c) => checkWords(c, 'Quinn').tone), ['good', 'plain', 'bad', 'plain'], 'only an untouched pass is green');
});

test('two files with one name are told apart, and a paused desk does not promise a run', async () => {
  const { host, ask } = office({ files: { 'prices.md': 'mine' }, answer: 'See prices.md' });
  fs.writeFileSync(path.join(host.workspace, 'prices.md'), 'everyone');
  const write = host.adapter.script;
  host.adapter.script = (ctx) => (ctx.messages.at(-1).results?.[0].name === 'SandboxWriteFile' ? [say('See prices.md and /work/prices.md')] : write(ctx));
  const item = await ask();
  assert.deepEqual(item.files.map((f) => [f.label, f.excerpt]), [['prices.md (Riley)', 'mine'], ['prices.md (shared)', 'everyone']]);
  repeatWork(host, { run_id: item.id, cron: '0 9 * * 1', timezone: 'UTC' });
  assert.equal(readWork(host, item.id).repeats.paused, false);
  host.updateDesk({ name: '', enabled: false });
  assert.equal(readWork(host, item.id).repeats.paused, true);
});
