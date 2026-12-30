import assert from 'node:assert/strict';
import { createServer } from '../../src/server.js';
import { makeHost, say } from '../helpers.js';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');

// Goal: everything in a code box can be read at any window size. Long lines wrap,
// the Copy button never covers a word, and copying still gives the original lines.
const CODE = [`Build me a desk ${'for one strategy with exact rules '.repeat(8)}END-OF-LINE`, '', '1. Scout', `  https://example.test/${'x'.repeat(300)}`].join('\n');
const { host } = makeHost({ script: () => [say('ok')] });
host.registry.create({ id: 'agt_ui', profile: { name: 'Morgan', model: 'm', model_provider: 'glm' } });
host.transcripts.append('agent', 'agt_ui', { kind: 'agent_text', text: `Prompt:\n\n\`\`\`\n${CODE}\n\`\`\`\n\n\`\`\`json\n{"short": true}\n\`\`\`` });
host.permissions.acknowledgeAutonomy();
const server = createServer({ host, live: false, catalog: { list: async () => ({ models: [], providers: [] }) } });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'], colorScheme: 'dark' });
  const page = await context.newPage();
  const errors = []; page.on('pageerror', (e) => errors.push(e.message));
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const width of [1280, 900, 390]) {
    await page.setViewportSize({ width, height: 850 });
    await page.goto(base);
    const phone = page.locator('.tabs button[data-pane="agents"]');
    if (await phone.isVisible()) await phone.click();
    await page.locator('#agent-list button', { hasText: 'Morgan' }).click();
    const box = page.locator('.md-code').first();
    await box.hover();
    const seen = await page.locator('.md-code').evaluateAll((all) => all.map((node) => {
      const outer = node.getBoundingClientRect();
      const copy = node.querySelector('.md-copy').getBoundingClientRect();
      const range = document.createRange(); range.selectNodeContents(node.querySelector('code'));
      const lines = [...range.getClientRects()].filter((r) => r.width > 0);
      return {
        lines: lines.length,
        outside: lines.some((r) => r.right > outer.right || r.bottom > outer.bottom),
        covered: lines.some((r) => r.right > copy.left && r.left < copy.right && r.bottom > copy.top + 1 && r.top < copy.bottom - 1),
      };
    }));
    assert.ok(seen[0].lines > 4, `long lines wrap at ${width}`);
    for (const s of seen) assert.deepEqual([s.outside, s.covered], [false, false], `every word can be read at ${width}`);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/code-wrap-${width}.png` });
    if (width === 1280) {
      await box.locator('.md-copy').click();
      await page.waitForFunction(() => document.querySelector('.md-copy').textContent === 'Copied');
      assert.equal((await page.evaluate(() => navigator.clipboard.readText())).trimEnd(), CODE, 'wrapping adds no line breaks to the copy');
    }
  }
  assert.deepEqual(errors, []);
  console.log('PASS: code boxes wrap at every width, Copy covers nothing, and copying keeps the original lines.');
} finally { await browser.close(); server.close(); }
