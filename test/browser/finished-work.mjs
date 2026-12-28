import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer } from '../../src/server.js';
import { makeHost, say, call } from '../helpers.js';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');

// Goal: a finished job is something you can hold. From Today or the chat, one click reads
// it, one saves it, two make it weekly, and a booby-trapped report cannot touch the app.
const TRAP = '<h1>Price page</h1><script>top.pwned=1;document.title="x"</script><img src=x onerror="top.pwned=1"><style>h1{color:rgb(1,2,3)}</style>';
const REPORT = '# Espresso report\n\n| Machine | Price |\n|---|---|\n| Bambino | $299 |\n\nBuy the **Bambino**. <img src=x onerror="window.pwned=1">';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const own = (name) => `agents/agt_r/${name}`;
const { host } = makeHost();
host.adapter.script = (ctx) => {
  if (ctx.agent_id === 'agt_q') return [say('PASS')];
  if (ctx.payload.kind === 'agent_wake') return [say('Done. The report is in **espresso-report.md**, with chart.png beside it.')];
  const last = ctx.messages.at(-1);
  const files = [['prices.html', TRAP], ['espresso-report.md', REPORT]];
  if (last.role !== 'tool_results') return [call('SandboxWriteFile', { path: own(files[0][0]), content: files[0][1] })];
  if (last.results[0].name === 'SendToAgent') return [say('Sent.')];
  return last.results[0].output.path === own('prices.html') ? [call('SandboxWriteFile', { path: own(files[1][0]), content: files[1][1] })] : [call('SendToAgent', { target_id: 'room_q', message: 'Draft' })];
};
host.permissions.acknowledgeAutonomy();
for (const [id, name] of [['agt_r', 'Riley'], ['agt_q', 'Quinn']]) host.registry.create({ id, profile: { name } });
host.rooms.create({ id: 'room_q', member_ids: ['agt_q'], purpose: 'check', memory: 'room', wake_for: ['agt_r'], tools: ['SandboxReadFile'] });
host.userRequest({ agent_id: 'agt_r', text: 'Compare espresso machines' }); await host.drain();
fs.writeFileSync(`${host.workspace}/${own('chart.png')}`, PNG);
const server = createServer({ host, catalog: { list: async () => ({ models: [], providers: [] }), invalidate() {} }, live: true });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ headless: true });
const shot = async (page, name) => { if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` }); };
const saved = async (page, click) => { const [download] = await Promise.all([page.waitForEvent('download'), click()]); return [download.suggestedFilename(), fs.readFileSync(await download.path(), 'utf8')]; };
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, colorScheme: 'dark', acceptDownloads: true });
  const errors = []; page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(url);
  const card = page.locator('#today-panel .work-card');
  await card.waitFor();
  assert.equal(await card.locator('.work-check').textContent(), 'Checked by Quinn');
  assert.match(await card.locator('.work-preview').textContent(), /espresso-report\.md.*and 2 more files/s);
  assert.match(await card.locator('.work-excerpt').textContent(), /^Espresso report\nMachine · Price\nBambino · \$299/, 'a preview reads as words, not markup');
  const looks = await card.locator('.work-actions > *').evaluateAll((all) => all.map((n) => { const s = getComputedStyle(n), b = n.getBoundingClientRect(); return [Math.round(b.top), Math.round(b.height), s.borderRadius, s.fontSize].join(); }));
  assert.equal(new Set(looks).size, 1, `Open, Download and weekly look like one set: ${looks.join(' | ')}`);
  await shot(page, 'work-today-dark');
  assert.deepEqual(await saved(page, () => card.locator('a', { hasText: 'Download' }).click()), ['espresso-report.md', REPORT], 'the exact file, not a rendering of it');

  // Read it: a real table, and model text stays text.
  await card.locator('.work-preview').click();
  const view = page.locator('#work-dialog'), reader = view.locator('.work-reader');
  await reader.locator('td').first().waitFor();
  assert.deepEqual(await reader.locator('td').allTextContents(), ['Bambino', '$299']);
  assert.equal(await reader.locator('img').count(), 0);
  await shot(page, 'work-open-dark');
  assert.deepEqual(await view.locator('.work-tabs button').allTextContents(), ['Answer', 'espresso-report.md', 'chart.png', 'prices.html']);
  await view.locator('.work-tabs button', { hasText: 'chart.png' }).click();
  await page.waitForFunction(() => document.querySelector('#work-dialog img.work-reader')?.naturalWidth === 1);

  // The trapped page shows, styled, but its script and its reach are gone.
  await view.locator('.work-tabs button', { hasText: 'prices.html' }).click();
  const frame = page.frameLocator('#work-dialog iframe');
  assert.equal(await frame.locator('h1').textContent(), 'Price page');
  assert.equal(await frame.locator('h1').evaluate((n) => getComputedStyle(n).color), 'rgb(1, 2, 3)');
  await page.waitForTimeout(200);
  assert.equal(await page.evaluate(() => window.pwned), undefined);
  // Opened directly, without the app's own box round it, the server still holds it.
  const direct = await browser.newPage();
  await direct.goto(`${url}/api/work/file?run_id=${await page.evaluate(async () => (await (await fetch('/api/today')).json()).finished[0].id)}&path=${encodeURIComponent(own('prices.html'))}`);
  assert.equal(await direct.locator('h1').textContent(), 'Price page');
  assert.deepEqual(await direct.evaluate(() => [window.pwned, window.origin]), [undefined, 'null']);
  await direct.close();
  await view.locator('.work-tabs button', { hasText: 'Answer' }).click();
  assert.deepEqual((await saved(page, () => view.locator('a', { hasText: 'Download' }).click()))[0], 'Compare espresso machines.md');
  await page.keyboard.press('Escape');
  assert.equal(await view.isVisible(), false);

  // Every week: says exactly what will happen before it is set, and can be undone.
  await card.getByRole('button', { name: /every week/ }).click();
  assert.equal(host.listAutomations().length, 0, 'nothing is scheduled by looking');
  assert.match(await view.locator('.work-repeat').textContent(), /Riley gets the same request each time: “Compare espresso machines”/);
  await shot(page, 'work-repeat-dark');
  await view.getByRole('button', { name: 'Start' }).click();
  await view.getByRole('button', { name: 'Stop repeating' }).waitFor();
  const [routine] = host.listAutomations();
  assert.deepEqual([routine.text, routine.agent_id, routine.cron.split(' ')[4]], ['Compare espresso machines', 'agt_r', String(await page.evaluate(() => new Date().getDay()))]);
  await page.locator('#today-panel .work-repeats', { hasText: / at 9:00 AM/ }).waitFor();
  await view.getByRole('button', { name: 'Stop repeating' }).click();
  await view.getByText('It won’t repeat.').waitFor();
  assert.equal(host.listAutomations().length, 0);

  // The same card sits in the conversation, under the answer that named the file.
  await view.getByRole('button', { name: 'Go to chat' }).click();
  const inChat = page.locator('#transcript-content > .work-card');
  assert.equal(await inChat.count(), 1);
  assert.match(await inChat.evaluate((n) => n.previousElementSibling.textContent), /The report is in espresso-report\.md/);
  await shot(page, 'work-chat-dark');
  await page.emulateMedia({ colorScheme: 'light' }); await page.waitForTimeout(150); await shot(page, 'work-chat-light');

  const phone = await browser.newPage({ viewport: { width: 390, height: 800 }, colorScheme: 'light' });
  phone.on('pageerror', (e) => errors.push(e.message));
  await phone.goto(url);
  await phone.locator('#today-panel .work-card').waitFor(); await shot(phone, 'work-today-phone');
  await phone.locator('#today-panel .work-preview').click();
  await phone.locator('#work-dialog footer').waitFor(); await shot(phone, 'work-open-phone');
  assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.querySelector('#work-dialog').scrollWidth <= innerWidth), 'nothing runs off a phone screen');
  assert.ok(await phone.locator('#work-dialog footer a').evaluate((n) => n.getBoundingClientRect().bottom <= innerHeight), 'Download stays in reach');
  assert.deepEqual(errors, []);
  console.log('PASS: finished work opens from Today and chat, saves exactly, repeats and stops, and a trapped page stays harmless.');
} finally {
  await browser.close();
  server.close();
}
