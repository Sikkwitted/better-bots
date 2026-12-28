import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';

async function jobsModule() {
  assert.ok(existsSync(new URL('../web/jobs.js', import.meta.url)), 'Jobs behavior module exists');
  return import('../web/jobs.js');
}
const agents = [{ id: 'a', name: 'Ada' }, { id: 'b', name: 'Bea' }];
const job = { id: 'aut_1', agent_id: 'a', name: 'Check', text: '<img src=x onerror=alert(1)>', due_at: '2030-01-02T12:00:00Z', every_ms: null, cron: null, timezone: null, fired: false, fires: 0 };
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };

// Only the DOM boundary is doubled; the actual panel handlers, validation,
// rendering, and request ordering run unchanged. innerHTML is forbidden.
class Node {
  constructor(doc, tag = 'div') { this.ownerDocument = doc; this.tagName = tag.toUpperCase(); this.children = []; this.attrs = {}; this.value = ''; this.hidden = false; this.disabled = false; this.checked = false; this.text = ''; this.isConnected = true; this.listeners = {}; }
  append(...nodes) { for (const node of nodes) { this.children.push(node); if (typeof node === 'object') node.parentNode = this; } }
  replaceChildren(...nodes) { if (this.ownerDocument.activeElement !== this && this.contains(this.ownerDocument.activeElement)) this.ownerDocument.activeElement = this.ownerDocument.body; this.children = []; this.append(...nodes); }
  set textContent(value) { this.text = String(value); this.children = []; }
  get textContent() { return this.text + this.children.map((n) => typeof n === 'string' ? n : n.textContent).join(''); }
  set innerHTML(_) { throw new Error('Unsafe HTML rendering'); }
  set disabled(value) { this._disabled = value; if (value && this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body; }
  get disabled() { return this._disabled; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k]; }
  focus() { if (!this.disabled) this.ownerDocument.activeElement = this; }
  contains(node) { return node === this || this.children.some((n) => typeof n === 'object' && n.contains(node)); }
  addEventListener(type, fn) { this.listeners[type] = fn; }
  async emit(type, detail = {}) { const event = { preventDefault() {}, target: this, ...detail }; return (this.listeners[type] ?? this[`on${type}`])?.(event); }
  querySelector(sel) { return this.ownerDocument.nodes[sel.slice(1)]; }
  querySelectorAll(sel) { return this.children.flatMap((n) => typeof n === 'object' ? [...(['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON'].includes(n.tagName) && sel.includes(n.tagName.toLowerCase()) ? [n] : []), ...n.querySelectorAll(sel)] : []); }
}
async function setup({ api = async () => ({ automations: [job] }), confirm = () => true } = {}) {
  const { createJobsPanel } = await jobsModule();
  const doc = { nodes: {}, activeElement: null, createElement(tag) { return new Node(this, tag); } };
  doc.body = doc.createElement('body'); doc.activeElement = doc.body;
  const make = (id, tag = 'div') => (doc.nodes[id] = doc.createElement(tag));
  const panel = make('jobs-panel'); panel.hidden = true;
  for (const id of ['jobs-heading', 'jobs-list', 'jobs-status', 'jobs-error']) panel.append(make(id));
  for (const id of ['jobs-close', 'jobs-new', 'jobs-refresh']) panel.append(make(id, 'button'));
  const calls = [], visibility = [], asked = [];
  const controller = createJobsPanel({ panel, api: (...args) => { calls.push(args); return api(...args); }, getAgents: () => agents, confirm, onNew: (id) => asked.push(id), onVisibilityChange: (...args) => visibility.push(args) });
  return { controller, doc, panel, calls, visibility, asked, n: (id) => doc.nodes[id] };
}

test('viewing is GET-only, safely shows orphan/fired jobs and dispatch counts, and filters one agent', async () => {
  const h = await setup({ api: async () => ({ automations: [job, { ...job, id: 'orphan', agent_id: 'gone', fired: true, fires: 3 }] }) });
  await h.controller.open(null, h.n('jobs-new'));
  assert.deepEqual(h.calls.map(([method, route]) => [method, route]), [['GET', '/api/automations']]);
  assert.equal(h.n('jobs-list').children.length, 2);
  const text = h.n('jobs-list').textContent;
  assert.match(text, /<img src=x onerror=alert\(1\)>/);
  assert.match(text, /unavailable/i); assert.match(text, /gone/); assert.match(text, /fired/i); assert.match(text, /dispatch/i); assert.match(text, /3/); assert.match(text, /UTC/);
  await h.controller.open('a', h.n('jobs-new'));
  assert.equal(h.n('jobs-list').children.length, 1);
  assert.match(h.n('jobs-heading').textContent, /Ada/);
});

test('older GET replies and errors cannot replace a newer state snapshot', async () => {
  const request = deferred(); const h = await setup({ api: () => request.promise });
  const opening = h.controller.open(null);
  assert.match(h.n('jobs-status').textContent, /loading/i);
  h.controller.update({ agents, automations: [{ ...job, name: 'Fresh snapshot' }] });
  request.resolve({ automations: [{ ...job, name: 'Stale reply' }] }); await opening;
  assert.match(h.n('jobs-list').textContent, /Fresh snapshot/); assert.doesNotMatch(h.n('jobs-list').textContent, /Stale reply/);
  const bad = deferred(); const failing = await setup({ api: () => bad.promise });
  const pending = failing.controller.open(null); failing.controller.update({ agents, automations: [job] }); bad.reject(new Error('stale failure')); await pending;
  assert.equal(failing.n('jobs-error').hidden, true);
});

