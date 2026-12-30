import assert from 'node:assert/strict';
import { createServer } from '../../src/server.js';
import { makeHost, say } from '../helpers.js';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');

// Goal: one way to make a routine, in plain words and your own time, that never sends
// twice or loses what you typed. And nothing technical on screen until you ask for it.
const { host } = makeHost({ script: () => [say('Hello there')] });
host.permissions.acknowledgeAutonomy();
host.registry.create({ id: 'agt_a', profile: { name: 'Ada', desk: 'Deals', role: 'scout', model: 'raw-model-9', model_provider: 'deepseek' } });
host.registry.create({ id: 'agt_b', profile: { name: 'Bea', desk: 'Deals' } });
host.registry.create({ id: 'agt_h', profile: { name: 'Hal', desk: 'Quiet' } });
host.updateDesk({ name: 'Quiet', hidden: true });
host.userRequest({ agent_id: 'agt_a', text: 'hi' }); await host.drain();
const server = createServer({ host, catalog: { list: async () => ({ models: [], providers: [] }), invalidate() {} }, live: true });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ headless: true });
const shot = async (page, name) => { if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` }); };
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, timezoneId: 'America/Chicago', colorScheme: 'dark' });
  const errors = []; page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(url);
  const pick = async (name) => { await page.locator('#agent-list button.agent', { hasText: name }).click(); };
  await pick('Ada'); await page.getByText('Hello there').waitFor();

  // ---- simple by default
  const technical = async () => ({
    model: await page.locator('.chat').getByText('raw-model-9').filter({ visible: true }).count(),
    teammate: await page.getByText('As a teammate').isVisible(), user: await page.getByText('As the user').isVisible(),
    lane: await page.getByText('protected user lane').isVisible(),
  });
  assert.deepEqual(await technical(), { model: 0, teammate: false, user: false, lane: false });
  assert.match(await page.locator('.chat-head').innerText(), /Ada\s+scout/, 'its job is still shown, with no loose dot');
  await shot(page, 'simple-dark');
  const setAdvanced = async (on) => { await page.locator('#open-app-settings').click(); await page.locator('#advanced-toggle').setChecked(on); if (on) await shot(page, 'advanced-switch'); await page.locator('#close-app-settings').click(); };
  await setAdvanced(true);
  const all = await technical();
  assert.ok(all.model >= 2 && all.teammate && all.user && all.lane, JSON.stringify(all));
  await page.getByText('As a teammate').click();
  await page.locator('#peer-from').waitFor();
  await page.reload(); await pick('Ada'); await page.getByText('Hello there').waitFor();
  assert.equal((await technical()).teammate, true, 'the choice is remembered');
  await page.getByText('As a teammate').click();
  await setAdvanced(false);
  assert.equal(await page.locator('#peer-from').isVisible(), false);
  assert.equal(await page.locator('input[name=mode][value=user]').isChecked(), true, 'you are never left speaking as a teammate without seeing it');

  // ---- one routine form
  const form = page.locator('.wf-form'), list = page.locator('#jobs-list');
  await pick('Bea'); await page.locator('#open-jobs').click(); await page.locator('#jobs-new').click(); await form.waitFor();
  assert.equal(await page.locator('#jobs-form').count(), 0);
  assert.equal(await form.getByLabel('Which bot runs it').inputValue(), 'agt_b', 'for the bot you were looking at');
  assert.doesNotMatch(await form.innerText(), /UTC|cron/i);
  assert.match(await form.innerText(), /uses your AI provider each time/);
  await shot(page, 'routine-form');
  await form.getByLabel('Name').fill('Morning sweep'); await form.getByLabel('What should it do?').fill('Sweep the listings');
  // A start in the past is refused, and a server error keeps the words.
  await form.getByLabel('How often').selectOption('once'); await form.getByLabel('First run').selectOption('later');
  await form.getByLabel('Start at').fill('2020-01-01T09:00'); await form.getByRole('button', { name: 'Add routine' }).click();
  await form.getByText('Pick a start time in the future').waitFor();
  assert.equal(host.listAutomations().length, 0);
  await form.getByLabel('How often').selectOption('cron');
  let posts = 0, release, mode = 'fail'; const held = new Promise((r) => { release = r; });
  await page.route('**/api/automations', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    posts++;
    if (mode === 'fail') return route.fulfill({ status: 400, contentType: 'application/json', body: '{"error":"x","message":"Not right now"}' });
    await held; return route.continue();
  });
  await form.getByRole('button', { name: 'Add routine' }).click(); await form.getByText('Not right now').waitFor();
  assert.equal(await form.getByLabel('What should it do?').inputValue(), 'Sweep the listings');
  mode = 'hold'; posts = 0;
  const add = form.getByRole('button', { name: 'Add routine' });
  await add.click(); assert.equal(await add.isDisabled(), true);
  await form.getByLabel('Name').press('Enter'); release();
  await page.locator('.wf-routine', { hasText: 'Morning sweep' }).waitFor();
  assert.equal(posts, 1, 'pressing again while it saves sends nothing');
  const [made] = host.listAutomations();
  assert.deepEqual([made.agent_id, made.text, made.cron, made.timezone], ['agt_b', 'Sweep the listings', '0 9 * * 1-5', 'America/Chicago']);
  await page.locator('#workflow-manager').getByRole('button', { name: 'Close' }).click();
  await list.getByText('Weekdays at 9:00 AM').waitFor();
  // From a hidden desk it still opens on the right bot.
  await page.locator('#jobs-close').click();
  await page.evaluate(() => globalThis.betterBotsOpenAgent('agt_h'));
  await page.locator('#open-jobs').click(); await page.locator('#jobs-new').click();
  await form.waitFor(); assert.equal(await form.getByLabel('Which bot runs it').inputValue(), 'agt_h');
  assert.deepEqual(errors, []);
  console.log('PASS: simple until you ask for more, and one plain routine form that sends once and keeps your words.');
} finally { await browser.close(); server.close(); }
