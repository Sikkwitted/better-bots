import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer } from '../../src/server.js';
import { makeGate, makeHost, say, call } from '../helpers.js';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');

// Goal: watch one job happen. Riley works with a live picture of the desktop, a paper
// slides to Quinn, Quinn stamps it Sent back, then Pass. The view never claims more
// than is true, and still tells the story with motion switched off.
const EVIL = '<img src=x onerror="window.pwned=1">';
const PICTURE = fs.readFileSync(new URL('../../web/avatars/avatar-round-headset-51FFCD.png', import.meta.url));
const steps = {}; const hold = (name) => (steps[name] ??= { reached: makeGate(), go: makeGate() });
const { host } = makeHost();
let checks = 0;
host.adapter.script = (ctx) => (async function* () {
  if (ctx.agent_id === 'agt_check') {
    const n = ++checks; hold(`check${n}`).reached.release(); await hold(`check${n}`).go.promise;
    yield say(n === 1 ? `SENT BACK. The median is wrong ${EVIL}` : '**PASS** All three links open.'); return;
  }
  const text = ctx.payload.messages?.at(-1)?.text ?? '';
  if (ctx.messages.at(-1).role === 'tool_results') {
    if (ctx.payload.kind === 'user_request' && !steps.drafted) { hold('read').reached.release(); await hold('read').go.promise; steps.drafted = true; yield call('SendToAgent', { target_id: 'room_c', message: `Draft: $280 ${EVIL}` }); return; }
    yield say('Sent.'); return;
  }
  if (ctx.payload.kind === 'user_request') { yield call('SandboxReadFile', { path: 'prices.csv' }); return; }
  if (/SENT BACK/.test(text)) { yield call('SendToAgent', { target_id: 'room_c', message: 'Second draft: $285' }); return; }
  yield say('Best deal: $285.');
})();
host.permissions.acknowledgeAutonomy();
host.registry.create({ id: 'agt_work', profile: { name: 'Riley', role: 'deal finder', desk: 'GPU deals', lead: true, avatar_style: 'headset' } });
host.registry.create({ id: 'agt_check', profile: { name: 'Quinn', role: 'checker', desk: 'GPU deals', avatar_style: 'glasses', avatar_shape: 'square' } });
host.registry.create({ id: 'agt_solo', profile: { name: 'Solo' } });
host.rooms.create({ id: 'room_c', member_ids: ['agt_check'], purpose: 'check', memory: 'room', wake_for: ['agt_work'], tools: ['WebReadPublic'] });
let peeks = 0;
host.computer.canPeek = (id) => id === 'agt_work';
host.computer.peek = async () => { peeks++; return PICTURE; };
host.computer.assignWindow('agt_work');
const server = createServer({ host, live: true, catalog: { list: async () => ({ models: [], providers: [] }), invalidate() {} } });
await new Promise(r => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ headless: true });
const shot = async (page, name) => { if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` }); };
let drained;
try {
  const errors = [];
  const open = async (options) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, colorScheme: 'dark', ...options });
    page.on('pageerror', e => errors.push(e.message));
    // Remember every paper that ever flew; each is on screen for only a moment.
    await page.addInitScript(() => { window.papers = []; new MutationObserver(all => all.forEach(m => m.addedNodes.forEach(n => n.classList?.contains('paper') && window.papers.push(n.textContent)))).observe(document, { childList: true, subtree: true }); });
    await page.goto(url);
    return page;
  };
  const page = await open(), calm = await open({ reducedMotion: 'reduce' });
  for (const p of [page, calm]) { await p.locator('#open-live').click(); await p.locator('#live-title').waitFor(); }
  const team = (p = page) => p.locator('.live-team', { has: p.locator('h2', { hasText: 'GPU deals' }) });
  const station = (name, p = page) => team(p).locator('.station', { has: p.locator('strong', { hasText: name }) });
  assert.equal(await team().locator('.live-status').textContent(), 'All free');
  assert.equal(await page.locator('.chat-head').isVisible(), false);
  assert.equal(await page.locator('.stamp:visible').count(), 0, 'nothing has been checked, so nothing is stamped');

  host.userRequest({ agent_id: 'agt_work', text: 'go' }); drained = host.drain();
  await hold('read').reached.promise;
  await station('Riley').locator('.station-doing', { hasText: 'Reading prices.csv' }).waitFor();
  assert.equal(await station('Quinn').locator('.station-doing').textContent(), 'Free');
  await station('Riley').locator('.station-monitor img:not([hidden])').waitFor({ timeout: 8000 });
  assert.ok(await station('Riley').locator('.station-monitor img').evaluate(i => i.naturalWidth > 0), 'the desktop picture really loaded');
  assert.equal(await station('Quinn').locator('.station-monitor img').isVisible(), false);
  await shot(page, 'live-working');
  const kept = await station('Riley').elementHandle();

  hold('read').go.release();
  await page.locator('.paper').waitFor();
  await page.waitForTimeout(650); await shot(page, 'live-handoff');
  await hold('check1').reached.promise;
  await station('Quinn').locator('.station-doing', { hasText: 'Checking Riley’s work' }).waitFor();
  await station('Riley').locator('.station-doing', { hasText: 'Waiting for Quinn' }).waitFor();
  assert.equal(await page.locator('.stamp:visible').count(), 0, 'no stamp before the decision');

  hold('check1').go.release();
  await hold('check2').reached.promise;
  await team().locator('.live-log em', { hasText: 'Sent back' }).waitFor();
  hold('check2').go.release(); await drained;
  await station('Quinn').locator('.stamp.is-pass', { hasText: 'Pass' }).waitFor();
  assert.equal(await station('Riley').locator('.stamp').isVisible(), false, 'only the checker stamps');
  await page.waitForFunction(() => window.papers.length === 4 && !document.querySelector('.paper'), null, { timeout: 12_000 });
  assert.deepEqual(await page.evaluate(() => window.papers), ['', 'Sent back', '', 'Pass'], 'every handoff flew once, in order');
  assert.ok(await kept.evaluate(n => n.isConnected), 'updates redraw in place');
  assert.equal(await page.evaluate(() => window.pwned), undefined, 'model text never becomes markup');
  assert.equal(await page.locator('#live-panel img[src=x]').count(), 0);
  await shot(page, 'live-pass-dark');
  await page.emulateMedia({ colorScheme: 'light' }); await page.waitForTimeout(150); await shot(page, 'live-pass-light');

  // Motion off: nothing flies, the story is all there.
  await station('Quinn', calm).locator('.stamp.is-pass').waitFor();
  assert.deepEqual(await calm.evaluate(() => window.papers), []);
  assert.match(await team(calm).locator('.live-log').innerText(), /Quinn → Riley\s*Pass/);

  // Reopening shows where things stand without replaying it. Leaving stops the pictures.
  await station('Riley').locator('button').click();
  assert.equal(await page.locator('#live-panel').isVisible(), false);
  assert.equal(await page.locator('#composer').isVisible(), true);
  await calm.close();
  const before = peeks; await page.waitForTimeout(3500);
  assert.equal(peeks, before, 'nobody watching, nothing captured');
  await page.locator('#open-live').click();
  await station('Quinn').locator('.stamp.is-pass').waitFor(); await page.waitForTimeout(400);
  assert.equal((await page.evaluate(() => window.papers)).length, 4);
  await page.locator('#open-today').click();
  assert.equal(await page.locator('#live-panel').isVisible(), false, 'two panels never share the space');

  const phone = await open({ viewport: { width: 390, height: 800 } });
  await phone.locator('.tabs button[data-pane="agents"]').click();
  await phone.locator('#open-live').click(); await phone.locator('#live-title').waitFor();
  assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.querySelector('#live-panel').scrollWidth <= innerWidth), 'nothing runs off a phone screen');
  await shot(phone, 'live-phone');
  assert.deepEqual(errors, []);
  console.log('PASS: one job watched live; desktop picture, four handoffs in order, Sent back then Pass, no early stamp; works with motion off, on a phone, and stops when closed.');
} finally {
  for (const step of Object.values(steps)) step.go?.release();
  await drained;
  await browser.close();
  server.close();
}
