import assert from 'node:assert/strict';
import { createServer } from '../../src/server.js';
import { makeHost, say, call } from '../helpers.js';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');

// Goal: a person with an empty app types one sentence, reads the team, presses
// Start, and gets a checked answer, without opening another page. Model text on
// the way must stay text.
const EVIL = '<img src=x onerror="window.pwned=1">';
const PLAN = { desk: 'GPU deals', summary: `Deals each morning ${EVIL}`, bots: [{ name: 'Riley', role: 'deal finder', job: `Find listings ${EVIL}` }], check: 'every link opens',
  routine: { name: 'Morning deals', instructions: 'Find used 3080 deals.', cron: '30 7 * * *' } };
let live = true, planReplies = [];
const { host } = makeHost({ script: (ctx) => {
  if (/You set up small teams/.test(ctx.settings.system ?? '')) return [say(planReplies.shift() ?? JSON.stringify(PLAN))];
  const agent = host.registry.get(ctx.agent_id);
  if (agent.profile.name === 'Quinn') return [say('PASS. Every link opens.')];
  if (ctx.payload?.kind === 'user_request') return [call('SendToAgent', { target_id: host.rooms.list()[0].id, message: 'Draft: $280.' })];
  return [say('Best deal: $280, checked.')];
} });
host.permissions.acknowledgeAutonomy();
const catalog = { list: async () => ({ models: [], providers: [] }), invalidate() {} };
const servers = [];
const serve = async (options) => { const s = createServer({ host, catalog, ...options }); await new Promise(r => s.listen(0, '127.0.0.1', r)); servers.push(s); return `http://127.0.0.1:${s.address().port}`; };
const browser = await chromium.launch({ headless: true });
const shot = async (page, name) => { if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` }); };
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, timezoneId: 'America/Chicago', colorScheme: 'dark' });
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  const pages = []; page.context().on('page', p => pages.push(p));
  await page.goto(await serve({ live }));
  const title = page.locator('#start-title');
  await title.waitFor();
  assert.equal(await title.textContent(), 'What do you want done?');
  assert.equal(await page.locator('.chat-head').isVisible(), false, 'no header for a bot nobody has picked');
  assert.equal(await page.locator('.start-template').count(), 5);
  assert.equal(await page.locator('#start-request').evaluate(n => n === document.activeElement), true, 'you can just start typing');
  assert.equal(await page.getByRole('button', { name: 'Plan it' }).isDisabled(), true);
  await shot(page, 'ask-dark');
  await page.emulateMedia({ colorScheme: 'light' }); await page.waitForTimeout(150); await shot(page, 'ask-light');
  await page.emulateMedia({ colorScheme: 'dark' });

  // A bad answer keeps the sentence, so nobody has to type it again.
  planReplies = ['nonsense', 'still nonsense'];
  await page.keyboard.type('watch for used 3080 deals');
  await page.keyboard.press('Enter');
  await page.locator('.start-error', { hasText: 'usable team' }).waitFor();
  assert.equal(await page.locator('#start-request').inputValue(), 'watch for used 3080 deals');
  assert.equal(host.registry.list().length, 0);

  await page.keyboard.press('Enter');
  await page.locator('.start-plan').waitFor();
  assert.equal(await title.textContent(), 'GPU deals');
  assert.deepEqual(await page.locator('.start-team strong').evaluateAll(all => all.map(n => n.firstChild.textContent)), ['Riley', 'Quinn']);
  assert.equal(await page.locator('.start-when select option:checked').textContent(), 'Every day at 7:30 AM', 'a time the presets lack is still shown in words');
  assert.equal(await page.locator('.start-plan img[src=x]').count(), 0);
  assert.equal(await page.evaluate(() => window.pwned), undefined, 'model text never becomes markup');
  assert.equal(host.registry.list().length, 0, 'reading the plan creates nothing');
  await shot(page, 'plan-dark');
  await page.emulateMedia({ colorScheme: 'light' }); await page.waitForTimeout(150); await shot(page, 'plan-light');

  await page.getByRole('button', { name: 'Start', exact: true }).dblclick();
  await page.getByText('Best deal: $280, checked.').waitFor({ timeout: 10_000 });
  assert.equal(host.registry.list().length, 2, 'a double click builds one team');
  assert.equal(await page.locator('#composer').isVisible(), true);
  assert.equal(await page.locator('.chat-head').isVisible(), true, 'the bot header is back with the chat');
  assert.equal(await page.locator('#start-panel').isVisible(), false);
  const routine = host.listAutomations()[0];
  assert.deepEqual([routine.cron, routine.timezone], ['30 7 * * *', 'America/Chicago']);
  assert.equal(pages.length, 0, 'no new tab was opened');
  await shot(page, 'result');

  // With bots already here, the same screen is one click away, and leaving it brings the chat back.
  await page.locator('#new-team').click();
  await title.waitFor();
  await page.locator('#all-jobs').click();
  assert.equal(await page.locator('#start-panel').isVisible(), false, 'two panels never share the space');
  assert.equal(await page.locator('#transcript').isVisible(), false);
  await page.locator('#new-team').click();
  assert.equal(await page.locator('#jobs-panel').isVisible(), false);
  await page.locator('#agent-list button', { hasText: 'Riley' }).click();
  assert.equal(await page.locator('#start-panel').isVisible(), false);
  assert.equal(await page.locator('#transcript').isVisible(), true);

  // Short of what was asked: the plan says so before anyone presses Start.
  planReplies = Array(2).fill(JSON.stringify({ ...PLAN, asked_for: 10 }));
  await page.locator('#new-team').click();
  const long = `${'step '.repeat(600)}END`;
  await page.locator('#start-request').fill(long);
  assert.equal(await page.locator('#start-request').inputValue(), long, 'a pasted workflow is not cut off');
  await page.keyboard.press('Enter');
  await page.locator('.start-short', { hasText: 'You asked for 10 bots. This plan has 2' }).waitFor();
  await shot(page, 'plan-short');
  await page.locator('#agent-list button', { hasText: 'Riley' }).click();

  // No AI connected: free text explains what to do; a ready-made desk still works. On a phone.
  const phone = await browser.newPage({ viewport: { width: 390, height: 800 }, colorScheme: 'dark' });
  phone.on('pageerror', e => errors.push(e.message));
  await phone.goto(await serve({ live: false }));
  await phone.locator('.tabs button[data-pane="agents"]').click();
  await phone.locator('#new-team').click();
  await phone.locator('#start-request').fill('anything'); await phone.keyboard.press('Enter');
  await phone.locator('.start-error button', { hasText: 'Connect a provider' }).waitFor();
  await shot(phone, 'phone-noprovider');
  assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'nothing runs off a phone screen');
  await phone.locator('.start-template', { hasText: 'Research desk' }).click();
  await phone.locator('#start-request').fill('budget desks'); await phone.keyboard.press('Enter');
  await phone.locator('.start-plan').waitFor();
  assert.equal(await phone.locator('.start-when select').inputValue(), '', 'a one-off question is not scheduled');
  await shot(phone, 'phone-plan');
  // A fresh key with two models: the choice is right there, filled in, and is what the bots get.
  const fresh = makeHost({ script: (ctx) => /You set up/.test(ctx.settings.system ?? '') ? [say(JSON.stringify(PLAN))] : [say('ok')] });
  fresh.adapter.model = null; fresh.adapter.fallback = 'deepseek'; fresh.host.permissions.acknowledgeAutonomy();
  const two = { list: async () => ({ providers: [], models: [{ provider: 'deepseek', id: 'flash', label: 'Flash' }, { provider: 'deepseek', id: 'pro', label: 'Pro' }] }), invalidate() {} };
  const chooser = await browser.newPage({ viewport: { width: 1280, height: 900 }, colorScheme: 'dark' });
  chooser.on('pageerror', e => errors.push(e.message));
  await chooser.goto(await serve({ host: fresh.host, catalog: two, live: true }));
  await chooser.locator('#start-model').waitFor();
  assert.equal(await chooser.locator('#start-model option:checked').textContent(), 'Flash');
  await chooser.locator('#start-request').fill('deals');
  await chooser.locator('#start-model').selectOption({ label: 'Pro' });
  await shot(chooser, 'model');
  await chooser.locator('#start-request').press('Enter');
  await chooser.locator('.start-plan').waitFor();
  await chooser.getByRole('button', { name: 'Start', exact: true }).click();
  await chooser.locator('#composer').waitFor();
  assert.deepEqual(fresh.host.registry.list().map(a => a.profile.model), ['pro', 'pro']);
  assert.deepEqual(errors, []);
  console.log('PASS: one sentence to a checked answer in one window; bad plans keep the text; model text stays text; double click builds one team; ready-made desks work with no AI connected; phone layout.');
} finally {
  await browser.close();
  for (const s of servers) s.close();
}