test('loading failure is retryable and an empty result is explained', async () => {
  let fail = true; const h = await setup({ api: async () => { if (fail) throw new Error('Offline'); return { automations: [] }; } });
  await h.controller.open(null); assert.match(h.n('jobs-error').textContent, /Offline/);
  fail = false; await h.n('jobs-refresh').emit('click');
  assert.equal(h.n('jobs-error').hidden, true); assert.match(h.n('jobs-list').textContent, /no routines/i);
});

test('successful removal reconciles unrelated updates even when state retries were invalidated', async () => {
  const unrelated = { ...job, id: 'aut_other', name: 'Unrelated addition' };
  let removed = false;
  const h = await setup({ api: async (method) => {
    if (method === 'DELETE') { removed = true; return job; }
    return { automations: removed ? [unrelated] : [job] };
  } });
  await h.controller.open(null);
  await h.n('jobs-list').querySelectorAll('button')[0].emit('click');
  assert.deepEqual(h.controller.items.map(item => item.id), [unrelated.id]);
  assert.match(h.n('jobs-status').textContent, /cancelled/i);
});

test('remove confirms queued/active work is cancelled, deletes by id, and restores useful focus', async () => {
  const confirmations = []; let approve = false; let removed = false;
  const h = await setup({ confirm: (text) => { confirmations.push(text); return approve; }, api: async (method) => {
    if (method === 'DELETE') { removed = true; return job; }
    return { automations: removed ? [] : [job] };
  } });
  await h.controller.open(null);
  const remove = h.n('jobs-list').querySelectorAll('button')[0]; remove.focus(); await remove.emit('click');
  assert.equal(h.calls.filter(([m]) => m === 'DELETE').length, 0);
  assert.match(confirmations[0], /queued/i); assert.match(confirmations[0], /active/i); assert.match(confirmations[0], /cancels queued and active/i);
  assert.match(confirmations[0], /already performed are preserved/i);
  approve = true; await remove.emit('click');
  assert.deepEqual(h.calls.find(([m]) => m === 'DELETE'), ['DELETE', '/api/automations', { automation_id: 'aut_1' }]);
  assert.ok(h.doc.activeElement === h.n('jobs-new'), 'successful remove returns focus to New job');
});

test('closing/Escape returns focus to the opener and late replies never reopen the panel', async () => {
  const pending = deferred(); const h = await setup({ api: () => pending.promise }); const opener = h.doc.createElement('button');
  const opening = h.controller.open(null, opener); assert.equal(h.doc.activeElement, h.n('jobs-close'));
  await h.panel.emit('keydown', { key: 'Escape' });
  assert.equal(h.panel.hidden, true); assert.equal(h.doc.activeElement, opener);
  pending.resolve({ automations: [job] }); await opening; assert.equal(h.panel.hidden, true);
});

test('a completed mutation invalidates earlier GETs and state snapshots, and clears loading', async () => {
  const late = deferred(); let gets = 0;
  const h = await setup({ api: async (method) => method === 'GET' ? (++gets === 1 ? { automations: [job] } : gets === 2 ? late.promise : { automations: [] }) : job });
  await h.controller.open(null);
  const pending = h.controller.refresh(); const oldRevision = h.controller.revision;
  const remove = h.n('jobs-list').querySelectorAll('button')[0]; remove.focus(); await remove.emit('click');
  late.resolve({ automations: [job] }); await pending;
  h.controller.update({ agents, automations: [job] }, oldRevision);
  assert.equal(h.controller.items.length, 0);
  assert.equal(h.n('jobs-list').getAttribute('aria-busy'), 'false');
});

test('failed removal retains the job and restores keyboard focus for retry', async () => {
  const h = await setup({ api: async (method) => { if (method === 'DELETE') throw new Error('Offline'); return { automations: [job] }; } });
  await h.controller.open(null);
  const remove = h.n('jobs-list').querySelectorAll('button')[0]; remove.focus(); await remove.emit('click');
  assert.match(h.n('jobs-error').textContent, /Offline/);
  assert.equal(h.controller.items.length, 1); assert.equal(remove.disabled, false); assert.ok(h.doc.activeElement === remove, 'failed remove restores its button focus');
});

test('SSE removing the last orphan moves list focus to enabled Close when New job is disabled', async () => {
  const orphan = { ...job, agent_id: 'gone' };
  const h = await setup({ api: async () => ({ automations: [orphan] }) });
  await h.controller.open(); h.controller.update({ agents: [], automations: [orphan] });
  const remove = h.n('jobs-list').querySelectorAll('button')[0]; remove.focus();
  h.controller.update({ agents: [], automations: [] });
  assert.equal(h.n('jobs-new').disabled, true);
  assert.ok(h.doc.activeElement === h.n('jobs-close'), 'focus lands on enabled Close, not body or a detached control');
});

test('jobs status retains cancellation counts across refresh and state updates', async () => {
  const cancellation = { cancelled_runs: ['r1'], stopping_runs: ['r2'], reconciliation_required: [{ run_id: 'r2' }] };
  const { controller, n } = await setup({ api: async () => ({ automations: [], automation_cancellations: [cancellation] }) });
  await controller.open();
  assert.match(n('jobs-status').textContent, /1 runs cancelled; 1 still stopping; 1 actions need reconciliation/);
  controller.update({ automations: [], automation_cancellations: [{ ...cancellation, stopping_runs: [] }] });
  assert.match(n('jobs-status').textContent, /0 still stopping; 1 actions need reconciliation/);
});

test('New routine hands over to the one form, for the bot being looked at', async () => {
  const h = await setup();
  await h.controller.open('a'); await h.n('jobs-new').emit('click');
  await h.controller.open(null); await h.n('jobs-new').emit('click');
  assert.deepEqual(h.asked, ['a', null]);
  assert.match(h.n('jobs-list').textContent, /Runs once/, 'schedules are in words, not cron');
});
