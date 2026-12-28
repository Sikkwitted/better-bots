import assert from 'node:assert/strict';
import { createServer } from '../../src/server.js';
import { makeGate, makeHost, say, call } from '../helpers.js';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');

// Goal: open the app in the morning and know in one glance what finished, what needs
// you and what is next; one click reaches each. Model text stays text.
const EVIL = '<img src=x onerror="window.pwned=1">';
const holding = makeGate(), held = makeGate();
const { host, clock } = makeHost({ script: (ctx) => {
  if (ctx.payload?.text === 'hold') return (async function* () { holding.release(); await held.promise; yield say('ok'); })();
  if (ctx.payload?.text === 'break') throw new Error('HTTP 402 out of credit');
  return ctx.messages.at(-1).role === 'tool_results' || ctx.payload?.kind === 'automation' ? [say(`Two good deals ${EVIL}`)] : [call('Remember', { text: 'x', scope: 'agent' })];
} });
host.permissions.acknowledgeAutonomy();
for (const [id, name] of [['agt_r', 'Riley'], ['agt_m', 'Mo'], ['agt_z', 'Zed']]) host.registry.create({ id, profile: { name } });
const catalog = { list: async () => ({ models: [], providers: [] }), invalidate() {} };
const server = createServer({ host, catalog, live: true });
await new Promise(r => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ headless: true });
const shot = async (page, name) => { if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` }); };
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, timezoneId: 'America/Chicago', colorScheme: 'dark' });
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  const section = (title) => page.locator('.today-section', { has: page.locator('h2', { hasText: title }) });

  // Nothing to report: the app opens on the conversation, and Today still works.
  await page.goto(url);
  await page.locator('#composer').waitFor();
  await page.waitForTimeout(300);
  assert.equal(await page.locator('#today-panel').isVisible(), false);
  await page.locator('#open-today').click();
  await page.locator('.today-summary', { hasText: 'All quiet.' }).waitFor();

  // Overnight.
  host.scheduleAutomation({ agent_id: 'agt_r', name: 'Morning deals', text: 'go', cron: '0 3 * * *', timezone: 'UTC' });
  clock.advance(16 * 3_600_000); host.tickAutomations(); await host.drain();
  host.userRequest({ agent_id: 'agt_m', text: 'break' }); await host.drain();
  // An ordinary refusal sits above it in the list; Review must skip past that one.
  await host.reportBlocked({ agent_id: 'agt_r', reason: 'other', detail: 'WebReadPublic (ebay.com) refused access', automatic: true, source: 'ebay.com' });
  await host.reportBlocked({ agent_id: 'agt_z', reason: 'login', detail: 'Sign in to the shop' });
  await page.goto(url);
  await page.locator('#today-title').waitFor();
  assert.equal(await page.locator('.chat-head').isVisible(), false);
  assert.match(await page.locator('.today-summary').textContent(), /^1 thing needs you, 1 finished, 1 didn’t finish\. Next run: /);
  assert.equal(await section('Finished').locator('.today-row').count(), 2);
  assert.match(await section('Finished').locator('.today-row.failed').textContent(), /break.*Didn’t finish: .*402 out of credit/);
  assert.match(await section('Up next').textContent(), /Morning deals.*3:00 AM \(UTC time\)/);
  assert.equal(await page.locator('.today-new').count(), 2, 'both are news on this visit');
  assert.equal(await page.locator('#today-panel img[src=x]').count(), 0);
  assert.equal(await page.evaluate(() => window.pwned), undefined, 'model text never becomes markup');
  assert.deepEqual(await page.locator('.today-section h2').allTextContents(), ['Needs you', 'Finished', 'Up next'], 'what needs you comes first');
  await shot(page, 'today-dark');
  await page.emulateMedia({ colorScheme: 'light' }); await page.waitForTimeout(150); await shot(page, 'today-light');

  // The site that refused Riley is folded away and not counted as waiting.
  assert.equal(await page.locator('#approvals-count').textContent(), '1');
  const quiet = page.locator('.quiet-notices');
  assert.equal(await quiet.locator('summary').textContent(), '1 site wouldn’t open');
  assert.equal(await quiet.locator('.card').isVisible(), false);
  await quiet.locator('summary').click(); assert.equal(await quiet.locator('.card').isVisible(), true);
  await shot(page, 'approvals-quiet');
  await quiet.getByRole('button', { name: 'Dismiss all' }).click();
  await quiet.waitFor({ state: 'detached' });
  assert.equal(await page.locator('#approvals .card.blocked').count(), 1, 'dismissing them leaves the one that needs you');

  // Each row goes to the place that handles it.
  await section('Needs you').locator('.today-row').click();
  assert.equal(await page.evaluate(() => document.activeElement.closest('.card')?.querySelector('h2').textContent), 'Zed is stuck: login');
  await section('Up next').locator('.today-row').click();
  await page.locator('#jobs-panel').waitFor();
  assert.equal(await page.locator('#today-panel').isVisible(), false);
  await page.locator('#open-today').click();
  assert.equal(await page.locator('#jobs-panel').isVisible(), false);
  // Finished work opens as the work; the conversation is one more click. A failure goes straight there.
  await section('Finished').locator('.today-row', { hasText: 'Morning deals' }).click();
  assert.match(await page.locator('#work-dialog .work-reader').textContent(), /Two good deals <img/);
  await page.locator('#work-dialog').getByRole('button', { name: 'Go to chat' }).click();
  assert.equal(await page.locator('#work-dialog').isVisible(), false);
  assert.equal(await page.locator('#transcript').isVisible(), true);
  await page.locator('#open-today').click();
  await section('Finished').locator('.today-row.failed').click();
  assert.equal(await page.locator('#transcript').isVisible(), true);
  assert.equal(await page.locator('#composer').isVisible(), true);
  assert.equal(await page.locator('.chat-head').isVisible(), true);

  // It updates itself while open, and nothing is "New" twice.
  await page.locator('#open-today').click();
  await page.locator('#today-title').waitFor();
  assert.equal(await page.locator('.today-new').count(), 0);
  host.userRequest({ agent_id: 'agt_z', text: 'Compare desks' }); await host.drain();
  await section('Finished').locator('.today-row', { hasText: 'Compare desks' }).waitFor({ timeout: 8000 });

  // Reloading while the bot on screen is mid-task stays with the task.
  host.userRequest({ agent_id: 'agt_r', text: 'hold' });
  const draining = host.drain();
  await holding.promise;
  const reload = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  reload.on('pageerror', e => errors.push(e.message));
  const asked = reload.waitForResponse(r => r.url().endsWith('/api/today'));
  await reload.goto(url); await asked; await reload.waitForTimeout(300);
  assert.equal(await reload.locator('#today-panel').isVisible(), false);
  assert.equal(await reload.locator('#composer').isVisible(), true);
  held.release(); await draining; await reload.close();

  // A reload is not a fresh start: Today stays Today, a conversation stays a conversation.
  await page.reload();
  await page.locator('#today-title').waitFor();
  await section('Finished').locator('.today-row').first().click();
  await page.locator('#work-dialog').getByRole('button', { name: 'Go to chat' }).click();
  await page.reload();
  await page.locator('#composer').waitFor();
  await page.waitForTimeout(400);
  assert.equal(await page.locator('#today-panel').isVisible(), false);

  const phone = await browser.newPage({ viewport: { width: 390, height: 800 }, colorScheme: 'dark' });
  phone.on('pageerror', e => errors.push(e.message));
  await phone.goto(url);
  await phone.locator('#today-title').waitFor();
  assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'nothing runs off a phone screen');
  await shot(phone, 'today-phone');
  await phone.locator('.today-row.needs').click();
  assert.equal(await phone.locator('#approvals .card.blocked', { hasText: 'Zed is stuck' }).isVisible(), true);
  assert.deepEqual(errors, []);
  console.log('PASS: Today opens when there is news, stays away when there is none, puts what needs you first, links each row, updates live, fits a phone.');
} finally {
  await browser.close();
  server.close();
}
