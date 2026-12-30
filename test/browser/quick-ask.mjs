import assert from 'node:assert/strict';
import { createServer } from '../../src/server.js';
import { makeGate, makeHost, say } from '../helpers.js';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');

// Goal: from anywhere in the app, Ctrl+K, a line, Enter: seconds, no mouse. You stay where
// you were, you are told when it is done, and one click opens it.
const gate = makeGate();
const { host } = makeHost({ script: (ctx) => { if (ctx.payload.text === 'break') throw new Error('HTTP 402 out of credit'); return (async function* () { await gate.promise; yield say('Found one for $280 <img src=x onerror="window.pwned=1">'); })(); } });
host.permissions.acknowledgeAutonomy();
host.registry.create({ id: 'agt_x', profile: { name: 'Xena' } });
host.registry.create({ id: 'agt_r', profile: { name: 'Riley', desk: 'Deals', lead: true } });
const server = createServer({ host, catalog: { list: async () => ({ models: [], providers: [] }), invalidate() {} }, live: true });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const browser = await chromium.launch({ headless: true });
const shot = async (page, name) => { if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` }); };
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, colorScheme: 'dark' });
  const errors = []; page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.locator('#input').click(); await page.keyboard.type('half a thought');

  // Works mid-sentence somewhere else, and leaves that sentence alone.
  await page.keyboard.press('Control+k');
  const box = page.locator('#quick-dialog');
  await box.locator('option').first().waitFor({ state: 'attached' });
  assert.deepEqual(await box.locator('option').allTextContents(), ['Riley · Deals', 'Xena']);
  await page.keyboard.type('find a deal');
  await shot(page, 'quick-dark');
  // Closing by accident keeps what was typed.
  await page.keyboard.press('Escape'); await page.keyboard.press('Control+k');
  await box.locator('option').first().waitFor({ state: 'attached' });
  assert.equal(await box.locator('input').inputValue(), 'find a deal');
  await page.keyboard.press('Enter');
  const notice = page.locator('#quick-notice');
  await notice.getByText('Riley is on it.').waitFor();
  assert.equal(await box.isVisible(), false);
  assert.equal(await page.locator('#input').inputValue(), 'half a thought');
  assert.deepEqual(host.scheduler.durableRuns().map((r) => [r.agent_id, r.payload.text]), [['agt_r', 'find a deal']], 'sent once');

  gate.release();
  await notice.getByText('Riley finished: Found one for $280').waitFor({ timeout: 8000 });
  assert.ok(await page.evaluate(() => document.querySelector('#quick-notice').getBoundingClientRect().bottom < document.querySelector('#composer').getBoundingClientRect().top), 'the news never covers what you are typing');
  await shot(page, 'quick-done-dark');
  await notice.locator('.quick-notice-text').click();
  assert.match(await page.locator('#work-dialog .work-reader').textContent(), /Found one for \$280/);
  assert.equal(await page.evaluate(() => window.pwned), undefined);
  // It does not open on top of something already open.
  await page.keyboard.press('Control+k'); assert.equal(await box.isVisible(), false);
  await page.keyboard.press('Escape');

  // It remembers who you asked, and a failure is said, not swallowed.
  await page.locator('#quick-ask').click(); await box.locator('option').first().waitFor({ state: 'attached' });
  await box.locator('select').selectOption('agt_x'); await box.locator('input').fill('break'); await page.keyboard.press('Enter');
  await notice.getByText(/Xena couldn’t finish: .*out of credit/).waitFor({ timeout: 8000 });
  await page.keyboard.press('Control+k'); await box.locator('option').first().waitFor({ state: 'attached' });
  await page.waitForFunction(() => document.querySelector('#quick-dialog select').value === 'agt_x');
  // Refused by the server: the words stay so they can be sent again.
  await page.route('**/api/quick', (route) => (route.request().method() === 'POST' ? route.fulfill({ status: 400, contentType: 'application/json', body: '{"error":"x","message":"No room today"}' }) : route.continue()));
  await box.locator('input').fill('keep me'); await page.keyboard.press('Enter');
  await box.getByText('No room today').waitFor();
  assert.equal(await box.locator('input').inputValue(), 'keep me');
  assert.deepEqual(errors, []);

  const phone = await browser.newPage({ viewport: { width: 390, height: 800 }, colorScheme: 'light' });
  await phone.goto(`http://127.0.0.1:${server.address().port}`);
  await phone.locator('#quick-ask').waitFor({ state: 'attached' });
  await phone.evaluate(() => document.querySelector('#quick-ask').click());
  await phone.locator('#quick-dialog input').waitFor(); await shot(phone, 'quick-phone');
  assert.ok(await phone.locator('#quick-dialog').evaluate((n) => { const b = n.getBoundingClientRect(); return b.left >= 0 && b.right <= innerWidth && n.scrollWidth <= n.clientWidth; }));
  console.log('PASS: Ctrl+K asks from anywhere, keeps your place and your words, tells you once, opens the result.');
} finally { await browser.close(); server.close(); }
